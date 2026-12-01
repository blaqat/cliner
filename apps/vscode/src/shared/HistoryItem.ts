import type { TaskApiSelection } from "./api-profiles"
import type { CloudSessionStatus } from "./cloud/cloud-sessions"
import type { TaskTag } from "./task-groups"

export type HistoryItem = {
	id: string
	ulid?: string // ULID for better tracking and metrics
	ts: number
	task: string
	tokensIn: number
	tokensOut: number
	subagentToolCalls?: number
	cacheWrites?: number
	cacheReads?: number
	totalCost: number

	size?: number
	cwdOnTaskInitialization?: string
	conversationHistoryDeletedRange?: [number, number]
	isFavorited?: boolean
	isSettled?: boolean
	settledAt?: number
	isStashed?: boolean
	stashedAt?: number
	lastLine?: { author: "user" | "agent" | "ask"; text: string }
	/** Last real interaction (message, approval, turn); unaffected by settle/favorite/metadata edits. Mirrored into `ts`. */
	lastActivityTs?: number
	/** When the user last sent this thread a message (home orders by it; agent activity shows beside it). */
	lastUserMessageTs?: number
	parentTaskId?: string
	/** Root session that owns the child runtime and persisted artifacts. */
	runtimeOwnerTaskId?: string
	isSubagent?: boolean
	agentId?: string
	spawnToolCallId?: string
	subagentAccess?: "read" | "write"
	forkedAtTs?: number
	/** Side threads only: "btw" is a side question (unlisted until kept), "side" a side thread. Older asides have none. */
	sideKind?: "side" | "btw"
	/** When the user closed this side thread; closed ones stay under Main in the thread panel. */
	sideClosedAt?: number
	/** Side threads only: SDK messages copied from Main at the fork. The thread's own messages start here. */
	sideForkIndex?: number
	/**
	 * An automation thread: one per run, written by the run (never sent to a model). Its step threads are
	 * under it (their parentTaskId is this thread).
	 */
	automation?: { runId: string; name: string }
	/** A step's thread inside an automation thread: which run, step, and thread spec (a together member's id). */
	automationStep?: { runId: string; stepId: string; specId: string }
	/** Total subagents ever spawned by this task (persisted for inbox counts). */
	subagentCount?: number

	modelId?: string
	/**
	 * Provider id the task ran on (from the SDK session record). Absent for
	 * tasks recorded before this field existed and for legacy imports —
	 * cost-display consumers treat an absent provider as "show", since
	 * there is nothing to key suppression on.
	 */
	apiProvider?: string
	/**
	 * Saved-configuration selection (profile ids + reasoning effort per mode)
	 * the task was last using, persisted in session metadata so reopening the
	 * chat restores it instead of the current global selection.
	 */
	apiSelection?: TaskApiSelection
	modelSelectionV1?: import("./model-settings").ThreadModelSelection
	/** User-set thread title; when absent the UI falls back to `task` (the first message). */
	title?: string
	/** Task group ("Task" in the UI) this thread is filed under. */
	taskGroupId?: string
	/** Thread-level tags: auto-detected tickets plus user-added tags. */
	tags?: TaskTag[]
	/** Auto tags the user removed; prevents re-adding them on later scans. */
	dismissedAutoTags?: string[]
	isLegacy?: boolean

	/** "cloud" for Cline Cloud sessions; absent/"local" for tasks run in this workspace. */
	executionTarget?: "local" | "cloud"
	cloudStatus?: CloudSessionStatus
	cloudRepoUrl?: string
	cloudBranch?: string
	/** True when cloud usage came from an authoritative remote runtime snapshot. */
	cloudUsageAvailable?: boolean
}
