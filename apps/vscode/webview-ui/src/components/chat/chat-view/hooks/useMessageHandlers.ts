import type { ClineMessage } from "@shared/ExtensionMessage"
import { type ComposerProvenance, EmptyRequest, StringRequest } from "@shared/proto/cline/common"
import { PlanActMode, TogglePlanActModeRequest } from "@shared/proto/cline/state"
import { AskResponseRequest, CancelTaskRequest, InterjectPromptRequest, NewTaskRequest } from "@shared/proto/cline/task"
import { IntentEvent } from "@shared/proto/cline/ui"
import { useCallback, useEffect, useRef, useState } from "react"
import { reportAutomationSendError } from "@/components/automations/automationSendError"
import { usePaneScope } from "@/components/panes/paneScopeContext"
import { notifyPane, paneActionBlocked } from "@/components/panes/paneStore"
import { composerScope, getComposerSendTaskGroup, setComposerTaskGroup } from "@/components/taskGroup/composerTaskGroup"
import { noteThreadStopped } from "@/components/toasts/threadToastRules"
import {
	clearDraftRunInWorktree,
	clearWorktreeStartFailure,
	getDraftRunInWorktree,
	getDraftWorktreeScope,
	reportWorktreeStartFailure,
} from "@/components/worktrees/useWorktree"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { SlashServiceClient, StateServiceClient, TaskServiceClient, UiServiceClient } from "@/services/grpc-client"
import { MODE_SWITCHED_BY_COMMAND_EVENT, parseModeSwitchCommand, parseSideCommand } from "@/utils/slash-commands"
import { buttonsForPhase, getTurnStateMessage } from "../shared/buttonConfig"
import type { ButtonActionInvocation, ChatState, MessageHandlers } from "../types/chatTypes"
import { dismissSideQuestion, latestMessageTs, startSideQuestion, startSideThread } from "../utils/asideUtils"
import { type DraftAuthorization, toComposerProvenance } from "../utils/composerProvenance"
import { formatMessageWithQuotes } from "../utils/quoteUtils"

// `/compact` and its aliases `/smol` and `/newtask` run a real SDK manual
// compaction via the condense RPC. Sending the literal text to the model would
// make it improvise a fake summary instead of compacting the context window
// (CLINE-2503). `/newtask` aliases compaction because condensing achieves its
// goal (continue working with a fresh, summarized context) without the legacy
// new_task tool.
function isCompactionCommand(text: string): boolean {
	return text === "/compact" || text === "/smol" || text === "/newtask"
}

/**
 * Custom hook for managing message handlers
 * Handles sending messages, button clicks, and task management
 */
export function useMessageHandlers(
	messages: ClineMessage[],
	chatState: ChatState,
	transcriptLength = messages.length,
): MessageHandlers {
	const { backgroundCommandRunning, turnState, currentTaskItem, checkpointRestoreInput, mode, navigateHome } =
		useExtensionState()
	const restoredSessionId =
		!currentTaskItem || currentTaskItem.id === checkpointRestoreInput?.sessionId
			? checkpointRestoreInput?.sessionId
			: undefined
	// Read at cancel time so a stop never counts as a finished thread for toasts.
	const currentTaskItemIdRef = useRef(currentTaskItem?.id)
	currentTaskItemIdRef.current = currentTaskItem?.id
	// In a pane, every action checks right before it runs that the pane is live and the thread it
	// names is the pane's own; if not, nothing is sent and the pane says why. The host refuses a
	// request naming a thread that isn't focused by then, so a later switch can't redirect it either.
	const paneId = usePaneScope()?.paneId
	const scope = composerScope(paneId)
	const actionBlocked = useCallback(() => {
		const reason = paneActionBlocked(paneId, currentTaskItemIdRef.current)
		if (reason && paneId) notifyPane(paneId, reason)
		return !!reason
	}, [paneId])
	const {
		setInputValue,
		quotes,
		setQuotes,
		messageTags,
		setMessageTags,
		setSelectedImages,
		setSelectedFiles,
		sendingDisabled,
		setSendingDisabled,
		enableButtons,
		setEnableButtons,
		setPendingUserMessage,
		setPendingResponse,
		clineAsk,
		lastMessage,
	} = chatState
	const displayedAsk = getTurnStateMessage(messages, turnState) ?? lastMessage
	const createAskResponse = useCallback(
		(input: Partial<AskResponseRequest>) => {
			const isDecisionResponse = input?.responseType !== "messageResponse" || displayedAsk?.ask === "followup"
			return AskResponseRequest.create({
				...input,
				taskId: currentTaskItem?.id ?? restoredSessionId,
				decisionId: isDecisionResponse ? displayedAsk?.decisionId : undefined,
			})
		},
		[currentTaskItem?.id, displayedAsk, restoredSessionId],
	)
	// The composer's explicit grants (thread picks, a typed script run) and its message tags
	// apply only to the composer's own text. A send of other text, such as a chat row's option button, carries none.
	const composerGrants = useCallback(
		(text: string, snapshot = chatState.getDraftSnapshot()) => {
			const applies = snapshot.text === text
			const auth: DraftAuthorization | undefined = applies
				? { authorizedThreadIds: snapshot.authorizedThreadIds ?? [], scriptRun: snapshot.scriptRun }
				: undefined
			return { auth, provenance: auth ? toComposerProvenance(snapshot.text, auth, snapshot.messageTags) : undefined }
		},
		[chatState],
	)
	const cancelInFlightRef = useRef(false)
	const pendingResponseIdRef = useRef(0)
	useEffect(() => {
		const clearPendingView = () => {
			setPendingUserMessage(undefined)
			setPendingResponse(undefined)
			setQuotes([])
			setMessageTags([])
			setSendingDisabled(false)
			setEnableButtons(false)
		}
		document.addEventListener("cline:home", clearPendingView)
		return () => document.removeEventListener("cline:home", clearPendingView)
	}, [setPendingUserMessage, setPendingResponse, setQuotes, setMessageTags, setSendingDisabled, setEnableButtons])
	// A failed send's text, back in the composer. Retry sends it too, so a success takes it out again.
	const restoredDraftRef = useRef<string | undefined>(undefined)
	// The first recovery action for an authoritative turn sequence owns that
	// sequence until the backend advances it. A ref makes competing click
	// handlers observe the claim before React can render the mirrored UI state.
	const recoveryClaimRef = useRef<number | undefined>(undefined)
	const [claimedRecoverySeq, setClaimedRecoverySeq] = useState<number | undefined>(undefined)
	// Recovery is available exactly when the footer offers Retry, so the composer,
	// the footer buttons and the embedded retry controls share one decision. Most
	// provider failures reach the error phase without an anchor message, so the
	// anchor only refines the button set (mistake_limit_reached shows Proceed).
	const recoverySeq =
		turnState?.phase === "error" &&
		buttonsForPhase(turnState, getTurnStateMessage(messages, turnState)).primaryAction === "retry"
			? turnState.seq
			: undefined
	const errorRecoveryAvailable = recoverySeq !== undefined
	const recoveryActionInFlight = recoverySeq !== undefined && claimedRecoverySeq === recoverySeq
	const claimErrorRecovery = useCallback(() => {
		if (recoverySeq === undefined) {
			return true
		}
		if (recoveryClaimRef.current === recoverySeq) {
			return false
		}
		recoveryClaimRef.current = recoverySeq
		setClaimedRecoverySeq(recoverySeq)
		return true
	}, [recoverySeq])
	const releaseErrorRecoveryClaim = useCallback(() => {
		if (recoverySeq !== undefined && recoveryClaimRef.current === recoverySeq) {
			recoveryClaimRef.current = undefined
			setClaimedRecoverySeq(undefined)
		}
	}, [recoverySeq])

	// Manual compaction does not take part in the recovery claim, so it is
	// unavailable while Retry / Start New Task are offered. The header button
	// and the typed /compact command both go through this gate.
	const compactTask = useCallback(async () => {
		if (errorRecoveryAvailable || actionBlocked()) {
			return false
		}
		await SlashServiceClient.condense(StringRequest.create({ value: "compact" }))
		return true
	}, [errorRecoveryAvailable, actionBlocked])

	// Handle sending a message
	const handleSendMessage = useCallback(
		async (text: string, images: string[], files: string[]) => {
			if (actionBlocked()) return
			const recoveryDraft = recoverySeq === undefined ? undefined : chatState.getDraftSnapshot()
			const submittedText = recoveryDraft?.text ?? text
			const submittedImages = recoveryDraft?.images ?? images
			const submittedFiles = recoveryDraft?.files ?? files
			const submittedQuotes = recoveryDraft?.quotes ?? quotes
			let messageToSend = submittedText.trim()

			// An automation thread never talks to a model: its runner takes the text (an Ask you answer, or
			// context for the steps still to come) and writes the answer row itself. No /side, /ask or /act here.
			if (currentTaskItem?.automation) {
				if (!messageToSend && submittedImages.length === 0 && submittedFiles.length === 0) return
				setInputValue("")
				setQuotes([])
				setMessageTags([])
				setSelectedImages([])
				setSelectedFiles([])
				try {
					await TaskServiceClient.askResponse(
						createAskResponse({
							responseType: "messageResponse",
							text: formatMessageWithQuotes(messageToSend, submittedQuotes),
							provenance: composerGrants(text).provenance,
							images: submittedImages,
							files: submittedFiles,
						}),
					)
					if (recoveryDraft) chatState.consumeDraftSnapshot(recoveryDraft)
					reportAutomationSendError(currentTaskItem.id, "")
				} catch (error) {
					setInputValue(submittedText)
					setQuotes(submittedQuotes)
					setSelectedImages(submittedImages)
					setSelectedFiles(submittedFiles)
					// The draft is back: the composer says why, so the send doesn't look ignored.
					reportAutomationSendError(currentTaskItem.id, error instanceof Error ? error.message : String(error))
				}
				return
			}

			// `/ask` and `/act` switch the chat's mode through the same RPC as the
			// Ask/Act toggle, so the mode's saved configuration and default
			// reasoning effort apply exactly as toggling does. Any text after the
			// command is sent in the new mode: passing it as chatContent lets the
			// host consume it directly when the switch auto-continues (a plan
			// awaiting approval), otherwise it falls through to the normal send
			// path below. The literal command text is never sent to the model.
			const sideCommand = parseSideCommand(messageToSend)
			if (sideCommand) messageToSend = sideCommand.rest
			const modeCommand = sideCommand ? null : parseModeSwitchCommand(messageToSend)
			if (modeCommand) {
				messageToSend = modeCommand.rest
			}

			// What the user explicitly picked or ran in the composer; read before the draft is
			// cleared. Quote chips and other generated text never carry any.
			const { auth: sentAuth, provenance } = recoveryDraft
				? composerGrants(recoveryDraft.text, recoveryDraft)
				: composerGrants(text)

			const hasContent =
				messageToSend || submittedQuotes.length > 0 || submittedImages.length > 0 || submittedFiles.length > 0

			// Prepend the quotes (each followed by its note) if there are any
			if (submittedQuotes.length > 0) {
				messageToSend = formatMessageWithQuotes(messageToSend, submittedQuotes)
			}

			// Subagent threads are read-only: keep the draft. Outside a thread there's nothing to side
			// from, so the text is just a new chat.
			if (sideCommand && currentTaskItem?.isSubagent) return
			const sideFrom = sideCommand && currentTaskItem?.id ? latestMessageTs(messages) : undefined
			if (sideCommand && currentTaskItem?.id && !currentTaskItem.isSubagent && sideFrom !== undefined) {
				// An empty /side or /btw keeps the draft: there's nothing to ask yet.
				if (!hasContent) return
				setInputValue("")
				setQuotes([])
				setMessageTags([])
				setSelectedImages([])
				setSelectedFiles([])
				try {
					const request = {
						taskId: currentTaskItem.id,
						messageTs: sideFrom,
						text: messageToSend,
						provenance,
						images: submittedImages,
						files: submittedFiles,
					}
					await (sideCommand.kind === "btw" ? startSideQuestion(request) : startSideThread(request))
				} catch (error) {
					setInputValue(submittedText)
					setQuotes(submittedQuotes)
					setMessageTags(messageTags)
					setSelectedImages(submittedImages)
					setSelectedFiles(submittedFiles)
					if (sentAuth) chatState.restoreAuthorization(sentAuth)
					console.error("Failed to start side thread:", error)
					return
				}

				if (recoveryDraft) chatState.consumeDraftSnapshot(recoveryDraft)
				return
			}

			if (modeCommand) {
				if (mode === modeCommand.mode) {
					// Already in the target mode — a bare command is a no-op, and
					// text after it falls through to the normal send path.
					if (!hasContent) {
						setInputValue("")
						return
					}
				} else {
					// The switch can take a while (the session is rebuilt): only what was submitted is cleared after it.
					const switchDraft = chatState.getDraftSnapshot()
					let consumed = false
					try {
						const response = await StateServiceClient.togglePlanActModeProto(
							TogglePlanActModeRequest.create({
								mode: modeCommand.mode === "act" ? PlanActMode.ACT : PlanActMode.PLAN,
								chatContent: {
									message: hasContent ? messageToSend : undefined,
									provenance,
									images: submittedImages,
									files: submittedFiles,
								},
							}),
						)
						consumed = response.value === true
						// Let the Ask/Act toggle flash so the command-driven switch is visible.
						document.dispatchEvent(new CustomEvent(MODE_SWITCHED_BY_COMMAND_EVENT))
					} catch (error) {
						console.error("Failed to switch mode:", error)
						return
					}
					if (consumed) {
						if (hasContent && currentTaskItem?.id) void dismissSideQuestion(currentTaskItem.id)
						// The host echoed the message itself as part of the switch, so
						// clear the composer like a completed send.
						chatState.settleModeSwitchDraft(switchDraft)
						if ("disableAutoScrollRef" in chatState) {
							;(chatState as any).disableAutoScrollRef.current = false
						}
						return
					}
					if (!hasContent) {
						setInputValue((current) => (current === switchDraft.text ? "" : current))
						return
					}
				}
			}

			// Intercept the built-in compaction commands when an active task exists.
			// With no active task there is nothing to compact, so fall through to
			// normal new-task handling.
			if (messages.length > 0 && isCompactionCommand(messageToSend)) {
				// While Retry / Start New Task are offered the command is neither
				// compacted nor sent to the model as text; the draft stays put.
				if (errorRecoveryAvailable) {
					return
				}
				// Clear the input before awaiting the RPC — condense resolves only
				// after compaction finishes, and the typed command lingering in the
				// field the whole time reads as if the send didn't register.
				setInputValue("")
				setQuotes([])
				setMessageTags([])
				await compactTask().catch((err) => console.error("Failed to compact task:", err))
				if ("disableAutoScrollRef" in chatState) {
					;(chatState as any).disableAutoScrollRef.current = false
				}
				return
			}

			if (hasContent) {
				if (currentTaskItem?.id) void dismissSideQuestion(currentTaskItem.id)
				console.log("[ChatView] handleSendMessage - Sending message:", messageToSend)
				let messageSent = false
				const trackPromptSubmitted = (hasActiveTask: boolean) => {
					UiServiceClient.trackIntent(
						IntentEvent.create({
							action: "prompt_submitted",
							source: "chat_submit",
							hasText: messageToSend.length > 0,
							hasImages: submittedImages.length > 0,
							hasFiles: submittedFiles.length > 0,
							hasActiveTask,
							textLength: messageToSend.length,
						}),
					).catch((error) => console.error("Failed to track prompt submit:", error))
				}
				const clearSentMessageState = () => {
					setInputValue("")
					setQuotes([])
					setMessageTags([])
					setSendingDisabled(true)
					setSelectedImages([])
					setSelectedFiles([])
					setEnableButtons(false)
				}
				const restorePendingMessageState = () => {
					setInputValue(text)
					setQuotes(quotes)
					setMessageTags(messageTags)
					setSendingDisabled(sendingDisabled)
					setSelectedImages(images)
					setSelectedFiles(files)
					setEnableButtons(enableButtons)
					if (sentAuth) chatState.restoreAuthorization(sentAuth)
					restoredDraftRef.current = text
				}
				const beginPendingResponse = (pendingMessage?: ClineMessage) => {
					const id = ++pendingResponseIdRef.current
					// A follow-up submitted during an active stream is queued/steering feedback.
					// The authoritative streaming UI is already current, so forcing a loader could
					// duplicate it alongside content that is still visibly streaming.
					if (turnState?.phase !== "streaming") {
						setPendingResponse({
							id,
							turnStateSeq: turnState?.seq,
							messageCount: transcriptLength,
						})
					}
					const optimisticMessage = pendingMessage
						? {
								afterTs: Math.max(0, ...messages.map((message) => message.ts)),
								// Colored like the real row will be, so the bubble doesn't change color when it lands.
								message: { ...pendingMessage, sentMode: mode === "plan" ? ("plan" as const) : ("act" as const) },
							}
						: undefined
					if (optimisticMessage) {
						setPendingUserMessage(optimisticMessage)
					}
					return { id, optimisticMessage }
				}
				const rollbackPendingResponse = (
					id: number,
					optimisticMessage: ReturnType<typeof beginPendingResponse>["optimisticMessage"],
				) => {
					setPendingResponse((current) => (current?.id === id ? undefined : current))
					if (optimisticMessage) {
						setPendingUserMessage((current) => (current === optimisticMessage ? undefined : current))
					}
				}
				const sendAskResponseWithPendingState = async (
					request: ReturnType<typeof AskResponseRequest.create>,
					options: { showPendingMessage?: boolean } = {},
				) => {
					trackPromptSubmitted(true)
					clearSentMessageState()
					const { id, optimisticMessage } = beginPendingResponse(
						options.showPendingMessage
							? {
									ts: Date.now(),
									type: "say",
									say: "user_feedback",
									text: request.text ?? "",
									images: request.images,
									files: request.files,
									partial: false,
								}
							: undefined,
					)
					try {
						await TaskServiceClient.askResponse(request)
					} catch (error) {
						rollbackPendingResponse(id, optimisticMessage)
						restorePendingMessageState()
						throw error
					}
				}
				const sendErrorRecoveryResponse = async () => {
					if (!recoveryDraft || !claimErrorRecovery()) {
						return false
					}
					const request = createAskResponse({
						responseType: "messageResponse",
						text: messageToSend,
						provenance,
						images: submittedImages,
						files: submittedFiles,
					})
					trackPromptSubmitted(true)
					const { id, optimisticMessage } = beginPendingResponse({
						ts: Date.now(),
						type: "say",
						say: "user_feedback",
						text: request.text ?? "",
						images: request.images,
						files: request.files,
						partial: false,
					})
					try {
						await TaskServiceClient.askResponse(request)
						chatState.consumeDraftSnapshot(recoveryDraft)
						return true
					} catch (error) {
						rollbackPendingResponse(id, optimisticMessage)
						releaseErrorRecoveryClaim()
						throw error
					}
				}

				if (recoveryDraft) {
					if (await sendErrorRecoveryResponse()) {
						if ("disableAutoScrollRef" in chatState) {
							;(chatState as any).disableAutoScrollRef.current = false
						}
					}
					return
				}

				if (messages.length === 0 && !restoredSessionId) {
					const taskGroupId = getComposerSendTaskGroup(scope)
					const request = NewTaskRequest.create({
						text: messageToSend,
						provenance,
						images,
						files,
						taskGroupId,
						runInWorktree: getDraftRunInWorktree() || undefined,
						worktreeScope: getDraftWorktreeScope(taskGroupId),
					})
					clearSentMessageState()
					trackPromptSubmitted(false)
					const { id, optimisticMessage } = beginPendingResponse({
						ts: Date.now(),
						type: "say",
						say: "task",
						text: messageToSend,
						images,
						files,
						partial: false,
					})
					try {
						document.dispatchEvent(new Event("cline:open-thread"))
						await TaskServiceClient.newTask(request)
					} catch (error) {
						rollbackPendingResponse(id, optimisticMessage)
						restorePendingMessageState()
						// Most start failures with a worktree are the worktree's: the composer says so and offers the fix.
						if (
							request.runInWorktree ||
							(request.worktreeScope && request.worktreeScope !== "workspace") ||
							(taskGroupId && /worktree|isolate/i.test(String(error)))
						)
							reportWorktreeStartFailure(error)
						throw error
					}
					// The where pill's picks applied to this thread; the next new thread starts unfiled, in the workspace.
					setComposerTaskGroup(undefined, scope)
					clearDraftRunInWorktree()
					clearWorktreeStartFailure()
					messageSent = true
				} else if (turnState?.phase === "awaiting_approval") {
					await sendAskResponseWithPendingState(
						createAskResponse({
							responseType: "noButtonClicked",
							text: messageToSend,
							provenance,
							images,
							files,
						}),
					)
					messageSent = true
				} else if (clineAsk) {
					// For resume_task and resume_completed_task, use yesButtonClicked to match Resume button behavior
					// This ensures Enter key and Resume button work identically
					if (clineAsk === "resume_task" || clineAsk === "resume_completed_task") {
						// Resuming a task opened from history rebuilds the SDK session before the
						// extension echoes say:user_feedback, so without an optimistic bubble the
						// user's message would not appear until the (slow) resume finishes — the
						// chat would show only the Thinking loader in the meantime.
						await sendAskResponseWithPendingState(
							createAskResponse({
								responseType: "yesButtonClicked",
								text: messageToSend,
								provenance,
								images,
								files,
							}),
							{ showPendingMessage: turnState?.phase !== "streaming" },
						)
						messageSent = true
					} else {
						// All other ask types use messageResponse
						switch (clineAsk) {
							case "followup":
							case "plan_mode_respond":
							case "tool":
							case "browser_action_launch":
							case "command":
							case "command_output":
							case "use_mcp_server":
							case "use_subagents":
							case "completion_result":
							case "mistake_limit_reached":
							case "api_req_failed":
							case "new_task":
							case "condense":
							case "report_bug": {
								// Most askResponse sends need a temporary webview-only user bubble because the
								// extension will not echo the user's message until later. Active follow-up
								// questions are the exception: they are backed by the SDK's pending ask_question
								// resolver. When the user types a freeform answer instead of clicking one of the
								// option buttons, that resolver consumes the response before normal follow-up
								// routing and immediately appends the real say:user_feedback row. If we also add
								// an optimistic pending row here, the chat shows the same answer twice.
								const showPendingMessage = clineAsk !== "followup" && turnState?.phase !== "streaming"

								await sendAskResponseWithPendingState(
									createAskResponse({
										responseType: "messageResponse",
										text: messageToSend,
										provenance,
										images,
										files,
									}),
									{ showPendingMessage },
								)
								messageSent = true
								break
							}
						}
					}
				} else {
					// No clineAsk set, but there is an existing conversation. Route this to the
					// active session as a follow-up when either:
					//
					//   1. The authoritative turnState says the conversation is continuable —
					//      phases "completed" / "awaiting_followup" (the agent finished or is
					//      waiting for the user) or "streaming" (interrupt with feedback). The SDK
					//      does not emit a trailing ask:"completion_result", so clineAsk is
					//      undefined even when the user can keep talking; turnState is the source
					//      of truth.
					//   2. Legacy fallback (no turnState): the task looks actively running from the
					//      message tail.
					const lastMessage = messages[messages.length - 1]
					const isTaskRunning =
						lastMessage?.partial === true || (lastMessage?.type === "say" && lastMessage.say === "api_req_started")
					const turnAllowsFollowup =
						(!!restoredSessionId && turnState?.phase === "idle") ||
						turnState?.phase === "completed" ||
						turnState?.phase === "awaiting_followup" ||
						turnState?.phase === "streaming"

					if (turnAllowsFollowup || isTaskRunning) {
						// Continue the conversation / interrupt with feedback.
						await sendAskResponseWithPendingState(
							createAskResponse({
								responseType: "messageResponse",
								text: messageToSend,
								provenance,
								images,
								files,
							}),
							{
								showPendingMessage:
									turnState?.phase === "completed" ||
									turnState?.phase === "awaiting_followup" ||
									(!!restoredSessionId && turnState?.phase === "idle"),
							},
						)
						messageSent = true
					}
				}

				// Every path above cleared before its RPC. Not again here: the turn can already be over by the
				// time the RPC returns, so locking Send now would never be undone, and it would wipe new typing.
				if (messageSent) {
					// Reset auto-scroll
					if ("disableAutoScrollRef" in chatState) {
						;(chatState as any).disableAutoScrollRef.current = false
					}
				}
			}
		},
		[
			currentTaskItem,
			restoredSessionId,
			createAskResponse,
			composerGrants,
			messages,
			clineAsk,
			turnState,
			mode,
			quotes,
			messageTags,
			recoverySeq,
			errorRecoveryAvailable,
			compactTask,
			actionBlocked,
			scope,
			claimErrorRecovery,
			releaseErrorRecoveryClaim,
			setInputValue,
			setQuotes,
			setMessageTags,
			sendingDisabled,
			setSendingDisabled,
			setSelectedImages,
			setSelectedFiles,
			enableButtons,
			setEnableButtons,
			setPendingUserMessage,
			setPendingResponse,
			chatState,
			transcriptLength,
		],
	)

	const clearTask = useCallback(
		async (source: "chat_new_task" | "navbar") => {
			UiServiceClient.trackIntent(
				IntentEvent.create({
					action: "new_task_clicked",
					source,
					hasActiveTask: messages.length > 0,
				}),
			).catch((error) => console.error("Failed to track new task click:", error))
			// Drop any unconfirmed optimistic message: if it lingered past an explicit
			// New Task, withPendingUserMessage would re-inject the old task (and its
			// attachments) into the freshly cleared transcript, leaving the chat stuck
			// on the previous task (#12924).
			setPendingUserMessage(undefined)
			setPendingResponse(undefined)
			await TaskServiceClient.clearTask(EmptyRequest.create({}))
		},
		[messages.length, setPendingUserMessage, setPendingResponse],
	)

	// Start a new task
	const startNewTask = useCallback(
		async (source: "chat_new_task" | "navbar" = "chat_new_task", showHome = true) => {
			// Home is navigation and always wins, even while recovery or a start is pending.
			claimErrorRecovery()
			if (showHome) navigateHome?.()
			// Quotes refer to rows in the task being closed. Keep independent draft
			// text and attachments, but do not carry stale task context forward.
			setQuotes([])
			setMessageTags([])
			try {
				await clearTask(source)
			} catch (error) {
				releaseErrorRecoveryClaim()
				throw error
			}
			return true
		},
		[claimErrorRecovery, clearTask, releaseErrorRecoveryClaim, setQuotes, setMessageTags, navigateHome],
	)

	// Execute button action based on type
	const executeButtonAction = useCallback(
		async (invocation: ButtonActionInvocation) => {
			if (actionBlocked()) return false
			switch (invocation.type) {
				case "retry": {
					if (!claimErrorRecovery()) {
						return false
					}
					// For API retry (api_req_failed), always send simple approval without content
					try {
						await TaskServiceClient.askResponse(
							createAskResponse({
								responseType: "yesButtonClicked",
							}),
						)
					} catch (error) {
						releaseErrorRecoveryClaim()
						throw error
					}
					if (
						restoredDraftRef.current !== undefined &&
						chatState.getDraftSnapshot().text === restoredDraftRef.current
					) {
						setInputValue("")
						setQuotes([])
						setMessageTags([])
						setSelectedImages([])
						setSelectedFiles([])
					}
					restoredDraftRef.current = undefined
					break
				}
				case "approve":
				case "reject":
				case "proceed": {
					const { draft } = invocation
					const trimmedText = draft.text.trim()
					const hasContent =
						trimmedText.length > 0 || draft.quotes.length > 0 || draft.images.length > 0 || draft.files.length > 0
					const text = hasContent ? formatMessageWithQuotes(trimmedText, draft.quotes) : undefined
					const responseType = invocation.type === "reject" ? "noButtonClicked" : "yesButtonClicked"
					await TaskServiceClient.askResponse(
						createAskResponse(
							hasContent
								? {
										responseType,
										text,
										provenance: composerGrants(draft.text, draft).provenance,
										images: draft.images,
										files: draft.files,
									}
								: { responseType },
						),
					)
					chatState.consumeDraftSnapshot(draft)
					break
				}

				case "proceed_while_running":
					// Detach the running foreground terminal command: the agent
					// receives the partial output plus a log file path for the
					// rest, and the command keeps running in the terminal.
					await TaskServiceClient.proceedWhileRunningCommand(EmptyRequest.create({})).catch((err) =>
						console.error("Failed to proceed while running:", err),
					)
					break

				case "new_task":
					if (clineAsk === "new_task") {
						// Reset context from the old task before the first await. A quote
						// selected while New Task is in flight belongs to the new draft.
						setQuotes([])
						setMessageTags([])
						await TaskServiceClient.newTask(
							NewTaskRequest.create({
								text: lastMessage?.text,
								images: [],
								files: [],
							}),
						)
					} else {
						if (!(await startNewTask())) {
							return false
						}
					}
					break

				case "cancel": {
					if (cancelInFlightRef.current) {
						return false
					}
					cancelInFlightRef.current = true
					setSendingDisabled(true)
					setEnableButtons(false)
					try {
						if (backgroundCommandRunning) {
							await TaskServiceClient.cancelBackgroundCommand(EmptyRequest.create({})).catch((err) =>
								console.error("Failed to cancel background command:", err),
							)
						}
						const stopping = currentTaskItemIdRef.current
						noteThreadStopped(stopping)
						// Names its thread: the host stops that one only, never one focused since.
						await TaskServiceClient.cancelTask(CancelTaskRequest.create({ taskId: stopping }))
					} finally {
						cancelInFlightRef.current = false
						// Clear any pending state that might interfere with resume
						setSendingDisabled(false)
						setEnableButtons(true)
					}
					break
				}

				case "utility":
					switch (clineAsk) {
						case "condense":
							await SlashServiceClient.condense(StringRequest.create({ value: lastMessage?.text })).catch((err) =>
								console.error(err),
							)
							break
						case "report_bug":
							await SlashServiceClient.reportBug(StringRequest.create({ value: lastMessage?.text })).catch((err) =>
								console.error(err),
							)
							break
					}
					break
			}

			if ("disableAutoScrollRef" in chatState) {
				;(chatState as any).disableAutoScrollRef.current = false
			}
			return true
		},
		[
			createAskResponse,
			composerGrants,
			clineAsk,
			lastMessage,
			startNewTask,
			chatState,
			backgroundCommandRunning,
			claimErrorRecovery,
			releaseErrorRecoveryClaim,
			setQuotes,
			setMessageTags,
			setSendingDisabled,
			setEnableButtons,
			actionBlocked,
		],
	)
	const retryFailedRequest = useCallback(() => executeButtonAction({ type: "retry" }), [executeButtonAction])

	// Sends the draft through `send`, clearing the composer first and restoring it if the send fails.
	const sendDraftVia = useCallback(
		async (
			text: string,
			images: string[],
			files: string[],
			send: (message: string, provenance: ComposerProvenance | undefined) => Promise<unknown>,
		) => {
			const message = quotes.length > 0 ? formatMessageWithQuotes(text, quotes) : text.trim()
			if (!message && images.length === 0 && files.length === 0) {
				return false
			}
			// Read the grants before the draft is cleared below.
			const { auth, provenance } = composerGrants(text)
			const sentQuotes = quotes
			const sentMessageTags = messageTags
			setInputValue("")
			setQuotes([])
			setMessageTags([])
			setSelectedImages([])
			setSelectedFiles([])
			try {
				await send(message, provenance)
			} catch (error) {
				setInputValue(text)
				if (auth) chatState.restoreAuthorization(auth)
				setQuotes(sentQuotes)
				setMessageTags(sentMessageTags)
				setSelectedImages(images)
				setSelectedFiles(files)
				throw error
			}
			if ("disableAutoScrollRef" in chatState) {
				;(chatState as any).disableAutoScrollRef.current = false
			}
			return true
		},
		[
			quotes,
			messageTags,
			composerGrants,
			setInputValue,
			setQuotes,
			setMessageTags,
			setSelectedImages,
			setSelectedFiles,
			chatState,
		],
	)

	// Background start (home composer Ctrl/Cmd+Enter): the draft becomes a NEW chat
	// that runs without taking focus — the user stays on home and it shows up in
	// the inbox Active list via the normal state post.
	const handleSendInBackground = useCallback(
		async (text: string, images: string[], files: string[]) => {
			// /side and /btw are composer commands on every send key, never text for a model.
			if (parseSideCommand(text.trim())) return handleSendMessage(text, images, files)
			if (actionBlocked()) return
			await sendDraftVia(text, images, files, (message, provenance) =>
				TaskServiceClient.newTask(
					NewTaskRequest.create({
						text: message,
						provenance,
						images,
						files,
						runInBackground: true,
						taskGroupId: getComposerSendTaskGroup(scope),
						runInWorktree: getDraftRunInWorktree() || undefined,
						worktreeScope: getDraftWorktreeScope(getComposerSendTaskGroup(scope)),
					}),
				).then(() => {
					setComposerTaskGroup(undefined, scope)
					clearDraftRunInWorktree()
					clearWorktreeStartFailure()
				}),
			).catch((error) => console.error("Failed to start background task:", error))
		},
		[sendDraftVia, handleSendMessage, actionBlocked, scope],
	)

	// An option picked in an automation thread: the option and the composer's draft (text, images, files)
	// go to the run together but apart, so the run sees what was picked and what was said with it. The draft
	// is cleared while it's sent and comes back if the run turns it away.
	const handlePickOption = useCallback(
		async (option: string, decisionId?: string) => {
			if (actionBlocked()) return
			const draft = chatState.getDraftSnapshot()
			const typed = draft.quotes.length ? formatMessageWithQuotes(draft.text.trim(), draft.quotes) : draft.text.trim()
			setInputValue("")
			setQuotes([])
			setMessageTags([])
			setSelectedImages([])
			setSelectedFiles([])
			try {
				await TaskServiceClient.askResponse(
					AskResponseRequest.create({
						taskId: currentTaskItem?.id,
						decisionId,
						responseType: "messageResponse",
						selectedOption: option,
						text: typed,
						images: draft.images,
						files: draft.files,
						provenance: typed ? composerGrants(draft.text, draft).provenance : undefined,
					}),
				)
				reportAutomationSendError(currentTaskItem?.id, "")
			} catch (error) {
				setInputValue(draft.text)
				setQuotes(draft.quotes)
				setMessageTags(draft.messageTags)
				setSelectedImages(draft.images)
				setSelectedFiles(draft.files)
				// The pick didn't go through: the composer says why, so the button doesn't look ignored.
				reportAutomationSendError(currentTaskItem?.id, error instanceof Error ? error.message : String(error))
				throw error
			}
		},
		[
			chatState,
			currentTaskItem?.id,
			composerGrants,
			setInputValue,
			setQuotes,
			setMessageTags,
			setSelectedImages,
			setSelectedFiles,
			actionBlocked,
		],
	)

	// Interject: stop the focused task's current turn and send the draft as the next turn. The request names
	// the thread it came from, so the host refuses it (and the draft comes back) if focus moved meanwhile.
	const handleInterject = useCallback(
		async (text: string, images: string[], files: string[]) => {
			// An automation thread has no turn to interrupt: the draft goes to its run like Send. /btw and /side
			// never interrupt either: asking beside a busy thread is what they're for.
			if (currentTaskItem?.automation || parseSideCommand(text.trim())) return handleSendMessage(text, images, files)
			if (actionBlocked()) return
			const taskId = currentTaskItem?.id
			await sendDraftVia(text, images, files, (message, provenance) =>
				TaskServiceClient.interjectPrompt(
					InterjectPromptRequest.create({ text: message, provenance, images, files, taskId }),
				),
			).catch((error) => console.error("Failed to interject:", error))
		},
		[sendDraftVia, currentTaskItem?.id, currentTaskItem?.automation, handleSendMessage, actionBlocked],
	)

	// Side thread (Alt+Enter): fork the focused task at `messageTs` (default: the latest message)
	// and send the draft there, beside Main when there's room, else in its own view (in Ask).
	// With no task yet, it is just a normal send.
	const handleAside = useCallback(
		async (text: string, images: string[], files: string[], messageTs = latestMessageTs(messages)) => {
			// A typed /btw or /side picks the kind itself.
			if (parseSideCommand(text.trim())) return handleSendMessage(text, images, files)
			if (actionBlocked()) return
			const taskId = currentTaskItem?.id
			if (!taskId || messageTs === undefined) {
				await handleSendMessage(text, images, files)
				return
			}
			const hasDraft = !!text.trim() || quotes.length > 0 || images.length > 0 || files.length > 0
			const open = (message: string, provenance?: ComposerProvenance) =>
				startSideThread({ taskId, messageTs, text: message, provenance, images, files })
			if (!hasDraft) {
				await open("").catch((error) => console.error("Failed to start side thread:", error))
				return
			}
			await sendDraftVia(text, images, files, open).catch((error) => console.error("Failed to start side thread:", error))
		},
		[messages, currentTaskItem?.id, quotes.length, handleSendMessage, sendDraftVia, actionBlocked],
	)

	// Handle task close button click
	const handleTaskCloseButtonClick = useCallback(() => {
		startNewTask()
	}, [startNewTask])

	return {
		errorRecoveryAvailable,
		recoveryActionInFlight,
		compactTask,
		handleSendMessage,
		handleSendInBackground,
		handleInterject,
		handlePickOption,
		handleAside,
		executeButtonAction,
		handleTaskCloseButtonClick,
		retryFailedRequest,
		startNewTask,
	}
}
