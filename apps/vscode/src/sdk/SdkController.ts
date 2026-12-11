import { getHooksEnabledSafe } from "@core/hooks/hooks-utils"
import { useModelSettings } from "./model-settings/background"
import { configuredActiveModel } from "./model-settings/legacy-settings"
import { NextMessageModelSelections } from "./model-settings-resolver"
// Replaces classic src/core/controller/index.ts (see origin/main)
//
// The SDK-backed Controller. It provides the same interface as the classic
// Controller but delegates session lifecycle (initTask, askResponse,
// cancelTask, …) to the Cline SDK (@cline/core) and bridges SDK events to
// the webview's gRPC streams.

import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import {
	type CompareCheckpointResult,
	type CoreSessionEvent,
	createRestoredCheckpointMetadata,
	createUserInstructionConfigService,
	ensureChatWorkspace,
	findCheckpointForRun,
	getProviderAuthStorageId,
	getUserRunSpan,
	loadRulesForSystemPromptFromRecords,
	type PreparedRemoteConfigCoreIntegration,
	type RuleConfig,
	readSessionCheckpointHistory,
	resolveDefaultMcpSettingsPath,
	type SessionHistoryRecord,
	setTelemetryOptOutGlobally,
	type UserInstructionConfigService,
} from "@cline/core"
import { loadCloudModels } from "@cline/core/cloud"
import { createSessionId, formatDisplayUserInput, type RemoteConfig, type RemoteConfigBundle } from "@cline/shared"
import { sendAutomationRunsEvent } from "@core/controller/automation/subscribeToAutomationRuns"
import type { ApiConfiguration } from "@shared/api"
import { type TaskApiSelection, taskApiSelectionsEqual } from "@shared/api-profiles"
import { resolveAutomationModel } from "@shared/automation-models"
import { type AutomationRun, isActiveRun } from "@shared/automations"
import type { ChatContent } from "@shared/ChatContent"
import { CLINE_ACCOUNT_AUTH_ERROR_MESSAGE } from "@shared/ClineAccount"
import { CLOUD_CREATION_UNCONFIRMED_ERROR_CODE, CLOUD_SESSION_MODE, isCloudSessionId } from "@shared/cloud/cloud-sessions"
import {
	authorizedThreadIds,
	type ComposerProvenance,
	type MessageLinkRef,
	messageLinkRefs,
	normalizeProvenance,
} from "@shared/composer-provenance"
import { mentionRegexGlobal } from "@shared/context-mentions"
import type {
	ClineApiReqInfo,
	ClineAskQuestion,
	ClineMessage,
	ClineSay,
	DeletedOpenThread,
	ExtensionState,
	PaneThreadView,
	QueuedPrompt,
	SideThreadView,
	TurnPhase,
	TurnState,
} from "@shared/ExtensionMessage"
import { getApiMetrics } from "@shared/getApiMetrics"
import type { HistoryItem } from "@shared/HistoryItem"
import { buildMessageLinkPath, type MessageLinkAnchor } from "@shared/message-links"
import { formatMessageReference, prependMessageReferences } from "@shared/message-references"
import { effectiveThreadPick, type ModelPick } from "@shared/model-settings"
import {
	DeleteAllTaskHistoryCount,
	type GetTaskHistoryRequest,
	type LoadEarlierMessagesRequest,
	TaskHistoryArray,
	TaskResponse,
} from "@shared/proto/cline/task"
import type { NotebookActionRequest } from "@shared/proto/cline/task_group"
import type { ThreadWorktreeActionRequest } from "@shared/proto/cline/worktree"
import { type SideThreadKind, sideThreadOwnMessages, sideThreadTitle } from "@shared/sideThreads"
import { isSkillItemKind, SKILL_DRAFTS_ID } from "@shared/skillsets"
import type { Settings } from "@shared/storage/state-keys"
import { type Mode } from "@shared/storage/types"
import { subagentReportText } from "@shared/subagent-report"
import type { TelemetrySetting } from "@shared/TelemetrySetting"
import {
	ABOUT_YOU_ID,
	ABOUT_YOU_TOKEN_CAP,
	estimateTokens,
	type HistorySearchHit,
	type HistorySearchThread,
	type NotebookChange,
	type NotebookChangesPayload,
	type NotebookNoteMeta,
	type TaskGroupSummary,
	type TaskGroupThreadRow,
	type TaskTag,
} from "@shared/task-groups"
import {
	isThreadWorkspaceChoice,
	type ThreadWorktree,
	type ThreadWorktreeSettings,
	type WorktreeActionResult,
} from "@shared/thread-worktrees"
import { extractTicketTags } from "@shared/ticket-tags"
import type { WalkthroughScope } from "@shared/Walkthrough"
import type { ClineCheckpointRestore } from "@shared/WebviewMessage"
import chokidar, { type FSWatcher } from "chokidar"
import { ClineEnv } from "@/config"
import { refreshClineRulesToggles } from "@/core/context/instructions/user-instructions/cline-rules"
import { refreshWorkflowToggles } from "@/core/context/instructions/user-instructions/workflows"
import {
	captureTaskApiSelection,
	resolveApiConfigurationForTaskSelection,
	resolveTaskApiSelection,
} from "@/core/controller/models/apiProfiles"
import { createTaskApiModelShim, focusedModelsFromSnapshot } from "@/core/controller/models/taskApiModel"
import { buildStateTaskHistory } from "@/core/controller/state/stateTaskHistory"
import { parseMentions } from "@/core/mentions"
import { expandTaskNoteMentions } from "@/core/mentions/task-notes"
import { expandThreadMentions } from "@/core/mentions/thread-mentions"
import {
	ensureAgentSkillsDirectoryExists,
	ensureMcpServersDirectoryExists,
	ensureRulesDirectoryExists,
	ensureTaskDirectoryExists,
	ensureWorkflowsDirectoryExists,
} from "@/core/storage/disk"
import { clearSdkRemoteConfig, refreshSdkRemoteConfig } from "@/core/storage/remote-config/sdk-refresh"
import { StateManager } from "@/core/storage/StateManager"
import { WorkspaceRootManager } from "@/core/workspace/WorkspaceRootManager"
import { HostProvider } from "@/hosts/host-provider"
import { openPendingNoteEditor } from "@/hosts/vscode/NotebookPendingEditor"
import { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import { openFile as openFileIntegration } from "@/integrations/misc/open-file"
import { ExtensionRegistryInfo } from "@/registry"
import { OcaAuthService } from "@/services/auth/oca/OcaAuthService"
import { UrlContentFetcher } from "@/services/browser/UrlContentFetcher"
import { CloudSessionsService } from "@/services/cloud/CloudSessionsService"
import { isCloudSessionsFeatureAvailable, isCloudSessionsFeatureEnabled } from "@/services/cloud/cloudSessionsFeature"
import { ClineError } from "@/services/error/ClineError"
import { McpHub } from "@/services/mcp/McpHub"
import { telemetryService } from "@/services/telemetry"
import { type CollectionInput, readEdits } from "@/services/walkthrough/collection"
import { recordToolEdits } from "@/services/walkthrough/recording"
import type { ClineExtensionContext } from "@/shared/cline"
import { fetch } from "@/shared/net"
import { ShowMessageRequest, ShowMessageType } from "@/shared/proto/host/window"
import { Logger } from "@/shared/services/Logger"
import { resolveDataDirFromEnv } from "@/shared/storage/storage-context"
import { THREAD_NOT_FOCUSED } from "@/shared/thread-focus"
import { isClineManagedProvider } from "@/shared/utils/cline"
import { getCurrentBranch } from "@/utils/git-worktree"
import { arePathsEqual, getDesktopDir } from "@/utils/path"
import { resolveConfiguredTerminalEnv } from "@/utils/terminal-env"
import { getTerminalEnvWorkspaceRoot } from "@/utils/terminal-env-root"
import { worktreePath } from "@/utils/worktree-paths"
import { ClineAccountService } from "./account-service"
import { AuthService, LogoutReason } from "./auth-service"
import { describeDecision, outsideWorktreePaths, toolPaths } from "./automations/automation-approvals"
import { automationFromTask } from "./automations/automation-from-task"
import { AutomationsHost } from "./automations/automation-host"
import { plainWorktreeReason, precheckSteps, worktreeFix } from "./automations/automation-precheck"
import {
	AutomationFixableError,
	type AutomationStartContext,
	type AutomationSubmission,
	type AutomationThreadRow,
	type StartThreadInput,
} from "./automations/automation-runner"
import { BUILTIN_SLASH_COMMANDS } from "./builtin-slash-commands"
import {
	type ActiveSession,
	buildStartSessionInput,
	createHistoryItemFromSession,
	getSessionApiSnapshot,
	withSessionWorkspace,
} from "./cline-session-factory"
import { buildAgentHooks } from "./hooks-adapter"
import { findMessageLinkTarget, resolveLinkedMessageText } from "./message-link-anchor"
import { MessageTranslatorState, reshapeErrorForWebview, translateSessionEvent } from "./message-translator"
import { createProviderCatalog } from "./model-catalog/catalog"
import type { Disposable, ProviderCatalog, ProviderConfigChange, ProviderConfigStore } from "./model-catalog/contracts"
import { parseProviderId } from "./model-catalog/provider-id"
import { createProviderConfigStore } from "./model-catalog/store"
import { readModelSettingsState } from "./model-settings/host-settings"
import { activeOpenTiming, beginOpenTiming, timeOpenPart } from "./open-timings"
import { type OpenedTranscript, openedTranscript } from "./opened-transcript"
import {
	PROVIDER_FAILURE_ERROR_TYPE,
	PROVIDER_FAILURE_PHASE,
	type ProviderFailureTelemetry,
	ProviderFailureTelemetryTurnGate,
} from "./provider-failure-telemetry"
import { RemoteConfigRefreshCoordinator } from "./remote-config-refresh-coordinator"
import { ScriptsHost } from "./scripts/script-host"
import { buildAsideConversation } from "./sdk-aside-conversation"
import {
	findVisibleCheckpointUserMessageByRun,
	getCheckpointRunCountForMessage,
	isVisibleCheckpointUserMessage,
} from "./sdk-checkpoints"
import { type CloudTaskInput, SdkCloudSessionCoordinator } from "./sdk-cloud-session-coordinator"
import { SdkCloudTaskTarget } from "./sdk-cloud-task-target"
import { SdkCompactionCoordinator } from "./sdk-compaction-coordinator"
import { SdkDiffEditCoordinator } from "./sdk-diff-edit-coordinator"
import { SdkFollowupCoordinator } from "./sdk-followup-coordinator"
import { SdkForegroundCommandCoordinator } from "./sdk-foreground-command-coordinator"
import { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import { SdkMcpCoordinator } from "./sdk-mcp-coordinator"
import { SdkMessageCoordinator, type SessionEventListener } from "./sdk-message-coordinator"
import { ACT_MODE_CONTINUATION_PROMPT, SdkModeCoordinator } from "./sdk-mode-coordinator"
import { SdkProviderChangeCoordinator } from "./sdk-provider-change-coordinator"
import { restoredThreadStatus } from "./sdk-restored-status"
import { SdkSessionConfigBuilder } from "./sdk-session-config-builder"
import { SdkSessionConfigChangeCoordinator } from "./sdk-session-config-change-coordinator"
import { SdkSessionEventCoordinator } from "./sdk-session-event-coordinator"
import { SdkSessionHistoryLoader } from "./sdk-session-history-loader"
import { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import { SdkSessionRebuildScheduler } from "./sdk-session-rebuild-scheduler"
import { SdkTaskControlCoordinator } from "./sdk-task-control-coordinator"
import {
	automationThreadMetadata,
	SdkTaskHistory,
	sessionHistoryRecordToHistoryItem,
	sessionRecordActivityTs,
	sessionRecordStartedTs,
	ThreadsNotDeletedError,
} from "./sdk-task-history"
import { prepareTaskResumeStartInput } from "./sdk-task-resume"
import { SdkTaskStartCoordinator } from "./sdk-task-start-coordinator"
import { createVscodeSdkTelemetryHandle, type VscodeSdkTelemetryHandle } from "./sdk-telemetry"
import { approvesWithoutAsking, fileApprovalRoots } from "./sdk-tool-policies"
import {
	extractSdkUserText,
	findSdkUserMessageIndexByOrdinal,
	getSdkCheckpointRunCountForMessageIndex,
	isSyntheticSdkUserMessage,
	type SdkUserMessage,
} from "./sdk-user-message-mapping"
import { readCurrentMessages } from "./session-host"
import { sideThreadNoteText } from "./side-thread-notes"
import { resolveMainThread, type SideThreadContext } from "./side-thread-tools"
import { applySkillDraft } from "./skills/skill-drafts"
import { vscodeSkillDraftPlaces, vscodeSkillsetEnvironment } from "./skills/vscode-skillset-env"
import { buildDisabledWorkflowNames, expandSlashCommands } from "./slash-command-expansion"
import { StatePostDebouncer } from "./state-post-debouncer"
import { type AboutYouContext, aboutYouPrompt, aboutYouTokens } from "./task-groups/about-you"
import { CurrentBranchWatcher } from "./task-groups/current-branch-watcher"
import {
	asideDescendantIds,
	asideRootId,
	effectiveTaskGroupId,
	isAsideThread,
	resolveEffectiveTaskGroupId,
	taskGroupSourceId,
	withEffectiveTaskGroups,
} from "./task-groups/effective-task-group"
import { HistorySearcher } from "./task-groups/history-search"
import { latestNotebookChangesMessage, notebookChangesMessage, restoreNotebookChanges } from "./task-groups/notebook-changes"
import { resolveNotebookOwner, type TaskNotebookContext } from "./task-groups/notebook-context"
import { createNotebookConversion, type NotebookConversionKind, notebookConversion } from "./task-groups/notebook-convert"
import { notebookDiff } from "./task-groups/notebook-diff"
import { NotebookStore, slugifyNoteName } from "./task-groups/notebook-store"
import {
	deleteTaskGroupOnly,
	deleteTaskGroupWithThreads,
	previewTaskGroupDelete,
	type TaskGroupDeleteDeps,
	type TaskGroupDeletePreview,
	type TaskGroupDeleteResult,
} from "./task-groups/task-group-delete"
import { TaskGroupStore, taskGroupsRootDir, validateTaskGroupIdentifier } from "./task-groups/task-group-store"
import type { ThreadTranscriptToolsContext } from "./task-groups/thread-transcript-tool"
import { createTaskProxy, type TaskProxy } from "./task-proxy"
import { syncTelemetrySettingFromSharedGlobalSettings } from "./telemetry-settings-sync"
import { messageLastLine } from "./thread-last-line"
import { maybeGenerateThreadTitle, type ThreadTitleSource } from "./thread-title"
import { TranscriptWindow } from "./transcript-window"
import { TurnActivityWatchdog } from "./turn-activity-watchdog"
import { TurnStateTracker } from "./turn-state-tracker"
import { createWorkspaceFileReadExecutor } from "./vscode-file-read-executor"
import { VscodeSessionHost } from "./vscode-session-host"
import type { VscodeTerminalExecutionMode } from "./vscode-terminal-execution-mode"
import { WebviewGrpcBridge } from "./webview-grpc-bridge"
import { resolveWorkspaceManagerPaths, resolveWorkspaceRootPath } from "./workspace-root"
import { git } from "./worktrees/repositories"
import {
	matchesTaskWorkspace,
	ThreadWorktreeManager,
	taskWorktreeKey,
	threadRunFolder,
} from "./worktrees/thread-worktree-manager"

/**
 * Log a stub warning and return undefined.
 */
/** Transcript windows kept for threads that left focus, at most (4 panes, with room to spare). */
const MAX_PANE_WINDOWS = 8

function stubWarn(name: string): void {
	Logger.warn(`[SdkController] STUB: ${name} not yet implemented`)
}

function metadataNumber(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): number | undefined {
	const value = metadata?.[key]
	return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function usesClineAccountAuth(providerId: string): boolean {
	return getProviderAuthStorageId(providerId) === "cline"
}

function metadataBoolean(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): boolean | undefined {
	const value = metadata?.[key]
	return typeof value === "boolean" ? value : undefined
}

function metadataString(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): string | undefined {
	const value = metadata?.[key]
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function dateStringToTimestamp(value: string | null | undefined): number {
	if (!value) {
		return 0
	}
	const timestamp = Date.parse(value)
	return Number.isFinite(timestamp) ? timestamp : 0
}

function historyItemToTaskResponse(item: HistoryItem): TaskResponse {
	return TaskResponse.create({
		id: item.id,
		task: formatDisplayUserInput(item.task),
		ts: item.ts,
		isFavorited: item.isFavorited ?? false,
		isSettled: item.isSettled,
		settledAt: item.settledAt,
		isStashed: item.isStashed,
		stashedAt: item.stashedAt,
		lastLine: item.lastLine,
		parentTaskId: item.parentTaskId,
		forkedAtTs: item.forkedAtTs,
		size: item.size ?? 0,
		totalCost: item.totalCost ?? 0,
		tokensIn: item.tokensIn ?? 0,
		tokensOut: item.tokensOut ?? 0,
		cacheWrites: item.cacheWrites ?? 0,
		cacheReads: item.cacheReads ?? 0,
		isLegacy: item.isLegacy ?? false,
	})
}

interface TaskSessionContext {
	task: TaskProxy
	translator: MessageTranslatorState
	turn: TurnStateTracker
	messages: SdkMessageCoordinator
	interactions: SdkInteractionCoordinator
	events: SdkSessionEventCoordinator
	watchdog: TurnActivityWatchdog
	mode: "plan" | "act"
	cancelled: boolean
	/**
	 * The task group a new thread was started in. Core persists the session
	 * record (with its `taskGroupId` metadata) only when the first send lands,
	 * so until then the synthesized history row reads the group from here.
	 */
	taskGroupId?: string
	/**
	 * The saved-configuration selection this task was last using (per mode).
	 * Sessions pin to it so switching chats never rewrites a running chat's
	 * provider/model without changing the settings defaults.
	 */
	apiSelection?: TaskApiSelection
	/** Requested changes waiting for an idle session rebuild. */
	pendingApiSelection?: TaskApiSelection
}

/**
 * The child approvals and questions waiting on the user that belong to `threadId`'s run (a
 * subagent's own, or a parent's children): the focused view's, and each pane thread's.
 */
function pendingSubagentDecisionsFor(
	subagentThreads: ReadonlyMap<string, HistoryItem & { agentId?: string; runtimeOwnerTaskId?: string }> | undefined,
	taskSessions:
		| ReadonlyMap<
				string,
				{
					interactions?: {
						getPendingDecisions?: () => { agentId?: string; kind: "approval" | "question"; message: ClineMessage }[]
					}
				}
		  >
		| undefined,
	threadId: string | undefined,
): NonNullable<ExtensionState["pendingSubagentDecisions"]> {
	const decisions: NonNullable<ExtensionState["pendingSubagentDecisions"]> = []
	if (!threadId) return decisions
	const child = subagentThreads?.get(threadId)
	const owner = child ? (child.runtimeOwnerTaskId ?? child.parentTaskId) : threadId
	const interactions = owner ? taskSessions?.get(owner)?.interactions : undefined
	for (const pending of interactions?.getPendingDecisions?.() ?? []) {
		const item = Array.from(subagentThreads?.values() ?? []).find(
			(item) =>
				(item.runtimeOwnerTaskId ?? item.parentTaskId) === owner &&
				item.agentId === pending.agentId &&
				(!child || item.id === child.id || item.parentTaskId === child.id),
		)
		if (item) decisions.push({ taskId: item.id, name: item.task, kind: pending.kind, message: pending.message })
	}
	return decisions
}

/** An armed next-message pick is what the composer should show until that message has gone. */
function withNextMessagePick(
	selection: TaskApiSelection | undefined,
	pick: import("@shared/model-settings").ModelPick | undefined,
	mode: Mode | undefined,
) {
	if (!pick) return selection
	const key = mode === "plan" ? "ask" : "act"
	const current = selection?.modelSelectionV1 ?? { version: 1 as const, ask: null, act: null }
	return { ...selection, modelSelectionV1: { ...current, [key]: pick } }
}

/**
 * A task start that failed before it had a session, kept so the footer's
 * Retry (or a prompt typed into the composer) can run it again: a local start
 * refused with "Sign in to Cline", or a cloud start whose sandbox never came
 * up. `task` is the task view that shows the error.
 */
interface StartRetry {
	task: TaskProxy
	prompt: string
	images?: string[]
	/** Set for a cloud start; the retry runs on the same repository and branch. */
	cloudTarget?: CloudTarget
	files?: string[]
	/** What the user explicitly picked or ran in the composer for `prompt`. */
	provenance?: ComposerProvenance
	/**
	 * The error was shown on a task that already had a conversation, such as
	 * a failed edit or checkpoint restore, rather than on a new task that
	 * failed before its session was created.
	 */
	hasConversation: boolean
}

/** Where a cloud task runs; the composer submits it and a retry reuses it. */
interface CloudTarget {
	repoUrl: string
	branch?: string
}

/**
 * Edits and checkpoint restores start a new session for the same thread; carry
 * over what the user set on it (name, task, tags) so the replacement keeps them.
 */
function threadIdentityMetadata(item: HistoryItem | undefined): Record<string, unknown> {
	return {
		...(item?.title ? { threadTitle: item.title } : {}),
		...(item?.taskGroupId ? { taskGroupId: item.taskGroupId } : {}),
		...(item && isAsideThread(item)
			? { parentTaskId: item.parentTaskId, forkedAtTs: item.forkedAtTs, sideKind: item.sideKind }
			: {}),
		...(item?.tags?.length ? { tags: item.tags } : {}),
		...(item?.dismissedAutoTags?.length ? { dismissedAutoTags: item.dismissedAutoTags } : {}),
	}
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

export class Controller {
	// SDK session state and the coordinators that drive it.
	private messageTranslatorState: MessageTranslatorState
	private turnStateTracker!: TurnStateTracker
	private messages: SdkMessageCoordinator
	private sessions: SdkSessionLifecycle
	private sessionRebuilds: SdkSessionRebuildScheduler
	private interactions: SdkInteractionCoordinator
	private diffEdits: SdkDiffEditCoordinator
	private sessionConfigBuilder: SdkSessionConfigBuilder
	private historyProjectionCache?: {
		version: string
		revision: number
		legacy: HistoryItem[]
		liveKey: string
		/** Set when the build had to synthesize the open thread's row because it wasn't saved yet. */
		unsavedFocusKey?: string
		recordIds: Set<string>
		fullItems: Map<string, HistoryItem>
		records: SessionHistoryRecord[]
		history: HistoryItem[]
		statuses: ExtensionState["sessionStatuses"]
		counts: ExtensionState["subagentCounts"]
	}
	private taskHistory: SdkTaskHistory
	private mode: SdkModeCoordinator
	private mcpTools: SdkMcpCoordinator
	private sessionConfigChanges: SdkSessionConfigChangeCoordinator
	private providerChanges: SdkProviderChangeCoordinator
	private readonly refusedRebuilds = new Set<string>()
	private followups: SdkFollowupCoordinator
	private taskControl: SdkTaskControlCoordinator
	private taskStart: SdkTaskStartCoordinator
	private compaction: SdkCompactionCoordinator
	private sessionEvents: SdkSessionEventCoordinator
	private cloud!: SdkCloudSessionCoordinator
	readonly cloudSessions: CloudSessionsService
	readonly cloudTaskTarget: SdkCloudTaskTarget
	private sessionHistory: SdkSessionHistoryLoader
	private readonly sdkTelemetry: VscodeSdkTelemetryHandle
	private readonly providerFailureTelemetryTurnGate = new ProviderFailureTelemetryTurnGate()
	private readonly providerConfigStore: ProviderConfigStore
	private readonly providerCatalog: ProviderCatalog
	private readonly providerConfigStoreSubscription: Disposable
	private providerConfigStatePostScheduled = false
	/** Last open thread a delete removed; posted in state (see ExtensionState.deletedOpenThread). */
	private deletedOpenThread?: DeletedOpenThread
	// Debounces/coalesces postStateToWebview() calls — see StatePostDebouncer.
	private static readonly STATE_POST_DEBOUNCE_MS = 50
	private readonly statePostDebouncer: StatePostDebouncer
	private readonly transcriptWindow = new TranscriptWindow()

	// Bridges SDK events to the webview's gRPC streams.
	private grpcBridge: WebviewGrpcBridge

	// Presents the Task interface that gRPC handlers expect, delegating to the
	// active SDK session.
	private focusedTask?: TaskProxy
	private readonly taskSessions = new Map<string, TaskSessionContext>()
	private readonly outsideEditsApprovals = new WeakMap<ActiveSession, string>()
	private sessionEventStream!: SdkMessageCoordinator
	private readonly subagentThreads = new Map<string, HistoryItem>()
	private homeContext!: Pick<TaskSessionContext, "translator" | "turn" | "messages" | "interactions">

	get task(): TaskProxy | undefined {
		return this.focusedTask
	}
	set task(task: TaskProxy | undefined) {
		const previous = this.focusedTask
		if (
			previous &&
			previous.taskId !== task?.taskId &&
			!this.sessions.getSession(previous.taskId) &&
			!this.subagentThreads?.has(previous.taskId) &&
			this.taskSessions.get(previous.taskId)?.turn.currentPhase !== "streaming"
		) {
			this.taskSessions.get(previous.taskId)?.messages.dispose()
			this.taskSessions.delete(previous.taskId)
		}
		if (previous?.taskId !== task?.taskId) {
			// A thread moving between the focused view and a pane keeps the earlier pages it loaded.
			const outgoing = this.transcriptWindow?.exportFocus()
			if (previous && outgoing?.threadId === previous.taskId && this.paneWindows) {
				const window = new TranscriptWindow()
				window.importFocus(outgoing)
				this.paneWindows.delete(previous.taskId)
				this.paneWindows.set(previous.taskId, window)
				// Kept for threads that go to a pane; watchPaneThreads drops the rest, this bounds them meanwhile.
				while (this.paneWindows.size > MAX_PANE_WINDOWS) this.paneWindows.delete(this.paneWindows.keys().next().value!)
			}
			this.transcriptWindow?.clear()
			const incoming = task ? this.paneWindows?.get(task.taskId)?.exportFocus() : undefined
			if (incoming) this.transcriptWindow?.importFocus(incoming)
			this.checkpointRestoreInput = undefined
			this.diffEdits?.onFocusChanged()
		}
		this.focusedTask = task
		const context = task ? this.getTaskSessionContext(task.taskId, task) : this.homeContext
		if (!context) return
		this.messageTranslatorState = context.translator
		this.turnStateTracker = context.turn
		this.messages = context.messages
		this.interactions = context.interactions
		this.sessions.focusSession(task?.taskId)
		this.messageTranslatorState.getMinter().bumpEpoch()
		this.turnStateTracker.set(this.turnStateTracker.currentPhase)
	}

	mcpHub: McpHub
	accountService: ClineAccountService
	authService: AuthService
	ocaAuthService: OcaAuthService
	readonly stateManager: StateManager

	// Lazy terminal manager for foreground (VS Code terminal) command execution.
	// Created on first use; shared across all sessions in this Controller's lifetime.
	// Only used in the `vscodeTerminal` execution mode — `backgroundExec` and the
	// standalone (JetBrains/CLI) host use the custom tool's SDK shell executor.
	private _terminalManager?: VscodeTerminalManager

	// Registry of in-flight foreground (VS Code terminal) command executions.
	// Owned here — not by the session — so it survives session rebuilds, which
	// recreate the tool set. Drives the "Proceed While Running" button.
	private readonly foregroundCommands = new SdkForegroundCommandCoordinator({
		onRunningChanged: () => {
			void this.postStateToWebview()
		},
	})

	// Private state kept for stub compatibility
	private backgroundCommandRunning = false
	private backgroundCommandTaskId?: string
	private pendingClineAuthRetry?: StartRetry
	/** Threads whose first message never got a session. Retry starts them again with that message. */
	private readonly failedStarts = new WeakMap<TaskProxy, StartRetry>()
	/** Follow-ups that never reached a session. Retry sends the same message. */
	private readonly failedFollowUps = new WeakMap<
		TaskProxy,
		{ prompt?: string; images?: string[]; files?: string[]; provenance?: ComposerProvenance }
	>()
	private followUpFailure?: string
	checkpointRestoreInput?: ExtensionState["checkpointRestoreInput"]

	// Timer for periodic remote config fetching (enterprise policy enforcement)
	private remoteConfigTimer?: NodeJS.Timeout
	private remoteConfigCoreIntegration?: PreparedRemoteConfigCoreIntegration
	private remoteConfigRevision = 0
	private remoteConfigAvailable = false
	private readonly remoteConfigRefreshCoordinator = new RemoteConfigRefreshCoordinator<boolean>((isCurrent) =>
		this.performRemoteConfigRefresh(isCurrent),
	)
	private resolveInitialRemoteConfigReady!: () => void
	private readonly initialRemoteConfigReady = new Promise<void>((resolve) => {
		this.resolveInitialRemoteConfigReady = resolve
	})

	// Watches user-instruction files (workflows/skills/rules), including those
	// materialized by remote config under `.cline/remote-config/`. Used to expand
	// `/workflow` and `/skill` slash commands into their instruction bodies before
	// the prompt reaches the model — the same mechanism the CLI uses in
	// `buildUserInputMessage`. The agent loop never auto-expands commands, so this
	// host-side expansion is required. Created lazily (memoized as a promise to be
	// race-free under concurrent first sends) and rebuilt if the workspace root
	// changes.
	private userInstructionService?: Promise<UserInstructionConfigService>
	private userInstructionServiceRoot?: string
	private isDisposed = false

	// Task-group ("Tasks") storage under ~/.cline/data/task-groups — deliberately
	// outside data/sessions and data/tasks, which the SDK owns and other Cline
	// installs share. The watcher refreshes webview state when notes/groups
	// change on disk (hand edits, or another install writing to ~/.cline).
	private readonly taskGroupStore = new TaskGroupStore()
	/** Saved scripts: the `script` tool, per-script approvals and `/script` composer runs. */
	readonly scripts = new ScriptsHost({
		getToggles: () => ({
			global: StateManager.get().getGlobalSettingsKey("globalScriptToggles") ?? {},
			workspace: StateManager.get().getWorkspaceStateKey("scriptToggles") ?? {},
		}),
		getWorkspaceRoot: () => this.lastKnownWorkspaceRoot,
		getMmModules: async (workspace) =>
			(await this.threadWorktrees.mmWorkspace(workspace, { required: true, refresh: true }))?.modules,
		getLogDir: () => path.join(HostProvider.get().globalStorageFsPath, "script-logs"),
		getTrustFile: () => path.join(HostProvider.get().globalStorageFsPath, "script-trust.json"),
		// The same environment every other command Cline runs gets (settings + .env + PATH).
		// Same .env base as commands and the settings preview (the workspace root, not the script's cwd).
		resolveEnv: async (cwd) =>
			(
				await resolveConfiguredTerminalEnv(StateManager.get(), {
					cwd,
					workspaceRoot: await getTerminalEnvWorkspaceRoot(cwd),
				})
			).env,
	})
	/**
	 * Automations: recipes the user starts with `/name` in the composer. Each step's threads are normal
	 * background threads in the run's task. Nothing here is reachable from an agent tool.
	 */
	readonly automations = new AutomationsHost({
		getWorkspaceRoot: () => this.lastKnownWorkspaceRoot,
		getStorageDir: () => HostProvider.get().globalStorageFsPath,
		findOrCreateTask: (ticket, title) => this.findOrCreateTicketTask(ticket, title),
		createTask: (title, ticket) =>
			this.createTaskGroup({ title, tags: ticket ? [{ kind: "ticket", value: ticket, source: "user" }] : [] }),
		startThread: (input) => this.startAutomationThread(input),
		createRunThread: (run, context, threadId) => this.createAutomationRunThread(run, context, threadId),
		newThreadId: () => createSessionId(),
		threadExists: async (id) => !!(await this.taskHistory.findHistoryItem(id)),
		writeRunRow: (threadId, runId, row) => this.writeAutomationRow(threadId, runId, row),
		prepareThreadReply: (id) => this.loadAutomationStepThread(id),
		sendThreadMessage: (id, answer) => this.sendAutomationStepReply(id, answer),
		readThreadQuestion: (id) => this.readAutomationStepQuestion(id),
		answerThreadQuestion: (id, text, decisionId) => this.answerAutomationStepQuestion(id, text, decisionId),
		askForOutputs: (threadId, names) => this.askForAutomationOutputs(threadId, names),
		saveOutputNote: async (groupId, thread, output, value) => {
			const slug = await this.notebookStore.saveAutomationOutput(groupId, thread.threadId, thread.title, {
				...output,
				value,
			})
			this.taskGroupsSummaryCache = undefined
			void this.postStateToWebview()
			return slug
		},
		readThreadState: (id) => {
			const current = this.sessions.sessionStatuses[id]
			const status = current === "done" && this.automationNoteTurns.has(id) ? "running" : current
			const context = this.taskSessions.get(id)
			return status
				? {
						status,
						messages: context?.task.messageStateHandler.getClineMessages() ?? [],
						cancelled: context?.cancelled === true,
					}
				: undefined
		},
		stopThread: (threadId) => this.stopBackgroundThread(threadId),
		precheck: (steps, taskGroupId) => this.precheckAutomationSteps(steps, taskGroupId),
		nameThread: async (id, title) => {
			// The end-of-turn history save can drop the title set at start; put it back once.
			if (await this.taskHistory.applyGeneratedThreadTitle(id, title)) await this.postStateToWebview()
		},
		describeWaiting: (id) => describeDecision(this.taskSessions.get(id)?.interactions.getPendingDecision()?.message),
		threadCost: (id) => {
			const context = this.taskSessions.get(id)
			return context ? getApiMetrics(context.task.messageStateHandler.getClineMessages()).totalCost : undefined
		},
		onRunsChanged: (runs) => {
			void sendAutomationRunsEvent(runs)
			this.syncAutomationThreadStatuses(runs)
		},
	})
	private automationThreadStatuses: ExtensionState["sessionStatuses"] = {}
	private readonly automationNoteTurns = new Map<string, Promise<void>>()
	private readonly notebookStore = new NotebookStore()
	private readonly notebookEditors: { dispose(): void }[] = []
	private readonly historySearcher = new HistorySearcher()
	// Bumped per search kind on every searchHistory call so an in-flight scan for
	// a superseded request can notice and return early. Keyed by kind because the
	// search view runs its notes and messages searches in parallel.
	private readonly historySearchGenerations = new Map<string, number>()
	private taskGroupsWatcher?: FSWatcher
	private taskGroupsSummaries?: { summaries: TaskGroupSummary[]; at: number }
	/** Bumped whenever the summaries are cleared, so a read that raced a change isn't kept. */
	private taskGroupsSummaryGeneration = 0
	private get taskGroupsSummaryCache() {
		return this.taskGroupsSummaries
	}
	private set taskGroupsSummaryCache(value: { summaries: TaskGroupSummary[]; at: number } | undefined) {
		if (!value) this.taskGroupsSummaryGeneration++
		this.taskGroupsSummaries = value
	}
	// User-mentioned `thread:` ids per conversation (owner thread id), kept in
	// memory for immediate access and mirrored into the thread's session
	// metadata so the transcript-tool allow-list survives session rebuilds.
	private readonly referencedThreads = new Map<string, Set<string>>()
	private readonly currentBranchWatcher = new CurrentBranchWatcher(() => {
		void this.refreshCurrentBranch().catch(() => {})
	})
	private branchRefresh?: Promise<void>
	private branchRefreshRequested = false
	private currentBranchCache?: { cwd: string; branch: string; at: number }

	// Synchronous snapshot of getWorkspaceRoot()'s latest result, for the message
	// translator (which runs synchronously and relativizes the tool paths shown in
	// the chat view). Warmed in the constructor and refreshed on every call.
	private lastKnownWorkspaceRoot?: string

	get remoteConfig(): RemoteConfig | undefined {
		return this.remoteConfigCoreIntegration?.prepared.bundle?.remoteConfig
	}

	get remoteConfigBundle(): RemoteConfigBundle | undefined {
		return this.remoteConfigCoreIntegration?.prepared.bundle
	}

	get isRemoteConfigAvailable(): boolean {
		return this.remoteConfigAvailable
	}

	get currentRemoteConfigRevision(): number {
		return this.remoteConfigRevision
	}

	private readonly workspaceNotices = new Map<string, string>()
	private readonly seenWorktreeRemovals = new Map<string, number>()
	private readonly sessionWorktrees = new Map<string, ThreadWorktree>()

	private matchesTaskWorkspace(mapping: ThreadWorktree, cwd?: string) {
		return matchesTaskWorkspace(mapping, cwd)
	}

	private async resolveThreadWorktree(
		id: string,
		cwd?: string,
		metadata?: Parameters<VscodeSessionHost["start"]>[0]["sessionMetadata"],
	): Promise<{ mapping?: ThreadWorktree; taskWorktreeId?: string; home?: string }> {
		const own = await this.threadWorktrees.get(id)
		if (own) return { mapping: own }
		const route = await this.threadWorktrees.workspaceRoute(id)
		if (route.useWorkspace) return {}
		const find = (threadId: string) => this.taskHistory.findHistoryItem(threadId)
		const item = (await find(id)) ?? {
			id,
			taskGroupId:
				typeof metadata?.taskGroupId === "string" ? metadata.taskGroupId : this.taskSessions?.get(id)?.taskGroupId,
			parentTaskId: typeof metadata?.parentTaskId === "string" ? metadata.parentTaskId : undefined,
			automationStep: automationThreadMetadata(metadata).automationStep,
		}
		// Asides and subagents use the parent thread's workspace. An automation step has its own scope.
		const seen = new Set([id])
		for (let sourceId = item.automationStep ? undefined : taskGroupSourceId(item); sourceId && !seen.has(sourceId); ) {
			seen.add(sourceId)
			const inherited = await this.threadWorktrees.get(sourceId)
			if (inherited) return { mapping: inherited }
			const parentRoute = await this.threadWorktrees.workspaceRoute(sourceId)
			if (parentRoute.useWorkspace) return { home: route.home ?? parentRoute.home }
			const parent = await find(sourceId)
			sourceId = parent && !parent.automationStep ? taskGroupSourceId(parent) : undefined
		}
		const removed = await this.threadWorktrees.removedWorkspace(id)
		const storedCwd =
			cwd ??
			("cwdOnTaskInitialization" in item ? item.cwdOnTaskInitialization : undefined) ??
			this.sessions?.getSession(id)?.startConfig?.cwd
		const previous = storedCwd ? await this.threadWorktrees.findByPath(storedCwd, true) : undefined
		if (previous && !previous.taskGroupId && !previous.takenOver) return { mapping: previous }
		const home = route.home ?? removed?.workspace ?? previous?.workspace
		const groupId = await resolveEffectiveTaskGroupId(item, find)
		if (!groupId) return { home }
		const taskWorktreeId = taskWorktreeKey(groupId)
		const mapping = await this.threadWorktrees.get(taskWorktreeId)
		if (mapping && !(await matchesTaskWorkspace(mapping, home ?? storedCwd))) return { home }
		return { mapping, taskWorktreeId, home }
	}

	private async resolveSessionWorkspace(
		id: string,
		cwd?: string,
		metadata?: Parameters<VscodeSessionHost["start"]>[0]["sessionMetadata"],
	): Promise<string | undefined> {
		const { mapping, home } = await this.resolveThreadWorktree(id, cwd, metadata)
		if (mapping && !mapping.takenOver) {
			await this.threadWorktrees.assertPresent(mapping)
			this.sessionWorktrees.set(id, mapping)
			return threadRunFolder(mapping)
		}
		this.sessionWorktrees.delete(id)
		if (mapping) return threadRunFolder(mapping)
		const removed = await this.threadWorktrees.removedWorkspace(id)
		if (!removed) return home
		if (this.seenWorktreeRemovals.get(id) !== removed.removedAt) {
			this.workspaceNotices.set(
				id,
				`The thread worktree was removed. Continue in the user's workspace at ${removed.workspace}.`,
			)
			this.seenWorktreeRemovals.set(id, removed.removedAt)
		}
		return removed.workspace
	}

	private async usesTaskWorktree(id: string): Promise<boolean> {
		return !!this.threadWorktrees && !!(await this.resolveThreadWorktree(id)).mapping?.taskGroupId
	}

	private async workspaceRestoreBlock(id: string, cwd: string): Promise<string | undefined> {
		const mapping = await this.threadWorktrees?.findByPath(cwd, true)
		if (mapping?.taskGroupId)
			return "This thread shares a task worktree. Restore the conversation to keep other threads' changes."
		if (mapping && mapping.threadId !== id)
			return "This thread shares another thread's worktree. Restore the conversation to keep its changes."
		if (
			mapping &&
			(await this.taskHistory.listHistory({ hydrate: false, includeSubagents: true })).some(
				(record) =>
					record.sessionId !== id &&
					record.cwd &&
					(record.cwd === mapping.cwd || worktreePath.isInside(mapping.cwd, record.cwd)),
			)
		)
			return "Other threads use this worktree. Restore the conversation to keep their changes."
		return undefined
	}

	private async assertCanRestoreThreadWorkspace(id: string, cwd: string) {
		const reason = await this.workspaceRestoreBlock(id, cwd)
		if (reason) throw new Error(reason)
	}
	readonly threadWorktrees: ThreadWorktreeManager

	constructor(readonly context: ClineExtensionContext) {
		this.threadWorktrees = new ThreadWorktreeManager(path.join(context.globalStorageUri.fsPath, "thread-worktrees"), () => {
			const { workspace } = require("vscode") as typeof import("vscode")
			return workspace.textDocuments
				.filter((document) => document.isDirty && document.uri.scheme === "file")
				.map((document) => ({ path: document.uri.fsPath, version: document.version }))
		})
		const controller = this
		// StateManager must be initialized before creating the Controller
		this.stateManager = StateManager.get()
		syncTelemetrySettingFromSharedGlobalSettings(this.stateManager)
		this.sdkTelemetry = createVscodeSdkTelemetryHandle()
		this.statePostDebouncer = new StatePostDebouncer({
			debounceMs: Controller.STATE_POST_DEBOUNCE_MS,
			flush: () => this.flushStateToWebview(),
		})
		this.providerConfigStore = createProviderConfigStore()
		this.providerCatalog = createProviderCatalog(this.providerConfigStore)
		this.providerConfigStoreSubscription = this.providerConfigStore.subscribe((event) => {
			this.handleProviderConfigChange(event)
		})

		// IMPORTANT: Use ~/.cline/data/settings/ for the settings directory,
		// NOT ensureSettingsDirectoryExists() which returns the VSCode extension
		// storage path (HostProvider.globalStorageFsPath/settings/). The MCP
		// settings file lives at ~/.cline/data/settings/cline_mcp_settings.json
		// (shared across VSCode, CLI, and JetBrains clients).
		this.mcpHub = new McpHub(
			() => ensureMcpServersDirectoryExists(),
			async () => {
				const settingsDir = path.dirname(resolveDefaultMcpSettingsPath())
				await fs.mkdir(settingsDir, { recursive: true })
				return settingsDir
			},
			ExtensionRegistryInfo.version,
			telemetryService,
		)

		// Initialize SDK-backed auth and account services.
		this.authService = AuthService.getInstance(this, this.sdkTelemetry.telemetry)
		this.ocaAuthService = OcaAuthService.initialize(this)
		this.accountService = ClineAccountService.getInstance()

		// Initialize message translator state. The mode getter styles the inferred turn-final
		// completion row (plan → yellow plan box, act → green completion box).
		this.messageTranslatorState = new MessageTranslatorState(
			undefined,
			// Provider backing the active turn — error reshaping branches on it
			// (BYOK credential guidance vs the cline sign-in card). Prefer the
			// active session's start metadata over the current settings
			// selection: a provider/mode switch made while a turn is in flight
			// changes the settings selection immediately, but the failing turn
			// still belongs to the session's provider. Provider switches always
			// start a new session, so start metadata never goes stale the way
			// a mid-task model-only switch does for models below.
			() => this.getSessionProviderId() ?? this.getActiveProviderId(),
			() => this.getDisplayedTaskMode(),
			() => this.lastKnownWorkspaceRoot,
			// Model backing the active turn — lets error reshaping recognize
			// retired cline-free/ models (the error payload itself never names one).
			// The task shim is preferred over session-start metadata: a mid-task
			// model-only switch updates the running session's model in place
			// (updateActiveSessionModel) and refreshes the shim, but never touches
			// startConfig/manifest, which would otherwise report the stale model.
			// The shim starts as "unknown" (filtered out by getTaskModelId), so
			// fresh sessions still resolve through their start metadata.
			() => this.getTaskModelId() ?? this.getSessionModelId(),
		)
		// Warm the synchronous workspace-root snapshot used for display-path
		// relativization (getWorkspaceRoot never rejects — it falls back internally).
		void this.getWorkspaceRoot()
		// Authoritative UI-mode tracker, sharing the one id/seq/epoch authority.
		this.turnStateTracker = new TurnStateTracker(this.messageTranslatorState.getMinter())
		this.messages = new SdkMessageCoordinator({
			getTask: () => this.task,
			// Stamp seq/epoch on every message flowing to the webview from the shared authority.
			getMinter: () => this.messageTranslatorState.getMinter(),
			getSentMode: () => this.getDisplayedTaskMode(),
		})
		this.sessionHistory = new SdkSessionHistoryLoader()
		this.sessionConfigBuilder = new SdkSessionConfigBuilder({
			nextMessageSelections: this.configuredNextMessageSelections,
			stateManager: this.stateManager,
			emitHookMessage: (msg) => this.messages.emitHookMessage(msg),
			onConsecutiveMistakeLimitReached: (context) => this.interactions.handleConsecutiveMistakeLimitReached(context),
		})
		this.diffEdits = new SdkDiffEditCoordinator({
			getCwd: async (sessionId) =>
				this.sessions?.getSession(sessionId ?? "")?.startConfig?.cwd || (await this.getWorkspaceRoot()),
			isBackgroundEditEnabled: () => !!this.stateManager.getGlobalSettingsKey("backgroundEditEnabled"),
			isSessionVisible: (sessionId, agentId) => this.isEditSessionVisible(sessionId, agentId),
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
		})
		this.interactions = new SdkInteractionCoordinator({
			get messages() {
				return controller.messages
			},
			getSessionId: () => this.sessions.getActiveSession()?.sessionId ?? "",
			postStateToWebview: () => this.postStateToWebview(),
			// Share the single id/seq/epoch authority so interaction-minted ids (tool-approval
			// asks, ask_question, user_feedback) never collide with translator-minted ids.
			getMinter: () => this.messageTranslatorState.getMinter(),
			setTurnPhase: (phase, anchorTs) => this.turnStateTracker.set(phase, anchorTs),
			// Open the diff editor preview before the approval buttons render.
			onToolApprovalAsk: (request) =>
				this.diffEdits.openForApproval(
					request.toolCallId,
					request.toolName,
					request.input,
					request.sessionId,
					request.agentId,
				),
			recordApprovedToolMessage: (toolCallId, messageTs) =>
				this.messageTranslatorState.recordApprovedToolMessageTs(toolCallId, messageTs),
			recordDeniedToolApproval: (toolCallId, toolName, reason) => {
				this.messageTranslatorState.recordDeniedToolApproval(toolCallId, toolName, reason)
				// A denied edit's executor never runs, so close its diff preview here. Covers
				// manual Reject and clearPending (task cancel/abort) in one place.
				void this.diffEdits.discardPreview(toolCallId)
			},
			shouldAutoApproveTool: (request) => this.approvesWithoutAsking(request.sessionId ?? "", request),
			getCwd: (sessionId) => this.sessions.getSession(sessionId ?? "")?.startConfig?.cwd ?? this.lastKnownWorkspaceRoot,
		})
		this.sessions = new SdkSessionLifecycle({
			onStatusChange: (id, status) => {
				if (this.isDisposed) return
				const notifyRun = () =>
					this.automations.runner.threadStatusChanged(
						id,
						status,
						() => this.taskSessions.get(id)?.task.messageStateHandler.getClineMessages() ?? [],
						() => this.taskSessions.get(id)?.cancelled === true,
					)
				const keepingNotes = status === "done" ? this.automationNoteTurns.get(id) : undefined
				if (keepingNotes) {
					void keepingNotes
						.catch(() => {})
						.then(() => {
							if (!this.isDisposed && this.sessions.sessionStatuses[id] === status) notifyRun()
						})
				} else notifyRun()
				void this.taskHistory
					.saveThreadStatus(id, status)
					.catch((error) => Logger.warn("[SdkController] Failed to persist thread status", error))
			},
			acquireSessionLease: (id, input) =>
				this.threadWorktrees.acquireSessionLease(id, () =>
					this.resolveThreadWorktree(id, input?.config?.cwd, input?.sessionMetadata),
				),
			resolveSessionWorkspace: (id, cwd) => this.resolveSessionWorkspace(id, cwd),
			consumeWorkspaceNotice: (id) => {
				const notice = this.workspaceNotices.get(id)
				this.workspaceNotices.delete(id)
				return notice
			},
			prepareStartInput: async (input) => {
				const id = input.config?.sessionId || createSessionId()
				const workspace = await this.resolveSessionWorkspace(id, input.config?.cwd, input.sessionMetadata)
				if (workspace) input = { ...input, config: withSessionWorkspace(input.config, workspace) }
				return {
					...input,
					config: {
						...input.config,
						sessionId: id,
						onConsecutiveMistakeLimitReached: (context) =>
							this.getTaskSessionContext(id).interactions.handleConsecutiveMistakeLimitReached(context),
						hooks: buildAgentHooks(
							this.stateManager,
							(message) => this.getTaskSessionContext(id).messages.emitHookMessage(message),
							input.config?.cwd,
							{ taskResumed: input.sessionMetadata?.taskResumed === true },
						),
					},
				}
			},
			mcpHub: this.mcpHub,
			telemetry: this.sdkTelemetry.telemetry,
			resolveNotebook: (input) => this.resolveTaskNotebook(input.config.sessionId, input.sessionMetadata),
			resolveAutomationOutput: (input) => this.automations.runner.outputsForThread(input.config.sessionId ?? ""),
			resolveAboutYou: (input) => this.resolveAboutYou(input.config.sessionId, input.sessionMetadata),
			resolveSideThread: (input) => this.resolveSideThreadContext(input),
			resolveThreadTranscript: (input) => this.resolveThreadTranscriptContext(input),
			resolveScripts: (input) => this.scripts.toolContext(input.config.cwd),
			requestToolApproval: async (request) =>
				this.getTaskSessionContext(
					this.sessions.getSession(request.sessionId)
						? request.sessionId
						: await this.resolveTaskSessionId(request.conversationId),
				).interactions.handleRequestToolApproval(request),
			askQuestion: async (question, options, context) =>
				this.getTaskSessionContext(
					Array.from(this.subagentThreads?.values() ?? []).find((child) => child.agentId === context.agentId)
						?.runtimeOwnerTaskId ??
						context.sessionId ??
						(await this.resolveTaskSessionId(context.conversationId ?? "")),
				).interactions.handleAskQuestion(question, options, context),
			editorExecutor: (input, cwd, context) =>
				recordToolEdits(
					async () =>
						ensureTaskDirectoryExists(
							context.sessionId ?? (await this.resolveTaskSessionId(context.conversationId ?? "")),
						),
					input,
					cwd,
					context,
					() => this.diffEdits.executeEditorTool(input, cwd, context),
					(error) => Logger.warn(`[Walkthrough] Edit recording failed: ${error}`),
				),
			applyPatchExecutor: (input, cwd, context) =>
				recordToolEdits(
					async () =>
						ensureTaskDirectoryExists(
							context.sessionId ?? (await this.resolveTaskSessionId(context.conversationId ?? "")),
						),
					input,
					cwd,
					context,
					() => this.diffEdits.executeApplyPatchTool(input, cwd, context),
					(error) => Logger.warn(`[Walkthrough] Edit recording failed: ${error}`),
				),
			// The SDK's built-in reader resolves relative paths against the extension
			// host's process.cwd() (usually "/"); resolve them against the workspace instead.
			readFileExecutor: createWorkspaceFileReadExecutor(
				async (context) =>
					this.sessions.getSession(context.sessionId ?? "")?.startConfig?.cwd || (await this.getWorkspaceRoot()),
			),
			onSessionEvent: (event) => {
				if (this.handleSubagentEvent(event)) return
				if (!this.sessions.getSession(event.payload.sessionId) && !this.taskSessions.has(event.payload.sessionId)) return
				this.getTaskSessionContext(event.payload.sessionId)
					.events.handleSessionEvent(event)
					.catch((err) => {
						Logger.error("[SdkController] Failed to handle session event:", err)
					})
			},
			onDidBecomeIdle: () => this.handleSessionBecameIdle(),
			onSessionReplaced: (id) => this.handleParentSessionReplaced(id),
			beforeStartSession: () => this.ensureRemoteConfigForSessionStart(),
			getRemoteConfigIntegration: () => this.remoteConfigCoreIntegration,
			foregroundCommands: this.foregroundCommands,
			getTerminalManager: () => {
				// Guarded by getEffectiveTerminalExecutionMode() at the read sites
				// (vscode-session-host.ts, sdk-session-config-change-coordinator.ts):
				// this factory itself is only invoked when a caller has already
				// resolved to "vscodeTerminal" mode on a real VS Code host, but
				// VscodeTerminalManager's constructor still assumes
				// vscode.window.onDidStartTerminalShellExecution exists, which the
				// standalone (JetBrains/CLI) stub does not provide.
				if (!this._terminalManager) {
					this._terminalManager = new VscodeTerminalManager()
					this.applyTerminalSettings(this._terminalManager)
					Logger.log("[SdkController] Created VscodeTerminalManager for foreground terminal execution")
				}
				return this._terminalManager
			},
			onSessionRemoved: (id) => {
				this.sessionWorktrees.delete(id)
				this.mcpTools?.forgetSession(id)
				this.sessionRebuilds?.forgetSession(id)
				this.taskSessions.get(id)?.interactions.clearPending("Session removed")
				this.taskSessions.get(id)?.watchdog.stop()
				this.taskSessions.get(id)?.messages.dispose()
				this.taskSessions.delete(id)
			},
			deferSend: (id, prompt, images, files, delivery) => this.deferOneTurnFollowup(id, prompt, images, files, delivery),
			onSendAdmission: (id) => this.configuredModelAdmission(id),
			onSendStart: (id, delivery) => {
				if (delivery !== "interject") this.getTaskSessionContext(id).cancelled = false
				this.getTaskSessionContext(id).turn.set("streaming")
				this.getTaskSessionContext(id).watchdog.activity()
				void this.taskHistory.markTaskActive(id)
				this.beginProviderFailureTelemetryTurn()
			},
			// this.mode is assigned later in this constructor; the closure only
			// runs at send time, long after construction completes.
			consumeModeSwitchNotice: (sessionId) => this.mode.consumeModeSwitchNotice(sessionId),
			consumeMcpChangeNotice: (id) => this.mcpTools.consumeMcpChangeNotice(id),
			onSendComplete: async (id) => {
				await this.taskHistory.markTaskActive(id)
				// Normal flows close their diff sessions inline; anything left here is orphaned.
				if (this.task?.taskId === id) void this.diffEdits.discardAllPreviews("turn complete")

				this.postStateToWebview().catch((err) => {
					Logger.error("[SdkController] Failed to post state after turn:", err)
				})
			},
			onHeldSendCancelled: (sessionId, prompt, images, files) => {
				const context = this.getTaskSessionContext(sessionId)
				context.messages.appendMessages([
					{
						ts: context.translator.nextTs(),
						type: "say",
						say: "text",
						text: `Cancelled before sending:\n\n${prompt}`,
						images,
						files,
					},
				])
				void this.postStateToWebview().catch((error) => Logger.error("Failed to post cancelled submission:", error))
			},
			onSendError: async (error, sessionId) => {
				const context = this.getTaskSessionContext(sessionId)
				context.turn.set("error")
				context.watchdog.stop()
				if (this.task?.taskId !== sessionId) {
					context.messages.appendMessages([
						{ ts: context.translator.nextTs(), type: "say", say: "error", text: String(error) },
					])
					await this.postStateToWebview()
					return
				}
				// A turn failed — the UI shows error recovery (Retry / Sign In / Add Credits).
				void this.diffEdits.discardAllPreviews("turn error")
				this.turnStateTracker.set("error")
				const errorMessage = error instanceof Error ? error.message : String(error)
				const providerId = this.getSessionProviderId(sessionId) ?? this.getActiveProviderId()
				const isClineAuthError =
					isClineManagedProvider(providerId) &&
					(errorMessage.includes(CLINE_ACCOUNT_AUTH_ERROR_MESSAGE) ||
						errorMessage.toLowerCase().includes("missing api key") ||
						errorMessage.toLowerCase().includes("unauthorized"))

				if (isClineAuthError) {
					this.captureProviderFailure({
						sessionId,
						error,
						providerId,
						errorType: PROVIDER_FAILURE_ERROR_TYPE.AUTH,
						failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
					})
					this.emitClineAuthError()
				} else if (isClineManagedProvider(providerId) && this.isClineBalanceError(errorMessage)) {
					this.captureProviderFailure({
						sessionId,
						error,
						providerId,
						errorType: PROVIDER_FAILURE_ERROR_TYPE.BALANCE,
						failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
					})
					this.emitClineBalanceError(errorMessage)
				} else {
					this.captureProviderFailure({
						sessionId,
						error,
						providerId,
						errorType: PROVIDER_FAILURE_ERROR_TYPE.SEND_ERROR,
						failurePhase: PROVIDER_FAILURE_PHASE.STREAMING,
					})
					this.messages.emitSessionEvents(
						[
							{
								ts: Date.now(),
								type: "say",
								say: "error",
								text: `Agent error: ${errorMessage}`,
								partial: false,
							},
						],
						{ type: "status", payload: { sessionId, status: "error" } },
					)
				}
				this.postStateToWebview().catch(() => {})
			},
		})
		this.sessionRebuilds = new SdkSessionRebuildScheduler({ sessions: this.sessions })
		this.taskHistory = new SdkTaskHistory({
			canPrewarmTranscripts: () =>
				!this.taskControl?.isOpeningTask &&
				!this.foregroundCommands?.isRunning &&
				![...this.sessions.getSessions().values()].some((session) => session.isRunning || session.queuedPromptCount > 0),
			resolveNotebookChanges: async (id, messages) =>
				restoreNotebookChanges(
					messages,
					id,
					await Promise.all(
						(await this.notebookStore.listPending(id)).map((review) => this.notebookStore.reviewDiffs(review, id)),
					),
					() => this.messageTranslatorState.nextTs(),
				),
			stopAutomationForDeletion: (id) => this.automations.runner.stopForDeletion(id),
			automationDeletionBlocked: (id) => this.automations.runner.deletionBlocked(id),
			automationDeleted: (id) => this.automations.runner.remove(id),
			beforeDeleteSession: async (id) => {
				this.automations.runner.threadStatusChanged(id, "stopped", () => [])
				await this.sessionRebuilds.runExclusive(async () => {
					const context = this.taskSessions.get(id)
					if (context) {
						context.cancelled = true
						context.interactions.clearPending("Task deleted")
						context.messages.cancelPendingSave()
					}
					await this.sessions.removeSession(id)
				})
				if (
					this.task?.taskId === id ||
					(this.subagentThreads?.get(this.task?.taskId ?? "")?.runtimeOwnerTaskId ??
						this.subagentThreads?.get(this.task?.taskId ?? "")?.parentTaskId) === id
				)
					await this.clearTask()
				for (const [childId, child] of this.subagentThreads) {
					if ((child.runtimeOwnerTaskId ?? child.parentTaskId) !== id && childId !== id) continue
					this.taskSessions.get(childId)?.messages.dispose()
					this.taskSessions.delete(childId)
					this.subagentThreads.delete(childId)
					delete this.sessions.sessionStatuses[childId]
				}
			},
			mcpHub: this.mcpHub,
			sessions: this.sessions,
			legacyExtensionStorageDir: this.context.globalStorageUri.fsPath,
			telemetry: telemetryService,
			// History rendering mints ids from the shared authority so regenerated history ids
			// never overlap live-session ids.
			getMinter: () => this.messageTranslatorState.getMinter(),
			// Resolved lazily: the cloud coordinator is constructed after the task coordinators it depends on.
			cloud: {
				isCloudSessionId: (id) => this.cloud?.isCloudSessionId(id),
				list: () => this.cloud.listHistoryRecords(),
				find: (id) => this.cloud.findHistoryRecord(id),
				delete: (id) => this.cloud.deleteSession(id),
			},
		})
		this.taskHistory.requestTranscriptWarmup()
		this.taskHistory.watchHistory(() => {
			void this.leaveThreadDeletedElsewhere().catch((error) =>
				Logger.warn("[SdkController] Could not check the open thread:", error),
			)
			const cached = this.historyProjectionCache
			if (cached && cached.revision !== this.taskHistory.revision) {
				void this.postStateToWebview().catch((error) =>
					Logger.warn("[SdkController] Could not refresh shared history:", error),
				)
			}
		})
		void this.ensureTaskGroupsWatcher()
		this.mode = new SdkModeCoordinator({
			getTaskApiSelection: (id) =>
				this.taskSessions.get(id)?.pendingApiSelection ?? this.taskSessions.get(id)?.apiSelection,
			onModeRebuilt: async (id, mode, selection) => {
				this.getTaskSessionContext(id).mode = mode
				this.refreshTaskApiModel(id)
				if (selection) this.recordTaskApiSelection(id, selection)
				await this.taskHistory.setTaskMode(id, mode)
			},
			resumeInAct: async (content) => {
				const id = this.task?.taskId
				if (!id) return false
				this.turnStateTracker.set("streaming")
				this.messageTranslatorState.clearTurnOutcome()
				await this.followups.askResponse(
					content?.message,
					content?.images,
					content?.files,
					undefined,
					undefined,
					ACT_MODE_CONTINUATION_PROMPT,
					undefined,
					normalizeProvenance(content?.provenance),
				)
				return this.task?.taskId === id && this.sessions.getSession(id)?.isRunning === true
			},
			stateManager: this.stateManager,
			sessions: this.sessions,
			get interactions() {
				return controller.interactions
			},
			get messages() {
				return controller.messages
			},
			sessionConfigBuilder: this.sessionConfigBuilder,
			getTask: () => this.task,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			emitClineAuthError: () => this.emitClineAuthErrorWithTelemetry(),
			resetMessageTranslator: () => this.resetMessageTranslatorAndFence(),
			postStateToWebview: () => this.postStateToWebview(),
			getTurnPhase: () => this.turnStateTracker.currentPhase,
			setTurnPhase: (phase, anchorTs) => this.turnStateTracker.set(phase, anchorTs),
			resolveContextMentions: (text, provenance) => this.resolveContextMentions(text, undefined, provenance),
			rebuilds: this.sessionRebuilds,
			onAutoContinueStarting: () => {
				this.turnStateTracker.set("streaming")
				this.messageTranslatorState.clearTurnOutcome()
			},
			onAutoContinueFailed: () => {
				this.turnStateTracker.set("error")
			},
		})
		this.mcpTools = new SdkMcpCoordinator({
			getToolSnapshot: () =>
				Object.fromEntries(
					this.mcpHub
						.getServers()
						.filter((server) => server.status === "connected" && !server.disabled)
						.map((server) => [server.name, (server.tools ?? []).map((tool) => tool.name).sort()]),
				),
			getMessages: (id) => this.getTaskSessionContext(id).messages,
			onSelectionRebuilt: (id, selection) => this.recordTaskApiSelection(id, selection),
			stateManager: this.stateManager,
			sessions: this.sessions,
			get messages() {
				return controller.messages
			},
			sessionConfigBuilder: this.sessionConfigBuilder,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			postStateToWebview: () => this.postStateToWebview(),
			rebuilds: this.sessionRebuilds,
			refusedRebuilds: this.refusedRebuilds,
		})
		this.sessionConfigChanges = new SdkSessionConfigChangeCoordinator({
			getMessages: (id) => this.getTaskSessionContext(id).messages,
			onSelectionRebuilt: (id, selection) => this.recordTaskApiSelection(id, selection),
			stateManager: this.stateManager,
			sessions: this.sessions,
			get messages() {
				return controller.messages
			},
			sessionConfigBuilder: this.sessionConfigBuilder,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			postStateToWebview: () => this.postStateToWebview(),
			rebuilds: this.sessionRebuilds,
			refusedRebuilds: this.refusedRebuilds,
		})
		this.providerChanges = new SdkProviderChangeCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			get messages() {
				return controller.messages
			},
			sessionConfigBuilder: this.sessionConfigBuilder,
			getTask: () => this.task,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			getTaskApiSelection: (taskId) => {
				const context = this.taskSessions.get(taskId)
				return context?.pendingApiSelection ?? context?.apiSelection
			},
			onSelectionRebuilt: (taskId, selection, requestedSelection) =>
				this.commitTaskApiSelection(taskId, selection, requestedSelection),
			postStateToWebview: () => this.postStateToWebview(),
			rebuilds: this.sessionRebuilds,
			refusedRebuilds: this.refusedRebuilds,
		})
		this.followups = new SdkFollowupCoordinator({
			onSelectionRebuilt: (id, selection) => this.recordTaskApiSelection(id, selection),
			getTaskApiSelection: (id) =>
				this.taskSessions.get(id)?.pendingApiSelection ?? this.taskSessions.get(id)?.apiSelection,
			stateManager: this.stateManager,
			get interactions() {
				return controller.interactions
			},
			sessions: this.sessions,
			get messages() {
				return controller.messages
			},
			taskHistory: this.taskHistory,
			sessionConfigBuilder: this.sessionConfigBuilder,
			runExclusive: (operation) => this.sessionRebuilds.runExclusive(operation),
			retryRefusedRebuild: (sessionId) => this.providerChanges.retryRefusedRebuild(sessionId),
			getTask: () => this.task,
			createTempSessionHost: () => this.createRemoteConfigAwareSessionHost(),
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: (sessionHost, taskId) => this.sessionHistory.loadInitialMessages(sessionHost, taskId),
			buildStartSessionInput,
			resolveContextMentions: (text, provenance) => this.resolveContextMentions(text, undefined, provenance),
			isClineManagedProviderActive: () => this.isClineManagedProviderActive(),
			emitClineAuthError: () => this.emitClineAuthErrorWithTelemetry(),
			resetMessageTranslator: () => this.resetMessageTranslatorAndFence(),
			postStateToWebview: () => this.postStateToWebview(),
			onResumeFailed: (failure) => {
				this.turnStateTracker.set("error")
				this.followUpFailure = failure.reason
				if (this.task && (failure.prompt?.trim() || failure.images?.length || failure.files?.length))
					this.failedFollowUps.set(this.task, failure)
			},
			onFollowUpAbandoned: () => {
				// Settle the streaming phase askResponse pre-set, unless a turn
				// (for example on the newly displayed task) has actually started.
				if (this.turnStateTracker.currentPhase === "streaming" && !this.sessions.getActiveSession()?.isRunning) {
					this.turnStateTracker.set("idle")
				}
			},
		})
		this.taskControl = new SdkTaskControlCoordinator({
			sessions: this.sessions,
			get interactions() {
				return controller.interactions
			},
			get messages() {
				return controller.messages
			},
			taskHistory: this.taskHistory,
			getTask: () => this.task,
			setTask: (task) => {
				this.task = task
			},
			onAskResponse: (text, images, files, decisionId, provenance) =>
				this.askResponse(text, images, files, decisionId, provenance),
			resetMessageTranslator: () => this.resetMessageTranslatorAndFence(),
			// Bump the epoch synchronously before abort so straggler events from the cancelled
			// turn carry the old epoch and are dropped by the webview. The resumable phase is set
			// in SdkController.cancelTask before this runs.
			setTaskMode: (mode) => this.stateManager.setGlobalState("mode", mode),
			focusLiveTask: (id, historyItem) => {
				if (historyItem?.isSubagent && !this.subagentThreads?.has(id)) this.subagentThreads.set(id, historyItem)
				const context = this.taskSessions.get(id)
				if (!context || (!this.sessions.getSession(id) && !this.subagentThreads?.has(id))) return false
				this.task = context.task
				if (!historyItem?.automation) {
					this.stateManager.setGlobalState("mode", context.mode)
					if (historyItem) this.restoreTaskApiSelection(historyItem, context.mode)
				}
				return true
			},
			refreshLiveTask: async (id) => {
				await this.refreshOpenNotebookRows(id)
			},
			getLiveTaskItem: (id) => this.subagentThreads?.get(id) ?? this.liveTaskHistoryItem(id),
			applyTaskApiSelection: (historyItem, mode) => this.restoreTaskApiSelection(historyItem, mode),
			raiseCancelFence: () => {
				if (this.task) this.getTaskSessionContext(this.task.taskId).cancelled = true
				this.messageTranslatorState.clearApprovedToolMessageTs()
				this.messageTranslatorState.getMinter().bumpEpoch()
			},
			setTurnPhase: (phase, anchorTs) => this.turnStateTracker.set(phase, anchorTs),
			postStateToWebview: (immediate) => this.postStateToWebview(immediate),
			rebuilds: this.sessionRebuilds,
			clearTaskSettings: () => this.stateManager.clearTaskSettings(),
		})
		this.taskStart = new SdkTaskStartCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			get messages() {
				return controller.messages
			},
			taskHistory: this.taskHistory,
			sessionConfigBuilder: this.sessionConfigBuilder,
			buildStartSessionInput,
			createHistoryItemFromSession,
			clearTask: async () => {
				this.pendingClineAuthRetry = undefined
				await this.taskControl.clearTask()
			},
			setTask: (task) => {
				this.task = task
			},
			onStartFailed: ({ task, prompt, images, files, provenance, background, reason, automationStep }) => {
				this.failedStarts.set(task, { task, prompt: prompt ?? "", images, files, provenance, hasConversation: false })
				// A background thread isn't on screen, so its row alone would go unseen.
				if (background && !automationStep)
					void HostProvider.window
						.showMessage(
							ShowMessageRequest.create({
								type: ShowMessageType.ERROR,
								message: `Couldn't start the thread: ${reason}`,
							}),
						)
						.catch((error) => Logger.error("[SdkController] Failed to report background start failure:", error))
			},
			createTaskContext: (id, task) => this.getTaskSessionContext(id, task),
			onAskResponse: (text, images, files, decisionId, provenance) =>
				this.askResponse(text, images, files, decisionId, provenance),
			onCancelTask: () => this.cancelTask(),
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			createTempSessionHost: () => this.createRemoteConfigAwareSessionHost(),
			loadInitialMessages: (reader, taskId) => this.sessionHistory.loadInitialMessages(reader, taskId),
			resolveContextMentions: (text, id, provenance) => this.resolveContextMentions(text, id, provenance),
			isClineManagedProviderActive: () => this.isClineManagedProviderActive(),
			emitClineAuthError: (task, provenance) => this.emitClineAuthErrorWithTelemetry(task, undefined, provenance),
			captureProviderApiError: (event) => this.captureProviderFailure(event),
			prepareWorkspace: async (id, title, workspace, runInWorktree, task) => {
				const scope = task?.scope
				const workspaceOff = !!this.stateManager.getWorkspaceStateKey("worktreeToggles")?.disabled
				if (scope === "workspace") {
					await this.threadWorktrees.useWorkspace(id)
					return workspace
				}
				if (scope === "thread" || (!scope && runInWorktree === true))
					return (await this.threadWorktrees.create(id, title, workspace, workspaceOff)).cwd
				if (scope === "task") {
					if (!task?.id) throw new Error("Choose a task before creating a task worktree.")
					await this.createTaskWorktree(task.id, workspace, workspaceOff)
				}
				// The session reads the task worktree under its lease, including when
				// another window creates or removes it while this thread is starting.
				return workspace
			},
			consumeDraftApiSelection: () => {
				const draft = this.draftApiSelection
				this.draftApiSelection = undefined
				return draft
			},
			transferDraftModelPick: (id) => this.configuredNextMessageSelections.move("", id),
			recordTaskApiSelection: (taskId, selection, mode) => {
				this.getTaskSessionContext(taskId).mode = mode
				this.recordTaskApiSelection(taskId, selection)
			},
			recordTaskGroup: (taskId, taskGroupId) => {
				this.getTaskSessionContext(taskId).taskGroupId = taskGroupId
			},
			postStateToWebview: () => this.postStateToWebview(),
		})
		this.cloudSessions = new CloudSessionsService({
			getAuthToken: () => this.authService.getAuthToken(),
			getActiveOrganizationId: () => this.authService.getActiveOrganizationId(),
		})
		const getAccountScope = () => {
			const userId = this.authService.getInfo().user?.uid
			return userId ? `${userId}:${this.authService.getActiveOrganizationId() ?? ""}` : undefined
		}
		this.cloudTaskTarget = new SdkCloudTaskTarget({
			cloudSessions: this.cloudSessions,
			stateManager: this.stateManager,
			getAccountScope,
			getWorkspaceRoot: () => this.lastKnownWorkspaceRoot,
			postStateToWebview: () => this.postStateToWebview(),
		})
		this.cloud = new SdkCloudSessionCoordinator({
			cloudSessions: this.cloudSessions,
			stateManager: this.stateManager,
			sessions: this.sessions,
			sessionConfigBuilder: this.sessionConfigBuilder,
			get messages() {
				return controller.messages
			},
			getMinter: () => this.messageTranslatorState.getMinter(),
			getTask: () => this.task,
			setTask: (task) => {
				this.task = task
			},
			onAskResponse: (text, images, files) => this.askResponse(text, images, files),
			onCancelTask: () => this.cancelTask(),
			clearTask: async () => {
				this.pendingClineAuthRetry = undefined
				return this.taskControl.clearTask()
			},
			onStartFailed: (task, input) => this.offerCloudStartRetry(task, input),
			claimTaskViewGeneration: () => this.taskControl.claimTaskViewGeneration(),
			requestToolApproval: (request) => this.interactions.handleRequestToolApproval(request),
			getAuthToken: () => this.authService.getAuthToken(),
			isSignedIn: () => !!this.authService.getInfo().user?.uid,
			isEnabled: () => isCloudSessionsFeatureEnabled(),
			resetMessageTranslator: () => this.resetMessageTranslatorAndFence(),
			setTurnPhase: (phase, anchorTs) => this.turnStateTracker.set(phase, anchorTs),
			clearTurnOutcome: () => this.messageTranslatorState.clearTurnOutcome(),
			postStateToWebview: () => this.postStateToWebview(),
			showChatView: async () => {
				const { sendChatButtonClickedEvent } = await import("@core/controller/ui/subscribeToChatButtonClicked")
				await sendChatButtonClickedEvent()
			},
			invalidateHistoryCache: () => this.taskHistory.invalidateCache(),
			resolveContextMentions: (text) => this.resolveContextMentions(text),
			telemetry: this.sdkTelemetry.telemetry,
			pendingStartsDir: path.join(resolveDataDirFromEnv(), "cloud-pending-starts"),
			getAccountScope,
			loadCloudModels: () =>
				loadCloudModels(ClineEnv.config().apiBaseUrl, {
					isOrganizationSession: !!this.authService.getActiveOrganizationId(),
					fetchImpl: fetch,
				}),
			// ClinePass bills the personal account; organization cloud sessions don't get it.
			checkClinePassSubscription: async () =>
				this.authService.getActiveOrganizationId() ? false : this.accountService.fetchClinePassSubscribedRPC(),
		})
		// Every account change, whichever path requests it, tears down the
		// previous account's cloud task and connections first and holds cloud
		// reads until the change has settled.
		this.accountService.onAccountChange((change) => this.cloud.reset(change))
		this.compaction = new SdkCompactionCoordinator({
			onSelectionRebuilt: (id, selection) => this.recordTaskApiSelection(id, selection),
			getTaskApiSelection: (id) =>
				this.taskSessions.get(id)?.pendingApiSelection ?? this.taskSessions.get(id)?.apiSelection,
			stateManager: this.stateManager,
			sessions: this.sessions,
			rebuilds: this.sessionRebuilds,
			get messages() {
				return controller.messages
			},
			taskHistory: this.taskHistory,
			sessionConfigBuilder: this.sessionConfigBuilder,
			getDisplayedTaskId: () => this.task?.taskId,
			createTempSessionHost: () => this.createRemoteConfigAwareSessionHost(),
			loadInitialMessages: (reader, taskId) => this.sessionHistory.loadInitialMessages(reader, taskId),
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			postStateToWebview: () => this.postStateToWebview(),
		})
		this.sessionEvents = new SdkSessionEventCoordinator({
			messageTranslatorState: this.messageTranslatorState,
			sessions: this.sessions,
			get messages() {
				return controller.messages
			},
			taskHistory: this.taskHistory,
			stateManager: this.stateManager,
			getTask: () => this.task,
			postStateToWebview: () => this.postStateToWebview(),
			setTurnPhase: (phase, anchorTs) => this.turnStateTracker.set(phase, anchorTs),
			getTurnPhase: () => this.turnStateTracker.currentPhase,
			captureProviderApiError: (event) => this.captureProviderFailure(event),
			beginProviderFailureTelemetryTurn: () => this.beginProviderFailureTelemetryTurn(),
		})
		// Subscribe to MCP tool list changes so we can restart the SDK session
		// when servers are added/removed/reconnected. The SDK's DefaultSessionBuilder
		// does not support dynamic MCP tools, so we must restart the session.
		this.mcpHub.setToolListChangeCallback(() => this.mcpTools.handleToolListChanged())

		// Initialize gRPC bridge
		this.grpcBridge = new WebviewGrpcBridge(this.messageTranslatorState)

		// Wire the bridge to the controller's getStateToPostToWebview()
		// so state updates include messages, currentTaskItem, and task history
		this.grpcBridge.setGetStateFn(() => this.getStateToPostToWebview())

		this.sessionEventStream = this.messages
		this.homeContext = {
			translator: this.messageTranslatorState,
			turn: this.turnStateTracker,
			messages: this.messages,
			interactions: this.interactions,
		}

		// Register the bridge as a session event listener
		this.onSessionEvent(this.grpcBridge.createListener())

		// Restore auth state from secrets on startup, then start the remote
		// config polling timer (enterprise policy enforcement). The timer must
		// start after auth is restored so remote config can identify the user's
		// organization and apply org-level policies.
		this.authService
			.restoreRefreshTokenAndRetrieveAuthInfo()
			.then(async () => {
				try {
					await this.refreshRemoteConfig()
				} catch (err) {
					Logger.error("[SdkController] Initial remote config refresh failed:", err)
				}
				this.startRemoteConfigTimer()
			})
			.catch((err) => {
				Logger.error("[SdkController] Failed to restore auth state:", err)
			})
			.finally(() => {
				this.resolveInitialRemoteConfigReady()
			})

		Logger.log("[SdkController] Initialized with SDK adapter layer + gRPC bridge + auth services")
	}

	getProviderConfigStore(): ProviderConfigStore {
		return this.providerConfigStore
	}

	getProviderCatalog(): ProviderCatalog {
		return this.providerCatalog
	}

	invalidateProviderListings(): void {
		this.providerCatalog.invalidateProviderListings()
	}

	private handleProviderConfigChange(_event: ProviderConfigChange): void {
		this.scheduleProviderConfigStatePost()
	}

	/**
	 * Home picker draft lives only in this host, survives webview remounts, and is consumed
	 * by the next task-start attempt. It is never written to Settings or carried to later chats.
	 * Chats capture both modes at start and keep that selection when defaults change.
	 * Reset copies the current Settings default for the selected mode into this chat.
	 * One-turn choices are armed while idle, retain the prior selection in history,
	 * and restore it before deferred follow-ups are sent, including after cancel/error.
	 */
	private readonly admittedConfiguredRuntimes = new WeakSet<object>()
	private readonly configuredDeferredSends = new Map<string, Array<{ prompt: string; images?: string[]; files?: string[] }>>()
	private readonly configuredNextMessageSelections = new NextMessageModelSelections()
	private draftApiSelection?: TaskApiSelection

	/**
	 * Records a chat's per-mode selection as its last-used selection, pinned on
	 * the session context so provider-change rebuilds resolve against it, and
	 * persisted to session metadata so reopening the chat restores it.
	 */
	recordTaskApiSelection(
		taskId: string | undefined = this.task?.taskId,
		capturedSelection?: TaskApiSelection,
	): TaskApiSelection | undefined {
		if (!taskId) return undefined
		try {
			const selection =
				capturedSelection ?? this.taskSessions.get(taskId)?.apiSelection ?? captureTaskApiSelection(this.stateManager)
			const context = this.getTaskSessionContext(taskId)
			if (taskApiSelectionsEqual(context?.apiSelection, selection)) return selection
			if (context) context.apiSelection = selection
			void this.taskHistory
				.setTaskApiSelection(taskId, selection)
				.catch((error) => Logger.error(`[SdkController] Failed to persist API selection for ${taskId}:`, error))
			return selection
		} catch (error) {
			Logger.error("[SdkController] Failed to capture task API selection:", error)
			return undefined
		}
	}

	/**
	 * Snapshot of every task session's pinned selection, taken before a
	 * configuration rebuild — the provider-change coordinator uses
	 * it as the "before" side of each session's effective-config comparison.
	 */
	private snapshotTaskApiSelections(): Map<string, TaskApiSelection | undefined> {
		const snapshot = new Map<string, TaskApiSelection | undefined>()
		for (const [taskId, context] of this.taskSessions) {
			snapshot.set(taskId, context.apiSelection)
		}
		return snapshot
	}

	private configuredModelAdmission(id: string): (() => void) | undefined {
		const config = this.sessions.getSession(id)?.startConfig
		const commit = config && this.sessionConfigBuilder.admission(config)
		return commit
			? () => {
					commit()
					this.admittedConfiguredRuntimes.add(config!)
					this.providerChanges.handleApiConfigurationChanged({}, {})
				}
			: undefined
	}

	private deferOneTurnFollowup(
		id: string,
		prompt: string,
		images?: string[],
		files?: string[],
		delivery?: "queue" | "steer" | "interject",
	): boolean {
		const config = this.sessions.getSession(id)?.startConfig
		if (config && this.sessionConfigBuilder.admission(config) && (delivery || this.admittedConfiguredRuntimes.has(config))) {
			const deferred = this.configuredDeferredSends.get(id) ?? []
			deferred.push({ prompt, images, files })
			this.configuredDeferredSends.set(id, deferred)
			return true
		}
		return false
	}

	private refreshTaskApiModel(taskId: string): void {
		const context = this.taskSessions.get(taskId)
		const modelId = this.sessions.getSession(taskId)?.startConfig?.modelId
		if (context?.task && modelId) context.task.api = createTaskApiModelShim(modelId)
	}

	private commitTaskApiSelection(taskId: string, selection: TaskApiSelection, requestedSelection?: TaskApiSelection): void {
		const context = this.taskSessions.get(taskId)
		if (context && taskApiSelectionsEqual(context.pendingApiSelection, requestedSelection))
			context.pendingApiSelection = undefined
		this.recordTaskApiSelection(taskId, selection)
		this.refreshTaskApiModel(taskId)
		const rebuilt = this.sessions.getSession(taskId)
		if (rebuilt?.startConfig && !this.sessionConfigBuilder.admission(rebuilt.startConfig)) {
			const deferred = this.configuredDeferredSends.get(taskId) ?? []
			this.configuredDeferredSends.delete(taskId)
			for (const [index, message] of deferred.entries())
				this.sessions.fireAndForgetSend(
					rebuilt.sdkHost,
					taskId,
					message.prompt,
					message.images,
					message.files,
					index ? "queue" : undefined,
				)
		}
	}

	/** Restore chat state without writing Settings defaults. */
	private restoreTaskApiSelection(historyItem: HistoryItem | undefined, mode?: Mode): void {
		const taskId = historyItem?.id
		if (!taskId) return
		const context = this.getTaskSessionContext(taskId)
		const live = this.sessions.getSession(taskId)?.apiSnapshot?.selection
		if (context.apiSelection || context.pendingApiSelection) return
		const resolved = live ?? {
			...captureTaskApiSelection(this.stateManager),
			...resolveTaskApiSelection(this.stateManager, historyItem ?? {}, mode ?? context.mode),
		}
		this.recordTaskApiSelection(taskId, resolved)
	}

	/** New host contract. Stable selections never write legacy mode/provider keys. */
	async setConfiguredThreadSelection(input: {
		taskId: string
		mode: Mode
		pick: import("@shared/model-settings").ModelPick
		nextMessageOnly: boolean
	}): Promise<void> {
		if (!useModelSettings(this.stateManager)) throw new Error("Model settings rollout is disabled")
		if ((this.task?.taskId ?? "") !== input.taskId) throw new Error("Focused chat changed during selection")
		if (this.automations && (await this.focusedAutomation())) throw new Error("Choose models on the automation's steps.")
		const { captureThreadModelSelection } = await import("./model-settings-resolver")
		const settings = this.stateManager.getGlobalStateKey("modelSettings")!
		const { assertConfiguredModelRequestAllowed, resolveEffectiveConfiguredPick } = await import(
			"./model-settings/host-settings"
		)
		resolveEffectiveConfiguredPick(this.stateManager, settings, input.pick)
		await assertConfiguredModelRequestAllowed(this.stateManager, settings, input.pick, input.mode)
		if (input.nextMessageOnly) {
			const session = this.sessions.getSession(input.taskId)
			if (session?.isRunning || session?.queuedPromptCount)
				throw new Error("Wait for this turn to finish before arming a next-message pick")
			this.configuredNextMessageSelections.set(input.taskId, input.mode, input.pick)
			if (session) {
				this.providerChanges.handleApiConfigurationChanged({}, {})
				// Arming must finish installing its runtime before the next RPC sends.
				await this.sessionRebuilds.runExclusive(async () => {})
			}
			await this.postStateToWebview(true)
			return
		}
		this.configuredNextMessageSelections.clear(input.taskId, input.mode)
		const context = input.taskId ? this.getTaskSessionContext(input.taskId) : undefined
		const current =
			context?.pendingApiSelection ??
			context?.apiSelection ??
			this.draftApiSelection ??
			captureTaskApiSelection(this.stateManager)
		const selection = structuredClone(current)
		selection.modelSelectionV1 ??= captureThreadModelSelection(settings)
		selection.modelSelectionV1[input.mode === "plan" ? "ask" : "act"] = input.pick
		if (!input.taskId) this.draftApiSelection = selection
		else {
			context!.pendingApiSelection = selection
			const session = this.sessions.getSession(input.taskId)
			if (session) {
				this.providerChanges.handleApiConfigurationChanged({}, {})
			} else this.recordTaskApiSelection(input.taskId, selection)
		}
		await this.postStateToWebview(true)
	}

	handleApiConfigurationChanged(
		previous: ApiConfiguration,
		next: ApiConfiguration,
		_selectionChanges: Partial<TaskApiSelection> = {},
	): void {
		// Existing chats keep their captured selection; saved profile edits still rebuild users of that profile.
		this.providerChanges.handleApiConfigurationChanged(previous, next, this.snapshotTaskApiSelections())
	}

	handleTerminalExecutionModeChanged(previous: VscodeTerminalExecutionMode, next: VscodeTerminalExecutionMode): void {
		this.sessionConfigChanges.handleTerminalExecutionModeChanged(previous, next)
	}

	handleSubagentSettingsChanged(): void {
		this.sessionConfigChanges.handleSubagentSettingsChanged()
	}

	handleCheckpointsSettingChanged(previous: boolean, next: boolean): void {
		this.sessionConfigChanges.handleCheckpointsSettingChanged(previous, next)
	}

	private handleSessionBecameIdle(): void {
		this.mcpTools?.sessionBecameIdle()
		this.sessionRebuilds?.sessionBecameIdle()
	}

	private scheduleProviderConfigStatePost(): void {
		if (this.providerConfigStatePostScheduled) {
			return
		}

		this.providerConfigStatePostScheduled = true
		queueMicrotask(() => {
			this.providerConfigStatePostScheduled = false
			this.postStateToWebview().catch((error) => {
				Logger.error("[SdkController] Failed to post state after provider config change:", error)
			})
		})
	}

	/**
	 * Starts the periodic remote config fetching timer. Fetches immediately
	 * and then every hour, to enforce enterprise policy (provider lockdown,
	 * MCP server management, OpenTelemetry, etc.).
	 */
	private startRemoteConfigTimer(): void {
		// Set up 1-hour interval
		this.remoteConfigTimer = setInterval(() => {
			this.refreshRemoteConfig().catch((err) => Logger.error("[SdkController] Remote config timer failed:", err))
		}, 3600000) // 1 hour
	}

	async refreshRemoteConfig(options: { force?: boolean } = {}): Promise<boolean> {
		const userId = this.authService.getInfo().user?.uid ?? "signed-out"
		const organizationId = this.authService.getActiveOrganizationId() ?? "no-org"
		return this.remoteConfigRefreshCoordinator.refresh(`${userId}:${organizationId}`, options)
	}

	async waitForInitialRemoteConfig(): Promise<void> {
		await this.initialRemoteConfigReady
	}

	async rematerializeRemoteConfig(): Promise<void> {
		// force: this runs right after a toggle/opt-out mutation; coalescing onto
		// an in-flight refresh that sampled the pre-mutation state would report
		// success while applying the old configuration.
		const refreshed = await this.refreshRemoteConfig({ force: true })
		if (!refreshed) {
			throw new Error("Could not apply managed configuration change. Check your connection and try again.")
		}
		await this.sessions.endActiveSession("remoteConfigToggle", { awaitStop: true })
		await this.postStateToWebview()
	}

	private async ensureRemoteConfigForSessionStart(): Promise<void> {
		const startedAt = Date.now()
		await this.waitForInitialRemoteConfig()
		let refreshed = false
		try {
			refreshed = await this.refreshRemoteConfig()
		} catch (error) {
			// A rejected refresh must degrade to the same fallback logic as a
			// false return: otherwise a filesystem error on the clear path (e.g.
			// EACCES on the remote-config workspace) blocks even unmanaged users
			// from starting sessions with a raw fs error.
			Logger.error("[SdkController] Remote config refresh threw during session gate:", error)
		}
		const activeOrganizationId = this.authService.getActiveOrganizationId()
		if (refreshed) {
			void telemetryService.captureRemoteConfigSessionGate({
				outcome: "refreshed",
				durationMs: Date.now() - startedAt,
				managed: Boolean(activeOrganizationId),
			})
			return
		}

		if (!activeOrganizationId) {
			if (this.stateManager.getGlobalStateKey("lastManagedOrganizationId")) {
				// This install last ran under organization policy, but the current
				// identity could not be resolved (refresh failed and no org was
				// restored — e.g. the API is unreachable). Fail closed rather than
				// starting an unpoliced session.
				void telemetryService.captureRemoteConfigSessionGate({
					outcome: "blocked",
					durationMs: Date.now() - startedAt,
					managed: true,
				})
				throw new Error("Could not verify organization policy. Check your connection and try again.")
			}
			// No organization policy applies to personal or signed-out use; a
			// failed refresh must not block local work.
			void telemetryService.captureRemoteConfigSessionGate({
				outcome: "unmanaged",
				durationMs: Date.now() - startedAt,
				managed: false,
			})
			return
		}

		const bundleOrganizationId = this.remoteConfigBundle?.metadata?.organizationId
		if (bundleOrganizationId === activeOrganizationId) {
			Logger.warn("[SdkController] Remote config refresh failed; starting with last known-good organization policy")
			void telemetryService.captureRemoteConfigSessionGate({
				outcome: "last_known_good",
				durationMs: Date.now() - startedAt,
				managed: true,
			})
			return
		}
		void telemetryService.captureRemoteConfigSessionGate({
			outcome: "blocked",
			durationMs: Date.now() - startedAt,
			managed: true,
		})
		throw new Error("Could not verify organization policy. Check your connection and try again.")
	}

	private createRemoteConfigAwareSessionHost(): Promise<VscodeSessionHost> {
		return VscodeSessionHost.create({
			resolveNotebook: (input) => this.resolveTaskNotebook(input.config.sessionId, input.sessionMetadata),
			resolveAboutYou: (input) => this.resolveAboutYou(input.config.sessionId, input.sessionMetadata),
			resolveSideThread: (input) => this.resolveSideThreadContext(input),
			resolveThreadTranscript: (input) => this.resolveThreadTranscriptContext(input),
			mcpHub: this.mcpHub,
			beforeStartSession: () => this.ensureRemoteConfigForSessionStart(),
			getRemoteConfigIntegration: () => this.remoteConfigCoreIntegration,
		})
	}

	private async performRemoteConfigRefresh(isCurrent: () => boolean): Promise<boolean> {
		const managedBefore = JSON.stringify(this.stateManager.getRemoteConfigSettings())
		const refreshed = await refreshSdkRemoteConfig(this, {
			workspacePath: await this.getRemoteConfigWorkspacePath(),
			isCurrent,
		})
		if (!isCurrent()) {
			return false
		}
		// Remote config may have materialized new workflows/skills/rules under
		// `.cline/remote-config/`. Refresh the watcher so slash-command expansion
		// sees them without waiting on filesystem events.
		await this.refreshUserInstructionWatchers()
		this.rebuildIfManagedSettingsChanged(managedBefore)
		return refreshed
	}

	/** Refreshes run on a timer, so only a real change rebuilds. Without one, sessions hold the old values until the request guard refuses them. */
	private rebuildIfManagedSettingsChanged(managedBefore: string): void {
		if (!useModelSettings(this.stateManager) || JSON.stringify(this.stateManager.getRemoteConfigSettings()) === managedBefore)
			return
		const configuration = this.stateManager.getApiConfiguration()
		this.handleApiConfigurationChanged(configuration, configuration)
	}

	setRemoteConfigAvailable(available: boolean): void {
		this.remoteConfigAvailable = available
	}

	async setRemoteConfigCoreIntegration(integration: PreparedRemoteConfigCoreIntegration | undefined): Promise<void> {
		const previous = this.remoteConfigCoreIntegration
		this.remoteConfigCoreIntegration = integration
		if (previous !== integration) {
			this.remoteConfigRevision += 1
		}
		if (previous && previous !== integration) {
			try {
				await previous.dispose()
			} catch (error) {
				Logger.error("[SdkController] Failed to dispose previous remote config integration:", error)
			}
		}
	}

	async invalidateUserInstructionService(): Promise<void> {
		const userInstructionServicePromise = this.userInstructionService
		this.userInstructionService = undefined
		this.userInstructionServiceRoot = undefined
		if (userInstructionServicePromise) {
			await userInstructionServicePromise.then((service) => service.stop()).catch(() => {})
		}
	}

	async dispose(): Promise<void> {
		for (const editor of this.notebookEditors) editor.dispose()
		this.providerConfigStoreSubscription.dispose()
		// Clear the remote config timer to prevent stale fetches
		if (this.remoteConfigTimer) {
			clearInterval(this.remoteConfigTimer)
			this.remoteConfigTimer = undefined
		}
		if (this.sideThreadPostTimer) {
			clearTimeout(this.sideThreadPostTimer)
			this.sideThreadPostTimer = undefined
		}
		await this.setRemoteConfigCoreIntegration(undefined)
		this.isDisposed = true
		// Writes the runs and gives up this window's lease, so another window can take over its runs.
		await this.automations?.dispose()
		await this.taskHistory.flushMetadataWrites()
		// Tear down the debounced state-post machinery before downstream resources
		// are disposed below — see StatePostDebouncer.dispose().
		await this.statePostDebouncer.dispose()
		await this.invalidateUserInstructionService()
		this.messages.cancelPendingSave()
		// Clear MCP tool list change callback before disposing McpHub
		this.mcpHub?.clearToolListChangeCallback()
		await this.diffEdits.discardAllPreviews("controller dispose")
		await this.clearTask()
		await this.cloud.dispose()
		for (const context of this.taskSessions.values()) {
			context.interactions.clearPending("Controller disposed")
			context.watchdog.stop()
			context.messages.dispose()
		}
		this.taskSessions.clear()
		await this.sessions.dispose("SdkController.dispose")
		await this.taskHistory.dispose()
		await this.taskGroupsWatcher?.close()
		await this.currentBranchWatcher.dispose()
		this.mcpHub?.dispose?.()
		this.messages.dispose()
		await this.sdkTelemetry.dispose()
		Logger.log("[SdkController] Disposed")
	}

	private handleParentSessionReplaced(id: string): void {
		const owner = this.taskSessions.get(id)
		owner?.interactions.clearPending("Parent session replaced")
		if (owner?.turn?.currentPhase === "streaming") owner.turn.set("completed")
		this.sessions.setStatus(id, "done")
		for (const child of this.subagentThreads.values()) {
			if (
				(child.runtimeOwnerTaskId ?? child.parentTaskId) !== id ||
				!["running", "waiting"].includes(this.sessions.sessionStatuses[child.id])
			)
				continue
			const context = this.getTaskSessionContext(child.id)
			context.messages.appendMessages([
				{
					ts: context.translator.nextTs(),
					type: "say",
					say: "error",
					text: "Subagent stopped because its parent session was rebuilt.",
				},
			])
			context.turn.set("error")
			this.sessions.setStatus(child.id, "error")
		}
		void this.postStateToWebview()
	}

	/** Child events are translated once into their own transcript, never into siblings. */
	private handleSubagentEvent(event: CoreSessionEvent): boolean {
		if (event.type === "subagent_input") {
			const context = this.getTaskSessionContext(event.payload.childSessionId)
			context.messages.appendMessages([
				{ ts: context.translator.nextTs(), type: "say", say: "user_feedback", text: event.payload.text },
			])
			void this.postStateToWebview()
			return true
		}
		if (event.type === "subagent") {
			const payload = event.payload
			const owner = this.taskSessions.get(payload.sessionId)
			if (!owner || !this.sessions.getSession(payload.sessionId)) return true
			const immediateParent = Array.from(this.subagentThreads?.values() ?? []).find(
				(child) =>
					(child.runtimeOwnerTaskId ?? child.parentTaskId) === payload.sessionId &&
					child.agentId === payload.parentAgentId,
			)
			const parentTaskId = immediateParent?.id ?? payload.sessionId
			const parent = this.taskSessions.get(parentTaskId)
			const existing = this.subagentThreads?.get(payload.childSessionId)
			const item: HistoryItem = {
				id: payload.childSessionId,
				ts: existing?.ts ?? Date.now(),
				task: payload.prompt,
				tokensIn: existing?.tokensIn ?? 0,
				tokensOut: existing?.tokensOut ?? 0,
				totalCost: existing?.totalCost ?? 0,
				cacheReads: existing?.cacheReads ?? 0,
				cacheWrites: existing?.cacheWrites ?? 0,
				subagentToolCalls: existing?.subagentToolCalls ?? 0,
				lastLine: existing?.lastLine,
				isSubagent: true,
				parentTaskId,
				runtimeOwnerTaskId: payload.sessionId,
				agentId: payload.agentId,
				spawnToolCallId: payload.toolCallId,
				subagentAccess: payload.access,
			}
			this.subagentThreads.set(item.id, item)
			const context = this.getTaskSessionContext(item.id)
			context.mode = payload.access === "write" ? "act" : "plan"
			if (!existing)
				context.messages.appendMessages([
					{ ts: context.translator.nextTs(), type: "say", say: "task", text: payload.prompt },
				])
			context.turn.set(payload.status === "running" ? "streaming" : payload.status === "failed" ? "error" : "completed")
			this.sessions.setStatus(
				item.id,
				payload.status === "running"
					? "running"
					: payload.status === "failed" || payload.status === "cancelled"
						? "error"
						: "done",
			)
			if (payload.status !== "running") {
				owner.interactions?.clearPending("Subagent ended", payload.agentId)
				if (item.lastLine)
					void this.taskHistory.recordLastLine(item.id, item.lastLine).catch((error) => {
						Logger.warn(`Failed to save child preview: ${error}`)
					})
			}
			const spawn = payload.toolCallId ? parent?.translator.getSpawnAgent(payload.toolCallId) : undefined
			if (spawn) {
				if (payload.result) spawn.result = payload.result
				spawn.childSessionId = item.id
				spawn.status =
					payload.status === "running"
						? "running"
						: payload.status === "cancelled"
							? "stopped"
							: payload.status === "failed"
								? "failed"
								: "completed"
				const allDone = parent!.translator
					.getSpawnAgentItems()
					.every((entry) => entry.status !== "running" && entry.status !== "pending")
				parent?.messages?.appendMessages([
					{
						ts: parent!.translator.getSpawnAgentStatusTs(),
						type: "say",
						say: "subagent",
						text: JSON.stringify(parent!.translator.buildSubagentStatus(allDone ? "completed" : "running")),
						partial: !allDone,
					},
				])
			}
			if (payload.detached && payload.usage && payload.status !== "running") {
				owner.messages?.appendMessages([
					{
						ts: owner.translator.nextTs(),
						type: "say",
						say: "subagent_usage",
						text: JSON.stringify({
							source: "subagents",
							tokensIn: payload.usage.inputTokens,
							tokensOut: payload.usage.outputTokens,
							cacheReads: 0,
							cacheWrites: 0,
							cost: payload.usage.totalCost ?? 0,
						}),
					},
				])
			}
			this.taskHistory.invalidateMetadataHistoryCache()
			void this.postStateToWebview()
			return true
		}
		if (event.type !== "agent_event" || !event.payload.event.parentAgentId) return false
		const child = Array.from(this.subagentThreads?.values() ?? []).find(
			(item) =>
				(item.runtimeOwnerTaskId ?? item.parentTaskId) === event.payload.sessionId &&
				item.agentId === event.payload.event.agentId,
		)
		if (!child) return true
		const context = this.getTaskSessionContext(child.id)
		const result = translateSessionEvent(event, context.translator, child.agentId)
		if (event.payload.event.type === "content_start" && event.payload.event.contentType === "tool")
			child.subagentToolCalls = (child.subagentToolCalls ?? 0) + 1
		if (result.usage) {
			child.tokensIn += result.usage.tokensIn
			child.tokensOut += result.usage.tokensOut
			child.totalCost = (child.totalCost ?? 0) + (result.usage.totalCost ?? 0)
			child.cacheReads = (child.cacheReads ?? 0) + (result.usage.cacheReads ?? 0)
			child.cacheWrites = (child.cacheWrites ?? 0) + (result.usage.cacheWrites ?? 0)
		}
		context.messages.appendAndEmit(result.messages, { ...event, payload: { ...event.payload, sessionId: child.id } })
		if (result.turnComplete) context.turn.set(context.translator.wasErrorSeen() ? "error" : "completed")
		void this.postStateToWebview()
		return true
	}

	private async resolveTaskSessionId(conversationId: string): Promise<string> {
		if (this.sessions.getSession(conversationId)) return conversationId
		for (const [id, session] of this.sessions.getSessions()) {
			const record = await session.sdkHost.get(id)
			if (record?.conversationId === conversationId) return id
		}
		throw new Error(`No live task for conversation ${conversationId}`)
	}

	private getTaskSessionContext(id: string, task?: TaskProxy): TaskSessionContext {
		const existing = this.taskSessions.get(id)
		if (existing) {
			if (task) existing.task = task
			return existing
		}
		const session = this.sessions.getSession(id)
		const mode = isCloudSessionId(id)
			? CLOUD_SESSION_MODE
			: (session?.startConfig?.mode ?? (this.stateManager.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act"))
		const translator = new MessageTranslatorState(
			this.homeContext?.translator.getMinter() ?? this.messageTranslatorState.getMinter(),
			() => this.sessions.getSession(id)?.startConfig?.providerId,
			() => context.mode,
			() => this.lastKnownWorkspaceRoot,
			() => this.sessions.getSession(id)?.startConfig?.modelId,
		)
		const turn = new TurnStateTracker(translator.getMinter())
		const messages = new SdkMessageCoordinator({
			getTask: () => context.task,
			getMinter: () => translator.getMinter(),
			// The running session's mode is what the SDK wraps the prompt with.
			getSentMode: () => {
				const mode = this.sessions.getSession(id)?.startConfig?.mode
				return mode === "plan" || mode === "act" ? mode : context.mode
			},
			isFocused: () => this.task?.taskId === id,
			onMessages: (updates) => {
				// A side thread shown beside Main, or a thread in another pane, isn't focused: its rows reach the webview through state.
				if ((this.watchedSideThreads?.has(id) || this.watchedPaneThreads?.has(id)) && this.task?.taskId !== id)
					this.scheduleSideThreadPost()
				const line = updates
					.map(messageLastLine)
					.filter((line) => line !== undefined)
					.at(-1)
				const child = this.subagentThreads?.get(id)
				if (child && line) {
					// The SDK owns child metadata while it runs. Publish its preview live,
					// then persist after the terminal subagent event has saved usage totals.
					child.lastLine = line
					return
				}
				if (line)
					void this.taskHistory
						.recordLastLine?.(id, line)
						.then(() => this.postStateToWebview())
						.catch((error) => {
							Logger.warn(`Failed to save thread preview: ${error}`)
						})
			},
		})
		messages.onSessionEvent((updates, event) => {
			if (event.type === "status" && event.payload.status === "error") setPhase("error")
			if (this.task?.taskId === id) this.sessionEventStream.emitSessionEvents(updates, event)
		})
		const hasActiveTurn = () =>
			turn.currentPhase === "streaming" ||
			turn.currentPhase === "awaiting_approval" ||
			(turn.currentPhase === "awaiting_followup" && this.sessions.getSession(id)?.isRunning === true)
		const setPhase = (phase: TurnPhase, anchorTs?: number) => {
			turn.set(phase, anchorTs)
			if (hasActiveTurn()) watchdog.activity()
			else watchdog.stop()
			this.sessions.setStatus(
				id,
				phase === "awaiting_approval" || (phase === "awaiting_followup" && this.sessions.getSession(id)?.isRunning)
					? "waiting"
					: phase === "streaming"
						? "running"
						: phase === "error"
							? "error"
							: "done",
			)
		}
		const watchdog = new TurnActivityWatchdog(
			() => context.interactions.hasPendingUserDecision(),
			() => {
				if (!hasActiveTurn() || context.cancelled) return
				context.cancelled = true
				translator.setErrorSeen()
				setPhase("error")
				this.sessions.setRunning(false, id)
				messages.appendAndEmit(
					[
						{
							ts: translator.nextTs(),
							type: "ask",
							ask: "api_req_failed",
							partial: false,
							text: "The agent stopped responding for 2 minutes with no pending approval or question. Retry to continue this turn.",
						},
					],
					{ type: "status", payload: { sessionId: id, status: "error" } },
				)
				void this.postStateToWebview()
				const session = this.sessions.getSession(id)
				void session?.sdkHost.abort(id).catch((error) => Logger.warn("Failed to abort stalled turn", error))
			},
		)

		const interactions = new SdkInteractionCoordinator({
			messages,
			onDecisionMessage: (agentId, message) => {
				const child = Array.from(this.subagentThreads?.values() ?? []).find(
					(item) => (item.runtimeOwnerTaskId ?? item.parentTaskId) === id && item.agentId === agentId,
				)
				if (child) {
					message.subagentTaskId = child.id
					message.subagentName = child.task
					this.getTaskSessionContext(child.id).messages.appendAndEmit([{ ...message }], {
						type: "status",
						payload: { sessionId: child.id, status: "running" },
					})
				}
			},
			getSessionId: () => id,
			getMode: () => context.mode,
			getMinter: () => translator.getMinter(),
			postStateToWebview: () => this.postStateToWebview(),
			setTurnPhase: setPhase,
			getCwd: (sessionId) => this.sessions.getSession(sessionId ?? id)?.startConfig?.cwd ?? this.lastKnownWorkspaceRoot,
			onToolApprovalAsk: (request) =>
				this.diffEdits.openForApproval(
					request.toolCallId,
					request.toolName,
					request.input,
					request.sessionId ?? id,
					request.agentId,
				),
			recordApprovedToolMessage: (callId, ts, agentId) => {
				const child = Array.from(this.subagentThreads?.values() ?? []).find(
					(item) => (item.runtimeOwnerTaskId ?? item.parentTaskId) === id && item.agentId === agentId,
				)
				const ownerTranslator = child ? this.getTaskSessionContext(child.id).translator : translator
				ownerTranslator.recordApprovedToolMessageTs(callId, ts)
			},
			recordDeniedToolApproval: (callId, name, reason, agentId) => {
				const child = Array.from(this.subagentThreads?.values() ?? []).find(
					(item) => (item.runtimeOwnerTaskId ?? item.parentTaskId) === id && item.agentId === agentId,
				)
				const ownerTranslator = child ? this.getTaskSessionContext(child.id).translator : translator
				ownerTranslator.recordDeniedToolApproval(callId, name, reason)
				void this.diffEdits.discardPreview(callId)
			},
			shouldAutoApproveTool: (request) => this.approvesWithoutAsking(id, request),
			getOutsideEditApproval: (request) => this.getOutsideEditApproval(id, request),
			prepareScriptApproval: (request, scriptMode) =>
				this.scripts.prepareApproval(
					request,
					scriptMode,
					id,
					this.sessions.getSession(request.sessionId ?? id)?.startConfig?.cwd ?? this.lastKnownWorkspaceRoot,
				),
			completeScriptApproval: (request, approved, trust) => this.scripts.completeApproval(request, approved, trust),
		})
		const events = new SdkSessionEventCoordinator({
			onRuntimeActivity: (event) => {
				watchdog.observe(event)
				if (hasActiveTurn()) watchdog.activity()
			},
			onTurnComplete: () => this.completeNotebookTurn(id),
			sessionId: id,
			messageTranslatorState: translator,
			sessions: this.sessions,
			messages,
			taskHistory: this.taskHistory,
			stateManager: this.stateManager,
			getTask: () => context.task,
			postStateToWebview: () => this.postStateToWebview(),
			setTurnPhase: setPhase,
			getTurnPhase: () => turn.currentPhase,
			getProviderId: () => this.sessions.getSession(id)?.startConfig?.providerId,
			getModelId: () => this.sessions.getSession(id)?.startConfig?.modelId,
			isTurnCancelled: () => context.cancelled,
			onTurnStarted: () => {
				context.cancelled = false
			},
			captureProviderApiError: (event) => this.captureProviderFailure(event),
		})
		const context: TaskSessionContext = {
			task:
				task ??
				createTaskProxy(
					id,
					(text, images, files, decisionId, provenance) =>
						this.askResponse(text, images, files, decisionId, provenance),
					() => this.cancelTask(),
				),
			translator,
			turn,
			messages,
			interactions,
			events,
			watchdog,
			mode,
			cancelled: false,
			apiSelection: session?.apiSnapshot?.selection,
		}
		this.taskSessions.set(id, context)
		if (!this.sessions.getSession(id) && task?.messageStateHandler.getClineMessages().length === 0) setPhase("streaming")
		return context
	}

	/** Subagents execute with their owner's session id; their agent id identifies the visible thread. */
	private isEditSessionVisible(sessionId?: string, agentId?: string): boolean {
		if (!sessionId || !this.task) return false
		const child = Array.from(this.subagentThreads.values()).find(
			(item) => !!agentId && item.agentId === agentId && (item.runtimeOwnerTaskId ?? item.parentTaskId) === sessionId,
		)
		return this.task.taskId === (child?.id ?? sessionId)
	}

	/**
	 * Displayable HistoryItem for a session that is live but absent from
	 * persisted history — Core only writes the record when the first send
	 * lands, so without this a just-backgrounded chat vanishes from the inbox
	 * and cannot be reopened. The title comes from the session's own transcript
	 * (the say:task message emitted at start); cwd fills in at the call site.
	 */
	private liveTaskHistoryItem(taskId: string): HistoryItem | undefined {
		const session = this.sessions.getSession(taskId)
		if (!session) {
			return undefined
		}
		const context = this.taskSessions.get(taskId)
		const taskProxy = this.task?.taskId === taskId ? this.task : context?.task
		const taskMessage = taskProxy?.messageStateHandler
			.getClineMessages()
			.find((message) => message.type === "say" && message.say === "task" && message.text)
		if (!taskMessage?.text) {
			return undefined
		}
		// An automation thread is live from its start. Focusing it must keep the user's mode (its session's plan
		// mode is only there because it never talks to a model), so the item has to say it's one.
		const run = this.automations?.runner.list().find((entry) => entry.threadId === taskId)
		return {
			...(run ? { automation: { runId: run.id, name: run.automation } } : {}),
			id: taskId,
			ts: taskMessage.ts || Date.now(),
			task: taskMessage.text,
			tokensIn: 0,
			tokensOut: 0,
			cacheWrites: 0,
			cacheReads: 0,
			totalCost: 0,
			modelId: session.startConfig?.modelId ?? taskProxy?.api?.getModel?.().id,
			cwdOnTaskInitialization: this.lastKnownWorkspaceRoot,
			taskGroupId: context?.taskGroupId,
		}
	}

	// ---- Slash command + context mention resolution ----

	/**
	 * Lazily create (or rebuild on workspace-root change) the user-instruction
	 * watcher. Pointed at the workspace root so it discovers both local config
	 * (`.clinerules/workflows`, `.cline/workflows`, …) and remote-config files
	 * materialized under `<root>/.cline/remote-config/{workflows,skills,rules}`.
	 *
	 * `workspaceRoot` is resolved by the caller so the memoization check below runs
	 * synchronously on entry — there is no `await` before the assignment, so
	 * concurrent callers cannot create two competing watchers.
	 */
	private ensureUserInstructionService(workspaceRoot: string): Promise<UserInstructionConfigService> {
		// dispose() may have run during an awaited gap in the caller. Don't
		// resurrect a watcher the dispose path will never stop again.
		if (this.isDisposed) {
			return Promise.reject(new Error("Controller disposed"))
		}
		if (this.userInstructionService && this.userInstructionServiceRoot === workspaceRoot) {
			return this.userInstructionService
		}
		// Workspace root changed: stop the previous watcher once it settles.
		const previous = this.userInstructionService
		if (previous) {
			previous.then((service) => service.stop()).catch(() => {})
		}
		this.userInstructionServiceRoot = workspaceRoot
		this.userInstructionService = (async () => {
			const service = createUserInstructionConfigService({
				workflows: { workspacePath: workspaceRoot },
				skills: {
					workspacePath: workspaceRoot,
					includePluginSkills: true,
					cwd: workspaceRoot,
				},
				rules: { workspacePath: workspaceRoot },
			})
			// start() runs the initial scan; await so the snapshot is populated
			// before the first resolveRuntimeSlashCommand call.
			await service.start().catch((error) => {
				Logger.warn("[SdkController] Failed to start user instruction watcher:", error)
			})
			return service
		})()
		return this.userInstructionService
	}

	/**
	 * The user's enabled rules rendered as the SDK renders them into a session's
	 * system prompt, for standalone utility requests (commit message generation)
	 * that don't run through a session. Empty when no rule is enabled or the
	 * rules can't be read — a utility request should still go out without them.
	 *
	 * "Enabled" means what the SDK means by it: the rule file has no
	 * `disabled: true` frontmatter. The Rules panel's on/off toggles are stored
	 * in extension state that the SDK does not read (CLINE-3120), so a rule
	 * switched off there is still sent here — exactly as it is still sent to
	 * chat. Fixing that in one place fixes both.
	 */
	async getRulesForSystemPrompt(): Promise<string> {
		if (this.isDisposed) {
			return ""
		}
		try {
			const workspaceRoot = await this.getWorkspaceRoot()
			const service = await this.ensureUserInstructionService(workspaceRoot)
			return loadRulesForSystemPromptFromRecords(service.listRecords<RuleConfig>("rule"))
		} catch (error) {
			Logger.warn("[SdkController] Failed to load rules for system prompt:", error)
			return ""
		}
	}

	/**
	 * Expand a `/workflow` or `/skill` slash command into its instruction body.
	 * Serves the same purpose as the CLI's `buildUserInputMessage`, but is more
	 * permissive than the SDK's leading-only resolver: it accepts the legacy
	 * `/my-workflow.md` spelling the webview autocomplete inserts, matches
	 * commands mid-message (anything the chat input highlights as a command),
	 * and honors the user's workflow enable/disable toggles. Returns the input
	 * unchanged if no known command matches or expansion fails.
	 */
	private async resolveSlashCommands(text: string, threadId?: string, provenance?: ComposerProvenance): Promise<string> {
		if (this.isDisposed) {
			return text
		}
		try {
			// `/script-name option:value` runs a saved script; it wins over a workflow of the same name.
			// Only the composer's script marker grants a one-run approval; the same text from anywhere
			// else still expands but goes through normal approval.
			const scriptRun = threadId
				? await this.scripts.expandInvocation(text, threadId, provenance?.scriptInvocation)
				: undefined
			if (scriptRun) {
				return scriptRun
			}
			const workspaceRoot = await this.getWorkspaceRoot()
			const service = await this.ensureUserInstructionService(workspaceRoot)
			const remoteWorkflows = this.stateManager.getRemoteConfigSettings()?.remoteGlobalWorkflows ?? []
			const workflowRecords = service.listRecords("workflow").map((record) => ({
				id: record.id,
				name: record.item.name,
				filePath: record.filePath,
			}))
			const disabledWorkflowNames = buildDisabledWorkflowNames({
				records: workflowRecords,
				globalToggles: this.stateManager.getGlobalSettingsKey("globalWorkflowToggles"),
				workspaceToggles: this.stateManager.getWorkspaceStateKey("workflowToggles"),
				remoteToggles: this.stateManager.getGlobalStateKey("remoteWorkflowToggles"),
				remoteAlwaysEnabledNames: remoteWorkflows.filter((workflow) => workflow.alwaysEnabled).map((w) => w.name),
			})
			return expandSlashCommands(text, [...service.listRuntimeCommands(), ...BUILTIN_SLASH_COMMANDS], {
				disabledWorkflowNames,
				workflowRecords,
			})
		} catch (error) {
			Logger.warn("[SdkController] Slash command resolution failed, using raw text:", error)
			return text
		}
	}

	/**
	 * Refresh the user-instruction watcher after remote config is (re)materialized
	 * so newly written workflows/skills/rules are picked up immediately rather than
	 * waiting on filesystem watch events.
	 */
	private async refreshUserInstructionWatchers(): Promise<void> {
		const servicePromise = this.userInstructionService
		if (!servicePromise) {
			return
		}
		try {
			const service = await servicePromise
			await Promise.all([service.refreshType("workflow"), service.refreshType("skill"), service.refreshType("rule")])
		} catch (error) {
			Logger.warn("[SdkController] Failed to refresh user instruction watchers:", error)
		}
	}

	/**
	 * Expand slash commands, then resolve `@` context mentions in user text
	 * before sending to the SDK.
	 *
	 * `parseMentions()` inlines file content (`@/path`), URL content
	 * (`@https://...`), diagnostics (`@problems`), git state (`@git-changes`),
	 * and commit info (`@hash`) into the prompt text. We do this here because
	 * the SDK's own mention enricher only handles simple `@path` file mentions
	 * and does not understand the webview's `@/path` format or special
	 * mentions, so the LLM would otherwise never see the referenced content.
	 */
	private async resolveContextMentions(
		text: string,
		threadId = this.task?.taskId,
		provenance?: ComposerProvenance,
	): Promise<string> {
		// Only what the user explicitly did in the composer (`provenance`) authorizes
		// transcript access or a one-run script grant. `text` also holds quote chips,
		// walkthrough hunks, "Add to Cline" insertions and expanded notes/files/workflows,
		// so nothing is inferred from it; callers without provenance (host-built
		// prompts, task-creation URIs) authorize nothing.
		const authorizedThreads = authorizedThreadIds(provenance)
		// Message tags attach one message each as context; they never touch `authorizedThreads`.
		const messageLinks = messageLinkRefs(provenance)
		const finish = async (resolved: string): Promise<string> =>
			messageLinks.length === 0
				? resolved
				: prependMessageReferences(resolved, await this.resolveMessageReferenceBlocks(messageLinks))
		const withCommands = await this.resolveSlashCommands(text, threadId, provenance)
		let resolved = withCommands

		// Quick check: skip mention parsing if there are no @ mentions
		if (!mentionRegexGlobal.test(withCommands)) {
			return finish(await this.resolveReferenceMentions(withCommands, threadId, authorizedThreads))
		}
		// Reset lastIndex since RegExp.test() advances it for global regexes
		mentionRegexGlobal.lastIndex = 0

		try {
			const route = threadId ? await this.resolveThreadWorktree(threadId) : undefined
			const found = route?.mapping
			// Once the workspace took over the branch, the thread runs (and resolves mentions) there.
			const mapping = found?.takenOver ? undefined : found
			const removed = !found && threadId ? await this.threadWorktrees.removedWorkspace(threadId) : undefined
			const cwd = mapping?.cwd ?? removed?.workspace ?? found?.workspace ?? route?.home ?? (await this.getWorkspaceRoot())
			const urlContentFetcher = new UrlContentFetcher()
			const workspaceManager = mapping
				? await WorkspaceRootManager.fromPaths(mapping.modules.map((module) => module.path))
				: removed || route?.home
					? await WorkspaceRootManager.fromPaths([cwd])
					: await this.ensureWorkspaceManager()
			resolved = await parseMentions(withCommands, cwd, urlContentFetcher, undefined, workspaceManager)
			Logger.log(`[SdkController] Resolved context mentions (${withCommands.length} → ${resolved.length} chars)`)
		} catch (error) {
			Logger.error("[SdkController] Failed to resolve context mentions, using raw text:", error)
		}
		return finish(await this.resolveReferenceMentions(resolved, threadId, authorizedThreads))
	}

	/** Context blocks for the message tags the user attached (links that no longer resolve are skipped). */
	private async resolveMessageReferenceBlocks(links: readonly MessageLinkRef[]): Promise<string[]> {
		const blocks: string[] = []
		for (const link of links) {
			// A reference carried verbatim (an edited message resending the tags it already had)
			// keeps its text: the linked message may be past the rewind point by now.
			// The position goes into the block too, so the sent chip can scroll to the message.
			// A verbatim reference whose position was never stored arrives as messageIndex -1.
			const position =
				link.messageIndex >= 0 ? { messageIndex: link.messageIndex, toolCallId: link.toolCallId, block: link.block } : {}
			if (link.text) {
				blocks.push(
					formatMessageReference({
						threadId: link.threadId,
						threadTitle: link.threadTitle ?? "",
						author: link.author === "user" ? "user" : "assistant",
						text: link.text,
						...position,
					}),
				)
				continue
			}
			try {
				const info = await this.resolveMessageLink(link.threadId, link.messageIndex, {
					toolCallId: link.toolCallId,
					block: link.block,
				})
				if (info.text)
					blocks.push(
						formatMessageReference({
							threadTitle: info.threadTitle,
							text: info.text,
							threadId: link.threadId,
							author: info.author === "user" ? "user" : "assistant",
							...position,
						}),
					)
			} catch (error) {
				Logger.warn(`[SdkController] Failed to resolve message tag for thread ${link.threadId}:`, error)
			}
		}
		return blocks
	}

	private async resolveReferenceMentions(
		text: string,
		threadId: string | undefined,
		authorizedThreads: ReadonlySet<string>,
	): Promise<string> {
		const withNotes = await this.resolveTaskNoteMentions(text, threadId)
		return this.resolveThreadMentions(withNotes, threadId, authorizedThreads)
	}

	/**
	 * `#slug` and cross-task `#<group>/<slug>` mentions. The current task's
	 * notebook resolves first (including staged-but-uncommitted changes);
	 * every other task group is searched after it, most recently updated
	 * first. `<group>` is a group id or its slugified title.
	 */
	private async resolveTaskNoteMentions(text: string, threadId?: string): Promise<string> {
		if (!text.includes("#")) return text
		const notebook = threadId ? await this.resolveTaskNotebook(threadId) : undefined
		const otherGroups = (await this.taskGroupStore.listGroups()).filter((group) => group.id !== notebook?.group.id)
		if (!notebook && otherGroups.length === 0) return text
		const orderedGroups = notebook ? [notebook.group, ...otherGroups] : otherGroups
		return expandTaskNoteMentions(text, async (slug, qualifier) => {
			// A qualified mention tries its group first, then falls back to the
			// global search so a renamed task still resolves.
			const candidates = qualifier
				? [
						...orderedGroups.filter((group) => group.id === qualifier || slugifyNoteName(group.title) === qualifier),
						...orderedGroups,
					]
				: orderedGroups
			for (const group of candidates) {
				const note =
					group.id === notebook?.group.id
						? await notebook!.store.readThreadNote(group.id, notebook!.rootThreadId, slug, threadId!)
						: await this.notebookStore.readNote(group.id, slug, threadId)
				if (!note) continue
				const name = "meta" in note ? note.meta.name : note.name
				return {
					name,
					content: note.content,
					taskTitle: group.id !== notebook?.group.id ? group.title : undefined,
				}
			}
			return undefined
		})
	}

	/**
	 * Threads the user picked from the composer's `thread:` menu. Each picked
	 * thread joins this conversation's allow-list so the grep_threads/read_thread
	 * tools can open it, and its `thread:<id>` token expands to the thread's id
	 * and title (never its transcript). Nothing is derived from the text: a
	 * `thread:<id>` that was not picked stays literal and authorizes nothing.
	 */
	private async resolveThreadMentions(
		text: string,
		threadId: string | undefined,
		authorizedThreads: ReadonlySet<string>,
	): Promise<string> {
		if (authorizedThreads.size === 0) return text
		const known = new Map<string, { id: string; title: string } | undefined>()
		for (const id of authorizedThreads) {
			const item = await this.taskHistory.findHistoryItem(id)
			known.set(id, item ? { id: item.id, title: item.title || item.task } : undefined)
		}
		const resolvedIds = [...known.values()].filter((thread) => thread !== undefined).map((thread) => thread.id)
		if (threadId && resolvedIds.length > 0) {
			const owner = await this.resolveAllowListOwner(threadId)
			this.rememberThreadReferences(owner, resolvedIds)
		}
		if (!text.includes("thread:")) return text
		const { text: resolved } = await expandThreadMentions(text, async (id) => known.get(id), authorizedThreads)
		return resolved
	}

	/**
	 * The thread that owns a conversation's thread-reference allow-list: the
	 * user-facing thread itself, or the root thread for subagent sessions.
	 */
	private async resolveAllowListOwner(threadId: string): Promise<string> {
		const item = await this.taskHistory.findHistoryItem(threadId)
		if (!item) return threadId
		const owner = await resolveNotebookOwner(item, (id) => this.taskHistory.findHistoryItem(id))
		return owner.rootThreadId
	}

	private rememberThreadReferences(ownerThreadId: string, threadIds: string[]): void {
		let allowed = this.referencedThreads.get(ownerThreadId)
		if (!allowed) {
			allowed = new Set()
			this.referencedThreads.set(ownerThreadId, allowed)
		}
		for (const id of threadIds) allowed.add(id)
		void this.taskHistory.addReferencedThreads(ownerThreadId, threadIds).catch((error) => {
			Logger.warn("[SdkController] Failed to persist referenced threads:", error)
		})
	}

	private async isThreadReferenced(ownerThreadId: string, threadId: string): Promise<boolean> {
		if (this.referencedThreads.get(ownerThreadId)?.has(threadId)) return true
		return (await this.taskHistory.getReferencedThreads(ownerThreadId)).includes(threadId)
	}

	/** Aside-only tools and the durable next-turn inbox for every user-facing thread. */
	private async resolveSideThreadContext(input: {
		config: { sessionId?: string }
		sessionMetadata?: Record<string, unknown>
	}): Promise<SideThreadContext | undefined> {
		const sessionId = input.config.sessionId
		if (!sessionId) return undefined
		const saved = await this.taskHistory.findHistoryItem(sessionId)
		const metadata = input.sessionMetadata
		const item = {
			id: sessionId,
			parentTaskId: typeof metadata?.parentTaskId === "string" ? metadata.parentTaskId : saved?.parentTaskId,
			automationStep: automationThreadMetadata(metadata).automationStep ?? saved?.automationStep,
			isSubagent: metadata?.isSubagent === true || !!metadata?.parentAgentId || saved?.isSubagent,
			runtimeOwnerTaskId:
				typeof metadata?.runtimeOwnerTaskId === "string" ? metadata.runtimeOwnerTaskId : saved?.runtimeOwnerTaskId,
		}
		const mainThreadId = await resolveMainThread(item, (id) => this.taskHistory.findHistoryItem(id))
		return {
			sessionId,
			mainThreadId,
			readMessages: async (id) => {
				if (!(await this.taskHistory.findHistoryItem(id))) throw new Error("Main thread no longer exists")
				return this.taskHistory.readSessionMessages(id)
			},
			sendNote: (mainId, sideId, text) => this.saveSideThreadNote(mainId, sideId, text),
			consumeNotes: () => this.taskHistory.consumeSideThreadNotes(sessionId),
		}
	}

	/** Shows a side-thread note in Main at once and holds it for Main's next turn. Never starts a run. */
	private async saveSideThreadNote(mainId: string, sideId: string, text: string): Promise<void> {
		if (!(await this.taskHistory.findHistoryItem(mainId))) throw new Error("Main thread no longer exists")
		const context = this.getTaskSessionContext(mainId)
		if (!context.task.messageStateHandler.getClineMessages().length) {
			context.messages.replaceMessages(await this.taskHistory.getClineMessages(mainId))
		}
		const message: ClineMessage = {
			ts: context.translator.nextTs(),
			type: "say",
			say: "subagent_update",
			partial: false,
			text: sideThreadNoteText(sideId, text),
			sdkMessageIndex: (await this.taskHistory.readSessionMessages(mainId)).length - 1,
		}
		await this.taskHistory.saveSideThreadNote(mainId, message)
		context.messages.emitHookMessage(message)
		await this.postStateToWebview()
	}

	// ---- Side threads (/side, /btw) ----

	/** Side threads the webview shows without focusing them; their own rows go out in state. */
	private watchedSideThreads = new Set<string>()

	private sideThreadPostTimer?: ReturnType<typeof setTimeout>

	/** Streaming rows of a watched side thread reach the webview at most every 200ms (state posts carry Main's rows too). */
	private scheduleSideThreadPost(): void {
		if (this.sideThreadPostTimer) return
		this.sideThreadPostTimer = setTimeout(() => {
			this.sideThreadPostTimer = undefined
			void this.postStateToWebview()
		}, 200)
	}

	watchSideThreads(ids: string[]): void {
		this.watchedSideThreads = new Set(ids.filter(Boolean))
		void this.postStateToWebview()
	}

	/** A watched thread that isn't running, read from disk once per history revision (state posts are frequent). */
	private savedThreadViews?: Map<string, { revision: number; view: SideThreadView }>

	private async buildSideThreadViews(): Promise<SideThreadView[]> {
		const views: SideThreadView[] = []
		const savedViews = (this.savedThreadViews ??= new Map())
		for (const id of savedViews.keys()) if (!this.watchedSideThreads.has(id)) savedViews.delete(id)
		for (const id of this.watchedSideThreads) {
			const context = this.taskSessions.get(id)
			const revision = this.taskHistory.revision
			const saved = context ? undefined : savedViews.get(id)
			if (saved && saved.revision === revision) {
				views.push(saved.view)
				continue
			}
			// A just-started side thread may not be saved yet.
			const item = this.liveTaskHistoryItem(id) ?? (await this.taskHistory.findHistoryItem(id))
			// Only side threads show beside Main; a thread in another pane is a pane view.
			if (!item || !isAsideThread(item)) continue
			const messages = context?.task.messageStateHandler.getClineMessages() ?? (await this.taskHistory.getClineMessages(id))
			const view: SideThreadView = {
				id,
				messages: sideThreadOwnMessages(messages, item.sideForkIndex),
				phase: context?.turn.currentPhase,
			}
			if (context) savedViews.delete(id)
			else if (revision !== undefined) savedViews.set(id, { revision, view })
			views.push(view)
		}
		return views
	}

	// ---- Panes: threads shown in panes other than the focused one ----

	/** Threads the webview shows in unfocused panes; each gets the view the focused thread would. */
	private watchedPaneThreads = new Set<string>()
	/** Each pane thread's own transcript window (the focused thread's is {@link transcriptWindow}). */
	private paneWindows = new Map<string, TranscriptWindow>()
	/** A pane thread that isn't running, read from disk once per history revision. */
	private savedPaneViews = new Map<string, { revision: number; view: PaneThreadView }>()

	watchPaneThreads(ids: string[]): void {
		this.watchedPaneThreads = new Set(ids.filter(Boolean))
		for (const id of this.paneWindows.keys()) if (!this.watchedPaneThreads.has(id)) this.paneWindows.delete(id)
		for (const id of this.savedPaneViews.keys()) if (!this.watchedPaneThreads.has(id)) this.savedPaneViews.delete(id)
		for (const id of this.livePaneViews?.keys() ?? []) if (!this.watchedPaneThreads.has(id)) this.livePaneViews.delete(id)
		void this.postStateToWebview()
	}

	/**
	 * The views of watched threads. The focused thread has none: every pane on it shows the focused
	 * state, so its view would only be sent and dropped (the webview keeps any view it had).
	 */
	private async buildPaneThreadViews(focusedId?: string): Promise<PaneThreadView[]> {
		const views: PaneThreadView[] = []
		const revision = this.taskHistory.revision
		for (const id of this.watchedPaneThreads) {
			if (id === focusedId) continue
			try {
				const view = await this.buildPaneThreadView(id, revision)
				if (view) views.push(view)
			} catch (error) {
				Logger.warn(`[SdkController] Could not build the pane view of ${id}:`, error)
			}
		}
		return views
	}

	/**
	 * A pane thread's own composer, as the focused view would show it there: its mode, its model
	 * pick (a loaded thread's, else what its history says) and the models its session runs.
	 */
	private async paneComposer(id: string): Promise<NonNullable<PaneThreadView["composer"]>> {
		const context = this.taskSessions.get(id)
		const session = this.sessions.getSession(id)
		const mode: Mode =
			context?.mode ??
			(await this.taskHistory.getTaskMode?.(id).catch(() => undefined)) ??
			this.stateManager.getGlobalSettingsKey("mode") ??
			"act"
		const liveSelection = session ? (context?.apiSelection ?? session.apiSnapshot?.selection) : undefined
		let selection = context?.pendingApiSelection ?? liveSelection ?? context?.apiSelection
		if (!selection) {
			const item = await this.taskHistory.findHistoryItem?.(id).catch(() => undefined)
			if (item)
				selection = {
					...captureTaskApiSelection(this.stateManager),
					...resolveTaskApiSelection(this.stateManager, item, mode),
				}
		}
		const nextMessagePick = this.configuredNextMessageSelections?.peek(id, mode)
		return {
			mode,
			composerApiSelection: withNextMessagePick(selection, nextMessagePick, mode),
			composerNextMessageOnly: !!nextMessagePick,
			composerApiConfiguration: selection
				? resolveApiConfigurationForTaskSelection(
						this.stateManager,
						this.stateManager.getApiConfiguration(),
						mode,
						selection,
					)
				: undefined,
			focusedSessionModels: focusedModelsFromSnapshot(session?.apiSnapshot, liveSelection),
		}
	}

	/** A saved thread's history item when it's a subagent's thread. */
	private async savedSubagentItem(id: string): Promise<HistoryItem | undefined> {
		const item = await this.taskHistory.findHistoryItem?.(id).catch(() => undefined)
		return item?.isSubagent ? item : undefined
	}

	/** A saved thread's transcript as opening it shows it (see {@link openedTranscript}). */
	private async openedSavedThread(id: string): Promise<OpenedTranscript | undefined> {
		const item = await this.taskHistory.findHistoryItem(id)
		if (!item) return undefined
		const data = await this.taskHistory.getTaskOpenData(id, item, () => false)
		if (!data) return undefined
		return openedTranscript({
			rawMessages: data.rawMessages,
			isLegacyTask: data.isLegacyTask,
			sessionStatus: data.sessionStatus,
			historyItem: data.historyItem,
			finalize: (rows) => this.messages.finalizeMessagesForSave(rows),
		})
	}

	/** A live pane thread's last view and the cheap key it was built for: unchanged, it isn't built again. */
	private livePaneViews = new Map<
		string,
		{ quickKey: string; view: PaneThreadView; apiSnapshot?: unknown; nextMessagePick?: string }
	>()

	private async buildPaneThreadView(id: string, revision: number | undefined): Promise<PaneThreadView | undefined> {
		const context = this.taskSessions.get(id)
		const child = this.subagentThreads?.get(id)
		const live = !!context || !!child
		const saved = live ? undefined : this.savedPaneViews.get(id)
		if (saved && saved.revision === revision) return saved.view
		const liveRows = context?.task.messageStateHandler.getClineMessages()
		let turnState: TurnState | undefined = context?.turn.get()
		// A subagent's pending approval or question lives with its parent's run, as in the focused view.
		const owner = child ? this.taskSessions.get(child.runtimeOwnerTaskId ?? child.parentTaskId ?? "") : undefined
		const decision = child ? owner?.interactions.getPendingDecision(child.agentId ?? "") : undefined
		const pendingSubagentDecisions = pendingSubagentDecisionsFor(this.subagentThreads, this.taskSessions, id)
		const session = this.sessions.getSession(id)
		const window = this.paneWindows.get(id)
		const last = liveRows?.[liveRows.length - 1]
		// A row updated in place gets a newer seq: the newest one says whether any row changed.
		let maxSeq = 0
		for (const row of liveRows ?? []) if ((row.seq ?? 0) > maxSeq) maxSeq = row.seq ?? 0
		// What can change a live view, read without copying its rows or asking the session anything.
		const quickKey = live
			? [
					liveRows?.length ?? 0,
					maxSeq,
					last?.ts,
					last?.text?.length ?? 0,
					last?.partial ? 1 : 0,
					turnState?.phase,
					turnState?.seq,
					turnState?.anchorTs,
					window?.exportFocus()?.beforeTs,
					decision ? `${decision.id}:${decision.kind}` : "",
					child ? (this.sessions.sessionStatuses[id] ?? "") : "",
					pendingSubagentDecisions.map((entry) => `${entry.taskId}:${entry.kind}:${entry.message.ts}`).join(","),
					session?.isRunning ? 1 : 0,
					context?.mode,
					context?.apiSelection ? JSON.stringify(context.apiSelection) : "",
					context?.pendingApiSelection ? JSON.stringify(context.pendingApiSelection) : "",
				].join(":")
			: ""
		const previous = live ? this.livePaneViews?.get(id) : undefined
		// A running session's queue isn't in its rows: it's read again while the session runs, and the view
		// is built again only when the queue, the session's models or the next-message pick changed.
		const readQueue = (): Promise<QueuedPrompt[]> =>
			session?.isRunning
				? Promise.resolve()
						.then(() => session.sdkHost.pendingPrompts("list", { sessionId: session.sessionId }))
						.catch(() => [])
				: Promise.resolve([])
		const nextMessagePick = live
			? JSON.stringify(this.configuredNextMessageSelections?.peek(id, context?.mode ?? "act") ?? null)
			: undefined
		let queued: QueuedPrompt[] | undefined
		if (previous && previous.quickKey === quickKey) {
			if (!session?.isRunning) return previous.view
			queued = await readQueue()
			const sameQueue =
				queued.map((prompt) => prompt.id).join(",") ===
				(previous.view.queuedPrompts ?? []).map((prompt) => prompt.id).join(",")
			if (sameQueue && previous.apiSnapshot === session.apiSnapshot && previous.nextMessagePick === nextMessagePick) {
				return previous.view
			}
		}
		let rows = liveRows
		if (!rows) {
			// The rows and phase opening it would show: focusing the pane then changes nothing on screen.
			const saved = await this.openedSavedThread(id)
			rows = saved?.rows
			if (saved) turnState = { phase: saved.phase, anchorTs: saved.anchorTs, seq: 0 }
		}
		if (!rows?.length) return undefined
		let subagentView: PaneThreadView["subagentView"] = null
		// A saved subagent thread becomes a child when it's first focused: show it as one before that, so
		// focusing its pane doesn't swap its header and composer for the read-only child view.
		const savedChild = live ? undefined : await this.savedSubagentItem(id)
		if (savedChild) {
			subagentView = {
				parentTaskId: savedChild.parentTaskId ?? "",
				agentId: savedChild.agentId ?? "",
				status:
					this.sessions.sessionStatuses?.[id] ??
					(await this.taskHistory.restoredStatus?.(id).catch(() => undefined)) ??
					"done",
			}
		}
		if (child) {
			if (decision) {
				rows = [...rows.filter((message) => message.ts !== decision.message.ts), decision.message]
				turnState = {
					phase: decision.kind === "approval" ? "awaiting_approval" : "awaiting_followup",
					anchorTs: decision.message.ts,
					seq: turnState?.seq ?? 0,
				}
			}
			subagentView = {
				parentTaskId: child.parentTaskId ?? "",
				agentId: child.agentId ?? "",
				status: decision ? "waiting" : (this.sessions.sessionStatuses[id] ?? "done"),
				pendingDecision: decision?.kind,
			}
		}
		let paneWindow = window
		if (!paneWindow) {
			paneWindow = new TranscriptWindow()
			this.paneWindows.set(id, paneWindow)
		}
		const projected = paneWindow.project(id, rows)
		// A saved thread's rows are read again on the next history change: keep only the window.
		if (!live) paneWindow.forgetRows()
		const queuedPrompts: QueuedPrompt[] = queued ?? (await readQueue())
		// Best effort: without it the pane shows the window's composer.
		const composer = await this.paneComposer(id).catch(() => undefined)
		const composerKey = composer
			? `${composer.mode}:${JSON.stringify(composer.composerApiSelection ?? null)}:${composer.composerNextMessageOnly ? 1 : 0}`
			: ""
		const key = live
			? [
					"live",
					quickKey,
					projected.transcriptWindow.start,
					queuedPrompts.map((prompt) => prompt.id).join(","),
					composerKey,
				].join(":")
			: `saved:${revision}:${rows.length}:${projected.transcriptWindow.start}:${composerKey}`
		const view: PaneThreadView = {
			id,
			key,
			clineMessages: projected.clineMessages,
			transcriptWindow: projected.transcriptWindow,
			turnState,
			queuedPrompts,
			subagentView,
			composer,
			pendingSubagentDecisions,
		}
		if (live) {
			this.savedPaneViews.delete(id)
			this.livePaneViews?.set(id, { quickKey, view, apiSnapshot: session?.apiSnapshot, nextMessagePick })
		} else {
			this.livePaneViews?.delete(id)
			if (revision !== undefined) this.savedPaneViews.set(id, { revision, view })
		}
		return view
	}

	/**
	 * Forks `taskId` at a message into a side thread (/side) or side question (/btw). With
	 * `background`, the first message goes to it without changing the thread on screen;
	 * otherwise the webview opens it and sends as usual.
	 */
	async startSideThread(input: {
		taskId: string
		messageTs: number
		kind: SideThreadKind
		text?: string
		images?: string[]
		files?: string[]
		provenance?: ComposerProvenance
		background?: boolean
	}): Promise<string> {
		const id = await this.forkTaskAt(input.taskId, input.messageTs, { kind: input.kind, title: input.text })
		if (input.background && (input.text?.trim() || input.images?.length || input.files?.length)) {
			await this.sendToSideThread(id, input.text, input.images, input.files, input.provenance)
		}
		return id
	}

	/** Sends to a side thread that may not be on screen. Never touches the focused thread. */
	async sendToSideThread(
		threadId: string,
		prompt?: string,
		images?: string[],
		files?: string[],
		provenance?: ComposerProvenance,
	): Promise<void> {
		const item = await this.taskHistory.findHistoryItem(threadId)
		if (!item || !isAsideThread(item)) throw new Error("Only side threads take messages beside Main")
		await this.titleSideThreadFromFirstMessage(threadId, prompt)
		if (this.task?.taskId === threadId) return this.askResponse(prompt, images, files, undefined, provenance)
		await this.sendToBackgroundThread(threadId, prompt, images, files, provenance)
	}

	private async sendToBackgroundThread(
		threadId: string,
		prompt?: string,
		images?: string[],
		files?: string[],
		provenance?: ComposerProvenance,
	): Promise<void> {
		this.sessions.assertTaskAvailable(threadId)
		const session = this.sessions.getSession(threadId)
		if (!session) throw new Error("This thread isn't running. Open it to continue.")
		if (!prompt?.trim() && !images?.length && !files?.length) return
		await this.taskHistory.markTaskActive(threadId)
		await this.taskHistory.markUserMessage(threadId, prompt)
		const context = this.getTaskSessionContext(threadId)
		const resolved = prompt?.trim() ? await this.resolveContextMentions(prompt, threadId, provenance) : ""
		const live = this.sessions.getSession(threadId)
		if (!live) throw new Error("This thread stopped. Open it to continue.")
		if (live.isRunning) {
			this.sessions.fireAndForgetSend(live.sdkHost, threadId, resolved, images, files, "queue")
		} else {
			context.translator.clearTurnOutcome()
			context.turn.set("streaming")
			context.messages.appendAndEmit(
				[
					{
						ts: Date.now(),
						type: "say",
						say: "user_feedback",
						text: prompt ?? "",
						images,
						files,
						partial: false,
					},
				],
				{ type: "status", payload: { sessionId: threadId, status: "running" } },
			)
			this.sessions.fireAndForgetSend(live.sdkHost, threadId, resolved, images, files)
		}
		await this.postStateToWebview()
	}

	/** A side thread opened from a message is titled from that message until its first own message. */
	private async titleSideThreadFromFirstMessage(threadId: string, prompt?: string): Promise<void> {
		if (!prompt?.trim()) return
		try {
			const item = await this.taskHistory.findHistoryItem?.(threadId)
			if (!item || !isAsideThread(item) || item.title || item.lastUserMessageTs) return
			const task = sideThreadTitle(prompt)
			if (task !== item.task) await this.taskHistory.updateTaskHistoryItem({ ...item, task })
		} catch (error) {
			Logger.warn(`[SdkController] Could not title side thread ${threadId}:`, error)
		}
	}

	/** The user approved a note (Wrap up, or Send to main on a side question). */
	async sendSideThreadNote(threadId: string, text: string): Promise<void> {
		const item = await this.taskHistory.findHistoryItem(threadId)
		if (!item) throw new Error("Side thread not found")
		const mainId = await resolveMainThread(item, (id) => this.taskHistory.findHistoryItem(id))
		if (!mainId) throw new Error("This thread has no main thread to send to")
		const note = text.trim()
		if (!note || note.length > 4000) throw new Error("A note needs 1 to 4000 characters")
		await this.saveSideThreadNote(mainId, threadId, note)
	}

	/** Keep a side question as a side thread, or close one (a running one stops first). */
	async updateSideThread(threadId: string, update: { kind?: SideThreadKind; closed?: boolean }): Promise<void> {
		const item = await this.taskHistory.findHistoryItem(threadId)
		if (!item || !isAsideThread(item)) throw new Error("Side thread not found")
		if (update.closed && this.sessions.getSession(threadId)?.isRunning) {
			await this.sessions
				.getSession(threadId)
				?.sdkHost.abort(threadId)
				.catch((error) => Logger.warn("[SdkController] Failed to stop a closed side thread:", error))
		}
		await this.taskHistory.updateTaskHistoryItem({
			...item,
			...(update.kind ? { sideKind: update.kind } : {}),
			...(update.closed === undefined ? {} : { sideClosedAt: update.closed ? Date.now() : undefined }),
		})
		await this.postStateToWebview()
	}

	/** Mentioned-thread access belongs to the user-facing thread, including for its subagents. */
	private async resolveThreadTranscriptContext(input: {
		config: { sessionId?: string }
	}): Promise<ThreadTranscriptToolsContext | undefined> {
		const sessionId = input.config.sessionId
		if (!sessionId) return undefined
		return {
			resolveOwnerThreadId: (toolContext) => this.resolveAllowListOwner(toolContext.sessionId ?? sessionId),
			isThreadAllowed: (ownerThreadId, threadId) => this.isThreadReferenced(ownerThreadId, threadId),
			listAllowedThreads: async (ownerThreadId) => {
				const persisted = await this.taskHistory.getReferencedThreads(ownerThreadId)
				const ids = [...new Set([...(this.referencedThreads.get(ownerThreadId) ?? []), ...persisted])]
				const threads = await Promise.all(
					ids.map(async (id) => {
						const item = await this.taskHistory.findHistoryItem(id)
						return item ? { id, title: item.title || item.task } : undefined
					}),
				)
				return threads.filter((thread): thread is { id: string; title: string } => thread !== undefined)
			},
			readTranscript: (threadId) => this.taskHistory.readSessionTranscript(threadId),
		}
	}

	// ---- Workspace root resolution ----

	/**
	 * Get the user's workspace root directory.
	 *
	 * In VSCode this resolves to `vscode.workspace.workspaceFolders[0]` via
	 * `HostProvider.workspace.getWorkspacePaths()`. If no workspace folder is
	 * open, it falls back to the SDK's shared chat workspace (see
	 * getNoWorkspaceFallback).
	 * This avoids using the VS Code extension host's `process.cwd()` (often `/`),
	 * which produces invalid SDK workspace metadata with an empty hint.
	 */
	async getWorkspaceRoot(): Promise<string> {
		try {
			const { paths } = await HostProvider.workspace.getWorkspacePaths({})
			const workspaceRoot = paths?.find((workspacePath) => workspacePath.trim().length > 0)
			if (workspaceRoot) {
				this.lastKnownWorkspaceRoot = workspaceRoot
				void this.currentBranchWatcher.setRoot(workspaceRoot).catch(() => {})
				return workspaceRoot
			}
		} catch (error) {
			Logger.warn("[SdkController] Failed to get workspace paths, using the no-workspace fallback:", error)
		}
		this.lastKnownWorkspaceRoot = await this.getNoWorkspaceFallback()
		void this.currentBranchWatcher.setRoot(this.lastKnownWorkspaceRoot).catch(() => {})
		return this.lastKnownWorkspaceRoot
	}

	private noWorkspaceFallbackPromise?: Promise<string>

	/**
	 * Directory used when no workspace folder is open: the SDK's shared chat
	 * workspace (`~/.cline/data/workspaces/chat`, seeded with an AGENTS.md
	 * etiquette file), matching how the desktop app and CLI host sessions
	 * started without a project. Desktop is only a last resort when the chat
	 * workspace cannot be created. Memoized so repeated no-workspace calls
	 * don't re-touch the filesystem.
	 */
	private getNoWorkspaceFallback(): Promise<string> {
		this.noWorkspaceFallbackPromise ??= (async () => {
			try {
				return await ensureChatWorkspace()
			} catch (error) {
				Logger.warn("[SdkController] Failed to prepare the chat workspace, falling back to Desktop:", error)
				// Don't memoize the degraded result; retry the chat workspace next time.
				this.noWorkspaceFallbackPromise = undefined
				return getDesktopDir()
			}
		})()
		return this.noWorkspaceFallbackPromise
	}

	private async getRemoteConfigWorkspacePath(): Promise<string | undefined> {
		try {
			const { paths } = await HostProvider.workspace.getWorkspacePaths({})
			if (!paths.length) {
				return undefined
			}
			return resolveWorkspaceRootPath(paths, paths[0])
		} catch (error) {
			Logger.warn("[SdkController] Failed to get workspace paths for remote config, using global fallback:", error)
			return undefined
		}
	}

	// ---- Session event subscription ----

	/**
	 * Subscribe to session events translated to ClineMessages.
	 * Returns an unsubscribe function.
	 */
	onSessionEvent(listener: SessionEventListener): () => void {
		return this.sessionEventStream.onSessionEvent(listener)
	}

	/**
	 * Get the active API provider for the current mode.
	 */
	private getActiveProviderId(): string | undefined {
		try {
			const modeValue = this.stateManager.getGlobalSettingsKey("mode")
			const mode = modeValue === "plan" ? "plan" : "act"
			const taskId = this.task?.taskId
			const context = taskId ? this.getTaskSessionContext(taskId) : undefined
			const selection = context?.pendingApiSelection ?? context?.apiSelection ?? this.draftApiSelection
			const configured = configuredActiveModel(this.stateManager, mode, selection?.modelSelectionV1)
			if (configured) return configured.providerId
			const apiConfig = this.stateManager.getApiConfiguration()
			return mode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider
		} catch {
			return undefined
		}
	}

	private getTaskModelId(): string | undefined {
		const modelId = this.task?.api?.getModel?.().id?.trim()
		return modelId && modelId !== "unknown" ? modelId : undefined
	}

	private getSessionProviderId(sessionId?: string): string | undefined {
		const activeSession = sessionId ? this.sessions.getSession(sessionId) : this.sessions.getActiveSession()
		if (sessionId && activeSession?.sessionId !== sessionId) {
			return undefined
		}
		const providerId =
			activeSession?.startResult?.manifest?.provider?.trim() || activeSession?.startConfig?.providerId?.trim()
		return providerId && providerId !== "unknown" ? providerId : undefined
	}

	private getSessionModelId(sessionId?: string): string | undefined {
		const activeSession = sessionId ? this.sessions.getSession(sessionId) : this.sessions.getActiveSession()
		if (sessionId && activeSession?.sessionId !== sessionId) {
			return undefined
		}
		const modelId = activeSession?.startResult?.manifest?.model?.trim() || activeSession?.startConfig?.modelId?.trim()
		return modelId && modelId !== "unknown" ? modelId : undefined
	}

	private beginProviderFailureTelemetryTurn(): void {
		this.providerFailureTelemetryTurnGate.beginTurn()
	}

	/**
	 * Check if the active API provider uses Cline account auth for the current mode.
	 */
	private isClineManagedProviderActive(): boolean {
		return isClineManagedProvider(this.getActiveProviderId())
	}

	private captureProviderFailure(event: ProviderFailureTelemetry): void {
		const ulid = event.sessionId ?? this.task?.taskId ?? this.sessions.getActiveSession()?.sessionId
		if (!ulid) {
			return
		}
		if (
			event.failurePhase === PROVIDER_FAILURE_PHASE.STREAMING &&
			!this.providerFailureTelemetryTurnGate.shouldCaptureStreamingFailure()
		) {
			return
		}

		const provider = event.providerId ?? this.getSessionProviderId(event.sessionId) ?? "unknown"
		const model = event.modelId ?? this.getSessionModelId(event.sessionId) ?? this.getTaskModelId() ?? "unknown"
		const clineError = ClineError.transform(event.error, model, provider)

		telemetryService.captureProviderApiError({
			ulid,
			model,
			provider,
			errorMessage: clineError.message || String(event.error),
			errorStatus: clineError.status,
			requestId: clineError.requestId,
			errorType: event.errorType,
			failurePhase: event.failurePhase,
			// Every event here is a failure the user actually saw: transient
			// errors are retried inside the provider layer before any event
			// reaches this adapter, and recoverable in-run notices are filtered
			// out upstream. The legacy extension applies the same
			// surfaced-failures-only rule at its emission sites, so the A/B
			// cohorts compare directly with no query-side filtering.
		})
	}

	private emitClineAuthErrorWithTelemetry(task?: string, sessionId?: string, provenance?: ComposerProvenance): void {
		this.emitClineAuthError(task, provenance)
		this.captureProviderFailure({
			sessionId: sessionId ?? this.task?.taskId,
			error: CLINE_ACCOUNT_AUTH_ERROR_MESSAGE,
			providerId: this.getActiveProviderId(),
			errorType: PROVIDER_FAILURE_ERROR_TYPE.AUTH,
			failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
		})
	}

	/** A cloud start failed before it had a session; the footer's Retry runs the same input again. */
	private offerCloudStartRetry(task: TaskProxy, input: CloudTaskInput): void {
		this.pendingClineAuthRetry = {
			task,
			prompt: input.prompt,
			images: input.images,
			cloudTarget: { repoUrl: input.repoUrl, branch: input.branch },
			hasConversation: false,
		}
	}

	/**
	 * Emit a proper auth error for the 'cline' provider when the user is not
	 * logged in. The message sequence drives ErrorRow to render the
	 * "Sign in to Cline" button.
	 *
	 * Message sequence:
	 *   1. say:'task'           – the user's message text
	 *   2. say:'api_req_started' – opens the API request row
	 *   3. ask:'api_req_failed'  – ClineError JSON → ErrorRow renders auth UI
	 */
	private emitClineAuthError(task?: string, provenance?: ComposerProvenance): void {
		const ts = Date.now()
		const hasConversation = this.task !== undefined
		if (!this.task) {
			this.task = createTaskProxy(
				`auth-error-${ts}`,
				(text?: string, images?: string[], files?: string[], decisionId?: string, provenance?: ComposerProvenance) =>
					this.askResponse(text, images, files, decisionId, provenance),
				() => this.cancelTask(),
			)
		}
		this.pendingClineAuthRetry =
			task === undefined ? undefined : { task: this.task, prompt: task, provenance, hasConversation }

		const clineError = new ClineError(
			{ message: CLINE_ACCOUNT_AUTH_ERROR_MESSAGE, status: 401 },
			undefined, // modelId
			"cline",
		)
		const serializedError = clineError.serialize()

		const failedAskTs = ts + 2
		const messages: ClineMessage[] = [
			{
				ts,
				type: "say",
				say: "task",
				text: task ?? "",
				partial: false,
			},
			{
				ts: ts + 1,
				type: "say",
				say: "api_req_started",
				text: JSON.stringify({
					streamingFailedMessage: serializedError,
				} satisfies ClineApiReqInfo),
				partial: false,
			},
			{
				ts: failedAskTs,
				type: "ask",
				ask: "api_req_failed",
				text: serializedError,
				partial: false,
			},
		]

		this.turnStateTracker.set("error", failedAskTs)

		this.messages.appendAndEmit(messages, {
			type: "status",
			payload: {
				sessionId: this.sessions.getActiveSession()?.sessionId ?? "",
				status: "error",
			},
		})

		this.postStateToWebview().catch(() => {})
	}

	/**
	 * Check if an error message indicates an insufficient credits / balance error
	 * by reshaping it into ClineError format and inspecting the result.
	 */
	private isClineBalanceError(errorMessage: string): boolean {
		try {
			const shaped = JSON.parse(reshapeErrorForWebview({ message: errorMessage }))
			return shaped.code === "insufficient_credits"
		} catch {
			return false
		}
	}

	/**
	 * Emit a balance error for the 'cline' provider when the user has insufficient
	 * credits. Produces the same message sequence as emitClineAuthError so the
	 * webview renders the "Buy Credits" button via CreditLimitError.
	 *
	 * Message sequence:
	 *   1. say:'api_req_started' – streamingFailedMessage holds the ClineError JSON
	 *   2. ask:'api_req_failed'  – ClineError JSON → ErrorRow renders balance UI
	 */
	private emitClineBalanceError(rawErrorMessage: string): void {
		const ts = Date.now()

		// reshapeErrorForWebview extracts structured fields from the SDK error
		// message (which may be plain text or embedded JSON) and produces the
		// ClineError-serialized JSON that the webview's ErrorRow expects.
		const serializedError = reshapeErrorForWebview({
			message: rawErrorMessage,
		})

		const failedAskTs = ts + 1
		const messages: ClineMessage[] = [
			{
				ts,
				type: "say",
				say: "api_req_started",
				text: JSON.stringify({
					streamingFailedMessage: serializedError,
				} satisfies ClineApiReqInfo),
				partial: false,
			},
			{
				ts: failedAskTs,
				type: "ask",
				ask: "api_req_failed",
				text: serializedError,
				partial: false,
			},
		]

		this.turnStateTracker.set("error", failedAskTs)

		this.messages.appendAndEmit(messages, {
			type: "status",
			payload: {
				sessionId: this.sessions.getActiveSession()?.sessionId ?? "",
				status: "error",
			},
		})

		this.postStateToWebview().catch(() => {})
	}

	/** Shared with the walkthrough and checkpoints; patches stay relative to each module. */
	async getThreadWorktreeDiffs(threadId: string) {
		return this.threadWorktrees.exclusive(async () => {
			const { mapping } = await this.resolveThreadWorktree(threadId)
			return mapping ? this.threadWorktrees.diffs(mapping.threadId) : []
		})
	}

	private async createTaskWorktree(id: string, workspace: string, workspaceOff: boolean) {
		validateTaskGroupIdentifier(id, "taskGroupId")
		const task = await this.taskGroupStore.getGroup(id)
		if (!task) throw new Error("This task no longer exists. Choose another task.")
		const mapping = await this.threadWorktrees.create(taskWorktreeKey(id), task.title, workspace, workspaceOff, {
			id,
			beforeCreate: async () => {
				if (!(await this.taskGroupStore.getGroup(id))) throw new Error("This task no longer exists. Choose another task.")
				const members = await this.taskWorktreeMembers(id)
				for (const item of members) {
					if (!(await this.resolveThreadWorktree(item.id)).mapping && (await this.threadWorktrees.sessionBusy(item.id)))
						throw new Error("Wait for the task's threads to finish before creating its worktree.")
				}
			},
		})
		if (!(await matchesTaskWorkspace(mapping, workspace)))
			throw new Error(
				"This task already has a worktree in another workspace. Open that workspace or choose a private worktree.",
			)
		return mapping
	}

	async removeGitWorktree(workspace: string, checkout: string, force: boolean, confirmation?: string) {
		return this.threadWorktrees.removeCheckout(workspace, checkout, force, confirmation, async (mapping) => {
			if (!mapping.taskGroupId) await this.sessions.removeSession(mapping.threadId)
		})
	}

	async threadWorktreeAction(request: ThreadWorktreeActionRequest): Promise<WorktreeActionResult> {
		const workspace = await this.getWorkspaceRoot()
		const data = request.json ? JSON.parse(request.json) : {}
		const groupId = request.taskGroupId || undefined
		if (groupId) validateTaskGroupIdentifier(groupId, "taskGroupId")
		const id = groupId ? taskWorktreeKey(groupId) : request.threadId
		const getMapping = async () =>
			groupId ? this.threadWorktrees.get(id) : id ? (await this.resolveThreadWorktree(id)).mapping : undefined
		const workspaceOff = !!this.stateManager.getWorkspaceStateKey("worktreeToggles")?.disabled
		switch (request.action) {
			case "state": {
				const history = await this.taskHistory.listHistory({ hydrate: false })
				const mapping = await getMapping()
				return {
					state: {
						settings: await this.threadWorktrees.settings(),
						availability: await this.threadWorktrees.availability(workspace, workspaceOff, data.refreshMm === true),
						mapping,
						taskWorktreeElsewhere: !!(groupId && mapping && !(await worktreePath.same(mapping.workspace, workspace))),
						settled: (
							await this.threadWorktrees.settled(
								history.map(sessionHistoryRecordToHistoryItem),
								history.filter((item) => item.status === "completed").map((item) => item.sessionId),
							)
						).filter((m) => m.workspace === workspace && !this.sessions.getSession(m.threadId)?.isRunning),
						...(await this.threadWorktrees.setupHints(workspace)),
					},
				}
			}
			case "createTaskWorktree":
				if (!groupId) throw new Error("Choose a task first.")
				return { mapping: await this.createTaskWorktree(groupId, workspace, workspaceOff) }
			case "configure":
				await this.threadWorktrees.configure(data as Partial<ThreadWorktreeSettings>)
				return {}
			// The fixes an automation's worktree failure links to; each only on the user's click.
			case "openFolder":
				await HostProvider.workspace.openFolder({ path: "", newWindow: false })
				return {}
			case "openSourceControl":
				await HostProvider.workspace.openSourceControlPanel({})
				return {}
			case "initRepository": {
				const folder = (await HostProvider.workspace.getWorkspacePaths({})).paths[0]
				if (!folder) throw new Error("Open a folder first.")
				const reason = (await this.threadWorktrees.availability(folder, workspaceOff, true)).reason
				if (worktreeFix(reason) !== "repository") return {}
				await git(folder, ["init"])
				return {}
			}
			case "workspaceOff":
				this.stateManager.setWorkspaceState("worktreeToggles", { disabled: !!data.disabled })
				await this.stateManager.flushPendingState()
				this.threadWorktrees.invalidateMmWorkspace(workspace)
				return {}
			case "diffs":
				return this.threadWorktrees.exclusive(async () => {
					const mapping = await getMapping()
					return { diffs: mapping ? await this.threadWorktrees.diffs(mapping.threadId) : [] }
				})
			case "open":
			case "openTaskWorkspace": {
				const mapping = await getMapping()
				if (!mapping) throw new Error("There is no worktree to open.")
				const folder = request.action === "openTaskWorkspace" ? mapping.workspace : mapping.cwd
				const opened = await HostProvider.workspace.openFolder({ path: folder, newWindow: true })
				if (!opened.success) throw new Error("Could not open the folder in a new window.")
				return {}
			}
			case "summary": {
				const mapping = await getMapping()
				if (!mapping) throw new Error("There is no worktree to check.")
				const running = await this.threadWorktrees.worktreeBusy(mapping.threadId)
				return {
					summary: {
						...(await this.threadWorktrees.summary(mapping.threadId)),
						taskGroupId: mapping.taskGroupId,
						running,
						settled: mapping.taskGroupId && !running ? await this.isTaskWorktreeSettled(mapping) : undefined,
					},
				}
			}
			case "bring":
			case "undo":
			case "takeOver":
			case "remove": {
				const mapping = await getMapping()
				if (!mapping) throw new Error("There is no worktree to change.")
				if (mapping.threadId !== id || mapping.taskGroupId !== groupId)
					throw new Error(
						mapping.taskGroupId
							? "Manage this worktree from its task."
							: "Manage this worktree from its owner thread.",
					)
				if (groupId && !(await worktreePath.same(mapping.workspace, workspace)))
					throw new Error("Open the task's workspace to change its worktree.")
				const taskWorkspace = groupId ? workspace : undefined
				if (request.action === "bring") return this.threadWorktrees.bring(id, taskWorkspace)
				if (request.action === "undo") return this.threadWorktrees.undo(id, taskWorkspace)
				if (request.action === "takeOver") {
					const result = await this.threadWorktrees.takeOver(id, taskWorkspace)
					if (!groupId && result.mapping?.takenOver) await this.sessions.removeSession(id)
					return result
				}
				// Task threads refresh their cwd on the next turn. Keep the loaded
				// transcripts available, including in other windows.
				const confirmation = request.removalConfirmation ?? (request.confirmed ? "missing" : undefined)
				if (groupId) return this.threadWorktrees.remove(id, confirmation, undefined, taskWorkspace)
				const release = this.sessions.beginTaskDeletion(id)
				try {
					return await this.threadWorktrees.remove(id, confirmation, () => this.sessions.removeSession(id))
				} finally {
					release()
				}
			}
			default:
				throw new Error("Unknown worktree action")
		}
	}

	// ---- Task lifecycle ----

	private homeNavigationRevision = 0

	async initTask(
		prompt?: string,
		images?: string[],
		files?: string[],
		historyItem?: HistoryItem,
		taskSettings?: Partial<Settings>,
		options?: {
			repoUrl?: string
			branch?: string
			background?: boolean
			taskGroupId?: string
			runInWorktree?: boolean
			worktreeScope?: string
			provenance?: ComposerProvenance
			rethrowStartFailure?: boolean
			mode?: Mode
			apiSelection?: TaskApiSelection
			/** A title chosen by the caller (an automation step): no title is generated. */
			title?: string
			onSessionId?: (id: string) => void
			parentTaskId?: string
			automationStep?: HistoryItem["automationStep"]
			waitToSend?: () => boolean | Promise<boolean>
		},
	): Promise<string | undefined> {
		const navigationRevision = this.homeNavigationRevision ?? 0
		const cloudTarget = options?.repoUrl ? { repoUrl: options.repoUrl, branch: options.branch } : undefined
		if (cloudTarget) {
			// Register the cloud start before the first await so a Cancel that
			// arrives while remote config is still loading finds it and stops it.
			// The coordinator moves the turn phase to streaming only once the
			// start is still current and its task view is installed.
			const startCloudTask = this.cloud.beginCloudTask({
				prompt: prompt ?? "",
				images,
				repoUrl: cloudTarget.repoUrl,
				branch: cloudTarget.branch,
			})
			await this.waitForInitialRemoteConfig()
			this.pendingClineAuthRetry = undefined
			return startCloudTask()
		}
		await this.waitForInitialRemoteConfig()
		if (options?.worktreeScope && !isThreadWorkspaceChoice(options.worktreeScope))
			throw new Error("Unknown workspace choice.")
		// A stale pill pick (group deleted between selection and send) starts unfiled.
		if (options?.taskGroupId && !(await this.taskGroupStore.getGroup(options.taskGroupId))) {
			Logger.warn(`[SdkController] initTask: unknown taskGroupId ${options.taskGroupId}, starting unfiled`)
			options = { ...options, taskGroupId: undefined }
		}
		// A new task is starting — the agent is about to stream.
		const taskId = await this.taskStart.initTask(prompt, images, files, historyItem, taskSettings, {
			...options,
			isViewSuperseded: () => (this.homeNavigationRevision ?? 0) !== navigationRevision,
		})
		if (taskId && extractTicketTags(prompt).length) await this.autoTagThread(taskId, prompt)
		// Thread titles run once per new thread (never for resumed ones) when
		// the feature is enabled; failures are logged inside and never block.
		if (taskId && !options?.title?.trim() && !historyItem && prompt?.trim()) {
			// Captured now, from what the new thread actually started with
			// (composer profile/effort overrides and mode included).
			const context = this.taskSessions?.get(taskId)
			const globalMode = this.stateManager?.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act"
			void this.generateThreadTitle(taskId, prompt, {
				mode: context?.mode ?? globalMode,
				selection: context?.apiSelection ? structuredClone(context.apiSelection) : undefined,
			})
		}
		return taskId
	}

	private async generateThreadTitle(taskId: string, prompt: string, thread: ThreadTitleSource): Promise<void> {
		await maybeGenerateThreadTitle(
			{
				store: this.stateManager,
				getTitleState: (id) => this.taskHistory.getThreadTitleState(id),
				applyTitle: async (id, title) => {
					const written = await this.taskHistory.applyGeneratedThreadTitle(id, title)
					if (written) await this.postStateToWebview()
					return written
				},
			},
			taskId,
			prompt,
			thread,
		)
	}

	/** Tags the thread with ticket keys/URLs found in a user message (regex only). Best-effort. */
	private async autoTagThread(taskId: string, text: string | undefined): Promise<void> {
		try {
			if (await this.taskHistory.addAutoTicketTags(taskId, text)) await this.postStateToWebview()
		} catch (error) {
			Logger.warn(`[SdkController] Failed to auto-tag thread ${taskId}:`, error)
		}
	}

	/**
	 * Plan/act mode governing the displayed task. A cloud task always runs in
	 * Act, so its completion rows render as Act output even while the user's
	 * saved local mode is Plan.
	 */
	private getDisplayedTaskMode(): Mode {
		if (this.task && isCloudSessionId(this.task.taskId)) {
			return CLOUD_SESSION_MODE
		}
		return this.stateManager.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act"
	}

	async reinitExistingTaskFromId(taskId: string): Promise<void> {
		if ((await this.taskHistory?.findHistoryItem?.(taskId))?.automation) {
			await this.showTaskWithId(taskId)
			return
		}
		await this.waitForInitialRemoteConfig()
		await this.taskStart.reinitExistingTaskFromId(taskId)
	}

	/**
	 * Stops the focused thread's turn. The thread is the one focused when the request arrived (or
	 * `requestedTaskId`, refused when another thread is focused by then): if focus moves while this
	 * looks the thread up, that thread still stops and the newly focused one keeps running.
	 */
	async cancelTask(requestedTaskId?: string): Promise<void> {
		const id = this.task?.taskId
		if (requestedTaskId && id !== requestedTaskId) throw new Error(THREAD_NOT_FOCUSED)
		const automation = this.automations && id ? await this.automationForThread(id) : undefined
		if (automation) return this.automations.runner.stop(automation.runId)
		// Focus moved during the lookup: stop the thread that asked, never the one now focused.
		if (id && this.task?.taskId !== id) return this.stopBackgroundThread(id)
		const child = this.subagentThreads?.get(id ?? "")
		if (child?.parentTaskId) {
			await this.stopSubagent(child.runtimeOwnerTaskId ?? child.parentTaskId, child.id)
			return
		}
		// Fence first: mark resumable before aborting so any straggler events from the aborted
		// turn land on the wrong side of the UI mode. (Full fence-before-abort epoch bump lands
		// in S6; this sets the authoritative phase now.)
		this.turnStateTracker.set("resumable")
		if (id) this.configuredDeferredSends.delete(id)
		if (this.cloud?.cancelPendingStartFor(this.task)) {
			// The sandbox never started and its record is being deleted, so there is
			// nothing to resume: return to the home view instead of offering Resume Task.
			await this.clearTask()
			return
		}
		await this.taskControl.cancelTask()
	}

	async cancelBackgroundCommand(): Promise<void> {
		stubWarn("cancelBackgroundCommand")
	}

	/**
	 * "Proceed While Running": detach every in-flight foreground terminal
	 * command. Each pending run_commands call returns its partial output plus
	 * the log file path the remaining output is redirected to, and the agent
	 * turn continues while the commands keep running in their terminals.
	 */
	async proceedWhileRunningCommand(): Promise<void> {
		const detached = this.foregroundCommands.proceedWhileRunning()
		if (detached === 0) {
			Logger.warn("[SdkController] proceedWhileRunningCommand: No foreground command is running")
		}
	}

	async cancelQueuedPrompt(promptId: string): Promise<void> {
		const trimmedPromptId = promptId.trim()
		if (!trimmedPromptId) {
			Logger.warn("[SdkController] cancelQueuedPrompt: Missing prompt id")
			return
		}

		const activeSession = this.sessions.getActiveSession()
		if (!activeSession) {
			Logger.warn("[SdkController] cancelQueuedPrompt: No active session")
			return
		}

		const result = await activeSession.sdkHost.pendingPrompts("delete", {
			sessionId: activeSession.sessionId,
			promptId: trimmedPromptId,
		})
		if (!result.removed) {
			Logger.warn(`[SdkController] cancelQueuedPrompt: Prompt not found: ${trimmedPromptId}`)
		}
		await this.postStateToWebview()
	}

	/**
	 * Manually compact (condense) the active task's conversation. Triggered by
	 * the compact button and the `/compact` (alias `/smol`) slash command.
	 * Mirrors the CLI's `/compact` local command: runs an SDK manual compaction
	 * and persists the compaction sidecar so the model's working context is
	 * reduced on the next turn and later resumes.
	 */
	async compactTask(): Promise<void> {
		if (this.automations && (await this.focusedAutomation())) throw new Error("Automation threads don't use model context.")
		if (this.subagentThreads?.has(this.task?.taskId ?? "")) throw new Error("Subagent threads are read-only.")
		await this.compaction.compactTask()
	}

	async clearTask(): Promise<void> {
		this.homeNavigationRevision = (this.homeNavigationRevision ?? 0) + 1
		this.pendingClineAuthRetry = undefined
		// No active task — UI returns to idle (input enabled, no buttons/thinking).
		// A cloud task still provisioning has no SDK session for taskControl to end;
		// stop it here so it cannot re-install its view after the user left.
		this.cloud?.cancelPendingStart()
		await this.taskControl.clearTask()
		this.turnStateTracker.set("idle")
		await this.postStateToWebview(true)
	}

	async handleTaskCreation(prompt: string): Promise<void> {
		await this.initTask(prompt)
	}

	getPendingDecisionId(responseType: "messageResponse" | "yesButtonClicked" | "noButtonClicked"): string | undefined {
		const child = this.subagentThreads?.get(this.task?.taskId ?? "")
		const decision = child
			? this.taskSessions
					.get(child.runtimeOwnerTaskId ?? child.parentTaskId ?? "")
					?.interactions.getPendingDecision(child.agentId ?? "")
			: this.interactions?.getPendingDecision()
		return decision?.kind === (responseType === "messageResponse" ? "question" : "approval") ? decision.id : undefined
	}

	/**
	 * Send a follow-up message to the active session.
	 * This is the "askResponse" equivalent — continues the conversation.
	 *
	 * Like initTask(), this is fire-and-forget: core.send() blocks until
	 * the agent turn completes, but events stream in real-time via the
	 * subscription. We do NOT await the send — the gRPC handler needs to
	 * return immediately so the webview stays responsive.
	 */
	async askResponse(
		prompt?: string,
		images?: string[],
		files?: string[],
		decisionId?: string,
		provenance?: ComposerProvenance,
	): Promise<void> {
		this.followUpFailure = undefined
		const decisionResponseType = this.task?.taskState?.askResponse
		const taskId = this.task?.taskId
		if (
			taskId &&
			(await this.submitAutomationResponse?.(taskId, { text: prompt ?? "", images, files, provenance }, decisionId))
		)
			return
		// Focus moved while this looked the thread up: the response was for the thread that asked.
		if (this.task?.taskId !== taskId) throw new Error(THREAD_NOT_FOCUSED)
		const child = this.subagentThreads?.get(this.task?.taskId ?? "")
		const ownerId = child ? (child.runtimeOwnerTaskId ?? child.parentTaskId) : this.task?.taskId
		const ownerInteractions = ownerId ? this.taskSessions?.get(ownerId)?.interactions : undefined
		const childDecision = ownerInteractions?.getPendingDecisions?.().find((pending) => {
			if (decisionId ? pending.id !== decisionId : pending.id !== ownerInteractions.getPendingDecision()?.id) return false
			return Array.from(this.subagentThreads?.values() ?? []).some(
				(item) =>
					(item.runtimeOwnerTaskId ?? item.parentTaskId) === ownerId &&
					item.agentId === pending.agentId &&
					(!child || item.id === child.id || item.parentTaskId === child.id),
			)
		})
		if (
			childDecision &&
			(childDecision.kind === "question"
				? decisionResponseType === "messageResponse"
				: decisionResponseType === "yesButtonClicked" || decisionResponseType === "noButtonClicked")
		) {
			const responseType = decisionResponseType
			if (
				childDecision.kind === "approval" &&
				(responseType === "yesButtonClicked" || responseType === "noButtonClicked")
			) {
				ownerInteractions!.resolvePendingToolApproval(prompt, responseType, images, files, childDecision.id)
			} else if (childDecision.kind === "question" && responseType === "messageResponse") {
				ownerInteractions!.resolvePendingAskQuestion(prompt, images, files, childDecision.id)
			}
			await this.postStateToWebview()
			return
		}
		if (child) {
			const parent = this.taskSessions.get(child.runtimeOwnerTaskId ?? child.parentTaskId ?? "")
			const decision = parent?.interactions.getPendingDecision(child.agentId ?? "")
			const responseType = decisionResponseType
			if (decisionId && decision?.id !== decisionId) return
			if (decision?.kind === "approval" && (responseType === "yesButtonClicked" || responseType === "noButtonClicked")) {
				parent!.interactions.resolvePendingToolApproval(prompt, responseType, images, files, decision.id)
			} else if (decision?.kind === "question" && responseType === "messageResponse") {
				parent!.interactions.resolvePendingAskQuestion(prompt, images, files, decision.id)
			} else throw new Error("Subagent threads are read-only. Quote into the parent to continue.")
			await this.postStateToWebview()
			return
		}
		if (decisionId && !this.interactions.hasPendingDecision(decisionId)) return
		if (!decisionId) {
			// Capture the projected decision before awaiting metadata writes. A legacy
			// response must not answer a later decision that replaces it while we wait.
			const decision = this.interactions?.getPendingDecision?.()
			const responseType = decisionResponseType
			if (
				decision &&
				(decision.kind === "question" || responseType === "yesButtonClicked" || responseType === "noButtonClicked")
			)
				decisionId = decision.id
		}
		this.sessions.assertTaskAvailable(this.task?.taskId)
		// The sign-in retry answers only the next response to the task that
		// showed the error; a task opened since then does not inherit it.
		const failedStart = this.task && this.failedStarts?.get(this.task)
		const retry = failedStart ?? this.pendingClineAuthRetry
		this.pendingClineAuthRetry = undefined
		if (this.task) this.failedStarts?.delete(this.task)
		if (retry && retry.task === this.task) {
			const askResponse = decisionResponseType
			const startFailureOption = failedStart ? { rethrowStartFailure: true } : {}
			if (askResponse === "yesButtonClicked") {
				await this.initTask(
					retry.prompt,
					images?.length ? images : retry.images,
					files?.length ? files : retry.files,
					undefined,
					undefined,
					{ provenance: retry.provenance, ...startFailureOption, ...retry.cloudTarget },
				)
				return
			}
			// A task that failed before it had a session has nothing to
			// continue, so a prompt typed in the composer starts it again. With
			// attachments but no text, the original prompt is kept.
			if (askResponse === "messageResponse" && !retry.hasConversation) {
				await (prompt?.trim()
					? this.initTask(prompt, images, files, undefined, undefined, {
							provenance,
							...startFailureOption,
							...retry.cloudTarget,
						})
					: this.initTask(retry.prompt, images, files, undefined, undefined, {
							provenance: retry.provenance,
							...retry.cloudTarget,
							...startFailureOption,
						}))
				return
			}
		}
		// Retry carries no text of its own: the message is the one that never got through.
		const failedFollowUp = this.task && this.failedFollowUps?.get(this.task)
		if (this.task) this.failedFollowUps?.delete(this.task)
		if (
			failedFollowUp &&
			decisionResponseType === "yesButtonClicked" &&
			!prompt?.trim() &&
			!images?.length &&
			!files?.length
		) {
			prompt = failedFollowUp.prompt
			images = failedFollowUp.images
			files = failedFollowUp.files
			provenance = failedFollowUp.provenance
		}

		if (this.task && this.cloud?.isCloudSessionId(this.task.taskId) && !this.sessions.getActiveSession()) {
			// No sandbox to send to: still provisioning (only reachable through the
			// extension API, the composer is disabled), expired, or unconfirmed. Refusing the
			// response is itself a turn outcome: the footer holds its Retry claim
			// until the turn phase advances, so set the phase even though it does
			// not change.
			const provisioning = this.cloud.getCurrentTaskInfo()?.status === "provisioning"
			const anchorTs = this.turnStateTracker.get().anchorTs
			const anchor = this.task.messageStateHandler.getClineMessages().find((message) => message.ts === anchorTs)
			const anchoredError =
				anchor?.type === "ask" && anchor.ask === "api_req_failed" ? ClineError.parse(anchor.text) : undefined
			const guidance =
				anchoredError?._error.code === CLOUD_CREATION_UNCONFIRMED_ERROR_CODE ? anchoredError.message : undefined
			this.messages.appendAndEmit(
				[
					{
						ts: Math.max(Date.now(), (anchorTs ?? 0) + 1),
						type: "say",
						say: "error",
						text:
							guidance ??
							(provisioning
								? "The cloud sandbox is still starting. Send your message again once it is running."
								: "This cloud session is no longer running. Start a new cloud task to continue."),
						partial: false,
					},
				],
				{ type: "status", payload: { sessionId: this.task.taskId, status: "error" } },
			)
			if (guidance) this.turnStateTracker.set("error", anchorTs)
			else this.turnStateTracker.set("error")
			await this.postStateToWebview()
			return
		}

		const submittedTaskId = this.task?.taskId
		if (submittedTaskId) await this.taskHistory.markTaskActive(submittedTaskId)
		if (submittedTaskId && (prompt?.trim() || images?.length || files?.length)) {
			// Optional-called: unit tests drive askResponse with partial controller stubs.
			await this.titleSideThreadFromFirstMessage?.(submittedTaskId, prompt)
			await this.taskHistory.markUserMessage(submittedTaskId, prompt)
		}
		if (submittedTaskId && extractTicketTags(prompt).length) await this.autoTagThread(submittedTaskId, prompt)
		this.sessions.assertTaskAvailable(submittedTaskId)
		if (this.task?.taskId !== submittedTaskId || (decisionId && !this.interactions.hasPendingDecision(decisionId))) return
		const turnStateBefore = this.turnStateTracker.get()

		// Answering an ask / continuing after completion / resuming a cancelled task all kick off a
		// new agent turn — move the authoritative phase to "streaming" so the footer shows
		// Thinking + Cancel (and not the stale resumable/completed/awaiting_followup buttons or the
		// scroll-arrow default). Mirrors initTask(). The webview gates turnState by seq, and the
		// session-event coordinator will set the terminal phase (completed/awaiting_followup/error)
		// when this turn ends.
		this.turnStateTracker.set("streaming")
		// Clear the previous turn's completion signal so this new turn's phase is computed fresh.
		this.messageTranslatorState.clearTurnOutcome()
		// The webview only learns the phase through a full state post. Without one here it would
		// keep the stale terminal phase (and hide the thinking indicator) until the first session
		// event of the new turn posts state — a visible delay after every follow-up/approval.
		this.postStateToWebview().catch((error) => {
			Logger.error("[SdkController] Failed to post state after askResponse phase change:", error)
		})
		await this.followups.askResponse(
			prompt,
			images,
			files,
			decisionResponseType,
			turnStateBefore.phase,
			undefined,
			decisionId,
			provenance,
		)
	}

	/** Why the last follow-up never reached a session. Read once, by the RPC that hands the draft back. */
	takeFollowUpFailure(): string | undefined {
		const failure = this.followUpFailure
		this.followUpFailure = undefined
		return failure
	}

	async editMessageAndRegenerate(input: {
		messageTs: number
		text: string
		images?: string[]
		files?: string[]
		restoreWorkspace?: boolean
		provenance?: ComposerProvenance
	}): Promise<void> {
		if (this.subagentThreads?.has(this.task?.taskId ?? "")) throw new Error("Subagent threads are read-only.")
		if (this.automations && (await this.focusedAutomation()))
			throw new Error("Automation messages can't be edited or regenerated.")
		// Reads the mode setting and replaces the session outside the rebuild
		// lock; tracking it makes a concurrent mode toggle wait for the result.
		await this.sessions.trackSessionStart(() => this.performEditMessageAndRegenerate(input))
	}

	private async performEditMessageAndRegenerate(input: {
		messageTs: number
		text: string
		images?: string[]
		files?: string[]
		restoreWorkspace?: boolean
		provenance?: ComposerProvenance
	}): Promise<void> {
		const editedText = input.text.trim()
		if (!editedText && (input.images?.length ?? 0) === 0 && (input.files?.length ?? 0) === 0) {
			throw new Error("Edited message cannot be empty")
		}

		const activeSession = this.sessions.getActiveSession()
		const currentTask = this.task
		if (!currentTask) {
			throw new Error("No active task to edit")
		}
		// The rebuilt conversation below is a local session on this machine's
		// workspace. A cloud task's transcript lives in its sandbox, so rebuilding
		// it here would silently move the task out of the cloud.
		if (isCloudSessionId(currentTask.taskId)) {
			throw new Error("Editing an earlier message is not available for cloud tasks yet.")
		}

		const clineMessages = currentTask.messageStateHandler.getClineMessages()
		const targetIndex = clineMessages.findIndex((message) => message.ts === input.messageTs)
		if (targetIndex === -1) {
			throw new Error("Message to edit was not found")
		}
		const targetMessage = clineMessages[targetIndex]
		if (targetMessage.type !== "say" || (targetMessage.say !== "task" && targetMessage.say !== "user_feedback")) {
			throw new Error("Only user messages can be edited")
		}

		const userOrdinal = clineMessages.slice(0, targetIndex + 1).filter(isVisibleCheckpointUserMessage).length
		const canRestoreWorkspace = getCheckpointRunCountForMessage(clineMessages, targetIndex) !== undefined
		const sourceSessionId = activeSession?.sessionId ?? currentTask.taskId
		let sdkMessages: SdkUserMessage[]
		let tempHost: VscodeSessionHost | undefined
		const sessionHost = activeSession?.sdkHost ?? (tempHost = await this.createRemoteConfigAwareSessionHost())
		try {
			sdkMessages = (await readCurrentMessages(sessionHost, sourceSessionId)) as SdkUserMessage[]
			const sdkTargetIndex = findSdkUserMessageIndexByOrdinal(sdkMessages, userOrdinal)
			if (sdkTargetIndex === -1) {
				throw new Error("Could not map edited message to the conversation history")
			}
			const checkpointRunCount = getSdkCheckpointRunCountForMessageIndex(sdkMessages, sdkTargetIndex)

			const initialMessages = sdkMessages.slice(0, sdkTargetIndex) as Parameters<
				VscodeSessionHost["start"]
			>[0]["initialMessages"]
			const firstUserMessage = sdkMessages.find(
				(message) => message.role === "user" && !!extractSdkUserText(message) && !isSyntheticSdkUserMessage(message),
			)
			const historyTitle =
				userOrdinal === 1
					? editedText
					: extractSdkUserText(firstUserMessage ?? {}) || clineMessages[0]?.text || editedText
			const fallbackCwd = await this.getWorkspaceRoot()
			const [sessionRecord, historyItem] = await Promise.all([
				sessionHost.get(sourceSessionId).catch(() => undefined),
				this.taskHistory.findHistoryItem(currentTask.taskId).catch(() => undefined),
			])
			const workspaceCheckpoint =
				checkpointRunCount === undefined
					? undefined
					: findCheckpointForRun(readSessionCheckpointHistory(sessionRecord), checkpointRunCount)
			if (input.restoreWorkspace && !workspaceCheckpoint) {
				throw new Error("No workspace checkpoint is available for this message")
			}
			const sourceCwd =
				activeSession?.startConfig?.cwd?.trim() ||
				sessionRecord?.cwd?.trim() ||
				sessionRecord?.workspaceRoot?.trim() ||
				historyItem?.cwdOnTaskInitialization?.trim() ||
				fallbackCwd
			if (input.restoreWorkspace) await this.assertCanRestoreThreadWorkspace(sourceSessionId, sourceCwd)
			const cwd = (this.threadWorktrees && (await this.resolveSessionWorkspace(sourceSessionId, sourceCwd))) || sourceCwd
			const mode =
				activeSession?.startConfig?.mode ??
				this.taskSessions?.get(currentTask.taskId)?.mode ??
				(this.stateManager.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act")
			const apiSelection =
				this.taskSessions?.get(currentTask.taskId)?.pendingApiSelection ??
				this.taskSessions?.get(currentTask.taskId)?.apiSelection ??
				activeSession?.apiSnapshot?.selection ??
				historyItem?.apiSelection
			const config = await this.sessionConfigBuilder.build({
				cwd,
				mode,
				prompt: historyTitle,
				...(apiSelection ? { apiSelection } : {}),
				...(activeSession?.apiSnapshot && !this.taskSessions?.get(currentTask.taskId)?.pendingApiSelection
					? { apiConfiguration: activeSession.apiSnapshot.configuration }
					: {}),
			})
			if (usesClineAccountAuth(config.providerId) && !config.apiKey) {
				this.emitClineAuthErrorWithTelemetry(editedText)
				return
			}

			const resolvedPrompt = await this.resolveContextMentions(editedText, undefined, input.provenance)
			const startInput = {
				...buildStartSessionInput(config, { prompt: historyTitle, cwd, mode }),
				initialMessages,
				sessionMetadata: {
					apiSelection: getSessionApiSnapshot(config)?.selection,
					title: historyTitle,
					modelId: config.modelId,
					...threadIdentityMetadata(historyItem),
					...(checkpointRunCount
						? { checkpoint: createRestoredCheckpointMetadata(sessionRecord, checkpointRunCount) }
						: {}),
				},
			}

			if (input.restoreWorkspace) {
				if (activeSession?.isRunning) {
					throw new Error("Wait for the current run to finish before restoring workspace changes")
				}
				if (!canRestoreWorkspace || checkpointRunCount === undefined) {
					throw new Error("Workspace restore is only available for messages that started an agent run")
				}
				await sessionHost.restore({
					sessionId: sourceSessionId,
					checkpointRunCount,
					cwd: sourceCwd,
					restore: {
						messages: false,
						workspace: true,
						omitCheckpointMessageFromSession: true,
					},
				})
			}

			// The edit supersedes the old session — settle any pending tool
			// approval / ask_question exactly like cancelTask does. Without this,
			// the old run stays suspended forever on a promise nothing can
			// resolve, and the stale parked resolver intercepts later responses.
			this.interactions.clearPending("Superseded by an edited message")

			const { startResult, sdkHost } = await this.sessions.startNewSession(startInput)

			this.turnStateTracker.set("streaming")
			this.messageTranslatorState.clearTurnOutcome()
			this.resetMessageTranslatorAndFence()

			const task = createTaskProxy(
				startResult.sessionId,
				(text?: string, images?: string[], files?: string[], decisionId?: string, provenance?: ComposerProvenance) =>
					this.askResponse(text, images, files, decisionId, provenance),
				() => this.cancelTask(),
			)
			this.task = task

			const newHistoryItem = {
				...createHistoryItemFromSession(startResult.sessionId, historyTitle, config.modelId, cwd),
				...(historyItem && isAsideThread(historyItem)
					? {
							parentTaskId: historyItem.parentTaskId,
							forkedAtTs: historyItem.forkedAtTs,
							sideKind: historyItem.sideKind,
						}
					: {}),
				apiSelection: getSessionApiSnapshot(config)?.selection,
			}
			await this.taskHistory.updateTaskHistoryItem(newHistoryItem)

			const visibleMessages = clineMessages.slice(0, targetIndex)
			if (visibleMessages.length > 0) {
				task.messageStateHandler.addMessages(visibleMessages)
			}
			task.messageStateHandler.addMessages([
				{
					ts: Date.now(),
					type: "say",
					say: userOrdinal === 1 ? "task" : "user_feedback",
					text: editedText,
					images: input.images,
					files: input.files,
					partial: false,
				},
			])
			await this.postStateToWebview()

			this.sessions.fireAndForgetSend(sdkHost, startResult.sessionId, resolvedPrompt, input.images, input.files)
		} finally {
			await tempHost?.dispose("editMessageAndRegenerate")
		}
	}

	async restoreCheckpoint(input: { checkpointRunCount: number; restoreType: ClineCheckpointRestore }): Promise<void> {
		if (this.subagentThreads?.has(this.task?.taskId ?? "")) throw new Error("Subagent threads are read-only.")
		if (this.automations && (await this.focusedAutomation())) throw new Error("Automation threads don't have checkpoints.")
		// Reads the mode setting and swaps the session outside the rebuild lock;
		// tracking it makes a concurrent mode toggle wait for the result.
		await this.sessions.trackSessionStart(() => this.performRestoreCheckpoint(input))
	}

	private async performRestoreCheckpoint(input: {
		checkpointRunCount: number
		restoreType: ClineCheckpointRestore
	}): Promise<void> {
		const restoreMessages = input.restoreType === "task" || input.restoreType === "taskAndWorkspace"
		const restoreWorkspace = input.restoreType === "workspace" || input.restoreType === "taskAndWorkspace"
		const checkpointRunCount = Number(input.checkpointRunCount)
		if (!Number.isInteger(checkpointRunCount) || checkpointRunCount < 1) {
			throw new Error("checkpointRunCount must be a positive integer")
		}

		const activeSession = this.sessions.getActiveSession()
		const currentTask = this.task
		if (!activeSession || !currentTask) {
			throw new Error("No active task to restore")
		}
		const sessionRecord = activeSession.startConfig?.cwd
			? undefined
			: await activeSession.sdkHost.get(activeSession.sessionId)
		const sourceCwd =
			activeSession.startConfig?.cwd?.trim() ||
			sessionRecord?.cwd?.trim() ||
			sessionRecord?.workspaceRoot?.trim() ||
			(await this.getWorkspaceRoot())
		if (restoreWorkspace) await this.assertCanRestoreThreadWorkspace(currentTask.taskId, sourceCwd)
		if (activeSession.isRunning) {
			await this.cancelTask()
		}

		const currentMessages = currentTask.messageStateHandler.getClineMessages()
		const target = restoreMessages ? findVisibleCheckpointUserMessageByRun(currentMessages, checkpointRunCount) : undefined
		if (restoreMessages && !target) {
			throw new Error(`Could not find user message for checkpoint run ${checkpointRunCount}`)
		}

		const cwd =
			(restoreMessages && this.threadWorktrees && (await this.resolveSessionWorkspace(currentTask.taskId, sourceCwd))) ||
			sourceCwd
		const mode =
			activeSession?.startConfig?.mode ??
			this.taskSessions?.get(currentTask.taskId)?.mode ??
			(this.stateManager.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act")
		const firstUserMessage = currentMessages.find(isVisibleCheckpointUserMessage)
		const restoredText = target?.message.text ?? ""
		const historyTitle = checkpointRunCount === 1 ? restoredText : firstUserMessage?.text || restoredText
		const apiSelection =
			this.taskSessions?.get(currentTask.taskId)?.pendingApiSelection ??
			this.taskSessions?.get(currentTask.taskId)?.apiSelection ??
			activeSession.apiSnapshot?.selection
		const config = restoreMessages
			? await this.sessionConfigBuilder.build({
					cwd,
					mode,
					prompt: historyTitle,
					...(apiSelection ? { apiSelection } : {}),
					...(activeSession.apiSnapshot && !this.taskSessions?.get(currentTask.taskId)?.pendingApiSelection
						? { apiConfiguration: activeSession.apiSnapshot.configuration }
						: {}),
				})
			: undefined
		if (config && usesClineAccountAuth(config.providerId) && !config.apiKey) {
			this.emitClineAuthErrorWithTelemetry(restoredText)
			return
		}

		const historyItem = config ? await this.taskHistory.findHistoryItem(currentTask.taskId).catch(() => undefined) : undefined
		const startInput = config
			? {
					...buildStartSessionInput(config, { prompt: historyTitle, cwd, mode }),
					sessionMetadata: {
						apiSelection: getSessionApiSnapshot(config)?.selection,
						title: historyTitle,
						modelId: config.modelId,
						...threadIdentityMetadata(historyItem),
					},
				}
			: undefined

		const restored = await this.sessions.restoreActiveSession({
			sessionId: activeSession.sessionId,
			checkpointRunCount,
			cwd: sourceCwd,
			restore: {
				messages: restoreMessages,
				workspace: restoreWorkspace,
				omitCheckpointMessageFromSession: true,
			},
			...(startInput ? { start: startInput } : {}),
		})

		if (!restoreMessages) {
			await this.postStateToWebview()
			return
		}

		if (!restored.sessionId || !restored.startResult || !target) {
			throw new Error("Checkpoint restore did not return a new session")
		}

		this.turnStateTracker.set("idle")
		this.messageTranslatorState.clearTurnOutcome()
		this.resetMessageTranslatorAndFence()

		const task = createTaskProxy(
			restored.sessionId,
			(text?: string, images?: string[], files?: string[], decisionId?: string, provenance?: ComposerProvenance) =>
				this.askResponse(text, images, files, decisionId, provenance),
			() => this.cancelTask(),
		)
		this.task = task

		const newHistoryItem = {
			...createHistoryItemFromSession(restored.sessionId, historyTitle, config?.modelId ?? "", cwd),
			...(historyItem && isAsideThread(historyItem)
				? { parentTaskId: historyItem.parentTaskId, forkedAtTs: historyItem.forkedAtTs, sideKind: historyItem.sideKind }
				: {}),
			apiSelection: getSessionApiSnapshot(config)?.selection,
		}
		await this.taskHistory.updateTaskHistoryItem(newHistoryItem)

		const visibleMessages = currentMessages.slice(0, target.index)
		if (visibleMessages.length > 0) {
			this.messages.replaceMessages(visibleMessages)
		}

		this.checkpointRestoreInput = {
			text: restoredText,
			images: target.message.images ?? [],
			files: target.message.files ?? [],
			sessionId: restored.sessionId,
		}
		await this.postStateToWebview()
	}

	async getWalkthroughAskModel(taskId: string): Promise<ModelPick | null> {
		if (this.task?.taskId !== taskId) throw new Error("Open the requested thread first")
		const session = this.sessions.getSession(taskId)
		const history = await this.taskHistory.findHistoryItem(taskId)
		const selection = this.taskSessions.get(taskId)?.apiSelection ?? session?.apiSnapshot?.selection ?? history?.apiSelection
		const thread = selection?.modelSelectionV1 ?? history?.modelSelectionV1
		const mode = session?.startConfig?.mode ?? this.stateManager.getGlobalSettingsKey("mode")
		const settings = this.stateManager.getGlobalStateKey("modelSettings")
		return settings
			? effectiveThreadPick(settings, mode === "plan" ? thread?.ask : thread?.act, mode === "plan" ? "plan" : "act")
			: null
	}

	async getWalkthroughAskContext(taskId: string) {
		if (this.task?.taskId !== taskId) throw new Error("Open the requested thread first")
		let temporaryHost: VscodeSessionHost | undefined
		const host =
			this.sessions.getSession(taskId)?.sdkHost ?? (temporaryHost = await this.createRemoteConfigAwareSessionHost())
		try {
			return {
				messages: await readCurrentMessages(host, taskId),
				prefix: host.readModelPrefix?.(taskId),
			}
		} finally {
			await temporaryHost?.dispose("walkthroughAsk")
		}
	}

	async getWalkthroughCollectionInput(taskId: string, scope: WalkthroughScope): Promise<CollectionInput> {
		if (this.task?.taskId !== taskId) throw new Error("Open the requested thread first")
		let temporaryHost: VscodeSessionHost | undefined
		const host =
			this.sessions.getSession(taskId)?.sdkHost ?? (temporaryHost = await this.createRemoteConfigAwareSessionHost())
		try {
			const [session, messages, workspace, edits, worktree] = await Promise.all([
				host.get(taskId),
				readCurrentMessages(host, taskId),
				HostProvider.workspace.getWorkspacePaths({}),
				ensureTaskDirectoryExists(taskId).then(readEdits),
				this.resolveThreadWorktree(taskId).then(({ mapping }) => mapping),
			])
			const cwd =
				(worktree && threadRunFolder(worktree)) ||
				session?.cwd ||
				session?.workspaceRoot ||
				(await this.getWorkspaceRoot())
			// An isolated thread's changes live only in its worktree (one per module with mm), not
			// in the user's own workspace folders.
			const isolated = worktree && !worktree.takenOver
			const roots = new Set([cwd, ...(isolated ? worktree.modules.map((module) => module.path) : workspace.paths)])
			if (!isolated) {
				for (const root of [...roots]) {
					try {
						const config = await this.threadWorktrees.mmWorkspace(root)
						for (const module of config?.modules ?? []) roots.add(module.absolutePath)
					} catch (error) {
						Logger.warn("[walkthrough] Could not read mm modules", error)
					}
				}
			}
			return {
				taskId,
				scope,
				messages,
				runSpans: messages.map(getUserRunSpan),
				edits,
				roots: [...roots],
				checkpointRoot: cwd,
				checkpoints: readSessionCheckpointHistory(session),
				endCheckpoints: readSessionCheckpointHistory(session, "end"),
			}
		} finally {
			await temporaryHost?.dispose("walkthroughCollection")
		}
	}

	/**
	 * Diffs the latest checkpoint — snapshotted when the user's last message
	 * started a run — against the current working tree. Returns undefined when
	 * no checkpoint exists (e.g. the workspace is not a git repository).
	 * Throws when there is no task at all.
	 */
	private async computeLatestCheckpointChanges(): Promise<CompareCheckpointResult["diffs"] | undefined> {
		const activeSession = this.sessions.getActiveSession()
		const sessionId = activeSession?.sessionId ?? this.task?.taskId
		if (!sessionId) {
			throw new Error("No active task to show changes for")
		}
		// After a window reload the latest task is shown from history without a
		// live session, so fall back to a temporary host for the comparison.
		let tempHost: VscodeSessionHost | undefined
		const sessionHost = activeSession?.sdkHost ?? (tempHost = await this.createRemoteConfigAwareSessionHost())
		try {
			if (!sessionHost.compareCheckpoint) {
				throw new Error("This session host does not support checkpoint comparison")
			}

			const sessionRecord = await sessionHost.get(sessionId)
			const latestCheckpoint = readSessionCheckpointHistory(sessionRecord).reduce(
				(latest, entry) => (!latest || entry.runCount > latest.runCount ? entry : latest),
				undefined as ReturnType<typeof readSessionCheckpointHistory>[number] | undefined,
			)
			if (!latestCheckpoint) {
				return undefined
			}

			const cwd = sessionRecord?.cwd?.trim() || sessionRecord?.workspaceRoot?.trim() || (await this.getWorkspaceRoot())
			const { diffs } = await sessionHost.compareCheckpoint({
				sessionId,
				checkpointRunCount: latestCheckpoint.runCount,
				cwd,
			})
			return diffs
		} finally {
			await tempHost?.dispose("viewLatestCheckpointChanges")
		}
	}

	/**
	 * Whether Reset Code can restore the workspace from the user message with
	 * the given ts. Answered when the user opens the message for editing, so
	 * the checkpoint written for the latest turn is visible. The message is
	 * mapped to its run the same way editMessageAndRegenerate maps it, so a
	 * positive answer means that edit will find the checkpoint too.
	 *
	 * After a window reload the latest task is shown from history without a
	 * live session; then, as in editMessageAndRegenerate, a temporary host is
	 * created for the read and disposed afterwards.
	 */
	async hasWorkspaceCheckpointForMessage(messageTs: number): Promise<boolean> {
		return (await this.workspaceCheckpointForMessage(messageTs)).exists
	}

	/** Why Reset Code can't restore files for this message although it has a checkpoint; "" when nothing blocks it. */
	async workspaceRestoreBlockForMessage(messageTs: number): Promise<string> {
		return (await this.workspaceCheckpointForMessage(messageTs)).blocked ?? ""
	}

	private async workspaceCheckpointForMessage(messageTs: number): Promise<{ exists: boolean; blocked?: string }> {
		const none = { exists: false }
		const activeSession = this.sessions.getActiveSession()
		const currentTask = this.task
		if (!currentTask) {
			return none
		}
		const clineMessages = currentTask.messageStateHandler.getClineMessages()
		const targetIndex = clineMessages.findIndex((message) => message.ts === messageTs)
		if (targetIndex === -1 || getCheckpointRunCountForMessage(clineMessages, targetIndex) === undefined) {
			return none
		}
		const userOrdinal = clineMessages.slice(0, targetIndex + 1).filter(isVisibleCheckpointUserMessage).length
		const sessionId = activeSession?.sessionId ?? currentTask.taskId
		let tempHost: VscodeSessionHost | undefined
		try {
			const sessionHost = activeSession?.sdkHost ?? (tempHost = await this.createRemoteConfigAwareSessionHost())
			const [sessionRecord, sdkMessages] = await Promise.all([
				sessionHost.get(sessionId),
				readCurrentMessages(sessionHost, sessionId) as Promise<SdkUserMessage[]>,
			])
			const cwd =
				activeSession?.startConfig?.cwd?.trim() ||
				sessionRecord?.cwd?.trim() ||
				sessionRecord?.workspaceRoot?.trim() ||
				(this.threadWorktrees
					? (await this.taskHistory.findHistoryItem(currentTask.taskId))?.cwdOnTaskInitialization?.trim() ||
						(await this.getWorkspaceRoot())
					: undefined)
			const blocked = cwd ? await this.workspaceRestoreBlock(sessionId, cwd) : undefined
			if (blocked) return { exists: false, blocked }
			const sdkIndex = findSdkUserMessageIndexByOrdinal(sdkMessages, userOrdinal)
			if (sdkIndex === -1) {
				return none
			}
			const runCount = getSdkCheckpointRunCountForMessageIndex(sdkMessages, sdkIndex)
			return {
				exists:
					runCount !== undefined &&
					findCheckpointForRun(readSessionCheckpointHistory(sessionRecord), runCount) !== undefined,
			}
		} catch (error) {
			Logger.debug(`[SdkController] Failed to resolve workspace checkpoint for message ${messageTs}: ${error}`)
			return none
		} finally {
			try {
				await tempHost?.dispose("workspaceCheckpointForMessage")
			} catch (error) {
				Logger.debug(`[SdkController] Failed to dispose workspace checkpoint host: ${error}`)
			}
		}
	}

	/**
	 * Gates the "View Changes" button on the completion row: the number of
	 * files changed since the latest checkpoint, or 0 when nothing can be
	 * compared (no task, no checkpoint, comparison failure).
	 */
	async getLatestCheckpointChangesCount(): Promise<number> {
		try {
			return (await this.computeLatestCheckpointChanges())?.length ?? 0
		} catch (error) {
			Logger.debug(`[SdkController] Failed to count latest checkpoint changes: ${error}`)
			return 0
		}
	}

	/**
	 * "View Changes" on the completion row: opens a multi-file diff of
	 * everything that changed between the latest checkpoint — snapshotted when
	 * the user's last message started this run — and the current working tree.
	 */
	async viewLatestCheckpointChanges(): Promise<void> {
		const diffs = await this.computeLatestCheckpointChanges()
		if (diffs === undefined) {
			HostProvider.window.showMessage({
				type: ShowMessageType.INFORMATION,
				message: "No checkpoint was taken for this task. Checkpoints require the workspace to be a git repository.",
			})
			return
		}
		if (diffs.length === 0) {
			HostProvider.window.showMessage({
				type: ShowMessageType.INFORMATION,
				message: "No file changes found since your last message.",
			})
			return
		}

		await HostProvider.diff.openMultiFileDiff({
			title: "Changes since your last message",
			diffs: diffs.map((diff) => ({
				filePath: diff.filePath,
				leftContent: diff.leftContent,
				rightContent: diff.rightContent,
			})),
		})
	}

	/**
	 * Focuses a retained live task, or loads a persisted task for viewing.
	 * Other sessions keep running with their own transcript and approvals.
	 * The coordinator allocates its selection generation before the history
	 * lookup, so a stalled lookup cannot replace a newer user selection.
	 */

	async showTaskWithId(taskId: string): Promise<TaskResponse> {
		this.sessions.assertTaskAvailable(taskId)
		const cloud = this.cloud?.isCloudSessionId(taskId)
		const timing = cloud ? undefined : beginOpenTiming(taskId)
		try {
			const historyItem = cloud
				? await this.cloud.openCloudTask(taskId)
				: await this.taskControl.showTaskWithId(taskId, timing)
			if (!historyItem) {
				throw new Error(`Task not found in history: ${taskId}`)
			}
			// A thread opened from history is saved: note it, so a delete in another window can be told apart.
			void this.leaveThreadDeletedElsewhere().catch(() => {})
			if (historyItem.automation) await this.automations.runner.markSeen(historyItem.automation.runId)
			if (cloud && (await this.refreshOpenNotebookRows(taskId))) await this.postStateToWebview()
			timing?.step("after")
			timing?.finish()
			return historyItemToTaskResponse(historyItem)
		} catch (error) {
			timing?.finish("failed")
			throw error
		}
	}

	private async refreshOpenNotebookRows(taskId: string): Promise<boolean> {
		const context = this.taskSessions.get(taskId)
		if (!context || this.task?.taskId !== taskId) return false
		const task = context.task
		const pending = await Promise.all(
			(await this.notebookStore.listPending(taskId)).map((review) => this.notebookStore.reviewDiffs(review, taskId)),
		)
		if (this.task !== task) return false
		const current = task.messageStateHandler.getClineMessages()
		if (!pending.length && !current.some((row) => row.say === "notebook_changes")) return false
		context.messages.replaceMessages(restoreNotebookChanges(current, taskId, pending, () => context.translator.nextTs()))
		return true
	}

	// ---- Mode switching ----

	async togglePlanActMode(
		modeToSwitchTo: Mode,
		chatContent?: ChatContent,
		options?: { continueAnswer?: boolean },
	): Promise<boolean> {
		if (this.subagentThreads?.has(this.task?.taskId ?? "")) throw new Error("Subagent threads are read-only.")
		if (this.automations && (await this.focusedAutomation())) throw new Error("Set Ask or Act on the automation's steps.")
		const taskId = this.task?.taskId
		const hadLiveSession = taskId ? !!this.sessions.getSession(taskId) : false
		const result = await this.mode.togglePlanActMode(modeToSwitchTo, chatContent, options)
		// Live mode changes are committed by onModeRebuilt inside the transition
		// lock. A history-only task has no session to rebuild, so commit its mode
		// after the coordinator completes the global mode change.
		if (!hadLiveSession && taskId && this.task?.taskId === taskId) {
			const mode = this.sessions.getSession(taskId)?.startConfig?.mode ?? this.stateManager.getGlobalSettingsKey("mode")
			if (mode === "plan" || mode === "act") {
				this.getTaskSessionContext(taskId).mode = mode
				this.recordTaskApiSelection(taskId)
				await this.taskHistory.setTaskMode(taskId, mode)
			}
		}
		return result
	}

	// ---- Telemetry ----

	async updateTelemetrySetting(telemetrySetting: TelemetrySetting): Promise<void> {
		setTelemetryOptOutGlobally(telemetrySetting === "disabled", { telemetry: this.sdkTelemetry.telemetry })
		// Mirror to StateManager for existing VS Code services during the transition.
		this.stateManager.setGlobalState("telemetrySetting", telemetrySetting)
		await this.postStateToWebview()
	}

	// ---- Auth callbacks ----

	async handleSignOut(): Promise<void> {
		const sessionProviderId = this.getSessionProviderId() ?? this.getActiveProviderId()
		// Capture before deauth nulls the auth info, so the per-org config cache
		// (which can hold enterprise secrets) is actually deleted on sign-out.
		const organizationId = this.authService.getActiveOrganizationId() ?? undefined
		await this.taskControl.cancelClineTaskOnSignOut(isClineManagedProvider(sessionProviderId))
		if (this.task && this.cloud?.isCloudSessionId(this.task.taskId)) {
			await this.clearTask()
		}
		await this.cloud.reset(() => this.authService.handleDeauth(LogoutReason.USER_INITIATED))
		// Invalidate BEFORE clearing: a refresh that already fetched under the
		// signed-in identity must not republish the policy (and re-create the
		// secret-bearing caches) after the clear. The clear itself runs under the
		// same publication lock refreshes use, so it cannot interleave either.
		this.remoteConfigRefreshCoordinator.invalidate()
		const managedBefore = JSON.stringify(this.stateManager.getRemoteConfigSettings())
		await clearSdkRemoteConfig(this, {
			workspacePath: await this.getRemoteConfigWorkspacePath(),
			organizationId,
		})
		this.rebuildIfManagedSettingsChanged(managedBefore)
		await this.postStateToWebview()
	}

	async handleOcaSignOut(): Promise<void> {
		await this.ocaAuthService.handleDeauth(LogoutReason.USER_INITIATED)
		await this.postStateToWebview()
	}

	async handleAuthCallback(customToken: string, provider: string | null = null): Promise<void> {
		await this.authService.handleAuthCallback(customToken, provider ?? "cline")
		// Fetch remote config immediately after login so enterprise policies
		// (provider lockdown, MCP servers, OTel, etc.) are applied right away.
		await this.refreshRemoteConfig()
		await this.postStateToWebview()
	}

	async handleOcaAuthCallback(code: string, state: string): Promise<void> {
		await this.ocaAuthService.handleAuthCallback(code, state)
		await this.postStateToWebview()
	}

	// ---- Provider auth callbacks ----

	private persistProviderApiKeyFromState(provider: string): void {
		// The sign-in went to the connection's keychain entry; the old provider store has nothing to persist.
		if (configuredActiveModel(this.stateManager, "act")) return
		const providerId = parseProviderId(provider)
		const apiKey = this.providerConfigStore.read(providerId).apiKey

		if (!apiKey) {
			Logger.warn(`[SdkController] No API key found after ${provider} auth callback`)
			return
		}

		this.providerConfigStore.write(providerId, { apiKey })
	}

	async handleOpenRouterCallback(code: string): Promise<void> {
		await this.authService.handleOpenRouterCallback(code, this)
		this.persistProviderApiKeyFromState("openrouter")
		await this.postStateToWebview()
	}

	async handleRequestyCallback(code: string): Promise<void> {
		await this.authService.handleRequestyCallback(code, this)
		this.persistProviderApiKeyFromState("requesty")
		await this.postStateToWebview()
	}

	async handleHicapCallback(code: string): Promise<void> {
		await this.authService.handleHicapCallback(code, this)
		this.persistProviderApiKeyFromState("hicap")
		await this.postStateToWebview()
	}

	async getModelSelectionDependencies() {
		const { backgroundSelectionDependencies } = await import("./model-settings/background")
		const records = await this.taskHistory.listAllLocalHistory()
		const history = records.map(sessionHistoryRecordToHistoryItem)
		const add = (id: string, selection: TaskApiSelection | undefined) => {
			if (selection) history.push({ id, modelSelectionV1: selection.modelSelectionV1 } as (typeof history)[number])
		}
		add("home:draft", this.draftApiSelection)
		for (const [id, context] of this.taskSessions) {
			add(`${id}:live`, context.apiSelection)
			add(`${id}:pending`, context.pendingApiSelection)
		}
		history.push(...(this.configuredNextMessageSelections.snapshot() as typeof history))
		history.push(...(backgroundSelectionDependencies(this.stateManager) as unknown as typeof history))
		return history
	}

	async getTaskHistory(request: GetTaskHistoryRequest): Promise<TaskHistoryArray> {
		const { favoritesOnly, currentWorkspaceOnly, searchQuery, sortBy, cloudOnly } = request
		const limit = request.limit > 0 ? Math.min(request.limit, 100) : 50
		const offset = request.offset > 0 ? request.offset : 0
		const workspacePath = currentWorkspaceOnly ? await this.getWorkspaceRoot() : undefined
		// Cloud tasks are a small minority of the merged list, so page them after
		// filtering: a page cut from the merged list first can hold none of them
		// while cloud tasks exist further down. Other filters keep the cheaper
		// pre-filter pagination the local-only history has always used.
		const paginateAfterFilter = !!cloudOnly
		const sessionHistory = await this.taskHistory.listHistory(
			paginateAfterFilter ? { hydrate: false } : { hydrate: false, limit: limit + 1, offset },
		)

		let filteredTasks = sessionHistory.filter((item) => {
			const ts = dateStringToTimestamp(item.updatedAt ?? item.endedAt ?? item.startedAt)
			const task = metadataString(item.metadata, "title") ?? item.prompt ?? ""

			if (!ts || !task) {
				return false
			}

			const isFavorited =
				metadataBoolean(item.metadata, "isFavorited") ?? metadataBoolean(item.metadata, "is_favorited") ?? false
			if (favoritesOnly && !isFavorited) {
				return false
			}

			if (cloudOnly && metadataString(item.metadata, "executionTarget") !== "cloud") {
				return false
			}

			if (currentWorkspaceOnly && workspacePath) {
				const sessionWorkspacePath = item.cwd ?? item.workspaceRoot
				if (!sessionWorkspacePath || !arePathsEqual(sessionWorkspacePath, workspacePath)) {
					return false
				}
			}

			return true
		})

		if (searchQuery) {
			const query = searchQuery.toLowerCase()
			filteredTasks = filteredTasks.filter((item) => {
				const task = metadataString(item.metadata, "title") ?? item.prompt ?? ""
				return task.toLowerCase().includes(query)
			})
		}

		filteredTasks.sort((a, b) => {
			switch (sortBy) {
				case "oldest":
					return sessionRecordActivityTs(a) - sessionRecordActivityTs(b)
				case "mostExpensive":
					return (metadataNumber(b.metadata, "totalCost") ?? 0) - (metadataNumber(a.metadata, "totalCost") ?? 0)
				case "mostTokens":
					return (
						(metadataNumber(b.metadata, "tokensIn") ?? 0) +
						(metadataNumber(b.metadata, "tokensOut") ?? 0) +
						(metadataNumber(b.metadata, "cacheWrites") ?? 0) +
						(metadataNumber(b.metadata, "cacheReads") ?? 0) -
						((metadataNumber(a.metadata, "tokensIn") ?? 0) +
							(metadataNumber(a.metadata, "tokensOut") ?? 0) +
							(metadataNumber(a.metadata, "cacheWrites") ?? 0) +
							(metadataNumber(a.metadata, "cacheReads") ?? 0))
					)
				default:
					return sessionRecordActivityTs(b) - sessionRecordActivityTs(a)
			}
		})

		if (paginateAfterFilter) filteredTasks = filteredTasks.slice(offset)
		const hasMore = paginateAfterFilter ? filteredTasks.length > limit : sessionHistory.length > limit
		const pageItems = filteredTasks.slice(0, limit)
		// A nested thread lists under its parent's task, even when the parent is on another page.
		const effectiveGroups = new Map<string, string | undefined>()
		for (const record of pageItems) {
			const item = sessionHistoryRecordToHistoryItem(record)
			if (item.parentTaskId && !item.isSubagent) {
				effectiveGroups.set(
					item.id,
					await resolveEffectiveTaskGroupId(item, (id) => this.taskHistory.findHistoryItem(id)),
				)
			}
		}
		const tasks = pageItems.map((item) => {
			const metadata = item.metadata
			return {
				id: item.sessionId,
				task: formatDisplayUserInput(metadataString(metadata, "title") ?? item.prompt ?? ""),
				ts: sessionRecordActivityTs(item),
				isFavorited: metadataBoolean(metadata, "isFavorited") ?? metadataBoolean(metadata, "is_favorited") ?? false,
				isSettled: metadataBoolean(metadata, "isSettled"),
				settledAt: metadataNumber(metadata, "settledAt") || undefined,
				isStashed: metadataBoolean(metadata, "isStashed"),
				stashedAt: metadataNumber(metadata, "stashedAt") || undefined,
				lastLine: sessionHistoryRecordToHistoryItem(item).lastLine,
				parentTaskId: metadataString(metadata, "parentTaskId"),
				forkedAtTs: metadataNumber(metadata, "forkedAtTs") || undefined,
				size: metadataNumber(metadata, "size") ?? 0,
				totalCost: metadataNumber(metadata, "totalCost") ?? 0,
				tokensIn: metadataNumber(metadata, "tokensIn") ?? 0,
				tokensOut: metadataNumber(metadata, "tokensOut") ?? 0,
				cacheWrites: metadataNumber(metadata, "cacheWrites") ?? 0,
				cacheReads: metadataNumber(metadata, "cacheReads") ?? 0,
				modelId: item.model || metadataString(metadata, "modelId") || "",
				apiProvider: item.provider ?? "",
				title: metadataString(metadata, "threadTitle") ?? "",
				taskGroupId: effectiveGroups.has(item.sessionId)
					? (effectiveGroups.get(item.sessionId) ?? "")
					: (metadataString(metadata, "taskGroupId") ?? ""),
				isLegacy:
					metadataBoolean(metadata, "legacyTask") === true ||
					metadataBoolean(metadata, "migratedFromLegacyTask") === true,
				executionTarget: metadataString(metadata, "executionTarget") ?? "",
				cloudStatus: metadataString(metadata, "cloudStatus") ?? "",
				cloudRepoUrl: metadataString(metadata, "repoUrl") ?? "",
				cloudBranch: metadataString(metadata, "branch") ?? "",
				cloudUsageAvailable: metadataBoolean(metadata, "usageAvailable") ?? false,
			}
		})

		if (offset === 0 && !favoritesOnly && this.task?.taskId && !tasks.some((task) => task.id === this.task?.taskId)) {
			const taskMessage = this.task.messageStateHandler
				.getClineMessages()
				.find((message) => message.type === "say" && message.say === "task" && message.text)
			const matchesSearch = !searchQuery || taskMessage?.text?.toLowerCase().includes(searchQuery.toLowerCase())
			const currentCloudTask = this.cloud?.getCurrentTaskInfo()
			if (taskMessage?.text && matchesSearch && (!cloudOnly || currentCloudTask)) {
				tasks.unshift({
					id: this.task.taskId,
					task: formatDisplayUserInput(taskMessage.text),
					ts: taskMessage.ts || Date.now(),
					isFavorited: false,
					isSettled: undefined,
					settledAt: undefined,
					isStashed: undefined,
					stashedAt: undefined,
					lastLine: undefined,
					parentTaskId: undefined,
					forkedAtTs: undefined,
					size: 0,
					totalCost: 0,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					modelId: this.task.api?.getModel?.().id ?? "",
					apiProvider: "",
					title: "",
					taskGroupId: (await this.taskHistory.findHistoryItem(this.task.taskId))?.taskGroupId ?? "",
					isLegacy: false,
					executionTarget: currentCloudTask ? "cloud" : "",
					cloudStatus: currentCloudTask?.status ?? "",
					cloudRepoUrl: currentCloudTask?.repoUrl ?? "",
					cloudBranch: currentCloudTask?.branch ?? "",
					cloudUsageAvailable: false,
				})
			}
		}

		return TaskHistoryArray.create({ tasks: tasks.slice(0, limit), hasMore })
	}

	resolveCloudSessionStatuses(sessionIds: Iterable<string>) {
		return this.cloud.resolveStatuses(sessionIds)
	}

	refreshClinePassSubscription(): Promise<void> {
		return this.cloud.refreshClinePassSubscription()
	}

	invalidateTaskHistoryCache(): void {
		this.taskHistory.invalidateCache()
	}

	async exportTaskWithId(id: string): Promise<void> {
		const taskDirPath = await this.taskHistory.getTaskDirPath(id)
		if (!taskDirPath) {
			throw new Error(`Task not found in history: ${id}`)
		}

		await fs.access(taskDirPath)
		Logger.log(`[EXPORT] Opening task directory: ${taskDirPath}`)
		const open = (await import("open")).default
		await open(taskDirPath)
	}

	async describeAutomationDeletion(threadId: string): Promise<string | undefined> {
		const runId = (await this.taskHistory.findHistoryItem(threadId))?.automation?.runId
		if (!runId) return undefined
		const records = await this.taskHistory.listHistory({ hydrate: false })
		const count = records.filter((record) => automationThreadMetadata(record.metadata).automationStep?.runId === runId).length
		await this.automations.runner.load()
		const run = this.automations.runner.list().find((entry) => entry.id === runId)
		const items = run?.steps.some((step) => step.items?.some((item) => item.runId))
		const suffix = items ? " For each item threads stay in their own tasks." : ""
		return `Deletes the automation and its ${count} step ${count === 1 ? "thread" : "threads"}.${suffix}`
	}

	async deleteTaskFromState(id: string): Promise<HistoryItem[]> {
		return this.deleteTasksFromState([id])
	}

	async deleteTasksFromState(ids: string[]): Promise<HistoryItem[]> {
		const openThread = await this.openThreadClosedBy(ids)
		const history = await this.taskHistory.deleteTasksFromState(ids).catch(async (error) => {
			// Some went before it failed: show what's left, so the list matches the store.
			await this.postStateToWebview().catch(() => {})
			throw error
		})
		// beforeDeleteSession cleared the open thread; the next state post tells the webview where to land.
		if (openThread && !this.task) {
			this.deletedOpenThread = { ...openThread, seq: (this.deletedOpenThread?.seq ?? 0) + 1 }
		}
		return history
	}

	/** The open thread once the shared store was seen to have it (see leaveThreadDeletedElsewhere). */
	private openThreadSaved?: { id: string; taskGroupId?: string }

	/**
	 * Another window deleted the thread open here (alone, or with its task): close it like a local
	 * delete, so this window leaves for its task page or home instead of showing a thread that's gone.
	 * Runs on each change to the shared history files. Only a thread this window has seen saved
	 * counts, so a new one isn't mistaken for a deleted one. A run here stops too: its history is
	 * gone, and saving it again would bring the thread back.
	 */
	private async leaveThreadDeletedElsewhere(): Promise<void> {
		const openId = this.task?.taskId
		if (!openId || this.subagentThreads?.has(openId)) return
		if (await this.taskHistory.isSavedInStore(openId)) {
			if (this.openThreadSaved?.id !== openId) {
				const item = await this.taskHistory.findHistoryItem(openId).catch(() => undefined)
				this.openThreadSaved = {
					id: openId,
					taskGroupId: item
						? await resolveEffectiveTaskGroupId(item, (id) =>
								this.taskHistory.findHistoryItem(id).catch(() => undefined),
							)
						: undefined,
				}
			}
			return
		}
		const seen = this.openThreadSaved
		if (seen?.id !== openId || this.task?.taskId !== openId) return
		Logger.debug(`[SdkController] Thread ${openId} was deleted in another window; leaving it`)
		this.openThreadSaved = undefined
		this.deletedOpenThread = { ...seen, seq: (this.deletedOpenThread?.seq ?? 0) + 1 }
		// As beforeDeleteSession does: nothing left to save may write the deleted thread back.
		this.taskSessions.get(openId)?.messages.cancelPendingSave()
		await this.sessions.removeSession(openId)
		await this.clearTask()
	}

	/**
	 * The open thread, when deleting `ids` removes it: it is one of them, or its owning parent is
	 * (the same rule beforeDeleteSession clears the task by). Its task is read before the rows go.
	 */
	private async openThreadClosedBy(ids: readonly string[]): Promise<{ id: string; taskGroupId?: string } | undefined> {
		const openId = this.task?.taskId
		if (!openId) return undefined
		const child = this.subagentThreads?.get(openId)
		const ownerId = child?.runtimeOwnerTaskId ?? child?.parentTaskId
		const direct = ids.includes(openId) || (ownerId && ids.includes(ownerId))
		if (!direct && !ids.some((id) => this.automationThreadStatuses?.[id])) return undefined
		const find = (id: string) => this.taskHistory.findHistoryItem(id).catch(() => undefined)
		const item = (await find(openId)) ?? child
		if (!direct) {
			const step = ownerId ? await find(ownerId) : item
			if (!step?.automationStep || !step.parentTaskId || !ids.includes(step.parentTaskId)) return undefined
		}
		const taskGroupId =
			(item ? await resolveEffectiveTaskGroupId(item, find) : undefined) ?? this.taskSessions?.get(openId)?.taskGroupId
		return { id: openId, taskGroupId }
	}

	async deleteAllTaskHistory(): Promise<DeleteAllTaskHistoryCount> {
		await this.clearTask()

		const taskHistory = await this.taskHistory.listHistory({ hydrate: false })

		const userChoice = (
			await HostProvider.window.showMessage(
				ShowMessageRequest.create({
					type: ShowMessageType.WARNING,
					message: "What would you like to delete?",
					options: {
						modal: true,
						items: ["Delete All Except Favorites", "Delete Everything"],
					},
				}),
			)
		).selectedOption

		if (userChoice === undefined) {
			return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
		}

		if (userChoice === "Delete All Except Favorites") {
			const hasFavoritedTasks = taskHistory.some(
				(task) =>
					metadataBoolean(task.metadata, "isFavorited") ?? metadataBoolean(task.metadata, "is_favorited") ?? false,
			)

			if (hasFavoritedTasks) {
				const tasksDeleted = await this.taskHistory.deleteAllTaskHistory({
					preserveFavorites: true,
					onLeft: (left, reason) => this.reportThreadsLeft(left, reason),
				})
				await this.postStateToWebview()
				return DeleteAllTaskHistoryCount.create({ tasksDeleted })
			}

			const answer = (
				await HostProvider.window.showMessage({
					type: ShowMessageType.WARNING,
					message: "No favorited tasks found. Would you like to delete all tasks anyway?",
					options: {
						modal: true,
						items: ["Delete All Tasks"],
					},
				})
			).selectedOption

			if (answer === undefined) {
				return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
			}
		}

		const tasksDeleted = await this.taskHistory.deleteAllTaskHistory({
			onLeft: (left, reason) => this.reportThreadsLeft(left, reason),
		})
		await this.postStateToWebview()
		return DeleteAllTaskHistoryCount.create({ tasksDeleted })
	}

	/** Delete All deleted the rest: say which threads are still there, and why. */
	private reportThreadsLeft(left: string[], reason?: string): void {
		void HostProvider.window
			.showMessage({ type: ShowMessageType.WARNING, message: new ThreadsNotDeletedError(left, reason).message })
			.catch(() => {})
	}

	async updateTaskHistory(item: HistoryItem): Promise<HistoryItem[]> {
		return this.taskHistory.updateTaskHistory(item)
	}

	async forkTaskAt(
		taskId: string,
		messageTs: number,
		options: { kind?: SideThreadKind; title?: string } = {},
	): Promise<string> {
		this.sessions.assertTaskAvailable(taskId)
		let newId = ""
		await this.sessionRebuilds.runExclusive(async () => {
			this.sessions.assertTaskAvailable(taskId)
			const parent = await this.taskHistory.findHistoryItem(taskId)
			if (!parent) throw new Error("Parent task not found")
			if (parent.automation) throw new Error("Open an automation's step thread to start a side thread.")
			// The parent's effective task: a parent that is itself an aside may be stored unfiled.
			const taskGroupId = await resolveEffectiveTaskGroupId(parent, (id) => this.taskHistory.findHistoryItem(id))
			const visible =
				this.taskSessions.get(taskId)?.task.messageStateHandler.getClineMessages() ??
				(await this.taskHistory.getClineMessages(taskId))
			let temporaryHost: VscodeSessionHost | undefined
			const reader =
				this.sessions.getSession(taskId)?.sdkHost ?? (temporaryHost = await this.createRemoteConfigAwareSessionHost())
			const focusedId = this.task?.taskId
			try {
				const raw = await readCurrentMessages(reader, taskId)
				const initialMessages = buildAsideConversation(raw, visible, messageTs, parent.cwdOnTaskInitialization)
				const cwd = parent.cwdOnTaskInitialization || (await this.getWorkspaceRoot())
				const apiSelection =
					this.taskSessions.get(taskId)?.pendingApiSelection ??
					this.taskSessions.get(taskId)?.apiSelection ??
					this.sessions.getSession(taskId)?.apiSnapshot?.selection ??
					parent.apiSelection ??
					captureTaskApiSelection(this.stateManager)
				const config = await this.sessionConfigBuilder.build({ cwd, mode: "plan", apiSelection })
				config.sessionId = createSessionId()
				const input = buildStartSessionInput(config, { cwd, mode: "plan" })
				this.sessions.assertTaskAvailable(taskId)
				const { startResult } = await this.sessions.startNewSession({
					...input,
					initialMessages,
					sessionMetadata: {
						...input.sessionMetadata,
						apiSelection,
						taskMode: "plan",
						parentTaskId: taskId,
						forkedAtTs: messageTs,
						// Asides stay in their parent's task group.
						taskGroupId: taskGroupId ?? "",
					},
				})
				newId = startResult.sessionId
				// Titled from its first message, else the message it came from: each one reads differently.
				const fromText = visible.find((message) => message.ts === messageTs)?.text
				const title = options.title?.trim()
					? sideThreadTitle(options.title)
					: sideThreadTitle(fromText, options.kind === "btw" ? "Side question" : "Side thread")
				const item: HistoryItem = {
					...createHistoryItemFromSession(newId, title, config.modelId, cwd),
					apiSelection,
					parentTaskId: taskId,
					forkedAtTs: messageTs,
					taskGroupId,
					sideKind: options.kind ?? "side",
					sideForkIndex: initialMessages.length,
				}
				await this.taskHistory.updateTaskHistoryItem(item)
				const context = this.getTaskSessionContext(newId)
				context.mode = "plan"
				context.apiSelection = apiSelection
				context.task.messageStateHandler.addMessages(await this.taskHistory.getClineMessages(newId))
				context.turn.set("awaiting_followup")
				this.sessions.setRunning(false, newId)
			} finally {
				try {
					this.sessions.focusSession(focusedId)
				} finally {
					await temporaryHost?.dispose("forkTaskAt")
				}
			}
		})
		await this.postStateToWebview()
		return newId
	}

	// ---- Message deep links ----

	/**
	 * Builds the vscode:// link for "Copy link" on a rendered row: the row's
	 * minted ts is resolved back to the stable SDK transcript index (plus a
	 * tool-call / text-row anchor) so the link survives reloads and resolves to
	 * exactly what the row renders.
	 */
	async buildMessageLink(threadId: string, messageTs: number): Promise<string> {
		const parent = await this.taskHistory.findHistoryItem(threadId)
		const visible =
			this.taskSessions.get(threadId)?.task.messageStateHandler.getClineMessages() ??
			(await this.taskHistory.getClineMessages(threadId))
		const raw = await this.taskHistory.readSessionMessages(threadId)
		const { messageIndex, anchor } = findMessageLinkTarget(raw, visible, messageTs, parent?.cwdOnTaskInitialization)
		if (messageIndex === undefined) {
			throw new Error("That message has no transcript position to link to yet")
		}
		return HostProvider.get().getCallbackUrl(buildMessageLinkPath(threadId, messageIndex, anchor))
	}

	/**
	 * Resolves a message link for the composer's paste -> message tag and for sending it as context. Returns
	 * the single referenced row's text (never the thread) plus attribution.
	 */
	async resolveMessageLink(
		threadId: string,
		messageIndex: number,
		anchor: MessageLinkAnchor = {},
	): Promise<{ threadId: string; messageIndex: number; threadTitle: string; author: string; text: string }> {
		const item = await this.taskHistory.findHistoryItem(threadId)
		const threadTitle = item ? item.title || item.task : ""
		const raw = await this.taskHistory.readSessionMessages(threadId).catch(() => [])
		const resolved = resolveLinkedMessageText(raw, messageIndex, anchor, item?.cwdOnTaskInitialization)
		if (!resolved) {
			return { threadId, messageIndex, threadTitle, author: "", text: "" }
		}
		return { threadId, messageIndex, threadTitle, author: resolved.role, text: resolved.text }
	}

	/**
	 * Opens a vscode:// message deep link: shows the target thread, then tells
	 * the webview which message to scroll to and briefly flash.
	 */
	async openMessageLink(threadId: string, messageIndex: number, anchor: MessageLinkAnchor = {}): Promise<void> {
		const info = await this.resolveMessageLink(threadId, messageIndex, anchor)
		await this.showTaskWithId(threadId)
		const { sendOpenMessageEvent } = await import("@/core/controller/ui/subscribeToOpenMessage")
		await sendOpenMessageEvent(threadId, messageIndex, info.text, anchor)
	}

	async toggleTaskStashed(taskId: string): Promise<void> {
		await this.saveThreadEdit(() => this.taskHistory.toggleTaskStashed(taskId))
	}

	async toggleTaskSettled(taskId: string): Promise<void> {
		await this.saveThreadEdit(() => this.taskHistory.toggleTaskSettled(taskId))
	}

	async setTasksSettled(taskIds: string[], value: boolean): Promise<void> {
		try {
			await this.taskHistory.setTasksSettled(taskIds, value)
		} finally {
			// Partial failures must still publish the writes that succeeded.
			await this.postStateToWebview(true)
		}
	}

	async setTasksStashed(taskIds: string[], value: boolean): Promise<void> {
		try {
			await this.taskHistory.setTasksStashed(taskIds, value)
		} finally {
			// Partial failures must still publish the writes that succeeded.
			await this.postStateToWebview(true)
		}
	}

	/** Sets (or clears, when empty) the thread's user-set title. */
	async renameTask(taskId: string, title: string): Promise<void> {
		await this.saveThreadEdit(() => this.taskHistory.renameTask(taskId, title))
	}

	/** Replaces a thread's tags and the dismissed-auto-tags list wholesale. */
	async setThreadTags(taskId: string, tags: TaskTag[], dismissedAutoTags: string[]): Promise<void> {
		await this.saveThreadEdit(() => this.taskHistory.setThreadTags(taskId, tags, dismissedAutoTags))
	}

	private async saveThreadEdit(write: () => Promise<void>): Promise<void> {
		try {
			await write()
		} catch (error) {
			// Single-thread edits roll back on rejection. Refresh their saved values
			// and surface the error through the host, even if the user navigated away.
			void Promise.resolve()
				.then(() =>
					HostProvider.window.showMessage(
						ShowMessageRequest.create({
							type: ShowMessageType.ERROR,
							message: error instanceof Error ? error.message : String(error),
						}),
					),
				)
				.catch((notificationError) =>
					Logger.warn("[SdkController] Could not report thread edit failure:", notificationError),
				)
			await this.postStateToWebview(true).catch((stateError) => {
				Logger.warn("[SdkController] Could not refresh state after thread edit failure:", stateError)
			})
			throw error
		}
		await this.postStateToWebview(true)
	}

	// ---- Automations ----

	/** The task tagged with this ticket (newest first), else a new task with that tag. */
	private async findOrCreateTicketTask(ticket: string, title: string): Promise<string> {
		const wanted = ticket.trim().toLowerCase()
		const groups = await this.taskGroupStore.listGroupSummaries()
		const found = groups.find((group) =>
			group.tags.some((tag) => tag.kind === "ticket" && tag.value.trim().toLowerCase() === wanted),
		)
		if (found) return found.id
		return this.createTaskGroup({ title: title || ticket, tags: [{ kind: "ticket", value: ticket, source: "user" }] })
	}

	/** "Save this task as an automation": a draft from the task's threads, for the builder. No model call. */
	async draftAutomationFromTask(taskGroupId: string) {
		const details = await this.getTaskGroup(taskGroupId)
		if (!details) throw new Error("That task is gone.")
		await this.automations.runner.load()
		const history = new Map(
			(await this.taskHistory.listHistory({ hydrate: false })).map((record) => {
				const item = sessionHistoryRecordToHistoryItem(record)
				return [item.id, item] as const
			}),
		)
		const roots = details.threads.filter((row) => {
			const item = history.get(row.threadId)
			return !row.isSubagent && !item?.automation && (!row.parentTaskId || !!item?.automationStep)
		})
		if (!roots.length) throw new Error("This task has no threads yet. Start one, then save the task as an automation.")
		const modelSettings = useModelSettings(this.stateManager) ? await readModelSettingsState(this.stateManager) : undefined
		const threads = await Promise.all(
			roots.map(async (row) => {
				const item = history.get(row.threadId)
				const { mapping } = await this.resolveThreadWorktree(row.threadId)
				const worktree = !!mapping
				const pick = item?.modelSelectionV1?.act ?? item?.modelSelectionV1?.ask ?? undefined
				const model = pick ? modelSettings?.settings.models.find((candidate) => candidate.id === pick.modelId) : undefined
				return {
					title: row.title || row.task.split("\n")[0].slice(0, 60),
					prompt: row.task,
					startedTs: row.startedTs,
					model: model?.name ?? "",
					level: model && pick?.levelId && pick.levelId !== "default" ? pick.levelId : "",
					worktree,
					worktreeScope: mapping ? (mapping.taskGroupId ? ("task" as const) : ("thread" as const)) : undefined,
					outputs: this.automations.runner
						.runForThread(row.threadId)
						?.steps.flatMap((step) => step.threads)
						.find((thread) => thread.threadId === row.threadId)?.declaredOutputs,
				}
			}),
		)
		const ticket = details.group.tags.find((tag) => tag.kind === "ticket")?.value
		return automationFromTask({ title: details.group.title, ticket, threads })
	}

	/** What must be fixed before these automation steps can run: worktrees and models, checked up front. */
	private async precheckAutomationSteps(steps: Parameters<typeof precheckSteps>[0], taskGroupId?: string) {
		const workspace = await this.getWorkspaceRoot()
		const modelSettings = useModelSettings(this.stateManager) ? await readModelSettingsState(this.stateManager) : undefined
		const mapping = taskGroupId ? await this.threadWorktrees.get(taskWorktreeKey(taskGroupId)) : undefined
		return precheckSteps(steps, {
			workspace,
			reuseTaskWorktree: !!mapping && (await this.matchesTaskWorkspace(mapping, workspace)),
			worktrees: () =>
				this.threadWorktrees.availability(
					workspace,
					!!this.stateManager.getWorkspaceStateKey("worktreeToggles")?.disabled,
					true,
				),
			modelProblem: modelSettings
				? (model, level, mode) => {
						const resolved = resolveAutomationModel(modelSettings, model, level, mode)
						return resolved.ok ? undefined : resolved.reason
					}
				: undefined,
		})
	}

	private toolApprovalScope(threadId: string, sessionId: string) {
		// Test doubles build contexts without the automations host.
		const automationThread = this.automations
			? this.automations.runner
					.runForThread(threadId)
					?.steps.flatMap((step) => step.threads)
					.find((candidate) => candidate.threadId === threadId)
			: undefined
		const isolated = this.sessionWorktrees?.get(sessionId) ?? this.sessionWorktrees?.get(threadId)
		return {
			automationThread,
			settings: this.stateManager.getGlobalSettingsKey("autoApprovalSettings"),
			cwd: isolated?.cwd ?? this.sessions.getSession(sessionId)?.startConfig?.cwd,
			confined: !!automationThread && (!!isolated || automationThread.worktree),
			workspaceRoots: isolated ? [isolated.cwd] : this._workspaceManager?.getRoots().map((root) => root.path),
		}
	}

	private approvesWithoutAsking(
		threadId: string,
		request: { sessionId?: string; toolCallId: string; toolName: string; input: unknown },
	): boolean {
		const sessionId = request.sessionId || threadId
		const scope = this.toolApprovalScope(threadId, sessionId)
		if (scope.automationThread && this.automationApproves(threadId, request.toolCallId, request.toolName, request.input))
			return true
		return approvesWithoutAsking(request.toolName, {
			...scope,
			approveInside: (root) =>
				this.diffEdits.approveInWorktree(request.toolCallId, request.toolName, request.input, root, sessionId),
		})
	}

	private getOutsideEditApproval(
		threadId: string,
		request: { sessionId?: string; toolCallId: string; toolName: string; input: unknown },
	) {
		if (request.toolName !== "editor" && request.toolName !== "apply_patch") return
		const sessionId = request.sessionId || threadId
		const session = this.sessions.getSession(sessionId)
		const scope = this.toolApprovalScope(threadId, sessionId)
		const paths = toolPaths(request.toolName, request.input)
		if (!session || !scope.cwd || !paths?.length) return
		try {
			const isOutside = outsideWorktreePaths(scope.cwd, fileApprovalRoots(scope))
			const outside = paths.map(isOutside)
			if (!outside.includes(true)) return
			return {
				approveIfGranted: () => {
					if (!this.outsideEditsApprovals.get(session)) return false
					const allowInside = !!scope.settings?.actions.editFiles
					if (!allowInside && outside.includes(false)) return false
					return this.diffEdits.approveWithPathGuard(sessionId, request.toolCallId, (candidate) => {
						if (!isOutside(candidate) && !allowInside)
							throw new Error("This edit now points inside the workspace. Retry to ask for approval.")
					})
				},
				approveForSession: this.outsideEditsApprovals.has(session)
					? undefined
					: () => {
							if (this.sessions.getSession(sessionId) !== session) return false
							this.outsideEditsApprovals.set(session, randomUUID())
							return true
						},
			}
		} catch {
			return undefined
		}
	}

	async setOutsideEditsApproval(taskId: string, decisionId?: string, approvalId?: string): Promise<void> {
		if (!taskId || !!decisionId === !!approvalId) throw new Error("Choose an edit approval or turn off a session approval.")
		if (decisionId) {
			const child = this.subagentThreads?.get(taskId)
			const ownerId = child ? (child.runtimeOwnerTaskId ?? child.parentTaskId) : taskId
			const interactions = this.taskSessions.get(ownerId ?? "")?.interactions
			const decision = interactions?.getPendingDecision(child?.agentId)
			if (decision?.id !== decisionId || !interactions?.approveOutsideEditsForSession(decisionId)) {
				throw new Error("This edit is no longer waiting for approval in this session.")
			}
		} else {
			const session = this.sessions.getSession(taskId)
			if (session && this.outsideEditsApprovals.get(session) === approvalId) this.outsideEditsApprovals.delete(session)
		}
		await this.postStateToWebview()
	}

	/**
	 * An automation's Act thread in its own worktree reads and edits files there without asking (see
	 * automation-approvals.ts). Only while its run is going, and never for a path outside that worktree.
	 */
	private automationApproves(threadId: string, toolCallId: string, toolName: string, input: unknown): boolean {
		const run = this.automations.runner.runForThread(threadId)
		const thread = run?.steps.flatMap((step) => step.threads).find((candidate) => candidate.threadId === threadId)
		if (
			!run ||
			!thread ||
			(!thread.worktree && !this.sessionWorktrees?.has(threadId)) ||
			thread.mode !== "act" ||
			!isActiveRun(run)
		)
			return false
		const cwd = this.sessions.getSession(threadId)?.startConfig?.cwd
		if (!cwd || !this.lastKnownWorkspaceRoot || arePathsEqual(cwd, this.lastKnownWorkspaceRoot)) return false
		return this.diffEdits.approveInWorktree(toolCallId, toolName, input, cwd, threadId)
	}

	/**
	 * Hands what the user sent in an automation thread to its run. `threadId` is the thread it was sent
	 * from, not whichever is focused by now: switching threads mid-send must neither drop it nor send it
	 * somewhere else. False when the thread isn't an automation thread.
	 */
	async submitAutomationResponse(
		threadId: string,
		submission: AutomationSubmission,
		decisionId?: string,
		selectedOption?: string,
	): Promise<boolean> {
		const automation = await this.automationForThread(threadId)
		if (!automation) return false
		await this.automations.runner.submitToRun(automation.runId, submission, decisionId, selectedOption)
		await this.automations.flushed()
		return true
	}

	private async focusedAutomation(): Promise<HistoryItem["automation"]> {
		const id = this.task?.taskId
		return id ? this.automationForThread(id) : undefined
	}

	/**
	 * Saved threads known not to be automation threads (a thread never becomes one), so a send or an
	 * approval click in a plain thread looks it up in history once, not on every request.
	 */
	private readonly plainThreads = new Set<string>()

	private async automationForThread(threadId: string): Promise<HistoryItem["automation"]> {
		// Retain the routing decision if the SDK record was just deleted in another window.
		const run = this.automationThreadStatuses?.[threadId]
			? this.automations.runner.list().find((entry) => entry.threadId === threadId)
			: undefined
		if (run) return { runId: run.id, name: run.automation }
		if (this.plainThreads?.has(threadId)) return undefined
		const item = await this.taskHistory?.findHistoryItem?.(threadId)
		if (item && !item.automation && this.plainThreads) {
			if (this.plainThreads.size >= 500) this.plainThreads.clear()
			this.plainThreads.add(threadId)
		}
		return item?.automation
	}

	private async createAutomationRunThread(
		run: AutomationRun,
		context: AutomationStartContext,
		threadId?: string,
	): Promise<string> {
		const cwd = await this.getWorkspaceRoot()
		// The run saved this id before asking for the thread, so a crash in between can be told apart.
		const sessionId = threadId ?? createSessionId()
		const mode = "plan"
		const config = await this.sessionConfigBuilder.build({ cwd, mode })
		config.sessionId = sessionId
		const input = buildStartSessionInput(config, { cwd, mode })
		const values = Object.entries(run.values).map(([name, value]) => `${name}:${JSON.stringify(value)}`)
		const invocation = [[`/${run.automation}`, ...values].join(" "), context.text].filter(Boolean).join("\n\n")
		const thread = this.getTaskSessionContext(sessionId)
		const row: ClineMessage = {
			ts: thread.translator.nextTs(),
			type: "say",
			say: "task",
			text: invocation,
			images: context.images,
			files: context.files,
			partial: false,
		}
		const { startResult } = await this.sessions.startNewSession(
			{
				...input,
				initialMessages: [{ role: "user", content: [{ type: "text", text: invocation }] }],
				sessionMetadata: {
					...input.sessionMetadata,
					title: run.title,
					threadTitle: run.title,
					taskGroupId: run.taskGroupId,
					automation: { runId: run.id, name: run.automation },
					automationMessages: [row],
					lastActivityTs: Date.now(),
					lastUserMessageTs: Date.now(),
					isSettled: false,
				},
			},
			{ focus: false },
		)
		const id = startResult.sessionId
		const task = this.getTaskSessionContext(id)
		task.mode = mode
		task.taskGroupId = run.taskGroupId
		task.messages.replaceMessages([row])
		this.sessions.setRunning(false, id)
		return id
	}

	private async writeAutomationRow(threadId: string, runId: string, row: AutomationThreadRow): Promise<void> {
		const context = this.getTaskSessionContext(threadId)
		const base = { ts: context.translator.nextTs(), partial: false }
		let message: ClineMessage
		let options: Parameters<SdkTaskHistory["appendAutomationMessage"]>[2]
		switch (row.kind) {
			case "step":
				message = { ...base, type: "say", say: "automation_step", text: JSON.stringify({ runId, stepId: row.stepId }) }
				options = { unique: true }
				break
			case "followup":
				message = {
					...base,
					type: "ask",
					ask: "followup",
					decisionId: row.decisionId,
					text: JSON.stringify({ question: row.question, options: row.options } satisfies ClineAskQuestion),
				}
				options = { unique: true }
				break
			case "answer":
				message = {
					...base,
					type: "say",
					say: "user_feedback",
					text: row.answer.text,
					images: row.answer.images,
					files: row.answer.files,
					// Keyed to its round, so a repair after a crash never writes the answer twice.
					...(row.decisionId ? { decisionId: `${row.decisionId}#answer` } : {}),
				}
				options = { answerTo: row.decisionId, selected: row.selected, unique: !!row.decisionId }
				break
			case "output":
				message = {
					...base,
					type: "say",
					say: "automation_output",
					text: JSON.stringify({ runId, endedAt: row.endedAt, status: row.status, stepTitle: row.stepTitle }),
				}
				options = { unique: true }
				break
		}
		const messages = await this.taskHistory.appendAutomationMessage(threadId, message, options)
		context.messages.replaceMessages(messages)
		void this.postStateToWebview().catch((error) => Logger.warn("Failed to publish automation rows", error))
	}

	private syncAutomationThreadStatuses(runs: readonly AutomationRun[]): void {
		const statuses: ExtensionState["sessionStatuses"] = {}
		for (const run of runs) {
			if (!run.threadId) continue
			const status = run.status === "failed" ? "error" : run.status === "paused" ? "stopped" : run.status
			statuses[run.threadId] = status
			if (this.automationThreadStatuses[run.threadId] !== status) this.sessions.setStatus(run.threadId, status)
			const context = this.taskSessions.get(run.threadId)
			if (!context) continue
			// A paused run doesn't take answers (resume first), so its question's options aren't live.
			const waiting =
				run.status !== "paused" && run.steps.some((step) => step.kind === "checkpoint" && step.status === "waiting")
			const anchor = waiting
				? context.task.messageStateHandler
						.getClineMessages()
						.filter((row) => row.ask === "followup")
						.at(-1)?.ts
				: undefined
			const phase = anchor ? "awaiting_followup" : isActiveRun(run) ? "idle" : "completed"
			if (context.turn.currentPhase !== phase || (anchor !== undefined && context.turn.get().anchorTs !== anchor))
				context.turn.set(phase, anchor)
		}
		const changed = JSON.stringify(statuses) !== JSON.stringify(this.automationThreadStatuses)
		this.automationThreadStatuses = statuses
		if (changed) void this.postStateToWebview().catch((error) => Logger.warn("Failed to publish automation statuses", error))
	}

	private pendingAutomationStepQuestion(threadId: string) {
		const decision = this.taskSessions.get(threadId)?.interactions.getPendingDecision()
		if (
			decision?.kind !== "question" ||
			[...this.subagentThreads.values()].some(
				(child) => (child.runtimeOwnerTaskId ?? child.parentTaskId) === threadId && child.agentId === decision.agentId,
			)
		)
			return undefined
		return decision
	}

	private readAutomationStepQuestion(threadId: string) {
		const decision = this.pendingAutomationStepQuestion(threadId)
		if (!decision) return undefined
		const data: ClineAskQuestion = JSON.parse(decision.message.text ?? "{}")
		return typeof data.question === "string"
			? { text: data.question, options: data.options ?? [], decisionId: decision.id }
			: undefined
	}

	/** Answers the step thread's pending question, and only the one the user saw when `decisionId` says which. */
	private async answerAutomationStepQuestion(threadId: string, text: string, decisionId?: string): Promise<void> {
		const context = this.taskSessions.get(threadId)
		const decision = this.pendingAutomationStepQuestion(threadId)
		if (
			!context ||
			!decision ||
			(decisionId && decision.id !== decisionId) ||
			!context.interactions.resolvePendingAskQuestion(text, decision.id)
		)
			throw new Error("That step is no longer asking a question.")
		await this.taskHistory.markUserMessage(threadId, text)
		await this.postStateToWebview()
	}

	/** Loads a step's thread (it may have been unloaded) so it can take a reply. */
	private async loadAutomationStepThread(threadId: string): Promise<void> {
		this.sessions.assertTaskAvailable(threadId)
		const item = await this.taskHistory.findHistoryItem(threadId)
		if (!item) throw new Error("The step's thread was deleted. Resume from that step.")
		if (!this.sessions.getSession(threadId)) {
			await this.sessionRebuilds.runExclusive(async () => {
				if (this.sessions.getSession(threadId)) return
				const context = this.getTaskSessionContext(threadId)
				const mode = (await this.taskHistory.getTaskMode(threadId)) ?? context.mode
				const input = await prepareTaskResumeStartInput(
					{
						stateManager: this.stateManager,
						taskHistory: this.taskHistory,
						sessionConfigBuilder: this.sessionConfigBuilder,
						getWorkspaceRoot: () => this.getWorkspaceRoot(),
						createTempSessionHost: () => this.createRemoteConfigAwareSessionHost(),
						loadInitialMessages: (host, id) => this.sessionHistory.loadInitialMessages(host, id),
						getMode: () => mode,
					},
					threadId,
					true,
				)
				context.mode = mode
				context.messages.replaceMessages(await this.taskHistory.getClineMessages(threadId))
				await this.sessions.startNewSession(
					{
						...input,
						mode,
						interactive: true,
						sessionMetadata: { ...input.sessionMetadata, taskMode: mode, taskResumed: true },
					},
					{ focus: false },
				)
				this.sessions.setRunning(false, threadId)
			})
		}
	}

	private async sendAutomationStepReply(threadId: string, answer: AutomationSubmission): Promise<void> {
		await this.loadAutomationStepThread(threadId)
		if (this.sessions.getSession(threadId)?.isRunning) throw new Error("Wait for the step's thread to finish its turn.")
		await this.sendToBackgroundThread(threadId, answer.text, answer.images, answer.files, answer.provenance)
	}

	/** One automation thread: a background thread in the run's task, on the step's model, level and mode. */
	private async startAutomationThread(input: StartThreadInput): Promise<string> {
		let apiSelection: TaskApiSelection | undefined
		if (useModelSettings(this.stateManager)) {
			const resolved = resolveAutomationModel(
				await readModelSettingsState(this.stateManager),
				input.model,
				input.level,
				input.mode,
			)
			if (!resolved.ok) throw new AutomationFixableError(resolved.reason, "models")
			apiSelection = { modelSelectionV1: { version: 1, ask: resolved.pick, act: resolved.pick } }
		}
		let taskId: string | undefined
		try {
			taskId = await this.initTask(input.prompt, input.images, input.files, undefined, undefined, {
				background: true,
				taskGroupId: input.taskGroupId,
				worktreeScope: input.worktreeScope ?? (input.worktree ? "task" : undefined),
				mode: input.mode === "ask" ? "plan" : "act",
				apiSelection,
				title: input.title,
				onSessionId: input.onSessionId,
				parentTaskId: input.parentTaskId,
				automationStep: input.automationStep,
				waitToSend: input.waitToSend,
				rethrowStartFailure: true,
			})
		} catch (error) {
			if (!input.worktree) throw error
			// Most start failures of a worktree step are the worktree: say which, in words the user can act on.
			const workspace = await this.getWorkspaceRoot()
			const availability = await this.threadWorktrees.availability(
				workspace,
				!!this.stateManager.getWorkspaceStateKey("worktreeToggles")?.disabled,
			)
			const message = error instanceof Error ? error.message : String(error)
			const reason = !availability.available
				? availability.reason
				: /worktree|isolate|git/i.test(message)
					? message
					: undefined
			if (reason === undefined) throw error
			const text = `Couldn't make its worktree: ${plainWorktreeReason(reason)}`
			const fix = worktreeFix(reason)
			throw fix ? new AutomationFixableError(text, fix) : new Error(text)
		}
		if (!taskId) throw new AutomationFixableError("The thread couldn't start. Check your model provider is set up.", "models")
		return taskId
	}

	private async askForAutomationOutputs(threadId: string, names: string[]): Promise<void> {
		const session = this.sessions.getSession(threadId)
		if (!session) throw new Error("Open the thread to continue it, then try again.")
		this.sessions.assertTaskAvailable(threadId)
		if (session.isRunning) throw new Error("The thread is already working.")
		const prompt = `Record these missing outputs with automation_output: ${names.join(", ")}.`
		const context = this.getTaskSessionContext(threadId)
		context.translator.clearTurnOutcome()
		context.turn.set("streaming")
		context.messages.appendAndEmit(
			[{ ts: context.translator.nextTs(), type: "say", say: "user_feedback", text: prompt, partial: false }],
			{ type: "status", payload: { sessionId: threadId, status: "running" } },
		)
		this.sessions.fireAndForgetSend(session.sdkHost, threadId, prompt)
	}

	/** Stops one thread's turn, whether or not it's the one on screen (an automation's Stop). */
	async stopBackgroundThread(threadId: string): Promise<void> {
		if (this.task?.taskId === threadId) return this.cancelTask()
		const session = this.sessions.getSession(threadId)
		if (!session) return
		this.taskSessions.get(threadId)?.interactions.clearPending("Automation stopped")
		this.sessions.cancelHeldSends(threadId)
		try {
			await session.sdkHost.abort(threadId)
		} catch (error) {
			Logger.debug(`[SdkController] Abort while stopping ${threadId}:`, error)
		}
		this.sessions.setRunning(false, threadId)
		this.sessions.setStatus(threadId, "stopped")
		await this.postStateToWebview()
	}

	// ---- Task groups ----

	/**
	 * Watch ~/.cline/data/task-groups so on-disk changes — hand-edited notes or
	 * writes from another Cline install sharing ~/.cline — refresh webview
	 * state (taskGroups list, note chips) the same way the user-instruction
	 * watcher picks up .clinerules edits.
	 */
	private async ensureTaskGroupsWatcher(): Promise<void> {
		if (this.isDisposed || this.taskGroupsWatcher) {
			return
		}
		try {
			const rootDir = taskGroupsRootDir()
			await fs.mkdir(rootDir, { recursive: true })
			this.taskGroupsWatcher = chokidar.watch(rootDir, { ignoreInitial: true })
			this.taskGroupsWatcher.on("all", (_event, file) => {
				const relative = path.relative(rootDir, file).split(path.sep)
				if (relative.length === 3 && relative[1] === "notebook" && relative[2].endsWith(".md")) {
					void this.notebookStore
						.captureSavedVersion(relative[0], relative[2].slice(0, -3))
						.catch((error) => Logger.warn("Failed to capture note history", error))
				}
				this.taskGroupsSummaryCache = undefined
				void this.notebookStore
					.refreshNoteIndexes()
					.catch((error) => Logger.warn("Failed to refresh notebook index", error))
				void this.postStateToWebview()
			})
		} catch (error) {
			Logger.warn("[SdkController] Failed to watch task-groups dir:", error)
		}
	}

	/**
	 * Group summaries for ExtensionState. Reading every task's file and counting its notes took ~200-350 ms
	 * on Windows, so while the task-groups folder is watched (any change there, and every write here, clears
	 * this) the summaries are kept; without the watcher they're re-read after 2 s.
	 */
	async listTaskGroups(): Promise<TaskGroupSummary[]> {
		const cached = this.taskGroupsSummaryCache
		const maxAge = this.taskGroupsWatcher ? 5 * 60_000 : 2000
		if (cached && Date.now() - cached.at < maxAge) {
			return cached.summaries
		}
		const generation = this.taskGroupsSummaryGeneration
		const summaries = await this.taskGroupStore.listGroupSummaries()
		if (generation === this.taskGroupsSummaryGeneration) this.taskGroupsSummaryCache = { summaries, at: Date.now() }
		return summaries
	}

	/** Notes across every task group (the composer's `#` menu); groups ordered by recency. */
	async listAllNotes(): Promise<{ taskGroupId: string; taskGroupTitle: string; notes: NotebookNoteMeta[] }[]> {
		const groups = await this.taskGroupStore.listGroupSummaries()
		return Promise.all(
			groups.map(async (group) => ({
				taskGroupId: group.id,
				taskGroupTitle: group.title,
				notes: await this.notebookStore.listNotes(group.id),
			})),
		)
	}

	/** Focus and HEAD events bypass the short state-post cache and post only changes. */
	async refreshCurrentBranch(): Promise<void> {
		if (this.isDisposed) return
		if (this.branchRefresh) {
			this.branchRefreshRequested = true
			return this.branchRefresh
		}
		const refresh = (async () => {
			do {
				this.branchRefreshRequested = false
				const cwd = await this.getWorkspaceRoot()
				const previous = this.currentBranchCache
				const branch = await getCurrentBranch(cwd)
				if (this.isDisposed) return
				this.currentBranchCache = { cwd, branch, at: Date.now() }
				if (previous?.cwd !== cwd || previous?.branch !== branch) await this.postStateToWebview()
			} while (this.branchRefreshRequested && !this.isDisposed)
		})()
		this.branchRefresh = refresh
		try {
			await refresh
		} finally {
			if (this.branchRefresh === refresh) this.branchRefresh = undefined
		}
	}

	/**
	 * Current git branch for ExtensionState, cached briefly to keep state posts
	 * cheap. Uses the last-known workspace root snapshot rather than awaiting
	 * the host — fine for the "link current branch" hint, which only matters
	 * when a real workspace is open.
	 */
	private async resolveCurrentBranch(): Promise<string | undefined> {
		const cwd = this.lastKnownWorkspaceRoot
		if (!cwd) {
			return undefined
		}
		const cached = this.currentBranchCache
		// Running git takes ~700 ms on Windows, and every state post asks. The HEAD watcher and window focus
		// refresh the branch (and post) when it changes, so a state post never waits for git: it uses what's
		// known and, when that's missing or old, refreshes in the background.
		if (cached?.cwd !== cwd || Date.now() - cached.at > 60_000) {
			void this.refreshCurrentBranch().catch(() => {})
		}
		return cached?.cwd === cwd ? cached.branch || undefined : undefined
	}

	/** The effective group of a thread (see {@link effectiveTaskGroupId}). */
	private effectiveTaskGroupId(item: HistoryItem, byId: Map<string, HistoryItem>): string | undefined {
		return effectiveTaskGroupId(item, byId)
	}

	private async taskWorktreeMembers(groupId: string) {
		const records = await this.taskHistory.listHistory({ hydrate: false, includeSubagents: true })
		const byId = new Map(records.map(sessionHistoryRecordToHistoryItem).map((item) => [item.id, item]))
		return [...byId.values()].filter((item) => !item.isSubagent && effectiveTaskGroupId(item, byId) === groupId)
	}

	private async isTaskWorktreeSettled(mapping: ThreadWorktree): Promise<boolean> {
		const members = await this.taskWorktreeMembers(mapping.taskGroupId!)
		const users = (
			await Promise.all(members.map(async (item) => ({ item, route: await this.resolveThreadWorktree(item.id) })))
		).filter(({ route }) => route.mapping?.threadId === mapping.threadId)
		return users.length > 0 && users.every(({ item }) => item.isSettled)
	}

	/** Group detail: summary + note metas + member threads (the webview orders the timeline). */
	async getTaskGroup(
		id: string,
	): Promise<{ group: TaskGroupSummary; notes: NotebookNoteMeta[]; threads: TaskGroupThreadRow[] } | undefined> {
		if (id === ABOUT_YOU_ID) {
			// About you has no group.json and no threads: it's the same notebook UI, for every thread.
			const notes = await this.notebookStore.listNotes(ABOUT_YOU_ID)
			const group = { id, title: "About you", tags: [], createdAt: 0, updatedAt: 0, noteCount: notes.length }
			return { group, notes, threads: [] }
		}
		const [group, notes, activity] = await Promise.all([
			this.taskGroupStore.getGroup(id),
			this.notebookStore.listNotes(id),
			this.notebookStore.summarizeActivity(id),
		])
		if (!group) {
			return undefined
		}
		const records = await this.taskHistory.listHistory({ hydrate: false, includeSubagents: true })
		const startedTs = new Map(records.map((record) => [record.sessionId, sessionRecordStartedTs(record)]))
		const historyItems = records.map(sessionHistoryRecordToHistoryItem)
		const byId = new Map(historyItems.map((item) => [item.id, item]))
		// Match state posts during the gap before Core persists a newly started thread.
		for (const session of (this.sessions.getSessions?.() ?? new Map()).values()) {
			if (byId.has(session.sessionId)) continue
			const item = this.liveTaskHistoryItem(session.sessionId)
			if (item) byId.set(item.id, item)
		}
		for (const child of this.subagentThreads.values()) byId.set(child.id, child)
		const threads: TaskGroupThreadRow[] = Array.from(byId.values())
			.filter((item) => this.effectiveTaskGroupId(item, byId) === id)
			.map((item) => ({
				threadId: item.id,
				title: item.title,
				task: item.task,
				ts: item.ts,
				startedTs: startedTs.get(item.id) ?? item.ts,
				parentTaskId: item.parentTaskId,
				isSubagent: item.isSubagent ?? false,
				read: activity.get(item.id)?.read ?? [],
				wrote: activity.get(item.id)?.wrote ?? [],
			}))
		return { group: { ...group, noteCount: notes.length }, notes, threads }
	}

	async createTaskGroup(input: { title: string; tags: TaskTag[]; threadId?: string }): Promise<string> {
		const group = await this.taskGroupStore.createGroup(input)
		if (input.threadId) await this.fileThread(input.threadId, group.id)
		this.taskGroupsSummaryCache = undefined
		await this.postStateToWebview()
		return group.id
	}

	async updateTaskGroup(
		id: string,
		update: { title?: string; tags?: TaskTag[]; branchSuggestionDismissed?: boolean },
	): Promise<TaskGroupSummary> {
		const group = await this.taskGroupStore.updateGroup(id, update)
		if (!group) {
			throw new Error(`Task group not found: ${id}`)
		}
		this.taskGroupsSummaryCache = undefined
		await this.postStateToWebview(true)
		return { ...group, noteCount: await this.taskGroupStore.noteCount(id) }
	}

	/** Deleting a task unfiles its threads; it never deletes threads. */
	async deleteTaskGroup(id: string): Promise<void> {
		await this.threadWorktrees.exclusive(async () => {
			if (await this.threadWorktrees.get(taskWorktreeKey(id)))
				throw new Error("Remove this task’s worktree before deleting the task.")
			await this.deleteTaskGroupAndUnfileThreads(id)
		})
	}

	private async deleteTaskGroupAndUnfileThreads(id: string): Promise<void> {
		const records = await this.taskHistory.listHistory({ hydrate: false })
		for (const record of records) {
			const item = sessionHistoryRecordToHistoryItem(record)
			if (item.taskGroupId === id) {
				await this.taskHistory.setTaskGroup(item.id, undefined)
				this.sessionConfigChanges.handleTaskGroupChanged(item.id)
				if (item.automation) {
					await this.automations.runner.load()
					this.automations.runner.moveThread(item.id, "")
				}
			}
		}
		await this.taskGroupStore.deleteGroup(id)
		for (const record of records) {
			if (sessionHistoryRecordToHistoryItem(record).taskGroupId === id)
				this.sessionConfigChanges.handleTaskGroupChanged(record.sessionId)
		}
		this.taskGroupsSummaryCache = undefined
		await this.postStateToWebview(true)
	}

	/** What deleting a task (alone or with its threads) covers, its worktree included; see task-group-delete.ts. */
	async previewTaskGroupDelete(id: string): Promise<TaskGroupDeletePreview> {
		return previewTaskGroupDelete(id, await this.taskGroupDeleteDeps())
	}

	/** Deletes just the task (threads stay, unfiled), removing its worktree first through the safe removal. */
	async deleteTaskGroupOnly(id: string, discardWorktreeWork: boolean, confirmation?: string): Promise<TaskGroupDeleteResult> {
		if (!(await this.taskGroupStore.getGroup(id))) throw new Error(`Task group not found: ${id}`)
		const result = await deleteTaskGroupOnly(id, discardWorktreeWork, await this.taskGroupDeleteDeps(), confirmation)
		if (!result.deleted) await this.postStateToWebview(true)
		return result
	}

	/** Deletes a task and every thread in it, after the same checks a single thread's worktree removal makes. */
	async deleteTaskGroupWithThreads(
		id: string,
		discardWorktreeWork: boolean,
		confirmation?: string,
	): Promise<TaskGroupDeleteResult> {
		if (!(await this.taskGroupStore.getGroup(id))) throw new Error(`Task group not found: ${id}`)
		const result = await deleteTaskGroupWithThreads(id, discardWorktreeWork, await this.taskGroupDeleteDeps(), confirmation)
		if (!result.deleted) await this.postStateToWebview(true)
		return result
	}

	private async taskGroupDeleteDeps(): Promise<TaskGroupDeleteDeps> {
		const workspace = await this.getWorkspaceRoot()
		const worktrees = this.threadWorktrees
		return {
			// Every record, past any display page: an old thread in the task goes with it too.
			listThreads: async () => (await this.taskHistory.listAllLocalHistory()).map(sessionHistoryRecordToHistoryItem),
			isLoaded: (threadId) => !!this.sessions.getSession(threadId),
			isRunning: (threadId) => !!this.sessions.getSession(threadId)?.isRunning,
			usesTaskWorktree: (threadId) => this.usesTaskWorktree(threadId),
			taskWorktreeElsewhere: async (mapping) => !(await matchesTaskWorkspace(mapping, workspace)),
			worktrees: {
				get: (id) => worktrees.get(id),
				summary: (id) => worktrees.summary(id),
				assertIdle: (id) => worktrees.assertIdle(id),
				worktreeBusy: (id) => worktrees.worktreeBusy(id),
				reviewRemoval: (id) => worktrees.reviewRemoval(id),
				// Like the task page's Remove: a task worktree changes only from the workspace that owns it.
				remove: async (id, confirmation, beforeRemove) => {
					const mapping = await worktrees.get(id)
					return worktrees.remove(id, confirmation, beforeRemove, mapping?.taskGroupId ? workspace : undefined)
				},
			},
			beginDeletion: (threadId) => this.sessions.beginTaskDeletion(threadId),
			stopThread: (threadId) => this.sessions.removeSession(threadId),
			deleteThreads: async (ids) => {
				await this.deleteTasksFromState(ids)
			},
			deleteGroup: (groupId) => this.deleteTaskGroup(groupId),
		}
	}

	/** Files a thread into a task group (empty taskGroupId unfiles it). */
	async setThreadTaskGroup(threadId: string, taskGroupId: string): Promise<void> {
		await this.fileThread(threadId, taskGroupId || undefined)
		await this.postStateToWebview(true)
	}

	/**
	 * Stores a thread's task and carries every aside under it (nested ones too)
	 * along, so they keep the task's notebook, notes and inbox grouping. An aside
	 * is never filed on its own: that would split it from its parent, so filing
	 * one moves the thread it was forked from (and that thread's other asides).
	 * Each affected live session reloads its notebook.
	 */
	private async fileThread(threadId: string, taskGroupId: string | undefined): Promise<void> {
		await this.threadWorktrees.exclusive(async () => {
			if (taskGroupId && !(await this.taskGroupStore.getGroup(taskGroupId)))
				throw new Error(`Task group not found: ${taskGroupId}`)
			const items = (await this.taskHistory.listHistory({ hydrate: false, includeSubagents: true })).map(
				sessionHistoryRecordToHistoryItem,
			)
			const byId = new Map(items.map((item) => [item.id, item]))
			const rootId = asideRootId(threadId, byId)
			const ids = [rootId, ...asideDescendantIds(rootId, items)].filter(
				(id) => (byId.get(id)?.taskGroupId || undefined) !== taskGroupId,
			)
			const from = byId.get(rootId)?.taskGroupId
			const changesWorktree = await Promise.all(
				[from, taskGroupId].map((groupId) => (groupId ? this.threadWorktrees.get(taskWorktreeKey(groupId)) : undefined)),
			)
			if (changesWorktree.some(Boolean)) {
				for (const id of ids) {
					if (!(await this.threadWorktrees.get(id)) && (await this.threadWorktrees.sessionBusy(id)))
						throw new Error(
							"Wait for the thread and its side threads to finish before moving them between workspaces.",
						)
				}
			}
			// A step moved on its own leaves its automation: deleting or moving the automation no longer takes it.
			const root = byId.get(rootId)
			const detach = !!root?.automationStep && !root.isSubagent && ids.includes(rootId)
			await Promise.all(
				ids.map((id) =>
					this.taskHistory.setTaskGroup(id, taskGroupId, { detachFromAutomation: detach && id === rootId }),
				),
			)
			if (byId.get(rootId)?.automation) {
				await this.automations.runner.load()
				this.automations.runner.moveThread(rootId, taskGroupId ?? "")
			}
			for (const id of ids) this.sessionConfigChanges.handleTaskGroupChanged(id)
		})
	}

	/** Creates a note file in the group's notebook; returns its absolute path. */
	async createNote(taskGroupId: string, name: string, description: string): Promise<string> {
		if (taskGroupId === ABOUT_YOU_ID) {
			const used = aboutYouTokens(await this.notebookStore.listNotes(ABOUT_YOU_ID))
			if (used >= ABOUT_YOU_TOKEN_CAP)
				throw new Error(`About you is full (${used} of ${ABOUT_YOU_TOKEN_CAP} tokens). Shorten or delete a note first.`)
		} else if (!(await this.taskGroupStore.getGroup(taskGroupId))) {
			throw new Error(`Task group not found: ${taskGroupId}`)
		}
		const note = await this.notebookStore.createNote(taskGroupId, { name, description })
		this.taskGroupsSummaryCache = undefined
		await this.postStateToWebview()
		return note.path
	}

	async openNote(taskGroupId: string, slug: string): Promise<void> {
		const filePath = this.notebookStore.notePath(taskGroupId, slug)
		if (!existsSync(filePath)) {
			throw new Error(`Note not found: ${slug}`)
		}
		await this.notebookStore.captureSavedVersion(taskGroupId, slug)
		await openFileIntegration(filePath)
	}

	async notebookAction(input: NotebookActionRequest): Promise<unknown> {
		const { taskGroupId: groupId, slug, threadId, revision } = input
		if (input.action === "save") {
			// The doc editor's save of a saved note (task notes and About you).
			if (groupId === ABOUT_YOU_ID) await this.checkAboutYouCap(slug, input.content)
			await this.notebookStore.saveNote(groupId, slug, {
				name: input.name || undefined,
				description: input.description,
				content: input.content,
				baseContent: input.baseContent,
			})
			this.taskGroupsSummaryCache = undefined
			await this.postStateToWebview()
			return {}
		}
		if (input.action === "delete") {
			await this.notebookStore.deleteNote(groupId, slug)
			this.taskGroupsSummaryCache = undefined
			await this.postStateToWebview()
			return {}
		}
		if (input.action === "save_pending") {
			// The review row's inline editor. Conflicts never lose text: it becomes a draft on the row.
			try {
				await this.notebookStore.editPending(groupId, threadId, revision, slug, input.content, {
					baseContent: input.baseContent,
				})
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error)
				await this.notebookStore.saveRejectedEdit(groupId, threadId, slug, input.content, reason.toLowerCase())
			}
			await this.emitNotebookChanges(threadId)
			await this.postStateToWebview()
			return {}
		}
		if (input.action === "edit" || input.action === "reload_draft") {
			// Reload reopens the user's rejected text against the card's current revision.
			const draft =
				input.action === "reload_draft" ? (await this.notebookStore.readDrafts(groupId, threadId))[slug] : undefined
			if (input.action === "reload_draft" && !draft) throw new Error("Your draft is no longer available")
			const refreshReview = async () => {
				await this.emitNotebookChanges(threadId)
				await this.postStateToWebview()
			}
			this.notebookEditors.push(
				await openPendingNoteEditor(this.notebookStore, input, refreshReview, {
					initialContent: draft?.content,
					draftTs: draft?.ts,
					onRejected: refreshReview,
				}),
			)
			return {}
		}
		if (input.action === "retry_draft" || input.action === "discard_draft") {
			if (input.action === "discard_draft") {
				await this.notebookStore.discardDraft(groupId, threadId, slug)
			} else {
				const draft = (await this.notebookStore.readDrafts(groupId, threadId))[slug]
				if (!draft) throw new Error("Your draft is no longer available")
				await this.notebookStore.editPending(groupId, threadId, revision, slug, draft.content, {
					supersedesDraftTs: draft.ts,
				})
			}
			await this.emitNotebookChanges(threadId)
			await this.postStateToWebview()
			return {}
		}
		if (input.action === "skill_keep_hook_on") {
			const pending = await this.notebookStore.readPendingReview(groupId, threadId)
			if (groupId !== SKILL_DRAFTS_ID || pending?.changes.find((change) => change.slug === slug)?.skill?.kind !== "hook")
				throw new Error("This hook is no longer waiting for review.")
			if (!getHooksEnabledSafe(this.stateManager.getGlobalSettingsKey("hooksEnabled")))
				throw new Error("Hooks are off. Turn them on in Settings › Tools.")
			await this.applyNotebookChanges(threadId, groupId, revision, [{ slug, include: true }], true)
			return {}
		}
		if (input.action === "skill_keep_theirs") {
			const nextRevision = await this.notebookStore.acceptSkillConflict(groupId, threadId, revision, slug)
			await this.applyNotebookChanges(threadId, groupId, nextRevision, [{ slug, include: true }])
			return {}
		}

		if (input.action === "skill_target" || input.action === "skill_target_keep") {
			// The review row's Kind / Where switches and name and description fields for a staged skill.
			// skill_target_keep saves fields the user hasn't left yet and keeps the skill in one step,
			// so a quick Keep never loses the edit.
			const keep = input.action === "skill_target_keep"
			const nextRevision = await this.notebookStore.updatePendingSkill(
				groupId,
				threadId,
				slug,
				{
					kind: isSkillItemKind(input.kind) ? input.kind : undefined,
					scope: input.kind ? (input.isGlobal ? "global" : "workspace") : undefined,
					name: input.name || undefined,
					description: input.description,
				},
				keep ? revision : undefined,
			)
			if (keep) {
				await this.applyNotebookChanges(threadId, groupId, nextRevision, [{ slug, include: true }])
				return {}
			}
			await this.emitNotebookChanges(threadId)
			await this.postStateToWebview()
			return {}
		}
		if (input.action === "restore_pending") {
			const pending = await this.notebookStore.readPendingReview(groupId, threadId)
			const change = pending?.changes.find((change) => change.slug === slug)
			const version = (await this.notebookStore.history(groupId, slug)).find(
				(version) => version.id === change?.replacedUserVersion,
			)
			if (!version) throw new Error("Your version is no longer available")
			await this.notebookStore.editPending(groupId, threadId, revision, slug, version.content)
			await this.emitNotebookChanges(threadId)
			await this.postStateToWebview()
			return {}
		}
		if (input.action === "restore") {
			await this.notebookStore.restoreVersion(groupId, slug, input.versionId)
			this.taskGroupsSummaryCache = undefined
			await this.postStateToWebview()
			return {}
		}
		const note = await this.notebookStore.readNote(groupId, slug)
		if (input.action === "history") {
			// History outlives the saved note (never-saved, deleted or tombstoned notes keep their versions).
			await this.notebookStore.captureSavedVersion(groupId, slug)
			const versions = await this.notebookStore.history(groupId, slug)
			return {
				versions: versions.map((version) => ({ ...version, diff: notebookDiff(version.content, note?.content ?? "") })),
				conversions: await this.notebookStore.conversions(groupId, slug),
			}
		}
		if (!note) throw new Error("Note no longer exists")
		if (input.action === "open_conversion") {
			const links = await this.notebookStore.conversions(groupId, slug)
			const link = links.find((link) => link.path === input.versionId)
			if (!link) throw new Error("Conversion no longer available")
			await openFileIntegration(link.path)
			return {}
		}
		if (input.action !== "convert" && input.action !== "convert_preview") throw new Error("Unknown notebook action")
		const kind = input.kind as NotebookConversionKind
		if (!["rule", "skill", "workflow"].includes(kind)) throw new Error("Choose Rule, Skill or Workflow")
		const workspace = await this.getWorkspaceRoot()
		if (!input.isGlobal && !(await HostProvider.workspace.getWorkspacePaths({})).paths.length)
			throw new Error("No workspace folder open")
		const directory =
			kind === "skill"
				? await ensureAgentSkillsDirectoryExists({ isGlobal: input.isGlobal, workspacePath: workspace })
				: input.isGlobal
					? await (kind === "workflow" ? ensureWorkflowsDirectoryExists() : ensureRulesDirectoryExists())
					: path.join(workspace, kind === "workflow" ? ".clinerules/workflows" : ".clinerules")
		const file = notebookConversion(directory, kind, slug, note.content, input.description)
		if (input.action === "convert_preview") return file
		if (file.revision !== input.versionId) throw new Error("The note changed. Review the file again before creating it.")
		await createNotebookConversion(file)
		await this.notebookStore.addConversion(groupId, slug, { kind, path: file.path })
		if (kind === "rule") await refreshClineRulesToggles(this, workspace)
		if (kind === "workflow") await refreshWorkflowToggles(this, workspace)
		await this.postStateToWebview()
		return file
	}

	async applyNotebookChanges(
		threadId: string,
		taskGroupId: string,
		revision: string,
		items: { slug: string; include: boolean; editedContent?: string }[],
		enableHook = false,
	): Promise<void> {
		const item = await this.taskHistory.findHistoryItem(threadId)
		try {
			if (taskGroupId === ABOUT_YOU_ID) await this.checkAboutYouCapForKeep(threadId, items)
			const skillDrafts = taskGroupId === SKILL_DRAFTS_ID
			// The thread's own folder (its worktree, if any), else the open workspace; never the no-workspace fallback.
			const workspace = skillDrafts
				? (await HostProvider.workspace.getWorkspacePaths({}).catch(() => ({ paths: [] as string[] }))).paths[0]
				: undefined
			const folder = this.sessions?.getSession(threadId)?.startConfig?.cwd || workspace
			const places = skillDrafts ? vscodeSkillDraftPlaces(folder, this.automations.store.forWorkspace(folder)) : undefined
			const applied = await this.notebookStore.applyPendingChanges(taskGroupId, threadId, revision, items, {
				threadTitle: item?.title ?? item?.task ?? "",
				// Staged skills and workflows are written to their own folders, switched on.
				...(places
					? {
							apply: (change, editedContent) =>
								applySkillDraft(
									change,
									editedContent,
									places,
									(kind, itemPath, isGlobal) =>
										this.enableKeptSkill(kind, itemPath, isGlobal, places.workspaceRoot),
									{ enableHook },
								),
						}
					: {}),
			})
			await this.settleNotebookReview(threadId, taskGroupId, { kept: applied })
		} catch (error) {
			await this.emitNotebookChanges(threadId)
			await this.postStateToWebview()
			throw error
		}
		this.taskGroupsSummaryCache = undefined
		await this.postStateToWebview()
	}

	/** A skill or workflow the user kept from the review row starts switched on. */
	private async enableKeptSkill(
		kind: "skill" | "workflow",
		itemPath: string,
		isGlobal: boolean,
		workspaceRoot?: string,
	): Promise<void> {
		const env = await vscodeSkillsetEnvironment(this)
		if (kind === "skill") return env.setSkillEnabled(itemPath, isGlobal, true)
		await refreshWorkflowToggles(this, workspaceRoot ?? os.homedir())
		await env.setWorkflowEnabled(itemPath, isGlobal, true)
	}

	/** Drops the chosen staged changes from the revision the row showed. */
	async discardNotebookChanges(threadId: string, taskGroupId: string, revision: string, slugs?: string[]): Promise<void> {
		try {
			const dropped = await this.notebookStore.discardPendingChanges(taskGroupId, threadId, revision, slugs)
			await this.settleNotebookReview(threadId, taskGroupId, { dropped })
		} catch (error) {
			await this.emitNotebookChanges(threadId)
			await this.postStateToWebview()
			throw error
		}
		await this.postStateToWebview()
	}

	/** About you stays under its cap: a user save that would push it past is refused with the numbers. */
	private async checkAboutYouCap(slug: string, content: string): Promise<void> {
		const notes = await this.notebookStore.listNotes(ABOUT_YOU_ID)
		const before = aboutYouTokens(notes)
		const after = aboutYouTokens(notes.filter((note) => note.slug !== slug)) + estimateTokens(content)
		if (after > ABOUT_YOU_TOKEN_CAP && after > before)
			throw new Error(`About you would be ${after} of ${ABOUT_YOU_TOKEN_CAP} tokens. Shorten this or another note to fit.`)
	}

	private async checkAboutYouCapForKeep(threadId: string, items: { slug: string; include: boolean }[]): Promise<void> {
		const pending = (await this.notebookStore.readPending(ABOUT_YOU_ID, threadId)) ?? []
		const kept = pending.filter((change) => items.some((item) => item.include && item.slug === change.slug))
		const notes = await this.notebookStore.listNotes(ABOUT_YOU_ID)
		const before = aboutYouTokens(notes)
		const after =
			aboutYouTokens(notes.filter((note) => !kept.some((change) => change.slug === note.slug))) +
			kept.filter((change) => change.op !== "delete").reduce((sum, change) => sum + estimateTokens(change.content ?? ""), 0)
		if (after > ABOUT_YOU_TOKEN_CAP && after > before)
			throw new Error(
				`Keeping this would make About you ${after} of ${ABOUT_YOU_TOKEN_CAP} tokens. Shorten or delete a note in About you, then Keep.`,
			)
	}

	/**
	 * Server-side history search: note bodies and session message text.
	 * Task/thread rows are fuzzy-matched client-side, so those kinds return
	 * no results here.
	 */
	async searchHistory(input: { query: string; kind?: string; limit?: number }): Promise<HistorySearchHit[]> {
		const kind = input.kind ?? "all"
		const generation = (this.historySearchGenerations.get(kind) ?? 0) + 1
		this.historySearchGenerations.set(kind, generation)
		const items = (await this.taskHistory.listHistory({ hydrate: false, includeSubagents: true })).map(
			sessionHistoryRecordToHistoryItem,
		)
		const byId = new Map(items.map((item) => [item.id, item]))
		const threads: HistorySearchThread[] = items.map((item) => ({
			id: item.id,
			title: item.title || item.task,
			ts: item.ts,
			taskGroupId: this.effectiveTaskGroupId(item, byId),
		}))
		return this.historySearcher.search({
			...input,
			threads,
			isCancelled: () => this.historySearchGenerations.get(kind) !== generation,
		})
	}

	private async resolveTaskNotebook(
		threadId?: string,
		metadata?: Record<string, unknown>,
	): Promise<TaskNotebookContext | undefined> {
		if (!threadId) return undefined
		const item = (await this.taskHistory.findHistoryItem(threadId)) ?? {
			...createHistoryItemFromSession(threadId, ""),
			taskGroupId: typeof metadata?.taskGroupId === "string" ? metadata.taskGroupId : undefined,
			parentTaskId: typeof metadata?.parentTaskId === "string" ? metadata.parentTaskId : undefined,
			runtimeOwnerTaskId: typeof metadata?.runtimeOwnerTaskId === "string" ? metadata.runtimeOwnerTaskId : undefined,
			isSubagent: metadata?.isSubagent === true,
		}
		const owner = await resolveNotebookOwner(item, (id) => this.taskHistory.findHistoryItem(id))
		if (!owner.taskGroupId) return undefined
		const group = await this.taskGroupStore.getGroup(owner.taskGroupId)
		if (!group) return undefined
		return {
			group,
			threadId,
			rootThreadId: owner.rootThreadId,
			store: this.notebookStore,
			resolveReaderThreadId: (agentId) =>
				Array.from(this.subagentThreads.values()).find((child) => child.agentId === agentId)?.id ?? threadId,
		}
	}

	private async resolveAboutYou(
		threadId?: string,
		metadata?: Record<string, unknown>,
	): Promise<(AboutYouContext & { prompt?: string }) | undefined> {
		if (!threadId) return undefined
		try {
			const item = (await this.taskHistory.findHistoryItem(threadId)) ?? {
				...createHistoryItemFromSession(threadId, ""),
				parentTaskId: typeof metadata?.parentTaskId === "string" ? metadata.parentTaskId : undefined,
				runtimeOwnerTaskId: typeof metadata?.runtimeOwnerTaskId === "string" ? metadata.runtimeOwnerTaskId : undefined,
				isSubagent: metadata?.isSubagent === true,
			}
			const owner = await resolveNotebookOwner(item, (id) => this.taskHistory.findHistoryItem(id))
			return {
				rootThreadId: owner.rootThreadId,
				store: this.notebookStore,
				prompt: await aboutYouPrompt(this.notebookStore),
			}
		} catch (error) {
			Logger.warn("[SdkController] Failed to load About you:", error)
			return undefined
		}
	}

	/**
	 * Shows each group's staged changes as one live review row. At the end of a
	 * turn that staged more (`newTurn`), an unanswered row moves to the newest
	 * turn and carries both (the old row is removed, never left "superseded").
	 * Any other refresh updates the row in place.
	 */
	private completeNotebookTurn(threadId: string): Promise<void> {
		const keepNotes = this.taskSessions.get(threadId)?.cancelled
			? undefined
			: this.automations?.runner.noteGroupToKeep(threadId)
		if (!keepNotes) return this.emitNotebookChanges(threadId, { newTurn: true })
		const pending = this.emitNotebookChanges(threadId, { newTurn: true, keepNotes }).finally(() => {
			if (this.automationNoteTurns.get(threadId) === pending) this.automationNoteTurns.delete(threadId)
		})
		this.automationNoteTurns.set(threadId, pending)
		return pending
	}

	private async emitNotebookChanges(threadId: string, options?: { newTurn?: boolean; keepNotes?: string }): Promise<void> {
		const item = await this.taskHistory.findHistoryItem(threadId)
		const rootThreadId = item
			? (await resolveNotebookOwner(item, (id) => this.taskHistory.findHistoryItem(id))).rootThreadId
			: threadId
		let reviews = await this.notebookStore.listPending(rootThreadId)
		const auto = reviews.find((pending) => pending.groupId === options?.keepNotes)
		if (auto && item?.taskGroupId === auto.groupId && ![ABOUT_YOU_ID, SKILL_DRAFTS_ID].includes(auto.groupId)) {
			try {
				const kept = await this.notebookStore.keepAutomationNotes(auto, rootThreadId, item.title ?? item.task ?? "")
				if (kept.length) {
					await this.settleNotebookReview(rootThreadId, auto.groupId, { kept, automatic: true })
					await this.notebookStore.listNotes(auto.groupId)
					this.taskGroupsSummaryCache = undefined
					await this.postStateToWebview()
					reviews = reviews.filter((pending) => pending !== auto)
				}
			} catch (error) {
				Logger.warn("Couldn't keep this automation's notes automatically", error)
				reviews = await this.notebookStore.listPending(rootThreadId)
			}
		}
		if (!reviews.length) return
		const context = this.getTaskSessionContext(rootThreadId)
		if (!context.task.messageStateHandler.getClineMessages().length) {
			context.messages.replaceMessages(await this.taskHistory.getClineMessages(rootThreadId))
		}
		let removed = false
		const shownFor = (groupId: string) => {
			const latest = latestNotebookChangesMessage(context.task.messageStateHandler.getClineMessages(), groupId)
			const shown = latest ? (JSON.parse(latest.text ?? "{}") as NotebookChangesPayload) : undefined
			return { latest, shown, live: latest && shown?.status === "pending" ? latest : undefined }
		}
		// One turn shows one review row: when any kind moves to the newest turn, the others move with it.
		const anyMoves =
			options?.newTurn &&
			reviews.some((pending) => {
				const { shown, live } = shownFor(pending.groupId)
				return !live || shown?.revision !== pending.revision
			})
		for (const pending of reviews) {
			const { shown, live } = shownFor(pending.groupId)
			// A later turn staged more: the row moves to the end, where the user is reading.
			const moves = live && options?.newTurn && (shown?.revision !== pending.revision || anyMoves)
			if (moves && (shown?.kept?.length || shown?.dropped?.length)) {
				// Notes already answered on the old row stay there as its summary.
				await this.finishNotebookReview(rootThreadId, live, shown)
			} else if (moves) {
				context.messages.removeMessage(live.ts)
				removed = true
			}
			const inPlace = live && !moves
			const message = notebookChangesMessage(
				{
					revision: pending.revision,
					taskGroupId: pending.groupId,
					threadId: rootThreadId,
					status: "pending",
					changes: (await this.notebookStore.reviewDiffs(pending, rootThreadId)).changes,
					turns: inPlace
						? shown?.turns
						: moves && !shown?.kept?.length && !shown?.dropped?.length
							? (shown?.turns ?? 1) + 1
							: 1,
					...(inPlace ? { kept: shown?.kept, dropped: shown?.dropped, autoKept: shown?.autoKept } : {}),
				},
				inPlace ? live.ts : context.translator.nextTs(),
			)
			if (inPlace) message.sdkMessageIndex = live.sdkMessageIndex
			context.messages.emitHookMessage(message)
			await this.taskHistory.saveNotebookChangesMessage(rootThreadId, message)
		}
		if (removed) await this.postStateToWebview()
	}

	/**
	 * Records notes kept or dropped from a review row. While anything is still
	 * staged the row stays live (updated in place); once nothing is left it
	 * resolves to its summary line.
	 */
	private async settleNotebookReview(
		threadId: string,
		taskGroupId: string,
		update: { kept?: NotebookChange[]; dropped?: NotebookChange[]; automatic?: boolean },
	): Promise<void> {
		const context = this.getTaskSessionContext(threadId)
		if (!context.task.messageStateHandler.getClineMessages().length) {
			context.messages.replaceMessages(await this.taskHistory.getClineMessages(threadId))
		}
		const latest = latestNotebookChangesMessage(context.task.messageStateHandler.getClineMessages(), taskGroupId)
		const shown = latest ? (JSON.parse(latest.text ?? "{}") as NotebookChangesPayload) : undefined
		const live = latest && shown?.status === "pending" ? latest : undefined
		const brief = (change: NotebookChange): NotebookChange => ({
			op: change.op,
			slug: change.slug,
			name: change.name,
			description: change.description,
			...(change.editedByUser ? { editedByUser: true } : {}),
			...(change.skill ? { skill: { kind: change.skill.kind, scope: change.skill.scope } } : {}),
		})
		const kept = [...(live ? (shown?.kept ?? []) : []), ...(update.kept ?? []).map(brief)]
		const dropped = [...(live ? (shown?.dropped ?? []) : []), ...(update.dropped ?? []).map(brief)]
		const autoKept = (live ? (shown?.autoKept ?? 0) : 0) + (update.automatic ? (update.kept?.length ?? 0) : 0)
		const pending = await this.notebookStore.readPendingReview(taskGroupId, threadId)
		if (pending?.changes.length) {
			const message = notebookChangesMessage(
				{
					revision: pending.revision,
					taskGroupId,
					threadId,
					status: "pending",
					changes: (await this.notebookStore.reviewDiffs(pending, threadId)).changes,
					turns: live ? shown?.turns : 1,
					kept,
					dropped,
					...(autoKept ? { autoKept } : {}),
				},
				live?.ts ?? context.translator.nextTs(),
			)
			message.sdkMessageIndex = live?.sdkMessageIndex
			context.messages.emitHookMessage(message)
			await this.taskHistory.saveNotebookChangesMessage(threadId, message)
			return
		}
		const final = notebookChangesMessage(
			{
				taskGroupId,
				threadId,
				revision: shown?.revision ?? "",
				status: kept.length ? "applied" : "discarded",
				changes: [...kept, ...dropped],
				appliedSlugs: kept.map((change) => change.slug),
				turns: shown?.turns,
				kept,
				dropped,
				...(autoKept ? { autoKept } : {}),
			},
			live?.ts ?? context.translator.nextTs(),
		)
		final.sdkMessageIndex = live?.sdkMessageIndex
		context.messages.emitHookMessage(final)
		await this.taskHistory.saveNotebookChangesMessage(threadId, final)
	}

	/** Resolves a live row that some notes were answered on, as its kept/dropped summary. */
	private async finishNotebookReview(threadId: string, message: ClineMessage, shown: NotebookChangesPayload): Promise<void> {
		const kept = shown.kept ?? []
		const final = notebookChangesMessage(
			{
				...shown,
				status: kept.length ? "applied" : "discarded",
				changes: [...kept, ...(shown.dropped ?? [])],
				appliedSlugs: kept.map((change) => change.slug),
			},
			message.ts,
		)
		final.sdkMessageIndex = message.sdkMessageIndex
		this.getTaskSessionContext(threadId).messages.emitHookMessage(final)
		await this.taskHistory.saveNotebookChangesMessage(threadId, final)
	}

	/**
	 * Aborts one running subagent of a live session. `subagentId` is the
	 * ThreadStrip chip id — `${statusMessageTs}:${index}` (see
	 * collectSubagents) — resolved to the spawn_agent tool call id through the
	 * session's translator state, then aborted via the SDK host. On success the
	 * entry is marked "stopped" and an updated status row is emitted.
	 */
	async stopSubagent(taskId: string, subagentId: string): Promise<boolean> {
		const child = this.subagentThreads?.get(subagentId)
		const ownerId = child?.runtimeOwnerTaskId ?? taskId
		const context = this.taskSessions.get(ownerId)
		const session = this.sessions.getSession(ownerId)
		if (!context || !session || !session.sdkHost.stopSubagent) return false
		if (child && (child.parentTaskId === taskId || ownerId === taskId) && child.spawnToolCallId) {
			// Only this child's run aborts: core resolves the parent's spawn_agent call with a
			// "Stopped by user" result, so the parent turn and sibling children keep running.
			const stopped = await session.sdkHost.stopSubagent(ownerId, child.spawnToolCallId)
			if (!stopped) return false
			context.interactions?.clearPending("Subagent stopped", child.agentId)
			this.taskSessions.get(child.parentTaskId ?? ownerId)?.translator.markSpawnAgentStopped(child.spawnToolCallId)
			await this.postStateToWebview()
			return true
		}

		const separator = subagentId.lastIndexOf(":")
		const statusTs = Number(subagentId.slice(0, separator))
		const index = Number(subagentId.slice(separator + 1))
		const translator = context.translator
		if (!Number.isFinite(statusTs) || !Number.isFinite(index) || statusTs !== translator.getCurrentSpawnAgentStatusTs()) {
			return false
		}
		const toolCallId = translator.getSpawnAgentToolCallId(index)
		if (!toolCallId || !(await session.sdkHost.stopSubagent(taskId, toolCallId))) {
			return false
		}
		translator.markSpawnAgentStopped(toolCallId)
		// Emit an updated status row so the transcript and chip show the stop
		// immediately, before the aborted child's content_end lands.
		const items = translator.getSpawnAgentItems()
		const stillRunning = items.some((entry) => entry.status === "running" || entry.status === "pending")
		const status = translator.buildSubagentStatus(
			stillRunning
				? "running"
				: items.some((entry) => entry.status === "failed" || entry.status === "stopped")
					? "failed"
					: "completed",
		)
		context.messages.emitHookMessage({
			ts: translator.getSpawnAgentStatusTs(),
			type: "say",
			say: "subagent" as ClineSay,
			text: JSON.stringify(status),
			partial: stillRunning,
		})
		this.sessions.setSubagentCounts(taskId, {
			total: translator.getSpawnAgentTotalCount(),
			live: items.filter((entry) => entry.status === "running" || entry.status === "pending").length,
		})
		await this.postStateToWebview()
		return true
	}

	async interjectPrompt(
		text: string,
		images?: string[],
		files?: string[],
		provenance?: ComposerProvenance,
		fromTaskId?: string,
	): Promise<void> {
		// Bound to the thread the draft came from: if focus moved, the draft goes back to the composer.
		if (fromTaskId && this.task?.taskId !== fromTaskId)
			throw new Error("You switched threads before Interject went out. Your message is back in the composer.")
		if (this.automations && (await this.focusedAutomation()))
			throw new Error("An automation thread never talks to a model. Send adds context for its next steps.")
		if (fromTaskId && this.task?.taskId !== fromTaskId)
			throw new Error("You switched threads before Interject went out. Your message is back in the composer.")
		if (this.subagentThreads?.has(this.task?.taskId ?? "")) throw new Error("Subagent threads are read-only.")
		this.sessions.assertTaskAvailable(this.task?.taskId)
		if (!text.trim() && !images?.length && !files?.length) throw new Error("Interject requires content")
		const task = this.task
		if (!task) throw new Error("No focused task")
		const active = this.sessions.getActiveSession()
		if (active) {
			const resolved = await this.resolveContextMentions(text, undefined, provenance)
			if (this.task !== task) throw new Error("Focused task changed during interject")
			await this.taskHistory.markTaskActive(task.taskId)
			await this.taskHistory.markUserMessage(task.taskId, text)
			if (extractTicketTags(text).length) await this.autoTagThread(task.taskId, text)
			this.messageTranslatorState.reset()
			this.messageTranslatorState.clearTurnOutcome()
			this.sessions.assertTaskAvailable(task.taskId)
			await this.taskControl.cancelTask(false, { text: resolved, images, files })
			this.turnStateTracker.set("streaming")
			await this.postStateToWebview()
			return
		}
		this.turnStateTracker.set("resumable")
		await this.taskControl.cancelTask(false)
		if (this.task !== task) throw new Error("Focused task changed during interject")
		this.turnStateTracker.set("idle")
		await this.askResponse(text, images, files, undefined, provenance)
	}

	async toggleTaskFavorite(taskId: string, isFavorited: boolean): Promise<void> {
		await this.taskHistory.setTaskFavorite(taskId, isFavorited)
		await this.postStateToWebview(true)
	}

	// ---- Background command state ----

	updateBackgroundCommandState(running: boolean, taskId?: string): void {
		this.backgroundCommandRunning = running
		this.backgroundCommandTaskId = taskId
	}

	// ---- State management ----

	/**
	 * Request a webview state update.
	 *
	 * Callers fire this very frequently (notably the session event coordinator,
	 * once per streamed message/turn boundary). Unchanged history projections
	 * are reused. StatePostDebouncer coalesces bursts into a single trailing
	 * rebuild to avoid hammering the extension host. The returned promise
	 * resolves once a snapshot reflecting this request has been shipped, or
	 * rejects if that rebuild failed.
	 */
	postStateToWebview(immediate = false): Promise<void> {
		if (this.isDisposed) {
			return Promise.resolve()
		}
		return this.statePostDebouncer.post(immediate)
	}

	async loadEarlierMessages(request: LoadEarlierMessagesRequest): Promise<{ targetTs?: number }> {
		const { threadId, epoch, beforeTs, targetTs, link, text } = request
		const task = this.task
		if (!task || threadId !== task.taskId) return {}
		if (epoch !== this.messageTranslatorState.getMinter().epoch) {
			await this.postStateToWebview(true)
			return {}
		}
		const target = this.transcriptWindow.load(threadId, task.messageStateHandler.getClineMessages(), {
			beforeTs,
			targetTs,
			link: link && { messageIndex: link.messageIndex, toolCallId: link.toolCallId, block: link.block, text },
		})
		await this.postStateToWebview(true)
		return { targetTs: target }
	}

	getSubagentReport(threadId: string): string {
		const task = this.task
		return task?.taskId === threadId ? subagentReportText(task.messageStateHandler.getClineMessages()) : ""
	}

	/** Build the current ExtensionState and push it to the webview immediately. */
	private async flushStateToWebview(): Promise<void> {
		// Import dynamically to avoid circular deps
		const { sendStateUpdate } = await import("@core/controller/state/subscribeToState")
		const state = await this.getStateToPostToWebview()
		await sendStateUpdate(state)
	}

	/**
	 * Reset the message translator's streaming state AND bump the conversation/replica fence
	 * (epoch). Called at every conversation boundary (task start/clear, history open, reinit,
	 * mode rebuild, new-session follow-up). Bumping the epoch BEFORE the new state is pushed
	 * means any straggler message/state from the previous task or render carries an older epoch
	 * and is dropped by the webview. Order matters: bump synchronously here, before any await.
	 */
	resetMessageTranslatorAndFence(): void {
		this.messageTranslatorState.reset()
		this.messageTranslatorState.getMinter().bumpEpoch()
	}

	async getStateToPostToWebview(snapshotAttempt = 0): Promise<ExtensionState> {
		// Build the base ExtensionState from StateManager, then layer the SDK's
		// task history on top.
		try {
			const snapshotTask = this.task
			const snapshotSession = this.sessions.getActiveSession()
			const checkpointRestoreInput = this.checkpointRestoreInput
			const snapshotEpoch = this.messageTranslatorState.getMinter().epoch
			syncTelemetrySettingFromSharedGlobalSettings(this.stateManager)
			const { getStateToPostToWebview: buildBaseState } = await import("@core/controller/state/getStateToPostToWebview")
			const baseStatePromise = timeOpenPart("base", () =>
				this.ensureWorkspaceManager().then((workspaceManager) =>
					buildBaseState({
						deferTaskHistory: true,
						task: snapshotTask,
						stateManager: this.stateManager,
						mcpHub: this.mcpHub,
						backgroundCommandRunning: this.backgroundCommandRunning,
						backgroundCommandTaskId: this.backgroundCommandTaskId,
						foregroundCommandRunning: this.foregroundCommands.isRunning,
						isRemoteConfigAvailable: this.isRemoteConfigAvailable,
						currentRemoteConfigRevision: this.currentRemoteConfigRevision,
						checkpointRestoreInput,
						// Without this the webview always receives workspaceRoots: [] on the
						// SDK path (classic Controller exposes a public workspaceManager;
						// SdkController builds one lazily). The task-header working-directory
						// badge and anything else keyed on workspaceRoots depend on it.
						workspaceManager,
					}),
				),
			)
			const groupsPromise = timeOpenPart("groups", () => this.listTaskGroups?.()).catch((error) => {
				Logger.warn("[SdkController] Failed to list task groups for webview state:", error)
				return undefined
			})
			const branchPromise = timeOpenPart("branch", () => this.resolveCurrentBranch?.()).catch(() => undefined)
			const promptsPromise = snapshotSession
				? Promise.resolve()
						.then(() => snapshotSession.sdkHost.pendingPrompts("list", { sessionId: snapshotSession.sessionId }))
						.catch((error) => {
							Logger.error("[SdkController] Failed to list pending prompts for webview state:", error)
							return []
						})
				: Promise.resolve([])
			const revision = this.taskHistory.revision
			// Only live rows are inspected here; persisted history is keyed by its store revision.
			// Include values because child previews/usage are updated in place.
			const cached = this.historyProjectionCache
			// The list doesn't depend on which thread is open, unless that thread (or its parent) needs a row
			// the last build compacted or didn't have, such as a just-started thread not saved yet. Switching
			// between saved recent threads then reuses the list, and the panel isn't sent it again.
			const focusId = snapshotTask?.taskId
			const focusSaved = !focusId || !!cached?.recordIds.has(focusId)
			const focusItem = focusId ? cached?.fullItems.get(focusId) : undefined
			const focusFull =
				!focusId ||
				!focusSaved ||
				(!!focusItem && (!focusItem.parentTaskId || cached!.fullItems.has(focusItem.parentTaskId)))
			// An unsaved thread's row is built from its first message.
			const unsavedFocusKey = (saved: boolean) =>
				!focusId || saved
					? undefined
					: JSON.stringify([
							focusId,
							snapshotTask?.messageStateHandler.getClineMessages().find((message) => message.say === "task"),
						])
			const liveKey = JSON.stringify([
				this.cloud?.getCurrentTaskInfo(),
				Array.from((this.sessions.getSessions?.() ?? new Map()).keys(), (id) => [id, this.liveTaskHistoryItem?.(id)]),
				Array.from(this.subagentThreads?.values() ?? []),
			])
			const legacy = this.stateManager.getGlobalStateKey?.("taskHistory")
			const reuse =
				revision !== undefined &&
				cached?.revision === revision &&
				cached.legacy === legacy &&
				cached.liveKey === liveKey &&
				(focusSaved ? focusFull : cached.unsavedFocusKey === unsavedFocusKey(false))
			activeOpenTiming()?.note(
				reuse
					? "list reused"
					: `list rebuilt (${!cached ? "none" : cached.revision !== revision ? "history changed" : cached.legacy !== legacy ? "legacy changed" : "live/focus changed"})`,
			)
			const recordsPromise = reuse
				? Promise.resolve(cached.records)
				: timeOpenPart(
						"records",
						() =>
							this.taskHistory.listHistory({
								limit: 10_000,
								hydrate: false,
								includeSubagents: true,
							}),
						(records) => `${records.length}`,
					)
			const [state, sdkHistoryRecords, taskGroups, currentBranch, queuedPrompts, , sideThreadViews, paneThreadViews] =
				await Promise.all([
					baseStatePromise,
					recordsPromise,
					groupsPromise,
					branchPromise,
					promptsPromise,
					timeOpenPart("automations", () => this.automations?.runner.load()),
					this.watchedSideThreads?.size ? timeOpenPart("sides", () => this.buildSideThreadViews()) : undefined,
					this.watchedPaneThreads?.size
						? timeOpenPart("panes", () => this.buildPaneThreadViews(snapshotTask?.taskId))
						: undefined,
				])
			const projectStart = performance.now()
			let processedTaskHistory: HistoryItem[]
			let historyStatuses: ExtensionState["sessionStatuses"]
			let historyCounts: ExtensionState["subagentCounts"]
			if (reuse) {
				processedTaskHistory = cached.history
				historyStatuses = cached.statuses
				historyCounts = cached.counts
			} else {
				const sdkTaskHistory = sdkHistoryRecords
					.map(sessionHistoryRecordToHistoryItem)
					.filter((item) => item.ts && item.task)
					.sort((a, b) => b.ts - a.ts)
				const legacyTaskHistory = state.taskHistory ?? []
				const mergedTaskHistoryById = new Map<string, HistoryItem>()

				// Keep the SDK records authoritative for migrated/new tasks, but append
				// legacy persisted history so pre-migration tasks still appear in the UI.
				for (const item of legacyTaskHistory) {
					mergedTaskHistoryById.set(item.id, item)
				}
				for (const item of sdkTaskHistory) {
					mergedTaskHistoryById.set(item.id, item)
				}

				// A just-started task may not be visible in SDK persisted history yet (the
				// history adapter can lag behind the active in-memory TaskProxy). Classic
				// state included the current task immediately, and the testing platform
				// asserts that taskHistory reflects newTask before the model turn completes.
				if (snapshotTask?.taskId && !mergedTaskHistoryById.has(snapshotTask.taskId)) {
					const taskMessage = snapshotTask.messageStateHandler
						.getClineMessages()
						.find((message) => message.type === "say" && message.say === "task" && message.text)
					if (taskMessage?.text) {
						mergedTaskHistoryById.set(snapshotTask.taskId, {
							id: snapshotTask.taskId,
							ts: taskMessage.ts || Date.now(),
							task: taskMessage.text,
							tokensIn: 0,
							tokensOut: 0,
							cacheWrites: 0,
							cacheReads: 0,
							totalCost: 0,
							modelId: snapshotTask.api?.getModel?.().id,
							cwdOnTaskInitialization: await this.getWorkspaceRoot(),
							taskGroupId: this.taskSessions.get(snapshotTask.taskId)?.taskGroupId,
							...(this.cloud?.getCurrentTaskInfo()
								? {
										executionTarget: "cloud" as const,
										cloudStatus: this.cloud.getCurrentTaskInfo()!.status,
										cloudRepoUrl: this.cloud.getCurrentTaskInfo()!.repoUrl,
										cloudBranch: this.cloud.getCurrentTaskInfo()!.branch,
									}
								: {}),
						})
					}
				}

				// The same persistence lag applies to every OTHER live session: closing
				// (X) a just-started chat, or starting one in the background, unfocuses
				// it while it keeps running. Without a synthesized row the inbox drops
				// the chat entirely — it looks deleted and cannot be reopened.
				for (const session of (this.sessions.getSessions?.() ?? new Map()).values()) {
					if (mergedTaskHistoryById.has(session.sessionId)) continue
					const item = this.liveTaskHistoryItem(session.sessionId)
					if (item) {
						item.cwdOnTaskInitialization ??= await this.getWorkspaceRoot().catch(() => undefined)
						mergedTaskHistoryById.set(session.sessionId, item)
					}
				}

				for (const child of this.subagentThreads?.values() ?? []) {
					mergedTaskHistoryById.set(child.id, child)
				}
				// Asides show their parent's task, including ones filed wrong before the cascade existed.
				const sortedHistory = withEffectiveTaskGroups(
					Array.from(mergedTaskHistoryById.values())
						.filter((item) => item.ts && item.task)
						.sort((a, b) => b.ts - a.ts),
				)
				const sortedById = new Map(sortedHistory.map((item) => [item.id, item]))
				const focusedItem = snapshotTask ? mergedTaskHistoryById.get(snapshotTask.taskId) : undefined
				processedTaskHistory = buildStateTaskHistory(sortedHistory, [
					focusedItem?.isSubagent ? undefined : focusedItem?.id,
					focusedItem?.parentTaskId,
				])

				historyStatuses = {
					...Object.fromEntries(processedTaskHistory.map((item) => [item.id, "done" as const])),
					...Object.fromEntries(sdkHistoryRecords.map((record) => [record.sessionId, restoredThreadStatus(record)])),
				}
				historyCounts = Object.fromEntries(
					processedTaskHistory
						.filter((item) => (item.subagentCount ?? 0) > 0)
						.map((item) => [item.id, { total: item.subagentCount ?? 0, live: 0 }]),
				)

				// Do not cache a build that raced a persistence write.
				if (revision !== undefined && revision === this.taskHistory.revision) {
					this.historyProjectionCache = {
						version: randomUUID(),
						revision,
						legacy,
						liveKey,
						unsavedFocusKey: unsavedFocusKey(sdkHistoryRecords.some((record) => record.sessionId === focusId)),
						recordIds: new Set(sdkHistoryRecords.map((record) => record.sessionId)),
						// Rows sent in full; the rest went out compacted.
						fullItems: new Map(
							processedTaskHistory
								.filter((item) => sortedById.get(item.id) === item)
								.map((item) => [item.id, item]),
						),
						records: sdkHistoryRecords,
						history: processedTaskHistory,
						statuses: historyStatuses,
						counts: historyCounts,
					}
				}
			}

			if (!reuse)
				activeOpenTiming()?.note(
					`project ${Math.round(performance.now() - projectStart)} ${processedTaskHistory.length} items`,
				)
			// Stamp the snapshot with the current epoch and a fresh monotonic version, sampled
			// from the SAME counter that stamps messages. This lets the webview ignore stale
			// out-of-order state pushes and fence traffic from a previous task/render. Sampled
			// synchronously here (no await between sampling and return).
			const minter = this.messageTranslatorState.getMinter()
			// Rebuild if focus moved while gathering state. Read rows and stamp them together below.
			if (
				this.task !== snapshotTask ||
				this.sessions.getActiveSession() !== snapshotSession ||
				minter.epoch !== snapshotEpoch
			) {
				if (snapshotAttempt === 0) {
					return this.getStateToPostToWebview(1)
				}
				throw new Error("Task changed while building webview state")
			}
			const currentCloudTask = this.cloud?.getCurrentTaskInfo()
			const liveSelection =
				snapshotTask && snapshotSession?.sessionId === snapshotTask.taskId
					? (this.taskSessions?.get(snapshotTask.taskId)?.apiSelection ?? snapshotSession.apiSnapshot?.selection)
					: undefined
			const pendingSelection = snapshotTask ? this.taskSessions?.get(snapshotTask.taskId)?.pendingApiSelection : undefined
			const pickerSelection =
				pendingSelection ??
				liveSelection ??
				(snapshotTask ? this.taskSessions.get(snapshotTask.taskId)?.apiSelection : this.draftApiSelection)
			const nextMessagePick = this.configuredNextMessageSelections?.peek(snapshotTask?.taskId ?? "", state.mode ?? "act")
			const focusedSessionModels = focusedModelsFromSnapshot(snapshotSession?.apiSnapshot, liveSelection)
			const child = snapshotTask ? this.subagentThreads?.get(snapshotTask.taskId) : undefined
			const focusedOwner = child ? (child.runtimeOwnerTaskId ?? child.parentTaskId) : snapshotTask?.taskId
			const ownerInteractions = focusedOwner ? this.taskSessions.get(focusedOwner)?.interactions : undefined
			const approvalSession = child && focusedOwner ? this.sessions.getSession?.(focusedOwner) : snapshotSession
			const outsideEditsApprovalId = approvalSession && this.outsideEditsApprovals?.get(approvalSession)
			const decision = child
				? this.taskSessions
						.get(child.runtimeOwnerTaskId ?? child.parentTaskId ?? "")
						?.interactions.getPendingDecision(child.agentId ?? "")
				: ownerInteractions?.getPendingDecision?.()
			const pendingSubagentDecisions = pendingSubagentDecisionsFor(
				this.subagentThreads,
				this.taskSessions,
				snapshotTask?.taskId,
			)
			const childDecisionStatuses = Object.fromEntries(
				Array.from(this.subagentThreads?.values() ?? [])
					.filter(
						(item) =>
							this.taskSessions
								.get(item.runtimeOwnerTaskId ?? item.parentTaskId ?? "")
								?.interactions.hasPendingDecisionForAgent?.(item.agentId ?? "") ||
							this.taskSessions
								.get(item.runtimeOwnerTaskId ?? item.parentTaskId ?? "")
								?.interactions.getPendingDecision(item.agentId ?? ""),
					)
					.map((item) => [item.id, "waiting" as const]),
			)
			const childRecord = child ? sdkHistoryRecords.find((record) => record.sessionId === child.id) : undefined
			const childStatus = child
				? (this.sessions.sessionStatuses[child.id] ?? (childRecord ? restoredThreadStatus(childRecord) : "done"))
				: undefined
			// The projected decision has its own freshness stamp. Once it resolves,
			// publish a newer child phase so the replica can leave awaiting_approval.
			const childTurn = child
				? {
						...(decision
							? {
									phase:
										decision.kind === "approval"
											? ("awaiting_approval" as const)
											: ("awaiting_followup" as const),
									anchorTs: decision.message.ts,
								}
							: this.turnStateTracker.get()),
						seq: minter.nextSeq(),
					}
				: undefined
			const currentRows = snapshotTask?.messageStateHandler.getClineMessages() ?? state.clineMessages
			const rows =
				child && decision
					? [...currentRows.filter((message) => message.ts !== decision.message.ts), decision.message]
					: currentRows
			return {
				...state,
				clineMessages: rows,
				// Optional for unit tests that supply a partial controller.
				...(snapshotTask && this.transcriptWindow?.project(snapshotTask.taskId, rows)),
				...(child
					? {
							subagentView: {
								parentTaskId: child.parentTaskId!,
								agentId: child.agentId!,
								status: decision || childDecisionStatuses[child.id] ? ("waiting" as const) : childStatus!,
								pendingDecision: decision?.kind,
							},
						}
					: { subagentView: null }),
				focusedSessionModels,
				pendingSubagentDecisions,
				outsideEditsApproval:
					focusedOwner && outsideEditsApprovalId ? { taskId: focusedOwner, id: outsideEditsApprovalId } : undefined,
				composerApiSelection: withNextMessagePick(pickerSelection, nextMessagePick, state.mode),
				composerNextMessageOnly: !!nextMessagePick,
				composerApiConfiguration: pickerSelection
					? resolveApiConfigurationForTaskSelection(
							this.stateManager,
							state.apiConfiguration ?? {},
							state.mode,
							pickerSelection,
						)
					: undefined,
				currentTaskItem: snapshotTask?.taskId
					? processedTaskHistory.find((item) => item.id === snapshotTask.taskId)
					: undefined,
				deletedOpenThread: this.deletedOpenThread,
				// Optional-called: unit tests build state from partial controller stubs.
				sideThreadViews,
				// Every post carries them all; the subscription leaves out the ones a webview already has.
				paneThreadViews,
				paneThreadIds: paneThreadViews ? [...this.watchedPaneThreads] : [],
				taskHistory: processedTaskHistory,
				taskHistoryVersion: reuse
					? cached.version
					: this.historyProjectionCache?.history === processedTaskHistory
						? this.historyProjectionCache.version
						: randomUUID(),
				// Optional-called: unit tests drive getStateToPostToWebview with
				// partial controller stubs that don't carry these members.
				taskGroups: taskGroups ?? [],
				currentBranch,
				turnState:
					childTurn ??
					(decision
						? {
								phase: decision.kind === "approval" ? "awaiting_approval" : "awaiting_followup",
								anchorTs: decision.message.ts,
								seq: minter.nextSeq(),
							}
						: this.turnStateTracker.get()),
				queuedPrompts,
				cloudSessionsAvailable: isCloudSessionsFeatureAvailable(),
				cloudSessionsEnabled: isCloudSessionsFeatureEnabled(),
				cloudTaskTarget: isCloudSessionsFeatureEnabled() ? this.cloudTaskTarget.view() : undefined,
				currentCloudTask,
				cloudModelId: isCloudSessionsFeatureEnabled() || currentCloudTask ? this.cloud.getCloudModelId() : undefined,
				nextCloudModelId: isCloudSessionsFeatureEnabled() || currentCloudTask ? this.cloud.nextCloudModelId() : undefined,
				clinePassSubscribed: isCloudSessionsFeatureEnabled() ? this.cloud.clinePassSubscribed() : undefined,
				sessionStatuses: {
					...historyStatuses,
					...this.sessions.sessionStatuses,
					...childDecisionStatuses,
					...this.automationThreadStatuses,
				},
				// Live sessions report total + running; persisted history totals fill
				// in settled tasks whose sessions are gone.
				subagentCounts: {
					...historyCounts,
					...this.sessions.subagentCounts,
				},
				stateVersion: minter.nextSeq(),
				epoch: minter.epoch,
			}
		} catch (error) {
			Logger.error("[SdkController] Failed to get state for webview:", error)
			throw error
		}
	}

	// ---- Terminal settings ----

	/**
	 * Apply the user's terminal settings from StateManager to a terminal manager.
	 * Called once when the lazy terminal manager is first created, and can be
	 * called again when settings change at runtime.
	 */
	applyTerminalSettings(terminalManager: VscodeTerminalManager): void {
		const shellIntegrationTimeout = this.stateManager.getGlobalSettingsKey("shellIntegrationTimeout")
		if (shellIntegrationTimeout !== undefined) {
			terminalManager.setShellIntegrationTimeout(Number(shellIntegrationTimeout))
		}

		const terminalReuseEnabled = this.stateManager.getGlobalStateKey("terminalReuseEnabled")
		if (terminalReuseEnabled !== undefined) {
			terminalManager.setTerminalReuseEnabled(!!terminalReuseEnabled)
		}

		const defaultTerminalProfile = this.stateManager.getGlobalSettingsKey("defaultTerminalProfile")
		if (defaultTerminalProfile !== undefined && defaultTerminalProfile !== "") {
			terminalManager.setDefaultTerminalProfile(String(defaultTerminalProfile))
		}

		Logger.log(
			`[SdkController] Applied terminal settings: profile=${defaultTerminalProfile ?? "default"}, ` +
				`timeout=${shellIntegrationTimeout ?? 4000}, reuse=${terminalReuseEnabled ?? true}`,
		)
	}

	/**
	 * Get the terminal manager instance (if created).
	 * Used by updateSettings handlers to apply runtime changes.
	 */
	get terminalManager(): VscodeTerminalManager | undefined {
		return this._terminalManager
	}

	// ---- Workspace (kept from classic) ----

	private _workspaceManager?: WorkspaceRootManager
	private _workspaceManagerPathsKey?: string

	async ensureWorkspaceManager(): Promise<WorkspaceRootManager | undefined> {
		try {
			const { paths } = await HostProvider.workspace.getWorkspacePaths({})
			// When no workspace folder is open, fall back to the active session's
			// working directory (if known) or the shared chat workspace, the same
			// root getWorkspaceRoot() gives sessions. The legacy Controller always
			// seeded its manager with a fallback root (setupWorkspaceManager →
			// getCwd(getDesktopDir())), so @-mention file search kept working in
			// an empty window; returning undefined here instead made searchFiles
			// emit task.mention_failed (workspace_unavailable) with zero results.
			const validPaths = resolveWorkspaceManagerPaths(
				paths,
				this.lastKnownWorkspaceRoot ?? (await this.getNoWorkspaceFallback()),
			)
			if (validPaths.length === 0) {
				return undefined
			}
			// Rebuild only when the set of workspace folders changes
			const pathsKey = JSON.stringify(validPaths)
			if (!this._workspaceManager || this._workspaceManagerPathsKey !== pathsKey) {
				this._workspaceManager = await WorkspaceRootManager.fromPaths(validPaths)
				this._workspaceManagerPathsKey = pathsKey
			}
			return this._workspaceManager
		} catch (error) {
			Logger.warn("[SdkController] Failed to build workspace manager:", error)
			return undefined
		}
	}
}
