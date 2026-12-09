import { getProviderAuthStorageId } from "@cline/core"
import { createSessionId } from "@cline/shared"
import type { TaskApiSelection } from "@shared/api-profiles"
import { CLINE_ACCOUNT_AUTH_ERROR_MESSAGE } from "@shared/ClineAccount"
import type { ComposerProvenance } from "@shared/composer-provenance"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { parseMessageReferences } from "@shared/message-references"
import type { Settings } from "@shared/storage/state-keys"
import type { Mode } from "@shared/storage/types"
import { extractTicketTags, mergeAutoTicketTags } from "@shared/ticket-tags"
import { captureTaskApiSelection, resolveTaskApiSelection } from "@/core/controller/models/apiProfiles"
import type { StateManager } from "@/core/storage/StateManager"
import { Logger } from "@/shared/services/Logger"
import { isDirectory } from "@/utils/fs"
import { getSessionApiSnapshot } from "./cline-session-factory"
import { useModelSettings } from "./model-settings/background"
import { PROVIDER_FAILURE_ERROR_TYPE, PROVIDER_FAILURE_PHASE, type ProviderFailureTelemetry } from "./provider-failure-telemetry"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import type { SdkSessionConfigBuilder } from "./sdk-session-config-builder"
import type { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import { historyItemToSessionMetadata, type SdkTaskHistory } from "./sdk-task-history"
import type { SdkSessionHost } from "./session-host"
import { createTaskProxy, type TaskProxy } from "./task-proxy"
import type { VscodeSessionHost } from "./vscode-session-host"

type StartInput = Parameters<VscodeSessionHost["start"]>[0]
type InitialMessages = StartInput["initialMessages"]
type SessionConfig = Awaited<ReturnType<SdkSessionConfigBuilder["build"]>>

function usesClineAccountAuth(providerId: string): boolean {
	return getProviderAuthStorageId(providerId) === "cline"
}

export interface SdkTaskStartCoordinatorOptions {
	stateManager: StateManager
	sessions: SdkSessionLifecycle
	messages: SdkMessageCoordinator
	taskHistory: SdkTaskHistory
	sessionConfigBuilder: SdkSessionConfigBuilder
	buildStartSessionInput: (
		config: SessionConfig,
		input: {
			prompt?: string
			images?: string[]
			files?: string[]
			historyItem?: HistoryItem
			taskSettings?: Partial<Settings>
			cwd: string
			mode: Mode
		},
	) => StartInput
	createHistoryItemFromSession: (sessionId: string, prompt: string, modelId?: string, cwd?: string) => HistoryItem
	clearTask: () => Promise<void>
	setTask: (task: TaskProxy | undefined) => void
	/**
	 * Returns (creating if needed) the per-task session context for a task that
	 * is NOT being focused — used by background starts to own the transcript,
	 * turn state, and event routing without touching the view.
	 */
	createTaskContext?: (
		taskId: string,
		task?: TaskProxy,
	) => {
		task: TaskProxy
		messages: Pick<SdkMessageCoordinator, "appendAndEmit" | "emitHookMessage">
	}
	onAskResponse: (
		text?: string,
		images?: string[],
		files?: string[],
		decisionId?: string,
		provenance?: ComposerProvenance,
	) => Promise<void>
	onCancelTask: () => Promise<void>
	getWorkspaceRoot: () => Promise<string>
	createTempSessionHost: () => Promise<SdkSessionHost>
	loadInitialMessages: (reader: SdkSessionHost, taskId: string) => Promise<unknown[] | undefined>
	resolveContextMentions: (text: string, threadId?: string, provenance?: ComposerProvenance) => Promise<string>
	isClineManagedProviderActive: () => boolean
	emitClineAuthError: (task?: string, provenance?: ComposerProvenance) => void
	captureProviderApiError?: (event: ProviderFailureTelemetry) => void
	/**
	 * Pins the current global per-mode selection onto the new task's session
	 * context and persists it, so the chat keeps running on (and reopens to)
	 * the configuration it was started with.
	 */
	recordTaskApiSelection?: (taskId: string, selection: TaskApiSelection, mode: Mode) => void
	prepareWorkspace?: (
		id: string,
		title: string,
		workspace: string,
		enabled?: boolean,
		task?: { id?: string; scope?: string },
	) => Promise<string>
	consumeDraftApiSelection?: () => TaskApiSelection | undefined
	transferDraftModelPick?: (taskId: string) => void
	/**
	 * Remembers the task group a new thread starts in. Core writes the session
	 * record only when the first send lands, so the history row synthesized for
	 * the live session needs the group before then.
	 */
	recordTaskGroup?: (taskId: string, taskGroupId: string) => void
	/** A start failed after the thread was shown. Keeps what Retry needs, since nothing reached the session. */
	onStartFailed?: (failure: {
		task: TaskProxy
		prompt?: string
		images?: string[]
		files?: string[]
		provenance?: ComposerProvenance
		background: boolean
		reason: string
		automationStep?: HistoryItem["automationStep"]
	}) => void
	postStateToWebview: () => Promise<void>
}

export class SdkTaskStartCoordinator {
	constructor(private readonly options: SdkTaskStartCoordinatorOptions) {}

	async initTask(
		prompt?: string,
		images?: string[],
		files?: string[],
		historyItem?: HistoryItem,
		taskSettings?: Partial<Settings>,
		options?: {
			background?: boolean
			isViewSuperseded?: () => boolean
			taskGroupId?: string
			runInWorktree?: boolean
			worktreeScope?: string
			provenance?: ComposerProvenance
			/** The caller's composer takes the draft back, so it has to hear that the start failed. */
			rethrowStartFailure?: boolean
			/** Ask/Act for this thread only (an automation step); the global mode is left alone. */
			mode?: Mode
			/** The model and level for this thread only (an automation step), instead of the draft or defaults. */
			apiSelection?: TaskApiSelection
			/** Caller-supplied title, saved with the first turn rather than renamed before persistence. */
			title?: string
			onSessionId?: (id: string) => void
			parentTaskId?: string
			automationStep?: HistoryItem["automationStep"]
			waitToSend?: () => boolean | Promise<boolean>
		},
	): Promise<string | undefined> {
		Logger.log(`[SdkController] initTask called: "${prompt?.substring(0, 50)}"`)
		let background = options?.background === true
		let taskSessionId: string | undefined
		let providerId: string | undefined
		let modelId: string | undefined
		let context: ReturnType<NonNullable<SdkTaskStartCoordinatorOptions["createTaskContext"]>> | undefined
		let shownTask: TaskProxy | undefined
		let sessionStarted = false
		try {
			// A background start must not touch the task view: no focus change, no
			// task-settings overlay drop, no clearing of what the user is looking at.
			if (!background && !options?.isViewSuperseded?.()) await this.options.clearTask()

			return await this.options.sessions.trackSessionStart(async () => {
				let cwd = await this.options.getWorkspaceRoot()
				const mode = options?.mode ?? this.getCurrentMode()
				let apiSelection =
					options?.apiSelection ??
					(!useModelSettings(this.options.stateManager) || !background
						? this.options.consumeDraftApiSelection?.()
						: undefined) ??
					captureTaskApiSelection(this.options.stateManager)
				Logger.log(`[SdkController] Building session config: mode=${mode}, cwd=${cwd}`)
				const config = await this.options.sessionConfigBuilder.build(
					{
						prompt,
						images,
						files,
						historyItem,
						taskSettings,
						cwd,
						mode,
						apiSelection,
					},
					...(useModelSettings(this.options.stateManager) && !background ? ([""] as const) : []),
				)
				apiSelection = getSessionApiSnapshot(config)?.selection ?? apiSelection
				providerId = config.providerId
				modelId = config.modelId

				Logger.log(
					`[SdkController] Session config: provider=${config.providerId}, model=${config.modelId}, hasApiKey=${!!config.apiKey}`,
				)

				if (usesClineAccountAuth(config.providerId) && !config.apiKey) {
					Logger.warn(
						`[SdkController] ${config.providerId} provider selected but no Cline auth token — emitting auth error`,
					)
					// No task/session id exists yet, so this preflight auth UI path is
					// intentionally not recorded as task-joinable provider error telemetry.
					if (options?.automationStep) throw new Error("Sign in to Cline under Models to run this step.")
					this.options.emitClineAuthError(prompt, options?.provenance)
					return undefined
				}

				taskSessionId = config.sessionId?.trim() || createSessionId()
				options?.onSessionId?.(taskSessionId)
				if (this.options.prepareWorkspace) {
					const isolatedCwd = await this.options.prepareWorkspace(
						taskSessionId,
						options?.title ?? prompt ?? "thread",
						cwd,
						options?.runInWorktree,
						...(options?.taskGroupId || options?.worktreeScope
							? [{ id: options.taskGroupId, scope: options.worktreeScope }]
							: []),
					)
					if (isolatedCwd !== cwd) {
						cwd = isolatedCwd
						Object.assign(
							config,
							await this.options.sessionConfigBuilder.build(
								{
									prompt,
									images,
									files,
									historyItem,
									taskSettings,
									cwd,
									workspaceRoot: cwd,
									mode,
									apiSelection,
								},
								...(useModelSettings(this.options.stateManager) && !background ? ([""] as const) : []),
							),
						)
					}
				}
				const configWithSessionId = {
					...config,
					sessionId: taskSessionId,
				}

				const startInput = this.options.buildStartSessionInput(configWithSessionId, {
					prompt: prompt,
					images,
					files,
					historyItem,
					taskSettings,
					cwd,
					mode,
				})

				const autoTags = historyItem ? undefined : mergeAutoTicketTags(undefined, extractTicketTags(prompt), undefined)
				startInput.sessionMetadata = {
					...startInput.sessionMetadata,
					apiSelection,
					...(options?.taskGroupId ? { taskGroupId: options.taskGroupId } : {}),
					...(options?.title?.trim() ? { threadTitle: options.title.trim() } : {}),
					...(options?.automationStep
						? { parentTaskId: options.parentTaskId, automationStep: options.automationStep }
						: {}),
					// The record is first saved during the first send, so a write after this start would find nothing to tag.
					...(autoTags ? { tags: autoTags } : {}),
				}
				// Focused starts install the task proxy as the current view; background
				// starts park it in the per-task context so its transcript and turn state
				// accumulate offscreen and the chat appears in the inbox as running.
				background ||= options?.isViewSuperseded?.() === true
				context = background ? this.options.createTaskContext?.(taskSessionId) : undefined
				if (background && !context) throw new Error("Background task contexts are unavailable")
				const task = context?.task ?? this.createAndSetTask(taskSessionId)
				shownTask = task
				// Before the first state post, so the thread shows in its task right away.
				if (options?.taskGroupId) this.options.recordTaskGroup?.(taskSessionId, options.taskGroupId)
				const messageTarget: Pick<SdkMessageCoordinator, "appendAndEmit" | "emitHookMessage"> =
					context?.messages ?? this.options.messages
				const taskMessage = this.emitInitialTaskMessage(messageTarget, taskSessionId, prompt ?? "", images, files, mode)

				// The turn phase was already set to "streaming" (in SdkController.initTask), but the
				// webview only learns the phase through a full state post. Ship one now, in parallel
				// with the potentially slow session startup below, so the chat shows the thinking
				// indicator as soon as the task message lands instead of after startNewSession settles.
				this.options.postStateToWebview().catch((error) => {
					Logger.error("[SdkController] Failed to post state after emitting initial task message:", error)
				})

				if (!background) this.options.transferDraftModelPick?.(taskSessionId)
				this.options.recordTaskApiSelection?.(taskSessionId, apiSelection, mode)
				const { startResult, sdkHost } = background
					? await this.options.sessions.startNewSession(startInput, { focus: false })
					: options?.isViewSuperseded
						? await this.options.sessions.startNewSession(startInput, { focus: () => !options.isViewSuperseded?.() })
						: await this.options.sessions.startNewSession(startInput)
				sessionStarted = true
				if (startResult.sessionId !== taskSessionId) {
					Logger.warn(
						`[SdkController] SDK returned session id ${startResult.sessionId} after requested id ${taskSessionId}`,
					)
					task.taskId = startResult.sessionId
					taskSessionId = startResult.sessionId
					options?.onSessionId?.(taskSessionId)
					if (options?.taskGroupId) this.options.recordTaskGroup?.(taskSessionId, options.taskGroupId)
				}

				const newHistoryItem = {
					...this.options.createHistoryItemFromSession(
						taskSessionId,
						prompt ?? "",
						configWithSessionId.modelId,
						this.options.sessions.getSession?.(taskSessionId)?.startConfig?.cwd ?? cwd,
					),
					// The first message is the user's.
					lastUserMessageTs: Date.now(),
					lastLine: { author: "user" as const, text: (prompt ?? "").replace(/\s+/g, " ").trim().slice(0, 160) },
					apiSelection,
					taskGroupId: options?.taskGroupId,
					...(options?.automationStep
						? { parentTaskId: options.parentTaskId, automationStep: options.automationStep }
						: {}),
				}
				await this.options.taskHistory.updateTaskHistoryItem(newHistoryItem).catch((error) => {
					Logger.warn(`[SdkController] Could not save initial thread history for ${taskSessionId}:`, error)
				})
				this.options.recordTaskApiSelection?.(taskSessionId, apiSelection, mode)
				await this.options.postStateToWebview()

				if (prompt?.trim() || images?.length || files?.length) {
					Logger.log(`[SdkController] Sending prompt to session: ${taskSessionId}`)
					const resolvedTask = await this.options.resolveContextMentions(
						prompt || "",
						taskSessionId,
						options?.provenance,
					)
					// Linked messages are only known once resolved: put them on the first message as chips.
					const { references } = parseMessageReferences(resolvedTask)
					if (references.length) messageTarget.emitHookMessage({ ...taskMessage, messageReferences: references })
					if (options?.waitToSend && !(await options.waitToSend())) return taskSessionId
					this.options.sessions.fireAndForgetSend(sdkHost, taskSessionId, resolvedTask, images, files)
				}

				Logger.log(`[SdkController] Task initialized: ${taskSessionId}`)
				return taskSessionId
			})
		} catch (error) {
			if (options?.isViewSuperseded?.()) {
				background = true
				if (taskSessionId) context ??= this.options.createTaskContext?.(taskSessionId, shownTask)
			}
			this.options.captureProviderApiError?.({
				sessionId: taskSessionId,
				error,
				providerId,
				modelId,
				errorType: PROVIDER_FAILURE_ERROR_TYPE.TASK_INIT,
				failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
			})
			// A failure this early has no thread yet: without one the reason has nowhere to land and
			// the optimistic message never gets confirmed.
			if (!shownTask) {
				taskSessionId ??= createSessionId()
				if (background) context ??= this.options.createTaskContext?.(taskSessionId)
				shownTask = context?.task ?? this.createAndSetTask(taskSessionId)
				this.emitInitialTaskMessage(
					context?.messages ?? this.options.messages,
					taskSessionId,
					prompt ?? "",
					images,
					files,
				)
			}
			// The message never reached this session, and Retry starts another one.
			if (sessionStarted && !background && this.options.sessions.getActiveSession()?.sessionId === taskSessionId) {
				await this.options.sessions.endActiveSession("taskStartFailed", { awaitStop: true }).catch((endError) => {
					Logger.error("[SdkController] Failed to end session after init error:", endError)
				})
			}
			this.handleInitError(error, taskSessionId, context?.messages)
			this.options.onStartFailed?.({
				task: shownTask,
				prompt,
				images,
				files,
				provenance: options?.provenance,
				background,
				automationStep: options?.automationStep,
				reason: error instanceof Error ? error.message : String(error),
			})
			await this.options.postStateToWebview().catch((postError) => {
				Logger.error("[SdkController] Failed to post state after init error:", postError)
			})
			if (options?.rethrowStartFailure) throw error
			return undefined
		}
	}

	async reinitExistingTaskFromId(taskId: string): Promise<void> {
		let historyItem: HistoryItem | undefined
		try {
			await this.options.clearTask()

			historyItem = await this.options.taskHistory.findHistoryItem(taskId)
			if (!historyItem) {
				Logger.error(`[SdkController] Task not found in history: ${taskId}`)
				return
			}

			// A task's stored cwd may have been deleted/moved since the task ran
			// (or migrated from another machine) — feeding a stale path into the
			// session bootstrap makes workspace init fail. Fall back to the live
			// workspace root instead.
			const storedCwd = historyItem.cwdOnTaskInitialization
			const cwd = storedCwd && (await isDirectory(storedCwd)) ? storedCwd : await this.options.getWorkspaceRoot()
			const apiSelection = useModelSettings(this.options.stateManager)
				? resolveTaskApiSelection(this.options.stateManager, historyItem, "act")
				: (historyItem.apiSelection ?? captureTaskApiSelection(this.options.stateManager))
			const config = await this.options.sessionConfigBuilder.build({
				cwd,
				mode: "act",
				apiSelection,
			})

			const tempManager = await this.options.createTempSessionHost()
			if (historyItem.taskGroupId) config.sessionId = createSessionId()
			const initialMessages = await this.options.loadInitialMessages(tempManager, taskId)
			await tempManager.dispose("readMessages")

			const { startResult } = await this.options.sessions.startNewSession({
				config,
				interactive: true,
				...(initialMessages ? { initialMessages: initialMessages as InitialMessages } : {}),
				sessionMetadata: { ...historyItemToSessionMetadata(historyItem, config.modelId), taskResumed: true },
			})

			this.createAndSetTask(startResult.sessionId)
			this.options.recordTaskApiSelection?.(startResult.sessionId, apiSelection, "act")
			await this.options.postStateToWebview()

			Logger.log(`[SdkController] Task resumed: ${taskId} → ${startResult.sessionId}`)
		} catch (error) {
			await this.handleReinitError(taskId, error, historyItem)
		}
	}

	private getCurrentMode(): Mode {
		const m = this.options.stateManager.getGlobalSettingsKey("mode")
		return m === "plan" ? m : "act"
	}

	private createAndSetTask(sessionId: string): TaskProxy {
		const task = createTaskProxy(
			sessionId,
			(text?: string, images?: string[], files?: string[], decisionId?: string, provenance?: ComposerProvenance) =>
				this.options.onAskResponse(text, images, files, decisionId, provenance),
			() => this.options.onCancelTask(),
		)
		this.options.setTask(task)
		return task
	}

	private emitInitialTaskMessage(
		messages: Pick<SdkMessageCoordinator, "appendAndEmit">,
		sessionId: string,
		task: string,
		images?: string[],
		files?: string[],
		sentMode?: Mode,
	): ClineMessage {
		// Attachments must ride on the authoritative task message: the webview's
		// optimistic pending copy is only cleared once an identical message (text
		// AND images/files) arrives from the extension. Omitting them left the
		// optimistic message unconfirmed forever, so it was re-injected into the
		// transcript even after "New Task" cleared it (#12924).
		const taskMessage: ClineMessage = {
			ts: Date.now(),
			type: "say",
			say: "task",
			text: task,
			...(images?.length ? { images } : {}),
			...(files?.length ? { files } : {}),
			// The thread's mode isn't recorded yet when its first message goes out.
			...(sentMode === "plan" || sentMode === "act" ? { sentMode } : {}),
			partial: false,
		}
		messages.appendAndEmit([taskMessage], {
			type: "status",
			payload: { sessionId, status: "running" },
		})
		return taskMessage
	}

	private handleInitError(
		error: unknown,
		sessionId?: string,
		messages: Pick<SdkMessageCoordinator, "appendAndEmit"> = this.options.messages,
	): void {
		const errorDetails =
			error instanceof Error ? `${error.name}: ${error.message}\n${error.stack?.substring(0, 500)}` : String(error)
		Logger.error(`[SdkController] Failed to init task: ${errorDetails}`)
		;(globalThis as Record<string, unknown>).__cline_last_init_error = errorDetails
		;(globalThis as Record<string, unknown>).__cline_last_init_error_raw = error
		messages.appendAndEmit(
			[
				{
					ts: Date.now(),
					type: "say",
					say: "error",
					text: `Failed to start task: ${error instanceof Error ? error.message : String(error)}`,
					partial: false,
				},
			],
			{ type: "status", payload: { sessionId: sessionId ?? "", status: "error" } },
		)
	}

	private async handleReinitError(taskId: string, error: unknown, historyItem?: HistoryItem): Promise<void> {
		Logger.error("[SdkController] Failed to reinit task:", error)

		const reinitErrorMsg = error instanceof Error ? error.message : String(error)
		const isClineAuthReinit =
			this.options.isClineManagedProviderActive() &&
			(reinitErrorMsg.includes(CLINE_ACCOUNT_AUTH_ERROR_MESSAGE) ||
				reinitErrorMsg.toLowerCase().includes("missing api key") ||
				reinitErrorMsg.toLowerCase().includes("unauthorized"))

		if (isClineAuthReinit) {
			this.options.emitClineAuthError()
			return
		}

		// clearTask left nothing on screen, so the row needs its thread back to show on. Retry resumes it.
		this.createAndSetTask(taskId)
		this.emitInitialTaskMessage(this.options.messages, taskId, historyItem?.task ?? "")
		this.options.messages.appendAndEmit(
			[
				{
					ts: Date.now(),
					type: "say",
					say: "error",
					text: `Failed to resume task: ${reinitErrorMsg}`,
					partial: false,
				},
			],
			{ type: "status", payload: { sessionId: taskId, status: "error" } },
		)
		await this.options.postStateToWebview().catch((postError) => {
			Logger.error("[SdkController] Failed to post state after reinit error:", postError)
		})
	}
}
