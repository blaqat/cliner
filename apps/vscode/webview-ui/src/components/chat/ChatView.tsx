import { isActiveRun } from "@shared/automations"
import { combineApiRequests } from "@shared/combineApiRequests"
import { combineCommandSequences } from "@shared/combineCommandSequences"
import { combineHookSequences } from "@shared/combineHookSequences"
import { getApiMetrics, getCostBreakdown, getLastApiReqTotalTokens } from "@shared/getApiMetrics"
import { BooleanRequest, StringRequest } from "@shared/proto/cline/common"
import { isUsageRow } from "@shared/transcript-window"
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useMount } from "react-use"
import { AutomationBuilder } from "@/components/automations/AutomationBuilder"
import { AutomationThreadHeader } from "@/components/automations/AutomationThreadHeader"
import { collapseAutomationEndings, runForAutomationThread } from "@/components/automations/automationRunView"
import {
	peekAutomationJump,
	requestAutomationJump,
	subscribeAutomationJumps,
	takeAutomationJump,
} from "@/components/automations/automationThreadActions"
import { closeAutomationBuilder, useAutomationBuilderTarget } from "@/components/automations/builderNavigation"
import { useMarkAutomationThreadSeen } from "@/components/automations/useRunSeen"
import { openTask } from "@/components/inbox/sessionActions"
import { useNavigationHistory } from "@/components/navigation/NavigationHistoryContext"
import { NewChatHero, NewChatListToggle } from "@/components/oneView/NewChatHero"
import { OneViewLayout } from "@/components/oneView/OneViewLayout"
import { SearchView } from "@/components/search/SearchView"
import { OwnViewWrapUpCard, SideQuestionCard, SideThreadBanner } from "@/components/sideThreads/SideThreadCards"
import { useSideQuestionDismissal } from "@/components/sideThreads/useSideQuestionDismissal"
import { useWatchedSideThreads } from "@/components/sideThreads/useSideThread"
import { useClearComposerTaskOnLeavingTask } from "@/components/taskGroup/composerTaskGroup"
import { NotebookView } from "@/components/taskGroup/NotebookView"
import { TaskGroupView } from "@/components/taskGroup/TaskGroupView"
import { useTaskGroupPageNavigation } from "@/components/taskGroup/useTaskGroup"
import { type ThreadPanelData, ThreadPanelFrame, ThreadPanelHost } from "@/components/threadPanel/ThreadPanelHost"
import WalkthroughView from "@/components/walkthrough/WalkthroughView"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useShowNavbar } from "@/context/PlatformContext"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { useNormalizedApiConfiguration } from "@/hooks/useNormalizedApiConfiguration"
import { cn } from "@/lib/utils"
import { FileServiceClient, TaskServiceClient, UiServiceClient } from "@/services/grpc-client"
import { Navbar } from "../menu/Navbar"
// Import utilities and hooks from the new structure
import {
	ActionButtons,
	CHAT_CONSTANTS,
	ChatLayout,
	convertHtmlToMarkdown,
	filterVisibleMessages,
	groupLowStakesTools,
	groupMessages,
	InputSection,
	MessagesArea,
	QueuedPrompts,
	TaskSection,
	ThreadStrip,
	useChatState,
	useLeaveDeletedThread,
	useMessageHandlers,
	useScrollBehavior,
	WelcomeSection,
	withTaskMessage,
} from "./chat-view"
import { SubagentThreadFooter, SubagentThreadHeader } from "./chat-view/components/layout/SubagentThreadHeader"
import { useTranscriptJump } from "./chat-view/hooks/useTranscriptJump"
import { composerPlaceholder } from "./chat-view/utils/composerPlaceholder"
import {
	hasPendingMessageConfirmation,
	isPendingResponseUnconfirmed,
	withPendingUserMessage,
} from "./chat-view/utils/pendingResponse"
import { subagentReportText } from "./chat-view/utils/subagentReport"
import type { LineageRow } from "./chat-view/utils/threadUtils"
import { LOAD_EARLIER_ROW } from "./chat-view/utils/transcriptWindow"
import { clearSubagentExpandTarget, emitSubagentExpand } from "./subagentExpand"

interface ChatViewProps {
	isHidden: boolean
	showAnnouncement: boolean
	hideAnnouncement: () => void
	showHistoryView: () => void
}

// Use constants from the imported module
const MAX_IMAGES_AND_FILES_PER_MESSAGE = CHAT_CONSTANTS.MAX_IMAGES_AND_FILES_PER_MESSAGE
const QUICK_WINS_HISTORY_THRESHOLD = 3

const ChatView = ({ isHidden, showAnnouncement, hideAnnouncement, showHistoryView }: ChatViewProps) => {
	const showNavbar = useShowNavbar()
	const {
		version,
		clineMessages: messages,
		transcriptWindow,
		taskHistory,
		telemetrySetting,
		mode,
		userInfo,
		hooksEnabled,
		checkpointRestoreInput,
		queuedPrompts,
		turnState,
		cloudSessionsEnabled,
		cloudTaskTarget,
		currentCloudTask,
		subagentView,
		currentTaskItem,
		taskGroupView,
		oneViewEnabled,
		showWalkthrough,
		walkthroughAuthoredId,
		hideWalkthrough,
		hideTaskGroupView,
		navigateToChat,
	} = useExtensionState()
	useSideQuestionDismissal(currentTaskItem?.id, messages)
	const isProdHostedApp = userInfo?.apiBaseUrl === "https://app.cline.bot"
	const shouldShowQuickWins = isProdHostedApp && (!taskHistory || taskHistory.length < QUICK_WINS_HISTORY_THRESHOLD)

	// Use custom hooks for state management
	const chatState = useChatState(messages)
	const {
		setInputValue,
		selectedImages,
		setSelectedImages,
		selectedFiles,
		setSelectedFiles,
		sendingDisabled,
		enableButtons,
		expandedRows,
		setExpandedRows,
		pendingUserMessage,
		setPendingUserMessage,
		pendingResponse,
		setPendingResponse,
		textAreaRef,
	} = chatState

	const [childQuotes, setChildQuotes] = useState<Record<string, string[]>>({})
	const selectedChildQuotes = childQuotes[currentTaskItem?.id ?? ""] ?? []
	const pendingParentQuote = useRef<{ parentTaskId: string; text: string } | undefined>(undefined)
	useEffect(() => {
		const pending = pendingParentQuote.current
		if (pending && currentTaskItem?.id === pending.parentTaskId) {
			pendingParentQuote.current = undefined
			chatState.setQuotes((quotes) => [...quotes, { text: pending.text, note: "" }])
		}
	}, [currentTaskItem?.id, chatState.setQuotes])
	const report = subagentView && subagentReportText(messages)
	const quoteIntoParent = async () => {
		if (!subagentView) return
		const selected = selectedChildQuotes.join("\n\n")
		const text =
			selected ||
			(transcriptWindow?.earlierHasSubagentReport && currentTaskItem
				? (await TaskServiceClient.getSubagentReport(StringRequest.create({ value: currentTaskItem.id }))).value
				: report)
		if (!text) return
		pendingParentQuote.current = { parentTaskId: subagentView.parentTaskId, text }
		void openTask(subagentView.parentTaskId)
	}

	const displayMessages = useMemo(() => withPendingUserMessage(messages, pendingUserMessage), [messages, pendingUserMessage])

	useEffect(() => {
		if (pendingUserMessage && hasPendingMessageConfirmation(messages, pendingUserMessage)) {
			setPendingUserMessage((current) => (current === pendingUserMessage ? undefined : current))
		}
	}, [messages, pendingUserMessage, setPendingUserMessage])

	const earlierCount = (transcriptWindow?.start ?? 1) - 1
	const transcriptLength = messages.length + earlierCount
	useEffect(() => {
		if (!pendingResponse || isPendingResponseUnconfirmed(pendingResponse, turnState, transcriptLength)) {
			return
		}
		setPendingResponse((current) => (current?.id === pendingResponse.id ? undefined : current))
	}, [transcriptLength, pendingResponse, setPendingResponse, turnState])

	//const task = messages.length > 0 ? (messages[0].say === "task" ? messages[0] : undefined) : undefined) : undefined
	const task = useMemo(() => displayMessages.at(0), [displayMessages]) // leaving this less safe version here since if the first message is not a task, then the extension is in a bad state and needs to be debugged (see Cline.abort)
	const modifiedMessages = useMemo(() => {
		const slicedMessages = displayMessages.slice(1)
		// Only combine hook sequences if hooks are enabled
		const withHooks = hooksEnabled ? combineHookSequences(slicedMessages) : slicedMessages
		return combineApiRequests(combineCommandSequences(withHooks))
	}, [displayMessages, hooksEnabled])
	// has to be after api_req_finished are all reduced into api_req_started messages
	const usageRows = useMemo(() => {
		if (!transcriptWindow?.earlierUsage.length) return modifiedMessages
		return combineApiRequests([...transcriptWindow.earlierUsage, ...messages.filter(isUsageRow)])
	}, [transcriptWindow?.earlierUsage, modifiedMessages, messages])
	const apiMetrics = useMemo(() => getApiMetrics(usageRows), [usageRows])
	const costBreakdown = useMemo(() => getCostBreakdown(usageRows), [usageRows])
	const lastApiReqTotalTokens = useMemo(() => getLastApiReqTotalTokens(usageRows) || undefined, [usageRows])
	const lastAppliedCheckpointRestoreSessionId = useRef<string | undefined>(checkpointRestoreInput?.sessionId)

	useEffect(() => {
		if (!checkpointRestoreInput || checkpointRestoreInput.sessionId === lastAppliedCheckpointRestoreSessionId.current) {
			return
		}
		lastAppliedCheckpointRestoreSessionId.current = checkpointRestoreInput.sessionId
		setInputValue(checkpointRestoreInput.text)
		setSelectedImages(checkpointRestoreInput.images ?? [])
		setSelectedFiles(checkpointRestoreInput.files ?? [])
		setTimeout(() => {
			textAreaRef.current?.focus()
		}, 0)
	}, [checkpointRestoreInput, setInputValue, setSelectedImages, setSelectedFiles, textAreaRef])

	useEffect(() => {
		const handleCopy = async (e: ClipboardEvent) => {
			const targetElement = e.target as HTMLElement | null
			// If the copy event originated from an input or textarea,
			// let the default browser behavior handle it.
			if (
				targetElement &&
				(targetElement.tagName === "INPUT" || targetElement.tagName === "TEXTAREA" || targetElement.isContentEditable)
			) {
				return
			}

			if (window.getSelection) {
				const selection = window.getSelection()
				if (selection && selection.rangeCount > 0) {
					const range = selection.getRangeAt(0)
					const commonAncestor = range.commonAncestorContainer
					let textToCopy: string | null = null

					// Check if the selection is inside an element where plain text copy is preferred
					let currentElement =
						commonAncestor.nodeType === Node.ELEMENT_NODE
							? (commonAncestor as HTMLElement)
							: commonAncestor.parentElement
					let preferPlainTextCopy = false
					while (currentElement) {
						if (currentElement.tagName === "PRE" && currentElement.querySelector("code")) {
							preferPlainTextCopy = true
							break
						}
						// Check computed white-space style
						const computedStyle = window.getComputedStyle(currentElement)
						if (
							computedStyle.whiteSpace === "pre" ||
							computedStyle.whiteSpace === "pre-wrap" ||
							computedStyle.whiteSpace === "pre-line"
						) {
							// If the element itself or an ancestor has pre-like white-space,
							// and the selection is likely contained within it, prefer plain text.
							// This helps with elements like the TaskHeader's text display.
							preferPlainTextCopy = true
							break
						}

						// Stop searching if we reach a known chat message boundary or body
						if (
							currentElement.classList.contains("chat-row-assistant-message-container") ||
							currentElement.classList.contains("chat-row-user-message-container") ||
							currentElement.tagName === "BODY"
						) {
							break
						}
						currentElement = currentElement.parentElement
					}

					if (preferPlainTextCopy) {
						// For code blocks or elements with pre-formatted white-space, get plain text.
						textToCopy = selection.toString()
					} else {
						// For other content, use the existing HTML-to-Markdown conversion
						const clonedSelection = range.cloneContents()
						const div = document.createElement("div")
						div.appendChild(clonedSelection)
						const selectedHtml = div.innerHTML
						textToCopy = await convertHtmlToMarkdown(selectedHtml)
					}

					if (textToCopy !== null) {
						try {
							FileServiceClient.copyToClipboard(StringRequest.create({ value: textToCopy })).catch((err) => {
								console.error("Error copying to clipboard:", err)
							})
							e.preventDefault()
						} catch (error) {
							console.error("Error copying to clipboard:", error)
						}
					}
				}
			}
		}
		document.addEventListener("copy", handleCopy)

		return () => {
			document.removeEventListener("copy", handleCopy)
		}
	}, [])
	// Button state is now managed by useButtonState hook

	// handleFocusChange is already provided by chatState

	// Use message handlers hook
	const messageHandlers = useMessageHandlers(messages, chatState, transcriptLength)

	const { selectedModelInfo } = useNormalizedApiConfiguration(mode, true)

	// Cloud sandboxes cannot read local files; only images (sent inline) can be attached.
	const imagesOnly =
		!!currentCloudTask || (messages.length === 0 && cloudSessionsEnabled && cloudTaskTarget?.target === "cloud")

	const selectFilesAndImages = useCallback(async () => {
		try {
			const response = await FileServiceClient.selectFiles(
				BooleanRequest.create({
					value: selectedModelInfo.supportsImages,
				}),
			)
			if (response && imagesOnly) {
				response.values2 = []
			}
			if (
				response &&
				response.values1 &&
				response.values2 &&
				(response.values1.length > 0 || response.values2.length > 0)
			) {
				const currentTotal = selectedImages.length + selectedFiles.length
				const availableSlots = MAX_IMAGES_AND_FILES_PER_MESSAGE - currentTotal

				if (availableSlots > 0) {
					// Prioritize images first
					const imagesToAdd = Math.min(response.values1.length, availableSlots)
					if (imagesToAdd > 0) {
						setSelectedImages((prevImages) => [...prevImages, ...response.values1.slice(0, imagesToAdd)])
					}

					// Use remaining slots for files
					const remainingSlots = availableSlots - imagesToAdd
					if (remainingSlots > 0) {
						setSelectedFiles((prevFiles) => [...prevFiles, ...response.values2.slice(0, remainingSlots)])
					}
				}
			}
		} catch (error) {
			console.error("Error selecting images & files:", error)
		}
	}, [selectedModelInfo.supportsImages, imagesOnly])

	const shouldDisableFilesAndImages = selectedImages.length + selectedFiles.length >= MAX_IMAGES_AND_FILES_PER_MESSAGE

	// Subscribe to show webview events from the backend
	useEffect(() => {
		const cleanup = UiServiceClient.subscribeToShowWebview(
			{},
			{
				onResponse: (event: any) => {
					// Only focus if not hidden and preserveEditorFocus is false
					if (!isHidden && !event.preserveEditorFocus) {
						textAreaRef.current?.focus()
					}
				},
				onError: (error: any) => {
					console.error("Error in showWebview subscription:", error)
				},
				onComplete: () => {
					console.log("showWebview subscription completed")
				},
			},
		)

		return cleanup
	}, [isHidden])

	// Set up addToInput subscription
	useEffect(() => {
		const cleanup = UiServiceClient.subscribeToAddToInput(
			{},
			{
				onResponse: (event: any) => {
					if (event.value) {
						setInputValue((prevValue) => {
							const newText = event.value
							const newTextWithNewline = newText + "\n"
							return prevValue ? `${prevValue}\n${newTextWithNewline}` : newTextWithNewline
						})
						// Add scroll to bottom after state update
						// Auto focus the input and start the cursor on a new line for easy typing
						setTimeout(() => {
							if (textAreaRef.current) {
								textAreaRef.current.scrollTop = textAreaRef.current.scrollHeight
								textAreaRef.current.focus()
							}
						}, 0)
					}
				},
				onError: (error: any) => {
					console.error("Error in addToInput subscription:", error)
				},
				onComplete: () => {
					console.log("addToInput subscription completed")
				},
			},
		)

		return cleanup
	}, [])

	useMount(() => {
		// NOTE: the vscode window needs to be focused for this to work
		textAreaRef.current?.focus()
	})

	useEffect(() => {
		const timer = setTimeout(() => {
			if (!isHidden && !sendingDisabled && !enableButtons) {
				textAreaRef.current?.focus()
			}
		}, 50)
		return () => {
			clearTimeout(timer)
		}
	}, [isHidden, sendingDisabled, enableButtons])

	// The first message renders as the conversation's first user bubble. It joins the list only
	// after combining, so it never reaches the metrics/combine helpers above.
	// An automation thread's earlier endings (a resumed run ended again) fold into one line.
	const automationRuns = useAutomationRuns()
	const automationRun = runForAutomationThread(automationRuns, currentTaskItem)
	const isAutomationThread = !!currentTaskItem?.automation
	const automationRunActive = !!automationRun && isActiveRun(automationRun)
	const visibleMessages = useMemo(() => {
		const visible = withTaskMessage(earlierCount ? undefined : task, filterVisibleMessages(modifiedMessages))
		return isAutomationThread ? collapseAutomationEndings(visible, automationRunActive) : visible
	}, [task, modifiedMessages, isAutomationThread, automationRunActive, earlierCount])

	const groupedMessages = useMemo(() => {
		const rows = groupLowStakesTools(groupMessages(visibleMessages))
		return earlierCount ? [LOAD_EARLIER_ROW, ...rows] : rows
	}, [earlierCount, visibleMessages])

	// Use scroll behavior hook
	const lastEarlierTurn = transcriptWindow?.earlierTurns.at(-1)
	const earlierUser = useMemo(
		() =>
			lastEarlierTurn
				? {
						type: "say" as const,
						say: "user_feedback" as const,
						ts: lastEarlierTurn.ts,
						text: lastEarlierTurn.prompt,
					}
				: undefined,
		[lastEarlierTurn],
	)
	const scrollBehavior = useScrollBehavior(
		displayMessages,
		visibleMessages,
		groupedMessages,
		expandedRows,
		setExpandedRows,
		earlierUser,
	)
	const { scrollToBottomSmooth, scrollToBottomAuto, disableAutoScrollRef } = scrollBehavior

	const jumpToTranscript = useTranscriptJump(displayMessages, scrollBehavior)
	const { openMessageTarget, clearOpenMessageTarget } = useExtensionState()
	useEffect(() => {
		if (!openMessageTarget || currentTaskItem?.id !== openMessageTarget.threadId || !task) return
		// The thread can still be loading: keep the link and retry on the next messages update.
		if (jumpToTranscript(openMessageTarget, true)) clearOpenMessageTarget()
	}, [openMessageTarget, currentTaskItem?.id, task, jumpToTranscript, clearOpenMessageTarget])

	// An automation thread: opening it marks its run seen (a failure there is no longer unseen), and the
	// list row's Output chip, Answer… and the header's Inputs & outputs land on the right row or the composer.
	useMarkAutomationThreadSeen(automationRun, !!currentTaskItem?.automation, !isHidden && !taskGroupView)
	const pendingJump = useSyncExternalStore(subscribeAutomationJumps, () => peekAutomationJump(currentTaskItem?.id))
	useEffect(() => {
		const threadId = currentTaskItem?.id
		if (!pendingJump || !threadId || !currentTaskItem?.automation || taskGroupView) return
		if (pendingJump === "composer") {
			takeAutomationJump(threadId)
			setTimeout(() => textAreaRef.current?.focus(), 0)
			return
		}
		if (displayMessages.length === 0) return // still loading
		const say = pendingJump === "inputs" ? "task" : "automation_output"
		let index = -1
		displayMessages.forEach((message, at) => {
			if (message.say === say && (index < 0 || say === "automation_output")) index = at
		})
		takeAutomationJump(threadId)
		const target = index >= 0 ? displayMessages[index].ts : transcriptWindow?.lastEarlierAutomationOutputTs
		if (target !== undefined) jumpToTranscript(target)
	}, [
		pendingJump,
		currentTaskItem,
		taskGroupView,
		displayMessages,
		jumpToTranscript,
		textAreaRef,
		transcriptWindow?.lastEarlierAutomationOutputTs,
	])
	// Inputs & outputs: the first press shows the inputs, the next the output card, and so on.
	const ioToggle = useRef<"inputs" | "output">("output")
	const showInputsAndOutputs = useCallback(() => {
		if (!currentTaskItem?.id) return
		ioToggle.current = ioToggle.current === "inputs" ? "output" : "inputs"
		const hasOutput =
			!!transcriptWindow?.earlierAutomationOutputs || displayMessages.some((message) => message.say === "automation_output")
		requestAutomationJump(currentTaskItem.id, hasOutput ? ioToggle.current : "inputs")
	}, [currentTaskItem?.id, displayMessages, transcriptWindow?.earlierAutomationOutputs])

	// A transcript-only subagent row in the header's subagent panel scrolls the
	// transcript to that subagent's status row and expands its details there.
	const openSubagentDetails = useCallback(
		(item: LineageRow) => {
			const [tsText, indexText] = item.id.split(":")
			const ts = Number(tsText)
			const itemIndex = Number(indexText)
			if (!Number.isFinite(ts) || !Number.isFinite(itemIndex)) {
				return
			}
			jumpToTranscript(ts)
			emitSubagentExpand(ts, itemIndex)
		},
		[jumpToTranscript],
	)

	// When a prompt gets queued, the queue banner mounts (or grows) in the footer, which
	// shrinks the messages area and visually covers the bottom of the conversation. No new
	// chat row is added, so the list-length-based auto-scroll never fires — re-pin to the
	// bottom here so the latest content stays visible.
	const queuedPromptCount = queuedPrompts?.length ?? 0
	const taskTs = task?.ts
	// A pending subagent-expand target belongs to the task it was requested in;
	// drop it on a task switch so it can't expand a row in another conversation.
	useEffect(() => {
		clearSubagentExpandTarget()
	}, [taskTs])
	const prevQueuedPromptCountRef = useRef(queuedPromptCount)
	const prevQueuedPromptTaskTsRef = useRef(taskTs)
	useEffect(() => {
		const previousCount = prevQueuedPromptCountRef.current
		const previousTaskTs = prevQueuedPromptTaskTsRef.current
		prevQueuedPromptCountRef.current = queuedPromptCount
		prevQueuedPromptTaskTsRef.current = taskTs
		// A task switch can grow the count without a send from this webview (the newly
		// displayed task may already have queued prompts) — don't hijack its scroll position.
		if (taskTs !== previousTaskTs || queuedPromptCount <= previousCount) {
			return
		}
		// Queueing is a deliberate send, so re-engage bottom pinning like handleSendMessage does.
		disableAutoScrollRef.current = false
		scrollToBottomSmooth()
		// Settle with an instant scroll once the footer's layout change has landed.
		setTimeout(() => {
			if (!disableAutoScrollRef.current) {
				scrollToBottomAuto()
			}
		}, 50)
	}, [queuedPromptCount, taskTs, scrollToBottomSmooth, scrollToBottomAuto, disableAutoScrollRef])

	// Home's search view, carrying over what was typed in the search bar. null = closed.
	const [searchQuery, setSearchQuery] = useState<string | null>(null)
	const openSearch = useCallback((query: string) => setSearchQuery(query), [])
	const closeSearch = useCallback(() => setSearchQuery(null), [])
	const showSearch = !task && searchQuery !== null
	// Back history needs ChatView's thread and search state; lend it the controls.
	const navigation = useNavigationHistory()
	const registerChatNavigation = navigation?.registerChat
	const reportSearch = navigation?.reportSearch
	useEffect(() => {
		document.addEventListener("cline:home", closeSearch)
		return () => document.removeEventListener("cline:home", closeSearch)
	}, [closeSearch])
	const closeThread = messageHandlers.handleTaskCloseButtonClick
	useEffect(
		() => registerChatNavigation?.({ closeThread: () => void closeThread(), openSearch, closeSearch }),
		[registerChatNavigation, closeThread, openSearch, closeSearch],
	)
	useEffect(() => reportSearch?.(showSearch), [reportSearch, showSearch])
	// Opening a thread from anywhere leaves search; coming home lands on home, not stale results.
	useEffect(() => {
		if (taskTs !== undefined) setSearchQuery(null)
	}, [taskTs])

	// The automation builder is a page of its own; opening a thread or a task leaves it.
	const builderTarget = useAutomationBuilderTarget()
	useEffect(() => {
		if (taskTs !== undefined || taskGroupView) closeAutomationBuilder()
	}, [taskTs, taskGroupView])

	// The task (group) page replaces chat/home in the sidebar.
	const openTaskGroup = useTaskGroupPageNavigation({
		taskTs,
		closeThread: () => {
			void messageHandlers.startNewTask("chat_new_task", false)
		},
		onPageOpen: closeSearch,
	})

	useClearComposerTaskOnLeavingTask(taskGroupView?.id ?? currentTaskItem?.taskGroupId)

	// One view: Esc in an empty new chat returns to the last thread.
	const lastThreadIdRef = useRef<string | undefined>(undefined)
	useEffect(() => {
		if (currentTaskItem?.id) lastThreadIdRef.current = currentTaskItem.id
	}, [currentTaskItem?.id])
	// Deleting the open thread lands on its task page, else home, with the composer ready for a new thread.
	const goHomeAfterDelete = useCallback(() => {
		closeSearch()
		navigateToChat()
		setTimeout(() => textAreaRef.current?.focus(), 0)
	}, [closeSearch, navigateToChat, textAreaRef])
	const openTaskGroupAfterDelete = useCallback(
		(taskGroupId: string) => {
			openTaskGroup(taskGroupId)
			setTimeout(() => textAreaRef.current?.focus(), 0)
		},
		[openTaskGroup, textAreaRef],
	)
	useLeaveDeletedThread({ openTaskGroup: openTaskGroupAfterDelete, goHome: goHomeAfterDelete })
	const openThreadFromList = useCallback(
		(threadId: string) => {
			// A row leaves the walkthrough for the thread, even the one it belongs to.
			if (showWalkthrough) hideWalkthrough()
			if (threadId === currentTaskItem?.id && !taskGroupView) return
			void openTask(threadId)
		},
		[currentTaskItem?.id, taskGroupView, showWalkthrough, hideWalkthrough],
	)
	const returnOnEscape = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented || task || taskGroupView) return
		if (event.target !== textAreaRef.current && event.target !== event.currentTarget) return
		const hasDraft =
			!!chatState.inputValue.trim() ||
			selectedImages.length > 0 ||
			selectedFiles.length > 0 ||
			chatState.quotes.length > 0 ||
			(chatState.messageTags?.length ?? 0) > 0
		const previous = lastThreadIdRef.current
		if (hasDraft || !previous || !taskHistory?.some((item) => item.id === previous)) return
		event.preventDefault()
		void openTask(previous)
	}

	const placeholderText = useMemo(
		() => composerPlaceholder({ inThread: !!task, onTaskPage: !!taskGroupView }),
		[task, taskGroupView],
	)

	const messagesArea = task && !taskGroupView && (
		<MessagesArea
			chatState={chatState}
			groupedMessages={groupedMessages}
			messageHandlers={messageHandlers}
			modifiedMessages={modifiedMessages}
			onJumpEarlier={jumpToTranscript}
			onSetQuote={
				subagentView && currentTaskItem
					? (text) =>
							setChildQuotes((quotes) => ({
								...quotes,
								[currentTaskItem.id]: [...(quotes[currentTaskItem.id] ?? []), text],
							}))
					: undefined
			}
			scrollBehavior={scrollBehavior}
			task={task}
		/>
	)

	useWatchedSideThreads(currentTaskItem?.id)
	const startSideThreadInComposer = useCallback(() => {
		setInputValue("/side ")
		setTimeout(() => textAreaRef.current?.focus(), 0)
	}, [setInputValue, textAreaRef])
	const panelTotalCost = apiMetrics?.totalCost
	const panelData = useMemo<ThreadPanelData | undefined>(
		() =>
			task && !taskGroupView && !subagentView && currentTaskItem
				? {
						item: currentTaskItem,
						messages,
						usage: { totalCost: panelTotalCost, lastApiReqTotalTokens },
						onNewSideThread: startSideThreadInComposer,
						onOpenSubagentPreview: openSubagentDetails,
					}
				: undefined,
		[
			task,
			taskGroupView,
			subagentView,
			currentTaskItem,
			messages,
			panelTotalCost,
			lastApiReqTotalTokens,
			startSideThreadInComposer,
			openSubagentDetails,
		],
	)
	const threadLines = task && !subagentView && !taskGroupView && (
		<>
			{currentTaskItem?.automation && (
				<AutomationThreadHeader item={currentTaskItem} onShowInputsAndOutputs={showInputsAndOutputs} />
			)}
			<SideThreadBanner />
			<ThreadStrip />
		</>
	)

	const composerControls = (
		<>
			{!subagentView && task && !taskGroupView && (
				<>
					<SideQuestionCard />
					<OwnViewWrapUpCard />
				</>
			)}
			{(!subagentView || subagentView.pendingDecision === "approval") && (
				<ActionButtons
					chatState={chatState}
					hideButtons={!!currentTaskItem?.automation}
					messageHandlers={messageHandlers}
					messages={messages}
					mode={mode}
					task={task}
				/>
			)}
			{!subagentView && <QueuedPrompts items={queuedPrompts} />}
			{(!subagentView || subagentView.pendingDecision === "question") && (
				<InputSection
					apiMetrics={apiMetrics}
					chatState={chatState}
					costBreakdown={costBreakdown}
					lastApiReqTotalTokens={lastApiReqTotalTokens}
					messageHandlers={messageHandlers}
					onOpenTaskGroup={openTaskGroup}
					placeholderText={placeholderText}
					scrollBehavior={scrollBehavior}
					selectFilesAndImages={selectFilesAndImages}
					shouldDisableFilesAndImages={shouldDisableFilesAndImages}
				/>
			)}
			{subagentView && (
				<SubagentThreadFooter
					hasReport={!!report || !!transcriptWindow?.earlierHasSubagentReport || selectedChildQuotes.length > 0}
					onQuote={() => void quoteIntoParent().catch((error) => console.error("Failed to quote the report:", error))}
				/>
			)}
		</>
	)

	if (oneViewEnabled) {
		// The list is home: no thread and no task page is the new-chat screen.
		const isNewChat = !task && !taskGroupView
		// A walkthrough is a page of its thread: it takes the main region and the list stays. The thread stays mounted under it.
		const walkthroughOpen = !!showWalkthrough && !!currentTaskItem
		return (
			<OneViewLayout
				currentTaskGroupId={taskGroupView?.id}
				currentThreadId={currentTaskItem?.id}
				hidden={isHidden && !walkthroughOpen}
				onOpenTaskGroup={openTaskGroup}
				onOpenThread={openThreadFromList}>
				{walkthroughOpen && (
					<WalkthroughView
						authoredId={walkthroughAuthoredId}
						key={`${currentTaskItem.id}:${walkthroughAuthoredId ?? ""}`}
						onDone={hideWalkthrough}
						taskId={currentTaskItem.id}
					/>
				)}
				<ThreadPanelHost data={panelData} hidden={walkthroughOpen}>
					{/* biome-ignore lint/a11y/noStaticElementInteractions: Esc in an empty new chat returns to the last thread */}
					<div
						className={cn(
							"relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
							walkthroughOpen && "hidden",
						)}
						onKeyDown={returnOnEscape}>
						{showNavbar && <Navbar startNewTask={messageHandlers.startNewTask} />}
						{/* Fixed slots (top, composer, spacer) so the composer never remounts between a new chat and a thread. */}
						<div
							className={cn(
								"flex min-h-0 flex-1 flex-col",
								isNewChat && !builderTarget ? "justify-end" : "overflow-hidden",
							)}
							data-testid={isNewChat ? "one-view-new-chat" : "one-view-content"}>
							{builderTarget ? (
								<AutomationBuilder
									key={builderTarget.path ?? (builderTarget.describe ? "describe" : "new")}
									target={builderTarget}
								/>
							) : isNewChat ? (
								<>
									<NewChatListToggle />
									<NewChatHero />
								</>
							) : (
								<>
									{taskGroupView ? (
										taskGroupView.page === "notebook" ? (
											<NotebookView key={taskGroupView.id} taskGroupId={taskGroupView.id} />
										) : (
											<TaskGroupView key={taskGroupView.id} taskGroupId={taskGroupView.id} />
										)
									) : subagentView && currentTaskItem ? (
										<SubagentThreadHeader
											item={currentTaskItem}
											onOpenSubagentPreview={openSubagentDetails}
											view={subagentView}
										/>
									) : (
										task && (
											<TaskSection
												messageHandlers={messageHandlers}
												onOpenSubagentPreview={openSubagentDetails}
												onOpenTaskGroup={openTaskGroup}
												task={task}
											/>
										)
									)}
									{threadLines}
									{messagesArea && <ThreadPanelFrame data={panelData}>{messagesArea}</ThreadPanelFrame>}
								</>
							)}
						</div>
						<footer
							className={cn(
								"flex shrink-0 flex-col bg-(--vscode-sidebar-background)",
								isNewChat && "mx-auto w-full max-w-[680px]",
								(taskGroupView?.page === "notebook" || builderTarget) && "hidden",
							)}
							data-testid="one-view-composer">
							{composerControls}
						</footer>
						<div aria-hidden className={isNewChat && !builderTarget ? "min-h-0 flex-1" : "hidden"} />
					</div>
				</ThreadPanelHost>
			</OneViewLayout>
		)
	}

	return (
		<ChatLayout isHidden={isHidden}>
			<div className="flex flex-col flex-1 overflow-hidden">
				{showNavbar && <Navbar startNewTask={messageHandlers.startNewTask} />}
				{builderTarget ? (
					<AutomationBuilder
						key={builderTarget.path ?? (builderTarget.describe ? "describe" : "new")}
						target={builderTarget}
					/>
				) : taskGroupView ? (
					taskGroupView.page === "notebook" ? (
						<NotebookView key={taskGroupView.id} taskGroupId={taskGroupView.id} />
					) : (
						<TaskGroupView key={taskGroupView.id} taskGroupId={taskGroupView.id} />
					)
				) : subagentView && currentTaskItem ? (
					<SubagentThreadHeader
						item={currentTaskItem}
						onOpenSubagentPreview={openSubagentDetails}
						view={subagentView}
					/>
				) : task ? (
					<TaskSection
						messageHandlers={messageHandlers}
						onOpenSubagentPreview={openSubagentDetails}
						onOpenTaskGroup={openTaskGroup}
						task={task}
					/>
				) : showSearch ? (
					<SearchView initialQuery={searchQuery ?? ""} onClose={closeSearch} />
				) : (
					<WelcomeSection
						hideAnnouncement={hideAnnouncement}
						isVisible={!isHidden}
						onOpenSearch={openSearch}
						onOpenTaskGroup={openTaskGroup}
						shouldShowQuickWins={shouldShowQuickWins}
						showAnnouncement={showAnnouncement}
						showHistoryView={showHistoryView}
						taskHistory={taskHistory}
						telemetrySetting={telemetrySetting}
						version={version}
					/>
				)}
				{threadLines}
				{messagesArea && <ThreadPanelFrame data={panelData}>{messagesArea}</ThreadPanelFrame>}
			</div>
			<footer
				className={cn(
					"bg-(--vscode-sidebar-background) flex flex-col",
					(showSearch || taskGroupView?.page === "notebook" || builderTarget) && "hidden",
				)}
				style={{ gridRow: "2" }}>
				{composerControls}
			</footer>
		</ChatLayout>
	)
}

export default ChatView
