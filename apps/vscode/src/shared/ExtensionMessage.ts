// type that represents json data that is sent from extension to webview, called ExtensionMessage and has 'type' enum which can be 'plusButtonClicked' or 'settingsButtonClicked' or 'hello'

import type { GeneratedMedia } from "@cline/shared"
import { WorkspaceRoot } from "@shared/multi-root/types"
import { RemoteConfigFields } from "@shared/storage/state-keys"
import type { Environment } from "../config"
import { AutoApprovalSettings } from "./AutoApprovalSettings"
import { ApiConfiguration } from "./api"
import type { TaskApiSelection } from "./api-profiles"
import { BrowserSettings } from "./BrowserSettings"
import { ClineFeatureSetting } from "./ClineFeatureSetting"
import { BannerCardData } from "./cline/banner"
import { ClineRulesToggles } from "./cline-rules"
import type { CloudTaskTargetView, CurrentCloudTaskInfo } from "./cloud/cloud-sessions"
import { HistoryItem } from "./HistoryItem"
import { McpDisplayMode } from "./McpDisplayMode"
import type { MessageReferenceInfo } from "./message-references"
import { ClineMessageModelInfo } from "./messages"
import type { ModelPick } from "./model-settings"
import { OnboardingModelGroup } from "./proto/cline/state"
import { Mode } from "./storage/types"
import { TelemetrySetting } from "./TelemetrySetting"
import type { TaskGroupSummary } from "./task-groups"
import type { TerminalEnvironmentWebviewState } from "./terminal-environment"
import type { TopBarButtonId } from "./topBarButtons"
import { UserInfo } from "./UserInfo"
// webview will hold state
export interface ExtensionMessage {
	type: "grpc_response" // New type for gRPC responses
	grpc_response?: GrpcResponse
}

export type GrpcResponse = {
	message?: any // JSON serialized protobuf message
	request_id: string // Same ID as the request
	error?: string // Optional error message
	is_streaming?: boolean // Whether this is part of a streaming response
	sequence_number?: number // For ordering chunks in streaming responses
}

export type Platform = "aix" | "darwin" | "freebsd" | "linux" | "openbsd" | "sunos" | "win32" | "unknown"

export const DEFAULT_PLATFORM = "unknown"

export const COMMAND_CANCEL_TOKEN = "__cline_command_cancel__"

/** A side thread shown without being the focused thread: its own messages after its fork. */
export interface SideThreadView {
	id: string
	messages: ClineMessage[]
	phase?: TurnPhase
}

/**
 * A thread shown in a pane other than the focused one: what the focused view would get for it
 * (its transcript window, turn state and queue), so the pane renders the full chat.
 */
export interface PaneThreadView {
	id: string
	/** Changes whenever the view does; a state post leaves out views whose key the webview already has. */
	key: string
	clineMessages: ClineMessage[]
	/** Set on the wire when `clineMessages` has references (see state-delta.ts): the rows' revision. */
	rowRefsRev?: string
	transcriptWindow?: import("./transcript-window").TranscriptWindowState
	turnState?: TurnState
	queuedPrompts?: QueuedPrompt[]
	subagentView?: ExtensionState["subagentView"]
	/** The thread's own composer: its mode, model pick and the models its session runs. */
	composer?: {
		mode?: ExtensionState["mode"]
		composerApiSelection?: ExtensionState["composerApiSelection"]
		composerApiConfiguration?: ExtensionState["composerApiConfiguration"]
		composerNextMessageOnly?: boolean
		focusedSessionModels?: ExtensionState["focusedSessionModels"]
	}
	/** Its subagents' approvals and questions waiting on the user, with inline controls in the pane. */
	pendingSubagentDecisions?: ExtensionState["pendingSubagentDecisions"]
}

/** See {@link ExtensionState.deletedOpenThread}. */
export interface DeletedOpenThread {
	id: string
	/** The task (group) the thread was filed in, resolved before the delete. */
	taskGroupId?: string
	seq: number
}

import type { TranscriptWindowState } from "./transcript-window"

export interface ExtensionState {
	/**
	 * Set on a full post that leaves out values the webview already has (see state-delta.ts): the keys
	 * it no longer has at all. The webview keeps its other values.
	 */
	clearedKeys?: string[]
	/** Set on a post whose `clineMessages` has references (see state-delta.ts): the rows' revision. */
	rowRefsRev?: string
	modelSettings?: import("./model-settings-state").ModelSettingsState
	modelSettingsMigrationStatus?: import("./model-settings-migration-status").ModelSettingsMigrationStatus
	openTelemetrySettings?: Pick<
		import("./proto/cline/state").Settings,
		| "openTelemetryEnabled"
		| "openTelemetryMetricsExporter"
		| "openTelemetryLogsExporter"
		| "openTelemetryTracesExporter"
		| "openTelemetryOtlpProtocol"
		| "openTelemetryOtlpEndpoint"
		| "openTelemetryOtlpMetricsProtocol"
		| "openTelemetryOtlpMetricsEndpoint"
		| "openTelemetryOtlpLogsProtocol"
		| "openTelemetryOtlpLogsEndpoint"
		| "openTelemetryMetricExportInterval"
		| "openTelemetryOtlpInsecure"
		| "openTelemetryLogBatchSize"
		| "openTelemetryLogBatchTimeout"
		| "openTelemetryLogMaxQueueSize"
	>

	sessionStatuses: Record<string, "running" | "waiting" | "done" | "error" | "stopped">
	outsideEditsApproval?: { taskId: string; id: string }
	/** Child threads use the normal transcript, with decisions forwarded to their parent. */
	subagentView?: {
		parentTaskId: string
		agentId: string
		status: "running" | "waiting" | "done" | "error" | "stopped"
		pendingDecision?: "approval" | "question"
	} | null
	/**
	 * Subagent counts per task id. Live sessions report total spawned + still
	 * running; settled/history rows fall back to the persisted `subagentCount`
	 * on HistoryItem (rendered as `live: 0`).
	 */
	subagentCounts: Record<string, { total: number; live: number }>
	enterSendsAs: "steer" | "interject"
	promptStash: {
		id: string
		text: string
		quotes: { text: string; note: string; source?: string }[]
		messageTags?: {
			threadId: string
			messageIndex: number
			toolCallId?: string
			block?: number
			text: string
			source: string
		}[]
		ts: number
		taskId?: string
	}[]
	isNewUser: boolean
	welcomeViewCompleted: boolean
	onboardingModels: OnboardingModelGroup | undefined
	apiConfiguration?: ApiConfiguration
	/** Immutable model details from the focused session's build, independent of saved profile edits. */
	/** Composer values are separate from Settings defaults. On home, this is the next-chat draft. */
	composerApiSelection?: TaskApiSelection
	composerApiConfiguration?: ApiConfiguration
	composerNextMessageOnly?: boolean
	focusedSessionModels?: Partial<
		Record<
			Mode,
			{
				profileId?: string
				provider?: string
				modelId: string
				reasoningEffort?: ApiConfiguration["actModeReasoningEffort"]
				/** The row and level a session on the new settings was built with. */
				pick?: ModelPick
			}
		>
	>
	autoApprovalSettings: AutoApprovalSettings
	browserSettings: BrowserSettings
	remoteBrowserHost?: string
	preferredLanguage?: string
	mode: Mode
	clineMessages: ClineMessage[]
	transcriptWindow?: TranscriptWindowState
	/** Row order for a state subscription update that sends only changed rows. */
	transcriptOrder?: number[]
	/** Actionable child decisions belonging to the focused thread's runtime. */
	pendingSubagentDecisions?: {
		taskId: string
		name: string
		kind: "approval" | "question"
		message: ClineMessage
	}[]
	checkpointRestoreInput?: {
		text: string
		images?: string[]
		files?: string[]
		sessionId: string
	}
	/**
	 * The single authoritative UI mode for the current turn, owned by the extension. The webview
	 * renders the footer/buttons/thinking indicator from this, NOT from the tail of clineMessages.
	 * Optional for classic/legacy (absent => webview falls back to legacy tail heuristics).
	 */
	turnState?: TurnState
	/**
	 * Follow-up prompts submitted while the active agent turn is still running.
	 * These are owned by the SDK pending-prompt queue and are sent after the
	 * current turn reaches a safe continuation point.
	 */
	queuedPrompts?: QueuedPrompt[]
	/**
	 * Monotonic version of this state snapshot. The webview applies a snapshot only if its
	 * stateVersion is newer than the last applied, so stale/out-of-order state pushes are
	 * ignored. Stamped by the extension. Optional for classic/legacy.
	 */
	stateVersion?: number
	/**
	 * Conversation/replica fence for this snapshot (see ClineMessage.epoch). A snapshot with a
	 * newer epoch replaces the webview transcript; an older one is dropped; an equal one merges.
	 * Optional for classic/legacy.
	 */
	epoch?: number
	currentTaskItem?: HistoryItem
	/**
	 * The last open thread a delete removed, with the task it was in (if any). `seq` grows per
	 * deletion so the webview leaves the dead thread once: for that task's page, else home.
	 */
	deletedOpenThread?: DeletedOpenThread
	/** Own messages of the side threads the webview watches (shown beside main or in the side-question card). */
	sideThreadViews?: SideThreadView[]
	/** Views of the threads in unfocused panes that changed since the last post (see {@link paneThreadIds}). */
	paneThreadViews?: PaneThreadView[]
	/** Every thread the host watches for panes: a view not in this list is gone, one not in paneThreadViews is unchanged. */
	paneThreadIds?: string[]
	mcpMarketplaceEnabled?: boolean
	mcpDisplayMode: McpDisplayMode
	planActSeparateModelsSetting: boolean
	enableCheckpointsSetting?: boolean
	platform: Platform
	environment?: Environment
	/** The editor Cline runs in, as the host reports it ("Visual Studio Code", "Cursor", "PyCharm Professional"). */
	hostName?: string
	shouldShowAnnouncement: boolean
	/** Opaque projection version. Absent on legacy full snapshots. */
	taskHistoryVersion?: string
	taskHistory: HistoryItem[]
	/** Task groups ("Tasks" in the UI) with note counts, from ~/.cline/data/task-groups. */
	taskGroups: TaskGroupSummary[]
	/** Current git branch of the workspace ("" outside a repo / detached HEAD). */
	currentBranch?: string
	telemetrySetting: TelemetrySetting
	shellIntegrationTimeout: number
	terminalReuseEnabled?: boolean
	defaultTerminalProfile?: string
	vscodeTerminalExecutionMode: string
	backgroundCommandRunning?: boolean
	backgroundCommandTaskId?: string
	/**
	 * True while a foreground (VS Code terminal) command is awaited by a
	 * run_commands tool call. Drives the "Proceed While Running" button.
	 */
	foregroundCommandRunning?: boolean
	lastCompletedCommandTs?: number
	userInfo?: UserInfo
	version: string
	/**
	 * Which rollout bundle this build is ("legacy" or "next"). Only present for
	 * bundles built by the combined rollout workflow; undefined for ordinary builds.
	 */
	extensionVariant?: "legacy" | "next"
	distinctId: string
	globalClineRulesToggles: ClineRulesToggles
	localClineRulesToggles: ClineRulesToggles
	localWorkflowToggles: ClineRulesToggles
	globalWorkflowToggles: ClineRulesToggles
	localCursorRulesToggles: ClineRulesToggles
	localWindsurfRulesToggles: ClineRulesToggles
	remoteRulesToggles?: ClineRulesToggles
	remoteWorkflowToggles?: ClineRulesToggles
	localAgentsRulesToggles: ClineRulesToggles
	mcpResponsesCollapsed?: boolean
	useAutoCondense?: boolean
	compactionStrategy?: string
	webSearchEnabled?: boolean
	subagentsEnabled?: boolean
	subagentsMaxConcurrent?: number
	subagentsAllowWrite?: boolean
	subagentsAllowCommands?: boolean
	subagentsAllowMcp?: boolean
	subagentsAllowWeb?: boolean
	threadTitlesEnabled?: boolean
	/** Terminal environment per scope; workspace values come from workspace state. */
	terminalEnvironment?: TerminalEnvironmentWebviewState
	worktreesEnabled?: ClineFeatureSetting
	favoritedModelIds: string[]
	// NEW: Add workspace information
	workspaceRoots: WorkspaceRoot[]
	primaryRootIndex: number
	isMultiRootWorkspace: boolean
	multiRootSetting: ClineFeatureSetting
	lastDismissedInfoBannerVersion: number
	lastDismissedModelBannerVersion: number
	lastDismissedCliBannerVersion: number
	dismissedBanners?: Array<{ bannerId: string; dismissedAt: number }>
	hooksEnabled?: boolean
	remoteConfigSettings?: Partial<RemoteConfigFields>
	remoteConfigRevision?: number
	globalSkillsToggles?: Record<string, boolean>
	localSkillsToggles?: Record<string, boolean>
	backgroundEditEnabled?: boolean
	optOutOfRemoteConfig?: boolean
	remoteConfigAvailable?: boolean
	showFeatureTips?: boolean
	/** In-app toasts when a background thread finishes or needs input. */
	threadToastsEnabled?: boolean
	/** How long a completion toast stays, in seconds. */
	threadToastSeconds?: number
	/** Switching to Act right after an Ask answer also continues it (default on). */
	continueAnswerOnActSwitch?: boolean
	/** Settings › Layout: /side opens its side thread in the split pane. */
	sideInNewPane?: boolean
	/** One view (beta): the thread list beside the chat instead of a separate home page (default off). */
	oneViewEnabled?: boolean
	/** Title-bar buttons the user hid in Settings › Layout (Customize and Account by default). */
	topBarHiddenButtons?: TopBarButtonId[]
	banners?: BannerCardData[]
	welcomeBanners?: BannerCardData[]
	/** Cline Cloud sessions rollout flag; shows the Settings toggle. */
	cloudSessionsAvailable?: boolean
	/** Cline Cloud sessions are available and turned on in Settings. */
	cloudSessionsEnabled?: boolean
	/** Where a new task runs, resolved from the user's choice, the account's repositories and the workspace. */
	cloudTaskTarget?: CloudTaskTargetView
	/** Present while the displayed task runs in Cline Cloud. */
	currentCloudTask?: CurrentCloudTaskInfo
	/** Cline model the displayed cloud task runs on, else the one a new cloud task would use. */
	cloudModelId?: string
	/** Cline model a new cloud task would run on; Settings edits this one. */
	nextCloudModelId?: string
	/** Whether the account has ClinePass for cloud tasks; unset until checked, or when the check failed. */
	clinePassSubscribed?: boolean
	openAiCodexIsAuthenticated?: boolean
}

/**
 * The authoritative UI mode for the current agent turn, owned by the extension. The webview reads
 * this instead of inferring mode from the tail of clineMessages.
 */
export type TurnPhase =
	| "idle" // no active turn; input enabled, no buttons
	| "streaming" // model producing content / tool running; Thinking + Cancel
	| "awaiting_approval" // a tool/command/mcp/subagent approval is pending
	| "awaiting_followup" // ask_question / plan_mode_respond / done-without-completion
	| "completed" // attempt_completion done; Start New Task
	| "error" // api_req_failed / fatal; Retry / recovery
	| "resumable" // task cancelled / interrupted; Resume Task

export interface TurnState {
	phase: TurnPhase
	/** ts of the ClineMessage this phase is "about" (e.g. the pending approval/ask). */
	anchorTs?: number
	/** Monotonic; the webview keeps the highest-seq TurnState and ignores older ones. */
	seq: number
}

export interface QueuedPrompt {
	id: string
	prompt: string
	delivery: "queue" | "steer"
	attachmentCount: number
}

export interface ClineMessage {
	decisionId?: string
	canApproveOutsideEditsForSession?: boolean
	subagentTaskId?: string
	subagentName?: string
	/** Index in the persisted SDK transcript, for conversation-only forks. */
	sdkMessageIndex?: number
	sdkToolCallId?: string
	/** Message tags the user attached to this user message, parsed out of its text for display. */
	messageReferences?: MessageReferenceInfo[]
	ts: number
	type: "ask" | "say"
	ask?: ClineAsk
	say?: ClineSay
	text?: string
	reasoning?: string
	images?: string[]
	media?: GeneratedMedia[]
	files?: string[]
	partial?: boolean
	/**
	 * Freshness counter for convergent-replica merging on the webview side. Monotonically
	 * increasing per process; a higher `seq` means a newer copy of the SAME `ts` (identity).
	 * Stamped by the extension as the message flows to the webview. Optional for classic/legacy.
	 */
	seq?: number
	/**
	 * Conversation/replica fence. Messages from an older epoch (a previous task or a previous
	 * render of the same task) are dropped by the webview. Stamped by the extension. Optional
	 * for classic/legacy.
	 */
	epoch?: number
	commandCompleted?: boolean
	lastCheckpointHash?: string
	isCheckpointCheckedOut?: boolean
	isOperationOutsideWorkspace?: boolean
	conversationHistoryIndex?: number
	conversationHistoryDeletedRange?: [number, number] // for when conversation history is truncated for API requests
	modelInfo?: ClineMessageModelInfo
	/**
	 * The mode a user message (`task` / `user_feedback`) was sent in. Live rows get it when they
	 * are sent; history recovers it from the persisted <user_input mode="..."> wrapper. Older
	 * messages have none and render like Act.
	 */
	sentMode?: "plan" | "act"
}

export type ClineAsk =
	| "followup"
	| "plan_mode_respond"
	| "act_mode_respond"
	| "command"
	| "command_output"
	| "completion_result"
	| "tool"
	| "api_req_failed"
	| "resume_task"
	| "resume_completed_task"
	| "mistake_limit_reached"
	| "browser_action_launch"
	| "use_mcp_server"
	| "new_task"
	| "condense"
	| "summarize_task"
	| "report_bug"
	| "use_subagents"

export type ClineSay =
	| "subagent_update"
	| "task"
	| "error"
	| "api_req_started"
	| "api_req_finished"
	| "text"
	| "reasoning"
	| "completion_result"
	| "plan_completion_result" // turn-final plan-mode response inferred at turn end (SDK path)
	| "user_feedback"
	| "user_feedback_diff"
	| "command"
	| "command_output"
	| "tool"
	| "shell_integration_warning"
	| "shell_integration_warning_with_suggestion"
	| "browser_action_launch"
	| "browser_action"
	| "browser_action_result"
	| "mcp_server_request_started"
	| "mcp_server_response"
	| "mcp_notification"
	| "use_mcp_server"
	| "diff_error"
	| "deleted_api_reqs"
	| "clineignore_error"
	| "command_permission_denied"
	| "checkpoint_created"
	| "load_mcp_documentation"
	| "info" // Added for general informational messages like retry status
	| "hook_status"
	| "hook_output_stream"
	| "subagent"
	| "use_subagents"
	| "subagent_usage"
	| "conditional_rules_applied"
	| "compaction" // context compaction progress/result divider
	| "cloud_provisioning" // cloud sandbox start/resume progress
	| "notebook_changes"
	| "walkthrough_ready"
	| "automation_step" // automation thread: one step's card; text is AutomationStepRowPayload JSON
	| "automation_output" // automation thread: the run's final output; text is AutomationOutputRowPayload JSON

export interface ClineSayTool {
	tool:
		| "editedExistingFile"
		| "newFileCreated"
		| "fileDeleted"
		| "readFile"
		| "listFilesTopLevel"
		| "listFilesRecursive"
		| "listCodeDefinitionNames"
		| "searchFiles"
		| "webFetch"
		| "webSearch"
		| "summarizeTask"
		| "useSkill"
		| "notebook"
		| "script"
	action?: "read" | "write" | "delete"
	/** `notebook` rows from the `about_you` tool: the change is to About you, not a task's notebook. */
	aboutYou?: boolean
	notebookError?: string
	name?: string
	/** `script` tool: what is being asked and the option values; unreviewed definitions include the command template and cwd. */
	scriptCommand?: string
	scriptCwd?: string
	scriptFingerprint?: string
	scriptAction?: "load" | "run"
	scriptOptions?: Record<string, string | boolean>
	path?: string
	diff?: string
	content?: string
	regex?: string
	filePattern?: string
	operationIsLocatedInWorkspace?: boolean
	/** Starting line numbers in the original file where each SEARCH block matched */
	startLineNumbers?: number[]
	/** One-based inclusive line range requested by read_file; readLineEnd omitted = open-ended read (for UI summaries). */
	readLineStart?: number
	readLineEnd?: number
}

// must keep in sync with system prompt
const browserActions = ["launch", "click", "type", "scroll_down", "scroll_up", "close"] as const
export type BrowserAction = (typeof browserActions)[number]

export interface ClineSayBrowserAction {
	action: BrowserAction
	coordinate?: string
	text?: string
}

export type SubagentExecutionStatus = "pending" | "running" | "completed" | "failed" | "stopped"

export interface SubagentStatusItem {
	toolCallId?: string
	childSessionId?: string
	index: number
	prompt: string
	/** Access level requested via spawn_agent ("read" default, "write" for editing tools). */
	access?: "read" | "write"
	/** Resolved sub-agent profile name ("parent" = inherited model) shown as a chip. */
	profile?: string
	reasoningEffort?: string
	status: SubagentExecutionStatus
	toolCalls: number
	inputTokens: number
	outputTokens: number
	totalCost: number
	contextTokens: number
	contextWindow: number
	contextUsagePercentage: number
	latestToolCall?: string
	result?: string
	error?: string
}

export interface ClineSaySubagentStatus {
	status: "running" | "completed" | "failed"
	total: number
	completed: number
	successes: number
	failures: number
	toolCalls: number
	inputTokens: number
	outputTokens: number
	contextWindow: number
	maxContextTokens: number
	maxContextUsagePercentage: number
	items: SubagentStatusItem[]
}

export type BrowserActionResult = {
	screenshot?: string
	logs?: string
	currentUrl?: string
	currentMousePosition?: string
}

export interface ClineAskUseMcpServer {
	serverName: string
	type: "use_mcp_tool" | "access_mcp_resource"
	toolName?: string
	arguments?: string
	uri?: string
}

export interface ClineAskUseSubagents {
	prompts: string[]
	/** Parallel to `prompts`: access level requested for each spawned subagent. */
	access?: ("read" | "write")[]
}

export interface ClinePlanModeResponse {
	response: string
	options?: string[]
	selected?: string
}

export interface ClineAskQuestion {
	question: string
	options?: string[]
	selected?: string
}

export interface ClineApiReqInfo {
	request?: string
	tokensIn?: number
	tokensOut?: number
	cacheWrites?: number
	cacheReads?: number
	cost?: number
	/** The model that served this request; absent on requests recorded before it was stamped. */
	modelId?: string
	providerId?: string
	cancelReason?: ClineApiReqCancelReason
	streamingFailedMessage?: string
}

/**
 * JSON payload of a say:"compaction" message. Mirrors the CLI's compaction
 * divider (apps/cli/src/tui/utils/compaction-status.ts): a "started" row shows
 * a spinner and is later updated in place (same ts) to its terminal status.
 */
export interface ClineCompactionInfo {
	status: "started" | "completed" | "skipped" | "failed" | "cancelled"
	mode: "auto" | "manual"
	tokensBefore?: number
	tokensAfter?: number
	messagesBefore?: number
	messagesAfter?: number
}

/**
 * JSON payload of a say:"cloud_provisioning" message. The row is updated in
 * place (same ts) as the sandbox advances through its phases.
 */
export interface ClineCloudProvisioningInfo {
	phase: "starting" | "cloning_repo" | "agent_starting" | "resuming"
	repo?: string
	branch?: string
}

export interface ClineSubagentUsageInfo {
	source: "subagents"
	tokensIn: number
	tokensOut: number
	cacheWrites: number
	cacheReads: number
	cost: number
}

type ClineApiReqCancelReason = "streaming_failed" | "user_cancelled" | "retries_exhausted"

export const COMPLETION_RESULT_CHANGES_FLAG = "HAS_CHANGES"

/** JSON state transport supports omitted, unchanged fields and partial posts. */
export type ExtensionStateUpdate = Partial<ExtensionState>

/** `say: "automation_step"` text. The card reads the step's live state from the run stream. */
export interface AutomationStepRowPayload {
	runId: string
	stepId: string
}

/** `say: "automation_output"` text. The card reads the output from the run stream (and readAutomationOutput). */
export interface AutomationOutputRowPayload {
	runId: string
	endedAt?: number
	status?: "done" | "failed" | "stopped"
	stepTitle?: string
}
