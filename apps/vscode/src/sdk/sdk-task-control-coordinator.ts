import type { ComposerProvenance } from "@shared/composer-provenance"
import type { ClineMessage, TurnPhase } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { Logger } from "@/shared/services/Logger"
import type { OpenTiming } from "./open-timings"
import { openedTranscript } from "./opened-transcript"
import type { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import { isAbortError, type SdkSessionLifecycle } from "./sdk-session-lifecycle"
import type { SdkSessionRebuildScheduler } from "./sdk-session-rebuild-scheduler"
import type { SdkTaskHistory } from "./sdk-task-history"
import { createTaskProxy, type TaskProxy } from "./task-proxy"

export interface SdkTaskControlCoordinatorOptions {
	sessions: SdkSessionLifecycle
	interactions: SdkInteractionCoordinator
	messages: SdkMessageCoordinator
	taskHistory: SdkTaskHistory
	getTask: () => TaskProxy | undefined
	setTask: (task: TaskProxy | undefined) => void
	onAskResponse: (
		text?: string,
		images?: string[],
		files?: string[],
		decisionId?: string,
		provenance?: ComposerProvenance,
	) => Promise<void>
	resetMessageTranslator: () => void
	postStateToWebview: (immediate?: boolean) => Promise<void>
	rebuilds: Pick<SdkSessionRebuildScheduler, "runTaskTransition">
	/**
	 * Drops the StateManager's task-scoped settings overlay (persisting pending
	 * writes first). Task settings — e.g. autoApprovalSettings written by
	 * toggling auto-approve while a task is open — shadow global settings in
	 * getGlobalSettingsKey(). If the overlay outlives the task view, later
	 * global updates are accepted but never surface in posted state (the stale
	 * overlay version wins), which froze the auto-approve checkboxes after
	 * "New Task" (#13260). Must run whenever the task view is cleared or
	 * switched to another task.
	 */
	clearTaskSettings: () => Promise<void>
	/**
	 * Sets the authoritative turn phase. showTaskWithId must derive the phase
	 * from the reopened conversation (resumable/completed) — leaving the
	 * previous task's phase in place hides the Resume button for interrupted
	 * sessions opened from History (and can leak stale buttons in general).
	 */
	setTurnPhase: (phase: TurnPhase, anchorTs?: number) => void
	/**
	 * Raise the cancel fence SYNCHRONOUSLY before aborting the SDK session: bump the epoch so any
	 * straggler events the SDK emits after the abort request carry the old epoch (and are dropped
	 * by the webview), and mark the active turn cancelled so the session-event coordinator
	 * suppresses its remaining DISPLAY output (usage is still accounted).
	 */
	raiseCancelFence?: () => void
	focusLiveTask?: (taskId: string, historyItem?: HistoryItem) => boolean
	refreshLiveTask?: (taskId: string) => Promise<void>
	/**
	 * Returns a displayable HistoryItem for a session that is still live but has
	 * no persisted history record yet. A just-started task only reaches the
	 * history listing once Core persists the first send, so without this the
	 * inbox drops a backgrounded brand-new chat and it cannot be reopened.
	 */
	getLiveTaskItem?: (taskId: string) => HistoryItem | undefined
	setTaskMode?: (mode: "plan" | "act") => void
	/**
	 * Restores the task's last-used saved-configuration selection (profile +
	 * reasoning effort per mode) into the global per-mode keys so the composer
	 * shows what this chat runs on. Must not notify provider-change rebuilds:
	 * running sessions keep their own pinned selection.
	 */
	applyTaskApiSelection?: (historyItem: HistoryItem, mode?: "plan" | "act") => void
}

export class SdkTaskControlCoordinator {
	/**
	 * Generation counter for task-view mutations (showTaskWithId / clearTask).
	 * showTaskWithId awaits several reads before installing the task proxy; a
	 * request that loses the race to a newer mutation abandons installation at
	 * the next fence check so the user's latest selection always wins.
	 */
	private taskViewGeneration = 0
	private openingTasks = 0

	get isOpeningTask(): boolean {
		return this.openingTasks > 0
	}

	constructor(private readonly options: SdkTaskControlCoordinatorOptions) {}

	/**
	 * Allocates a task-view generation for a task-open flow that runs outside
	 * this coordinator (cloud sessions). The returned predicate reports whether
	 * a newer showTaskWithId/clearTask has superseded the caller.
	 */
	claimTaskViewGeneration(): () => boolean {
		const generation = ++this.taskViewGeneration
		return () => generation !== this.taskViewGeneration
	}

	async cancelClineTaskOnSignOut(isClineManagedProvider: boolean): Promise<void> {
		const activeSession = this.options.sessions.getActiveSession()
		if (!isClineManagedProvider || !activeSession?.isRunning || "isCloud" in activeSession.sdkHost) {
			return
		}

		await this.cancelTask()
	}

	async cancelTask(appendResume = true, interject?: { text: string; images?: string[]; files?: string[] }): Promise<void> {
		this.options.interactions.clearPending("Task cancelled")
		// Clearing approvals resumes their promises and can project streaming. Cancellation wins.
		this.options.setTurnPhase?.("resumable")

		const activeSession = this.options.sessions.getActiveSession()
		if (!activeSession) {
			Logger.warn("[SdkController] cancelTask: No active session")
			return
		}

		const { sdkHost, sessionId } = activeSession

		// FENCE FIRST: raise the cancel fence synchronously BEFORE awaiting the abort. Any event
		// the SDK emits after this point carries the old epoch (dropped by the webview) and is
		// marked cancelled (display suppressed by the session-event coordinator; usage still
		// accounted). Order matters — aborting first would leave a window where a straggler gets
		// the new epoch.
		this.options.raiseCancelFence?.()

		if (interject) {
			this.options.sessions.fireAndForgetSend(
				sdkHost,
				sessionId,
				interject.text,
				interject.images,
				interject.files,
				"interject",
			)
			return
		}

		const wasRunning = activeSession.isRunning
		try {
			this.options.sessions.cancelHeldSends(sessionId)
			await sdkHost.abort(sessionId)
		} catch (error) {
			if (!isAbortError(error)) {
				Logger.error("[SdkController] Failed to abort session:", error)
			} else {
				Logger.debug(`[SdkController] AbortError during cancelTask (expected): ${sessionId}`)
			}
		}

		this.options.sessions.setRunning(false)
		// setRunning(false) persists "done", and the SDK record only says "idle" after an abort.
		// Persist the interruption so a reopened thread offers Resume instead of treating the
		// partial response as a finished turn (see lastTurnCompleted).
		if (wasRunning)
			void this.options.taskHistory
				.saveThreadStatus(sessionId, "stopped")
				.catch((error) => Logger.warn("[SdkController] Failed to persist stopped thread status", error))

		const resumeMessage: ClineMessage = {
			ts: Date.now(),
			type: "ask",
			ask: "resume_task",
			text: "",
			partial: false,
		}
		if (appendResume)
			this.options.messages.appendAndEmit([resumeMessage], { type: "status", payload: { sessionId, status: "cancelled" } })

		await this.options.postStateToWebview()
		Logger.log(`[SdkController] Task cancelled: ${sessionId}`)
	}

	/**
	 * Clears the task view under a new task-view generation and returns that
	 * generation's fence. A caller installing a task next (a cloud open or
	 * start) keeps this fence rather than claiming again after the await: a
	 * selection made while the view was clearing must win over it.
	 */
	async clearTask(): Promise<() => boolean> {
		// Supersede any in-flight showTaskWithId so it cannot re-install a task
		// after the user cleared the view (e.g. clicked New Task).
		const generation = ++this.taskViewGeneration
		const isSuperseded = () => generation !== this.taskViewGeneration
		const activeSession = this.options.sessions.getActiveSession()
		if (activeSession) this.options.sessions.cancelHeldSends(activeSession.sessionId)
		await this.options.rebuilds.runTaskTransition(async () => {
			if (generation !== this.taskViewGeneration) {
				return
			}

			this.options.sessions.focusSession()

			const task = this.options.getTask()
			if (task) {
				// SDK session persistence owns conversation history. Do not write classic
				// ui_messages.json here; history viewing reloads from SDK readMessages().
				this.options.messages.cancelPendingSave()
				this.options.setTask(undefined)
			}

			await this.options.clearTaskSettings()
		})
		return isSuperseded
	}

	/**
	 * Opens a task from History. The view generation is allocated synchronously
	 * on entry — BEFORE any asynchronous work, including the history lookup —
	 * so the newest user selection always holds the newest generation and every
	 * older in-flight request self-abandons at its next fence check. (The
	 * lookup used to live in SdkController before the generation was taken; a
	 * stalled preflight could then re-enter with a NEWER generation than a
	 * later selection and replace it.)
	 *
	 * Returns the task's HistoryItem, or undefined when the task is unknown.
	 * A superseded call still returns the item (the lookup succeeded); it just
	 * skips mutating the task view.
	 */
	async showTaskWithId(taskId: string, timing?: OpenTiming): Promise<HistoryItem | undefined> {
		this.openingTasks++
		try {
			return await this.openTask(taskId, timing)
		} finally {
			this.openingTasks--
		}
	}

	private async openTask(taskId: string, timing?: OpenTiming): Promise<HistoryItem | undefined> {
		this.options.sessions.assertTaskAvailable?.(taskId)
		const generation = ++this.taskViewGeneration
		const isSuperseded = (): boolean => {
			if (generation === this.taskViewGeneration) {
				return false
			}
			Logger.debug(`[SdkController] showTaskWithId superseded by a newer selection; skipping: ${taskId}`)
			return true
		}

		// A live child already has a transcript and lineage record. History can
		// lag, or fail while its first checkpoint is being written.
		let historyItem = this.options.getLiveTaskItem?.(taskId)
		try {
			historyItem ??= await this.options.taskHistory.findHistoryItem(taskId)
		} catch (error) {
			Logger.error(`[SdkController] Failed to look up task in history: ${taskId}`, error)
			return undefined
		}
		if (!historyItem) {
			// A live session can outrun its persisted record (Core only writes the
			// row when the first send lands). Focusing it through the live path
			// keeps a backgrounded brand-new chat reopenable from the inbox.
			historyItem = this.options.getLiveTaskItem?.(taskId)
		}
		if (!historyItem) {
			Logger.error(`[SdkController] Task not found in history: ${taskId}`)
			return undefined
		}

		// A superseded request must not change the focus selected by a newer request.
		timing?.step("lookup")
		if (isSuperseded()) {
			return historyItem
		}

		const initialItem = historyItem
		await this.options.rebuilds.runTaskTransition(async () => {
			try {
				timing?.step("wait")
				if (isSuperseded()) return historyItem
				await this.options.clearTaskSettings()
				timing?.step("settings")
				if (isSuperseded()) return historyItem
				if (this.options.focusLiveTask?.(taskId, initialItem)) {
					await this.options.refreshLiveTask?.(taskId)
					timing?.step("live")
					if (isSuperseded()) return historyItem
					await this.options.postStateToWebview(!(initialItem.isStashed || initialItem.stashedAt))
					timing?.step("post")
					return historyItem
				}
				// Load messages before installing the new task proxy so any concurrent
				// postStateToWebview() caller never sees the new id with empty messages.
				const data = await this.options.taskHistory.getTaskOpenData(taskId, initialItem, isSuperseded)
				timing?.step("read", data ? `${data.rawMessages.length} rows` : undefined)
				if (isSuperseded()) return historyItem
				if (!data) {
					historyItem = undefined
					return undefined
				}
				historyItem = data.historyItem
				const { isLegacyTask, sessionStatus, rawMessages, taskMode } = data
				this.options.sessions.assertTaskAvailable?.(taskId)
				this.options.sessions.focusSession(taskId)
				const opened = openedTranscript({
					rawMessages,
					isLegacyTask,
					sessionStatus,
					historyItem,
					finalize: (rows) => this.options.messages.finalizeMessagesForSave(rows),
				})

				const task = createTaskProxy(
					taskId,
					(text?: string, images?: string[], files?: string[], decisionId?: string, provenance?: ComposerProvenance) =>
						this.options.onAskResponse(text, images, files, decisionId, provenance),
					() => this.cancelTask(),
				)
				if (opened.rows.length > 0) task.messageStateHandler.replaceMessages(opened.rows)
				if (!historyItem.automation) {
					if (taskMode) this.options.setTaskMode?.(taskMode)
					this.options.applyTaskApiSelection?.(historyItem, taskMode)
				}
				this.options.setTask(task)
				timing?.step("install")

				// The webview renders footer buttons from the authoritative TurnState, so without
				// this the phase left over from the previous context (often "idle")
				// hides the Resume button for interrupted/failed sessions.
				if (opened.anchorTs === undefined) this.options.setTurnPhase(opened.phase)
				else this.options.setTurnPhase(opened.phase, opened.anchorTs)

				if (opened.rows.length > 0) {
					Logger.log(`[SdkController] Loaded ${opened.rows.length} messages for task: ${taskId}`)
				} else {
					Logger.log(`[SdkController] No messages found for task: ${taskId}`)
				}

				// A newer selection is waiting to run and will post its own state; sending this one would
				// only delay it.
				if (isSuperseded()) {
					timing?.step("superseded")
					return undefined
				}

				// The final state update below includes the loaded clineMessages. Avoid pushing
				// each historical message through the partial-message stream one-by-one; for
				// long tasks that serial loop can dominate history-open latency.
				await this.options.postStateToWebview(!(historyItem.isStashed || historyItem.stashedAt))
				timing?.step("post")
				Logger.log(`[SdkController] Showing task: ${taskId}`)
			} catch (error) {
				if (!isSuperseded()) {
					Logger.error("[SdkController] Failed to show task:", error)
					throw error
				}
			}
			return undefined
		})
		return historyItem
	}
}
