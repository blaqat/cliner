import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { type ClineCoreListHistoryOptions, type SessionHistoryRecord, SqliteSessionStore } from "@cline/core"
import type { MessageWithMetadata as SdkMessage } from "@cline/llms"
import { formatDisplayUserInput } from "@cline/shared"
import { resolveDbDataDir, resolveSessionDataDir } from "@cline/shared/storage"
import { readTaskApiSelection, type TaskApiSelection } from "@shared/api-profiles"
import type { ClineAskQuestion, ClineMessage, ClineSaySubagentStatus, ExtensionState } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { resolveDataDirFromEnv } from "@shared/storage/storage-context"
import type { TaskTag } from "@shared/task-groups"
import { splitThinkTags } from "@shared/think-tags"
import { extractTicketTags, mergeAutoTicketTags } from "@shared/ticket-tags"
import { type FSWatcher, watch } from "chokidar"
import getFolderSize from "get-folder-size"
import type { McpHub } from "@/services/mcp/McpHub"
import type { TelemetryService } from "@/services/telemetry/TelemetryService"
import { Logger } from "@/shared/services/Logger"
import { withFileLock } from "./file-lock"
import {
	deleteLegacyTask,
	readApiConversationHistory,
	readTaskHistory,
	readUiMessages,
	taskDirPath,
	taskHistoryPath,
	uiMessagesPath,
} from "./legacy-state-reader"
import {
	appendLegacyResumeWarning,
	legacyApiHistoryToSdkMessages,
	mergeLegacyUiMessagesWithResumedSdkMessages,
} from "./legacy-task-handling"
import type { MessageIdMinter } from "./message-id-minter"
import { activeOpenTiming, timeOpenPart } from "./open-timings"
import { sdkMessagesToDisplayClineMessages } from "./sdk-display-transcript"
import { lastTurnCompleted, restoredThreadStatus } from "./sdk-restored-status"
import type { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import { readCurrentMessages } from "./session-host"
import { mergeSideThreadNotes, sideThreadNotes } from "./side-thread-notes"
import { isAsideThread } from "./task-groups/effective-task-group"
import { mergeNotebookChangesMessages } from "./task-groups/notebook-changes"
import { clineMessagesToTranscript, sdkMessagesToTranscript, type TranscriptEntry } from "./task-groups/thread-transcript"
import { ThreadTranscriptCache, transcriptFileStamp } from "./thread-transcript-cache"
import { type ProjectTranscript, ThreadTranscriptPrewarmer } from "./thread-transcript-prewarmer"
import type { TranscriptSource } from "./thread-transcript-worker"
import type { VscodeSessionHost } from "./vscode-session-host"

export { sanitizeSdkUserMessagesForDisplay, sdkMessagesToDisplayClineMessages } from "./sdk-display-transcript"

export function makeLastLine(
	author: NonNullable<HistoryItem["lastLine"]>["author"],
	text: string,
): NonNullable<HistoryItem["lastLine"]> {
	// A reply that carries its reasoning as <think> tags previews its answer, or the reasoning when that's all it has.
	const { thinking, answer } = splitThinkTags(text, false)
	const shown = answer.trim() || thinking || text
	return { author, text: shown.replace(/\s+/g, " ").trim().slice(0, 160) }
}

function readLastLine(value: unknown): HistoryItem["lastLine"] {
	if (!value || typeof value !== "object") return undefined
	const { author, text } = value as Record<string, unknown>
	return (author === "user" || author === "agent" || author === "ask") && typeof text === "string"
		? makeLastLine(author, text)
		: undefined
}

export interface TaskUsage {
	tokensIn: number
	tokensOut: number
	totalCost?: number
	cacheReads?: number
	cacheWrites?: number
}

export interface SdkTaskHistoryOptions {
	/** Database directory to observe when the host uses custom storage. */
	databaseDir?: string
	/** Optional file watcher factory for deterministic tests. */
	watchFiles?: typeof watch
	canPrewarmTranscripts?: () => boolean
	/**
	 * Where metadata writes take their cross-window locks (default: `locks` next to the database). Every
	 * window must use the same place.
	 */
	metadataLockDir?: string
	resolveNotebookChanges?: (taskId: string, messages: ClineMessage[]) => Promise<ClineMessage[]>
	beforeDeleteSession?: (taskId: string) => Promise<void>
	stopAutomationForDeletion?: (runId: string) => Promise<() => void>
	/** Why a run can't be deleted from this window now (another window holds it), or undefined. */
	automationDeletionBlocked?: (runId: string) => Promise<string | undefined>
	automationDeleted?: (runId: string) => void
	mcpHub: McpHub
	sessions: SdkSessionLifecycle
	/**
	 * VS Code's legacy global storage root. Pre-SDK VS Code tasks lived here under
	 * state/taskHistory.json and tasks/<id>/ instead of ~/.cline/data.
	 */
	legacyExtensionStorageDir?: string
	/**
	 * The process-wide id/seq/epoch authority. When provided, history rendering mints ids from
	 * it so regenerated history ids never overlap live-session ids. Optional for tests.
	 */
	getMinter?: () => MessageIdMinter
	telemetry?: TelemetryService
	/**
	 * Cline Cloud sessions live in the cloud control plane, not the local SDK
	 * store. When provided, they are merged into history listings and lookups
	 * (identified by their `ses-…` ids) so History is the one place for every task.
	 */
	cloud?: CloudHistorySource
}

export interface CloudHistorySource {
	isCloudSessionId: (id: string) => boolean
	list: () => Promise<SessionHistoryRecord[]>
	find: (id: string) => Promise<SessionHistoryRecord | undefined>
	delete: (id: string) => Promise<void>
}

type SdkTaskHistoryListOptions = ClineCoreListHistoryOptions & {
	offset?: number
}

interface DeletionPlan {
	/** Every thread to delete, leaves first. */
	ids: string[]
	/** Automation threads being deleted, with their run ids. */
	automations: Map<string, string>
	/** Who each descendant belongs to: its automation thread, or the thread that runs a subagent. */
	owners: Map<string, string>
	/** Protected step threads moved out from under their automation thread instead of deleted, with that thread. */
	detach: Map<string, string>
	/** Requested threads left alone, with why: an automation another window holds, and its steps. */
	blocked: Map<string, string>
}

/** Some threads couldn't be deleted; they and what they belong to are still there to try again. */
export class ThreadsNotDeletedError extends Error {
	constructor(
		readonly ids: string[],
		reason?: string,
	) {
		super(
			`${ids.length === 1 ? "1 thread" : `${ids.length} threads`} couldn't be deleted${reason ? ` (${reason})` : ""}, so ${
				ids.length === 1 ? "it stays" : "they stay"
			} with what ${ids.length === 1 ? "it belongs" : "they belong"} to. Try deleting again.`,
		)
	}
}

function metadataNumber(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): number | undefined {
	const value = metadata?.[key]
	return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function metadataBoolean(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): boolean | undefined {
	const value = metadata?.[key]
	return typeof value === "boolean" ? value : undefined
}

function metadataString(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): string | undefined {
	const value = metadata?.[key]
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function metadataStringArray(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): string[] | undefined {
	const value = metadata?.[key]
	if (!Array.isArray(value)) {
		return undefined
	}
	return value.filter((entry): entry is string => typeof entry === "string")
}

function metadataTaskTags(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): TaskTag[] | undefined {
	const value = metadata?.[key]
	if (!Array.isArray(value)) {
		return undefined
	}
	return value.filter(
		(entry): entry is TaskTag =>
			typeof entry === "object" &&
			entry !== null &&
			((entry as TaskTag).kind === "ticket" ||
				(entry as TaskTag).kind === "branch" ||
				(entry as TaskTag).kind === "label") &&
			typeof (entry as TaskTag).value === "string" &&
			((entry as TaskTag).source === "user" || (entry as TaskTag).source === "auto"),
	)
}

function dateStringToTimestamp(value: string | null | undefined): number {
	if (!value) {
		return 0
	}
	const timestamp = Date.parse(value)
	return Number.isFinite(timestamp) ? timestamp : 0
}

/**
 * Sort comparator for session history records by recency: newest first.
 *
 * Falls back through `updatedAt` → `endedAt` → `startedAt` so records that
 * haven't been touched since creation still sort deterministically. Used both
 * when merging the initial list and when re-sorting after a single-record
 * patch, so the two orderings can never diverge.
 */
function compareSessionHistoryRecordsByRecencyDesc(a: SessionHistoryRecord, b: SessionHistoryRecord): number {
	return (
		dateStringToTimestamp(b.updatedAt ?? b.endedAt ?? b.startedAt) -
		dateStringToTimestamp(a.updatedAt ?? a.endedAt ?? a.startedAt)
	)
}

export function historyItemToSessionMetadata(item: HistoryItem, fallbackModelId?: string): Record<string, unknown> {
	return {
		title: item.task,
		isFavorited: item.isFavorited ?? false,
		isSettled: item.isSettled ?? false,
		settledAt: item.settledAt ?? 0,
		isStashed: item.isStashed ?? false,
		stashedAt: item.stashedAt ?? 0,
		lastLine: item.lastLine ?? null,
		// Frozen at the last real interaction; `ts` of a listed item already carries it,
		// so settle/favorite/metadata rewrites keep the same value.
		lastActivityTs: item.lastActivityTs ?? item.ts ?? 0,
		lastUserMessageTs: item.lastUserMessageTs ?? 0,
		parentTaskId: item.parentTaskId ?? "",
		isSubagent: item.isSubagent ?? false,
		runtimeOwnerTaskId: item.runtimeOwnerTaskId ?? "",
		forkedAtTs: item.forkedAtTs ?? 0,
		sideKind: item.sideKind ?? "",
		sideClosedAt: item.sideClosedAt ?? 0,
		sideForkIndex: item.sideForkIndex ?? 0,
		...(item.automation ? { automation: item.automation } : {}),
		...(item.automationStep ? { automationStep: item.automationStep } : {}),
		subagentCount: item.subagentCount ?? 0,
		size: item.size ?? 0,
		totalCost: item.totalCost ?? 0,
		tokensIn: item.tokensIn ?? 0,
		tokensOut: item.tokensOut ?? 0,
		cacheWrites: item.cacheWrites ?? 0,
		cacheReads: item.cacheReads ?? 0,
		modelId: item.modelId ?? fallbackModelId ?? "",
		...(item.apiSelection ? { apiSelection: item.apiSelection } : {}),
		...((item.modelSelectionV1 ?? item.apiSelection?.modelSelectionV1)
			? { modelSelectionV1: item.modelSelectionV1 ?? item.apiSelection?.modelSelectionV1 }
			: {}),
		// The user-set thread title persists as "threadTitle": metadata "title"
		// already carries the first-message task text.
		threadTitle: item.title ?? "",
		taskGroupId: item.taskGroupId ?? "",
		tags: item.tags ?? [],
		dismissedAutoTags: item.dismissedAutoTags ?? [],
		legacyTask: item.isLegacy ?? false,
	}
}

function historyItemToSessionHistoryRecord(item: HistoryItem): SessionHistoryRecord {
	const startedAt = new Date(item.ts || Date.now()).toISOString()
	const displayTask = formatDisplayUserInput(item.task)
	return {
		sessionId: item.id,
		source: "vscode",
		pid: 0,
		startedAt,
		endedAt: startedAt,
		exitCode: 0,
		status: "completed",
		interactive: true,
		provider: item.apiProvider ?? "",
		model: item.modelId ?? "",
		cwd: item.cwdOnTaskInitialization ?? "",
		workspaceRoot: item.cwdOnTaskInitialization ?? "",
		enableTools: true,
		enableSpawn: false,
		enableTeams: false,
		isSubagent: false,
		prompt: displayTask,
		metadata: {
			...historyItemToSessionMetadata({ ...item, task: displayTask }),
			// Regular Cline has no settle flag: threads it left behind were never reviewed in the
			// fork's inbox, so they start settled. Activity unsettles them (markTaskActive).
			isSettled: item.isSettled ?? true,
			legacyTask: true,
		},
		updatedAt: startedAt,
	}
}

/**
 * Time of the chat's last real interaction. `updatedAt` is bumped by every
 * write (settle, favorite, metadata edits), so prefer the persisted
 * `lastActivityTs` and fall back to it only for chats that predate the field.
 */
export function sessionRecordActivityTs(item: SessionHistoryRecord): number {
	return (
		metadataNumber(item.metadata, "lastActivityTs") || dateStringToTimestamp(item.updatedAt ?? item.endedAt ?? item.startedAt)
	)
}

/** When the session was created; records without a start time fall back to last activity. */
export function sessionRecordStartedTs(item: SessionHistoryRecord): number {
	return dateStringToTimestamp(item.startedAt) || sessionRecordActivityTs(item)
}

function readSideKind(value: string | undefined): HistoryItem["sideKind"] {
	return value === "side" || value === "btw" ? value : undefined
}

export function automationThreadMetadata(
	metadata: Record<string, unknown> | undefined,
): Pick<HistoryItem, "automation" | "automationStep"> {
	const automation = metadata?.automation as Partial<NonNullable<HistoryItem["automation"]>> | undefined
	const step = metadata?.automationStep as Partial<NonNullable<HistoryItem["automationStep"]>> | undefined
	return {
		...(typeof automation?.runId === "string" && typeof automation.name === "string"
			? { automation: { runId: automation.runId, name: automation.name } }
			: {}),
		...(typeof step?.runId === "string" && typeof step.stepId === "string" && typeof step.specId === "string"
			? { automationStep: { runId: step.runId, stepId: step.stepId, specId: step.specId } }
			: {}),
	}
}

function isStashed(record: SessionHistoryRecord): boolean {
	return metadataBoolean(record.metadata, "isStashed") === true || !!metadataNumber(record.metadata, "stashedAt")
}

function persistedTaskMode(record: SessionHistoryRecord | undefined): "plan" | "act" | undefined {
	const mode = record?.metadata?.taskMode
	return mode === "plan" || mode === "act" ? mode : undefined
}

function automationMessages(metadata: Record<string, unknown> | undefined): ClineMessage[] {
	const value = metadata?.automationMessages
	return Array.isArray(value) ? (value as ClineMessage[]) : []
}

export function sessionHistoryRecordToHistoryItem(item: SessionHistoryRecord): HistoryItem {
	const metadata = item.metadata
	const lastActivityTs = sessionRecordActivityTs(item)
	return {
		id: item.sessionId,
		ts: lastActivityTs,
		lastActivityTs,
		// History lists a thread whenever its raw title/prompt is non-empty; fall back to it so the
		// inbox never drops a thread whose display text formats down to nothing.
		task:
			formatDisplayUserInput(metadataString(metadata, "title") ?? item.prompt ?? "") ||
			(metadataString(metadata, "title") ?? item.prompt ?? ""),
		tokensIn: metadataNumber(metadata, "tokensIn") ?? 0,
		tokensOut: metadataNumber(metadata, "tokensOut") ?? 0,
		subagentToolCalls: metadataNumber(metadata, "subagentToolCalls"),
		cacheWrites: metadataNumber(metadata, "cacheWrites") ?? 0,
		cacheReads: metadataNumber(metadata, "cacheReads") ?? 0,
		totalCost: metadataNumber(metadata, "totalCost") ?? 0,
		size: metadataNumber(metadata, "size"),
		isFavorited: metadataBoolean(metadata, "isFavorited") ?? metadataBoolean(metadata, "is_favorited") ?? false,
		// Records written by regular Cline or an older fork build carry no settle flag. Nothing was
		// left for the user to review, so an idle one is settled; only a running one stays open.
		isSettled: metadataBoolean(metadata, "isSettled") ?? (item.status !== "running" && item.status !== "pending"),
		settledAt: metadataNumber(metadata, "settledAt") || undefined,
		isStashed: metadataBoolean(metadata, "isStashed") ?? false,
		stashedAt: metadataNumber(metadata, "stashedAt") || undefined,
		lastLine: readLastLine(metadata?.lastLine),
		parentTaskId: item.isSubagent
			? (metadataString(metadata, "immediateParentSessionId") ?? item.parentSessionId ?? undefined)
			: metadataString(metadata, "parentTaskId"),
		runtimeOwnerTaskId: item.isSubagent ? (item.parentSessionId ?? undefined) : undefined,
		isSubagent: item.isSubagent || undefined,
		agentId: item.agentId ?? undefined,
		spawnToolCallId: metadataString(metadata, "spawnToolCallId"),
		subagentAccess: metadataString(metadata, "subagentAccess") === "write" ? "write" : "read",
		forkedAtTs: metadataNumber(metadata, "forkedAtTs") || undefined,
		sideKind: readSideKind(metadataString(metadata, "sideKind")),
		...automationThreadMetadata(metadata),
		sideClosedAt: metadataNumber(metadata, "sideClosedAt") || undefined,
		sideForkIndex: metadataNumber(metadata, "sideForkIndex") || undefined,
		lastUserMessageTs: metadataNumber(metadata, "lastUserMessageTs") || undefined,
		subagentCount: metadataNumber(metadata, "subagentCount") || undefined,
		modelId: item.model || metadataString(metadata, "modelId") || "",
		apiProvider: item.provider || undefined,
		apiSelection: readTaskApiSelection({
			...readTaskApiSelection(metadata?.apiSelection),
			...(readTaskApiSelection({ modelSelectionV1: metadata?.modelSelectionV1 }) ?? {}),
		}),
		modelSelectionV1:
			readTaskApiSelection({ modelSelectionV1: metadata?.modelSelectionV1 })?.modelSelectionV1 ??
			readTaskApiSelection(metadata?.apiSelection)?.modelSelectionV1,
		title: metadataString(metadata, "threadTitle"),
		taskGroupId: metadataString(metadata, "taskGroupId"),
		tags: metadataTaskTags(metadata, "tags"),
		dismissedAutoTags: metadataStringArray(metadata, "dismissedAutoTags"),
		cwdOnTaskInitialization: item.cwd ?? item.workspaceRoot,
		isLegacy:
			metadataBoolean(metadata, "legacyTask") === true || metadataBoolean(metadata, "migratedFromLegacyTask") === true,
		...(metadataString(metadata, "executionTarget") === "cloud"
			? {
					executionTarget: "cloud" as const,
					cloudStatus: metadataString(metadata, "cloudStatus") as HistoryItem["cloudStatus"],
					cloudRepoUrl: metadataString(metadata, "repoUrl"),
					cloudBranch: metadataString(metadata, "branch"),
					cloudUsageAvailable: metadataBoolean(metadata, "usageAvailable") ?? false,
				}
			: {}),
	}
}

/** Tries per metadata write. The SDK already retries a few times; a starting thread can outlast that. */
const METADATA_WRITE_ATTEMPTS = 3
const METADATA_RETRY_MS = 40

/** A thread the backend lists as a root: not a subagent, and not started from another session. */
function isRootHistoryRecord(record: SessionHistoryRecord): boolean {
	return !record.isSubagent && !(typeof record.parentSessionId === "string" && record.parentSessionId.trim())
}

export class SdkTaskHistory {
	private readonly transcriptCache = new ThreadTranscriptCache()
	/** The ids the last read of each thread gave its rows once saved review rows and side notes were merged in. */
	private readonly mergedRowIds = new Map<string, { key: string; ids: number[] }>()
	private readonly transcriptPrewarmer?: ThreadTranscriptPrewarmer
	private cachedHistoryHost?: VscodeSessionHost
	private cachedHistoryHostPromise?: Promise<VscodeSessionHost>
	private cachedHistoryHostRefCount = 0
	private cachedHistoryHostIdleTimer?: NodeJS.Timeout
	/** Every record, subagents included. A listing without subagents is filtered from it. */
	private metadataHistoryCache?: {
		records: SessionHistoryRecord[]
		hostLimit: number
		/** The backend returned as many records as were asked for, so there may be more. */
		truncated: boolean
		createdAt: number
	}
	private projectionRevision = 0
	private storeRevision = SqliteSessionStore.historyRevision
	private historyWatcher?: FSWatcher
	private historyFileVersion?: string

	private historyPaths(): string[] {
		const databasePath = path.join(this.options.databaseDir ?? resolveDbDataDir(), "sessions.db")
		const paths = [databasePath, `${databasePath}-wal`, path.join(resolveDataDirFromEnv(), "state", "taskHistory.json")]
		if (this.options.legacyExtensionStorageDir) {
			paths.push(path.join(this.options.legacyExtensionStorageDir.trim(), "state", "taskHistory.json"))
		}
		return paths
	}

	/** Trigger a state post when another extension host changes the shared store. */
	watchHistory(onChange: () => void): FSWatcher {
		const watchFiles = this.options.watchFiles ?? watch
		this.historyWatcher ??= watchFiles(this.historyPaths(), { ignoreInitial: true, persistent: false })
			.on("all", () => {
				this.requestTranscriptWarmup()
				onChange()
			})
			.on("ready", onChange)
			.on("error", (error) => Logger.warn("[SdkTaskHistory] Could not watch shared history:", error))
		return this.historyWatcher
	}

	/** Check file metadata only, so an idle settings post never re-enumerates history. */
	get revision(): number {
		// The counter covers every in-process session write. File stamps also
		// catch external writers, imports and database replacement without a TTL
		// that forces an expensive read when nothing has changed.
		const fileVersion = this.historyPaths()
			.map((file) => {
				try {
					const stat = statSync(file, { bigint: true })
					return `${file}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
				} catch {
					return file
				}
			})
			.join("|")
		if (
			this.storeRevision !== SqliteSessionStore.historyRevision ||
			(this.historyFileVersion !== undefined && this.historyFileVersion !== fileVersion)
		) {
			this.historyCacheDropReason =
				this.storeRevision !== SqliteSessionStore.historyRevision ? "database write" : "history files changed"
			this.storeRevision = SqliteSessionStore.historyRevision
			this.invalidateMetadataHistoryCache(this.historyCacheDropReason)
		}
		this.historyFileVersion = fileVersion
		return this.projectionRevision
	}

	private disposed = false
	private readonly activityUnsettled = new Set<string>()
	private readonly activityWrites = new Map<string, Promise<void>>()
	private readonly subagentCountWrites = new Map<string, Promise<void>>()
	private readonly cachedHistoryHostIdleMs = 30_000
	// Writes in this window and file stamps (other windows) already drop the cache; this only bounds staleness
	// from anything that slips past both, such as cloud sessions.
	private readonly metadataHistoryCacheTtlMs = 60_000

	constructor(private readonly options: SdkTaskHistoryOptions) {
		if (options.canPrewarmTranscripts) {
			this.transcriptPrewarmer = new ThreadTranscriptPrewarmer(options.canPrewarmTranscripts, (project, idle) =>
				this.prewarmTranscripts(project, idle).catch((error) =>
					Logger.debug(`[SdkTaskHistory] Transcript warmup failed: ${error}`),
				),
			)
		}
	}

	requestTranscriptWarmup(): void {
		this.transcriptPrewarmer?.request()
	}

	private getLegacyDataDirs(): (string | undefined)[] {
		const dirs: (string | undefined)[] = [undefined]
		const extensionStorageDir = this.options.legacyExtensionStorageDir?.trim()
		if (extensionStorageDir) {
			dirs.push(extensionStorageDir)
		}
		return dirs
	}

	/** The old taskHistory.json files, parsed once per change of their stamps. */
	private legacyHistoryMemo?: { stamp: string; tasks: { item: HistoryItem; dataDir?: string }[] }

	private readAllLegacyTaskHistory(): {
		item: HistoryItem
		dataDir?: string
	}[] {
		const dirs = this.getLegacyDataDirs()
		const stamp = dirs
			.map((dataDir) => {
				try {
					const info = statSync(taskHistoryPath(dataDir), { bigint: true })
					return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
				} catch {
					return "-"
				}
			})
			.join("|")
		if (this.legacyHistoryMemo?.stamp === stamp) return [...this.legacyHistoryMemo.tasks]
		const tasks = this.readLegacyTaskHistoryFiles(dirs)
		// Memo only files that exist, so a stamp always changes when one is written.
		this.legacyHistoryMemo = stamp.split("|").includes("-") ? undefined : { stamp, tasks }
		return [...tasks]
	}

	private readLegacyTaskHistoryFiles(dirs: (string | undefined)[]): { item: HistoryItem; dataDir?: string }[] {
		const seenIds = new Set<string>()
		const tasks: { item: HistoryItem; dataDir?: string }[] = []
		for (const dataDir of dirs) {
			for (const item of readTaskHistory(dataDir)) {
				if (!item.id || seenIds.has(item.id)) {
					continue
				}
				seenIds.add(item.id)
				tasks.push({ item, dataDir })
			}
		}
		return tasks
	}

	private findLegacyTask(taskId: string): { item: HistoryItem; dataDir?: string } | undefined {
		return this.readAllLegacyTaskHistory().find(({ item }) => item.id === taskId)
	}

	private isCloudTask(taskId: string): boolean {
		return this.options.cloud?.isCloudSessionId(taskId) ?? false
	}

	private getActiveHistoryHost(): VscodeSessionHost | undefined {
		// Focusing a child changes the view, not the runtime owner. Reuse a
		// retained host when that view has no top-level active session.
		const sdkHost =
			this.options.sessions.getActiveSession()?.sdkHost ??
			this.options.sessions.getSessions?.().values().next().value?.sdkHost
		if (sdkHost && "listHistory" in sdkHost && !("isCloud" in sdkHost)) {
			return sdkHost as VscodeSessionHost
		}
		return undefined
	}

	private async getCachedHistoryHost(): Promise<VscodeSessionHost> {
		if (this.disposed) {
			throw new Error("SdkTaskHistory has been disposed")
		}

		if (this.cachedHistoryHostIdleTimer) {
			clearTimeout(this.cachedHistoryHostIdleTimer)
			this.cachedHistoryHostIdleTimer = undefined
		}

		if (this.cachedHistoryHost) {
			return this.cachedHistoryHost
		}
		if (this.cachedHistoryHostPromise) {
			return this.cachedHistoryHostPromise
		}

		this.cachedHistoryHostPromise = (async () => {
			const { VscodeSessionHost } = await import("./vscode-session-host")
			const historyHost = await VscodeSessionHost.create({
				mcpHub: this.options.mcpHub,
			})
			this.cachedHistoryHost = historyHost
			return historyHost
		})()

		try {
			return await this.cachedHistoryHostPromise
		} catch (error) {
			this.cachedHistoryHost = undefined
			throw error
		} finally {
			this.cachedHistoryHostPromise = undefined
		}
	}

	private scheduleCachedHistoryHostDispose(): void {
		if (this.disposed || this.cachedHistoryHostRefCount > 0 || !this.cachedHistoryHost) {
			return
		}

		this.cachedHistoryHostIdleTimer = setTimeout(() => {
			void this.disposeCachedHistoryHost("idle")
		}, this.cachedHistoryHostIdleMs)
		this.cachedHistoryHostIdleTimer.unref?.()
	}

	private async disposeCachedHistoryHost(reason: string): Promise<void> {
		if (this.cachedHistoryHostIdleTimer) {
			clearTimeout(this.cachedHistoryHostIdleTimer)
			this.cachedHistoryHostIdleTimer = undefined
		}

		if (this.cachedHistoryHostRefCount > 0) {
			return
		}

		const historyHost = this.cachedHistoryHost
		this.cachedHistoryHost = undefined
		if (!historyHost) {
			return
		}

		await historyHost.dispose(`taskHistory:${reason}`).catch((error) => {
			Logger.warn("[SdkTaskHistory] Failed to dispose cached history host:", error)
		})
	}

	async dispose(): Promise<void> {
		this.transcriptPrewarmer?.dispose()
		this.transcriptCache.clear()
		await this.flushMetadataWrites()
		this.disposed = true
		await this.historyWatcher?.close()
		this.invalidateMetadataHistoryCache()
		if (this.cachedHistoryHostPromise) {
			await this.cachedHistoryHostPromise.catch(() => undefined)
		}
		await this.disposeCachedHistoryHost("controllerDispose")
	}

	/** Why the thread list cache was last dropped, for the open timings. */
	private historyCacheDropReason?: string

	invalidateMetadataHistoryCache(reason = "write"): void {
		this.projectionRevision++
		this.metadataHistoryCache = undefined
		this.historyCacheDropReason = reason
	}

	/** Forces the next listing to re-enumerate (e.g. a cloud session changed status). */
	invalidateCache(): void {
		this.invalidateMetadataHistoryCache()
	}

	/**
	 * Mirror a persistence-layer write into the cache so the next read sees
	 * the updated record without a full re-enumeration.
	 *
	 * The persistence layer bumps `updatedAt` on every write, so the cached
	 * record is updated to match and the cache is re-sorted to preserve the
	 * descending-`updatedAt` ordering that {@link listHistory} establishes.
	 * When the session isn't in the cache (e.g. a brand-new task whose list
	 * membership/ordering may change) the cache is invalidated so the next
	 * read re-enumerates from disk.
	 */
	private updateCachedSessionRecord(
		sessionId: string,
		updates: { prompt: string; metadata: Record<string, unknown>; updatedAt: string },
	): void {
		this.projectionRevision++
		const cache = this.metadataHistoryCache
		if (!cache) {
			return
		}
		const index = cache.records.findIndex((record) => record.sessionId === sessionId)
		if (index === -1) {
			this.invalidateMetadataHistoryCache()
			return
		}
		const existing = cache.records[index]
		cache.records[index] = {
			...existing,
			prompt: updates.prompt,
			metadata: updates.metadata,
			updatedAt: updates.updatedAt,
		}
		cache.records.sort(compareSessionHistoryRecordsByRecencyDesc)
	}

	private canUseMetadataHistoryCache(options: SdkTaskHistoryListOptions): boolean {
		return options.hydrate === false
	}

	private async withHistoryHost<T>(fn: (host: VscodeSessionHost) => Promise<T>): Promise<T> {
		const activeHistoryHost = this.getActiveHistoryHost()
		if (activeHistoryHost) {
			return fn(activeHistoryHost)
		}

		const historyHost = await this.getCachedHistoryHost()
		this.cachedHistoryHostRefCount += 1
		try {
			return await fn(historyHost)
		} finally {
			this.cachedHistoryHostRefCount = Math.max(0, this.cachedHistoryHostRefCount - 1)
			this.scheduleCachedHistoryHostDispose()
		}
	}

	/**
	 * Whether the shared store still has this thread, read past this window's loaded sessions (the
	 * active host keeps answering for a session it has loaded after another window deleted it).
	 */
	async isSavedInStore(sessionId: string): Promise<boolean> {
		const historyHost = await this.getCachedHistoryHost()
		this.cachedHistoryHostRefCount += 1
		try {
			return !!(await historyHost.get(sessionId))
		} finally {
			this.cachedHistoryHostRefCount = Math.max(0, this.cachedHistoryHostRefCount - 1)
			this.scheduleCachedHistoryHostDispose()
		}
	}

	/**
	 * Every record, subagents and pre-SDK tasks included. Deletion must bypass display pagination, its
	 * projection cache and the SDK's listing limit (which counts subagents), so nothing old is missed.
	 */
	async listAllLocalHistory(): Promise<SessionHistoryRecord[]> {
		const records = await this.withHistoryHost((host) =>
			"listAllHistory" in host && typeof host.listAllHistory === "function"
				? host.listAllHistory()
				: host.listHistory({ hydrate: false, includeSubagents: true, limit: Number.MAX_SAFE_INTEGER }),
		)
		const ids = new Set(records.map((record) => record.sessionId))
		return [
			...records,
			...this.readAllLegacyTaskHistory()
				.filter(({ item }) => !ids.has(item.id))
				.map(({ item }) => historyItemToSessionHistoryRecord(item)),
		]
	}

	async listHistory(options: SdkTaskHistoryListOptions = {}): Promise<SessionHistoryRecord[]> {
		void this.revision
		const offset = Math.max(0, Math.floor(options.offset ?? 0))
		const limit = Math.max(0, Math.floor(options.limit ?? 10_000))
		const hostLimit = offset + limit
		const useCache = this.canUseMetadataHistoryCache(options)
		const includeSubagents = options.includeSubagents === true
		// The cache always holds every record. Without subagents, the list is its roots, as the backend
		// defines them (not a subagent and no parent session).
		const view = (records: SessionHistoryRecord[]) => (includeSubagents ? records : records.filter(isRootHistoryRecord))
		const now = Date.now()
		const cached = useCache ? this.metadataHistoryCache : undefined
		if (cached && cached.hostLimit >= hostLimit && now - cached.createdAt < this.metadataHistoryCacheTtlMs) {
			const rows = view(cached.records)
			// A truncated full list can hold fewer roots than were asked for; read roots directly then.
			if (includeSubagents || !cached.truncated || rows.length >= hostLimit) return rows.slice(offset, offset + limit)
		}
		const missStart = Date.now()
		const missReason = !useCache
			? "uncached"
			: !cached
				? (this.historyCacheDropReason ?? "empty")
				: cached.hostLimit < hostLimit
					? "limit"
					: now - cached.createdAt >= this.metadataHistoryCacheTtlMs
						? "expired"
						: "roots past the list"
		// Cacheable reads fetch everything, so either kind of listing can reuse it.
		const fetchSubagents = includeSubagents || (useCache && !cached?.truncated)

		const hostOptions: ClineCoreListHistoryOptions = { ...options }
		delete (hostOptions as { offset?: number }).offset

		const fetchLimit = hostLimit || 10_000
		const sdkHistory = await this.withHistoryHost((host) =>
			host.listHistory({
				...hostOptions,
				limit: fetchLimit,
				includeManifestFallback: true,
				includeSubagents: fetchSubagents,
			}),
		)
		const visibleSdkHistory = fetchSubagents ? sdkHistory : sdkHistory.filter((item) => !item.isSubagent)
		const sdkIds = new Set(visibleSdkHistory.map((item) => item.sessionId))
		const legacyStart = Date.now()
		const legacyHistory = this.readAllLegacyTaskHistory()
			.filter(({ item }) => item.task && !sdkIds.has(item.id))
			.map(({ item }) => historyItemToSessionHistoryRecord(item))
		const legacyMs = Date.now() - legacyStart
		// An SDK record with legacy metadata is a legacy task that was resumed,
		// i.e. migrated (historyItemToSessionMetadata stamps legacyTask on resume).
		const migratedSdkTaskCount = visibleSdkHistory.filter(
			(item) =>
				metadataBoolean(item.metadata, "migratedFromLegacyTask") === true ||
				metadataBoolean(item.metadata, "legacyTask") === true,
		).length

		const cloudHistory = this.options.cloud
			? await this.options.cloud.list().catch((error) => {
					Logger.warn("[SdkTaskHistory] Failed to list cloud sessions:", error)
					return [] as SessionHistoryRecord[]
				})
			: []

		const mergedHistory = [...visibleSdkHistory, ...legacyHistory, ...cloudHistory].sort(
			compareSessionHistoryRecordsByRecencyDesc,
		)
		if (useCache && fetchSubagents) {
			this.metadataHistoryCache = {
				records: mergedHistory,
				hostLimit,
				truncated: sdkHistory.length >= fetchLimit,
				createdAt: Date.now(),
			}
		}

		this.options.telemetry?.safeCapture(
			() =>
				this.options.telemetry?.captureLegacyTaskMigrationBacklog({
					pendingLegacyTaskCount: legacyHistory.length,
					migratedSdkTaskCount,
					visibleSdkTaskCount: visibleSdkHistory.length,
					visibleTaskCount: mergedHistory.length,
				}),
			"SdkTaskHistory.listHistory.legacyMigrationBacklog",
		)

		activeOpenTiming()?.note(
			`history read ${Date.now() - missStart} (${missReason}, ${visibleSdkHistory.length}${fetchSubagents ? " incl. subagents" : ""}, old list ${legacyMs})`,
		)
		const result = (fetchSubagents ? view(mergedHistory) : mergedHistory).slice(offset, offset + limit)
		return result
	}

	/** A saved thread's status as the thread list shows it (see {@link restoredThreadStatus}). */
	async restoredStatus(taskId: string): Promise<ExtensionState["sessionStatuses"][string] | undefined> {
		const record = await this.getSdkRecord(taskId)
		return record ? restoredThreadStatus(record) : undefined
	}

	private async getSdkRecord(taskId: string): Promise<SessionHistoryRecord | undefined> {
		return this.withHistoryHost((host) => host.get(taskId) as Promise<SessionHistoryRecord | undefined>)
	}

	private transcriptSource(record: SessionHistoryRecord): TranscriptSource | undefined {
		const file = record.messagesPath?.trim()
		if (!file || !path.isAbsolute(file) || isStashed(record) || automationThreadMetadata(record.metadata).automation) {
			return undefined
		}
		return { file, cwd: record.cwd || record.workspaceRoot || undefined, finalTurnCompleted: lastTurnCompleted(record) }
	}

	private async transcriptVersion(source: TranscriptSource) {
		const stamp = await transcriptFileStamp(source.file)
		if (!stamp) return undefined
		return {
			bytes: stamp.bytes,
			key: JSON.stringify([stamp.version, !!source.legacy, source.cwd, source.finalTurnCompleted]),
		}
	}

	/** Transcripts that didn't fit when warmed, so later passes don't project them again until there's room. */
	private readonly warmRejected = new Map<string, { key: string; bytes: number }>()

	async prewarmTranscripts(project: ProjectTranscript, waitForIdle: () => Promise<boolean>): Promise<void> {
		const legacy = new Map(this.readAllLegacyTaskHistory().map(({ item, dataDir }) => [item.id, dataDir]))
		// Keep only what warming needs. Whole records can carry long automation and notebook histories, and
		// the queue lives across idle waits.
		const queue = (await this.listAllLocalHistory())
			.filter((record) => !isStashed(record) && !this.isCloudTask(record.sessionId))
			.map((record) => {
				const id = record.sessionId
				const source: TranscriptSource | undefined =
					this.transcriptSource(record) ??
					(legacy.has(id) && !record.messagesPath
						? { file: uiMessagesPath(id, legacy.get(id)), legacy: true }
						: undefined)
				return { id, activity: sessionRecordActivityTs(record), source }
			})
		legacy.clear()
		const eligible = new Set(queue.map((entry) => entry.id))
		this.transcriptCache.retain(eligible)
		for (const id of this.warmRejected.keys()) if (!eligible.has(id)) this.warmRejected.delete(id)
		queue.sort((a, b) => b.activity - a.activity)
		for (const { id, source } of queue) {
			if (!(await waitForIdle())) return
			if (!source) continue
			const version = await this.transcriptVersion(source)
			if (!version || this.transcriptCache.has(id, version.key)) continue
			// Rows take at least the file's size. A thread that can't fit is skipped; smaller ones behind it still warm.
			const free = this.transcriptCache.freeBytes()
			const rejected = this.warmRejected.get(id)
			if (version.bytes > free || (rejected?.key === version.key && rejected.bytes > free)) continue
			const rows = await project(source)
			if (!rows?.length || !(await waitForIdle())) continue
			if (this.transcriptCache.has(id, version.key)) continue
			// A stash, delete, or writer may have won while the worker was projecting.
			const latest = await this.getSdkRecord(id)
			const currentSource = latest
				? this.transcriptSource(latest)
				: source.legacy && this.findLegacyTask(id)
					? source
					: undefined
			if (!currentSource || (await this.transcriptVersion(currentSource))?.key !== version.key) continue
			const minter = this.options.getMinter?.()
			if (minter && !source.legacy) {
				// A worker may emit multiple updates for one id. Shift the range together.
				const offset = minter.reserveIds(rows.reduce((max, row) => Math.max(max, row.ts), 0))
				for (const row of rows) row.ts += offset
			}
			if (this.transcriptCache.store(id, version.key, rows, true)) this.warmRejected.delete(id)
			else this.warmRejected.set(id, { key: version.key, bytes: this.transcriptCache.entryBytes(id, version.key, rows) })
		}
	}

	async getClineMessages(taskId: string): Promise<ClineMessage[]> {
		if (this.isCloudTask(taskId)) {
			// Cloud transcripts are read through the sandbox connection (see SdkCloudSessionCoordinator).
			return []
		}
		return this.readClineMessages(taskId, await this.getSdkRecord(taskId))
	}

	/** Keep the resume affordance, metadata, and completion row on the same record. */
	async getTaskOpenData(taskId: string, item: HistoryItem, isSuperseded: () => boolean) {
		let lastRead:
			| {
					historyItem: HistoryItem
					isLegacyTask: boolean
					sessionStatus: SessionHistoryRecord["status"] | "completed" | undefined
					rawMessages: ClineMessage[]
					taskMode: "plan" | "act" | undefined
			  }
			| undefined
		for (let attempt = 0; attempt < 3 && !isSuperseded(); attempt++) {
			const revision = this.revision
			const record = await this.getSdkRecord(taskId)
			const legacyTask = this.findLegacyTask(taskId)
			const historyItem = record
				? sessionHistoryRecordToHistoryItem(record)
				: legacyTask && { ...legacyTask.item, isLegacy: true }
			if (!historyItem) {
				this.transcriptCache.evict(taskId)
				return undefined
			}
			historyItem.size ??= item.size
			const source = record ? this.transcriptSource(record) : legacyTask && this.legacyTranscriptSource(taskId, legacyTask)
			const version = source && (await this.transcriptVersion(source))?.key
			if (isSuperseded()) return undefined
			const rawMessages = await this.readClineMessages(taskId, record, legacyTask)
			lastRead = {
				historyItem,
				isLegacyTask: historyItem.isLegacy === true,
				sessionStatus: record && lastTurnCompleted(record) ? "completed" : record?.status,
				rawMessages,
				taskMode: persistedTaskMode(record),
			}
			const unchangedFile = !source || version === (await this.transcriptVersion(source))?.key
			if (!unchangedFile) continue
			if (revision !== this.revision) {
				// Unrelated turns also change the database. Retry only if this task changed.
				if (!isDeepStrictEqual(record, await this.getSdkRecord(taskId))) continue
				if (legacyTask && !isDeepStrictEqual(legacyTask, this.findLegacyTask(taskId))) continue
			}
			return lastRead
		}
		// Another window keeps writing it (it's running there): show the latest read, as opening always did.
		if (lastRead && !isSuperseded()) Logger.debug(`[SdkTaskHistory] ${taskId} kept changing while it opened`)
		return isSuperseded() ? undefined : lastRead
	}

	private legacyTranscriptSource(taskId: string, task: { item: HistoryItem; dataDir?: string }): TranscriptSource | undefined {
		if (task.item.isStashed || task.item.stashedAt) return undefined
		return { file: uiMessagesPath(taskId, task.dataDir), legacy: true }
	}

	private async readClineMessages(
		taskId: string,
		sdkRecord: SessionHistoryRecord | undefined,
		legacyTask = this.findLegacyTask(taskId),
	): Promise<ClineMessage[]> {
		if (sdkRecord && isStashed(sdkRecord)) this.transcriptCache.evict(taskId)
		if (automationThreadMetadata(sdkRecord?.metadata).automation) return automationMessages(sdkRecord?.metadata)
		if (!sdkRecord && legacyTask) {
			const source = this.legacyTranscriptSource(taskId, legacyTask)
			const version = source && (await this.transcriptVersion(source))
			const cached = version && this.transcriptCache.read(taskId, version.key)
			if (cached) return cached
			const rows = readUiMessages(taskId, legacyTask.dataDir)
			if (source && version && rows.length && (await this.transcriptVersion(source))?.key === version.key) {
				if (this.transcriptCache.store(taskId, version.key, rows)) return this.transcriptCache.copy(rows)
			}
			return rows
		}

		const clineMessages = await this.readTranslatedTranscript(taskId, sdkRecord)
		if (sdkRecord && clineMessages.some((message) => message.say === "subagent")) {
			await timeOpenPart("subagent links", () => this.attachChildSessions(taskId, clineMessages))
		}
		const projectedMessages = legacyTask
			? mergeLegacyUiMessagesWithResumedSdkMessages(readUiMessages(taskId, legacyTask.dataDir), clineMessages)
			: clineMessages
		let nextId = projectedMessages.reduce((id, row) => Math.max(id, row.ts), 0)
		// Merging gives every row a new id. Reading the same rows and saved notes again gives the same ids
		// again, so re-reading a thread that wrote notes (focusing its pane) doesn't remount its chat list.
		const saved = sdkRecord?.metadata
		const key = [
			projectedMessages.length,
			projectedMessages[0]?.ts,
			projectedMessages.at(-1)?.ts,
			JSON.stringify(saved?.notebookChangesMessages ?? null),
			JSON.stringify(saved?.sideThreadNotes ?? null),
		].join("\n")
		const previous = this.mergedRowIds.get(taskId)
		const replay = previous?.key === key ? previous.ids : undefined
		const ids: number[] = []
		const nextTs = () => {
			const id = replay?.[ids.length] ?? this.options.getMinter?.().nextId() ?? ++nextId
			ids.push(id)
			return id
		}
		const notebookMessages = mergeNotebookChangesMessages(projectedMessages, saved?.notebookChangesMessages, nextTs)
		const messages = mergeSideThreadNotes(notebookMessages, saved?.sideThreadNotes, nextTs)
		if (ids.length) {
			this.mergedRowIds.delete(taskId)
			this.mergedRowIds.set(taskId, { key, ids })
			if (this.mergedRowIds.size > 200) this.mergedRowIds.delete(this.mergedRowIds.keys().next().value as string)
		}
		return (await timeOpenPart("notes", () => this.options.resolveNotebookChanges?.(taskId, messages))) ?? messages
	}

	private async readTranslatedTranscript(taskId: string, record: SessionHistoryRecord | undefined): Promise<ClineMessage[]> {
		const source = record && this.transcriptSource(record)
		const version = source && (await this.transcriptVersion(source))
		if (version) {
			const cached = this.transcriptCache.read(taskId, version.key)
			if (cached) {
				activeOpenTiming()?.note("rows cached")
				return cached
			}
		} else {
			this.transcriptCache.evict(taskId)
		}
		const sdkMessages = await timeOpenPart(
			"rows read",
			() => this.withHistoryHost((host) => host.readMessages(taskId) as Promise<SdkMessage[]>),
			(messages) => `${messages.length} msgs, not cached`,
		)
		const rows = sdkMessagesToDisplayClineMessages(sdkMessages, this.options.getMinter?.(), {
			finalTurnCompleted: !!record && lastTurnCompleted(record),
			cwd: record?.cwd || record?.workspaceRoot || undefined,
		})
		// SDK readers can return an empty array on I/O errors. Don't retain that result.
		if (source && version && sdkMessages.length && (await this.transcriptVersion(source))?.key === version.key) {
			if (!this.disposed && this.transcriptCache.store(taskId, version.key, rows)) return this.transcriptCache.copy(rows)
		}
		return rows
	}

	private async attachChildSessions(taskId: string, messages: ClineMessage[]): Promise<void> {
		const children = new Map<string, string>()
		for (const item of await this.listHistory({ hydrate: false, includeSubagents: true })) {
			if (
				!item.isSubagent ||
				(metadataString(item.metadata, "immediateParentSessionId") ?? item.parentSessionId) !== taskId
			)
				continue
			const call = metadataString(item.metadata, "spawnToolCallId")
			if (call && !children.has(call)) children.set(call, item.sessionId)
		}
		for (const message of messages) {
			if (message.say !== "subagent" || !message.text) continue
			try {
				const status = JSON.parse(message.text) as ClineSaySubagentStatus
				let changed = false
				for (const entry of status.items ?? []) {
					const child = entry.toolCallId && children.get(entry.toolCallId)
					if (child) {
						entry.childSessionId = child
						changed = true
					}
				}
				if (changed) message.text = JSON.stringify(status)
			} catch {
				// Older status rows can still open from the thread strip.
			}
		}
	}

	/** Update an idle automation's transcript without writing to the SDK conversation. */
	async appendAutomationMessage(
		taskId: string,
		message: ClineMessage,
		options: { unique?: boolean; answerTo?: string; selected?: string } = {},
	): Promise<ClineMessage[]> {
		let rows: ClineMessage[] = []
		await this.updateOwnedMetadata(taskId, "required", (metadata) => {
			rows = automationMessages(metadata)
			if (
				options.unique &&
				rows.some((row) =>
					message.decisionId
						? row.decisionId === message.decisionId
						: row.say === message.say && row.text === message.text,
				)
			)
				return undefined
			if (options.answerTo && options.selected !== undefined) {
				rows = rows.map((row) => {
					if (row.decisionId !== options.answerTo) return row
					const ask: ClineAskQuestion = JSON.parse(row.text ?? "{}")
					return { ...row, text: JSON.stringify({ ...ask, selected: options.selected }) }
				})
			}
			rows = [...rows, { ...message, ts: Math.max(message.ts, (rows.at(-1)?.ts ?? 0) + 1) }]
			return {
				automationMessages: rows,
				lastActivityTs: Date.now(),
				...(message.say === "user_feedback"
					? {
							lastUserMessageTs: Date.now(),
							...(message.text?.trim() ? { lastLine: makeLastLine("user", message.text) } : {}),
						}
					: {}),
			}
		})
		return rows
	}

	/** Save the visible row and pending context together, serialized with other metadata writes. */
	async saveSideThreadNote(taskId: string, message: ClineMessage): Promise<void> {
		await this.serializeMetadataWrite(taskId, () =>
			this.withHistoryHost(async (host) => {
				const record = await host.get(taskId)
				if (!record) throw new Error("Main thread no longer exists")
				const metadata = {
					...record.metadata,
					sideThreadNotes: [...sideThreadNotes(record.metadata?.sideThreadNotes), { message, pending: true }],
				}
				if (!(await host.update(taskId, { metadata })).updated) throw new Error("Could not save main-thread context")
			}),
		)
		this.invalidateMetadataHistoryCache()
	}

	/** Called only at the start of a main-thread turn; never queues a prompt or wakes the model. */
	async consumeSideThreadNotes(taskId: string): Promise<string | undefined> {
		let text: string | undefined
		const consumed = await this.updateOwnedMetadata(taskId, "best-effort", (metadata) => {
			const notes = sideThreadNotes(metadata.sideThreadNotes)
			const pending = notes.filter((note) => note.pending)
			if (!pending.length) return undefined
			text = pending.map((note) => note.message.text).join("\n\n")
			return { sideThreadNotes: notes.map((note) => ({ ...note, pending: false })) }
		})
		return consumed ? text : undefined
	}

	async saveNotebookChangesMessage(taskId: string, message: ClineMessage): Promise<void> {
		try {
			await this.serializeMetadataWrite(taskId, () =>
				this.withHistoryHost(async (host) => {
					const record = await host.get(taskId)
					if (!record) return
					const metadata = { ...record.metadata }
					const saved = Array.isArray(metadata.notebookChangesMessages) ? metadata.notebookChangesMessages : []
					const payload = JSON.parse(message.text ?? "{}")
					const status = payload.status
					if (message.sdkMessageIndex === undefined)
						message.sdkMessageIndex = (await readCurrentMessages(host, taskId)).length - 1
					const reverseIndex = [...saved].reverse().findIndex((entry: ClineMessage) => {
						try {
							const previous = JSON.parse(entry.text ?? "{}")
							return (
								previous.taskGroupId === payload.taskGroupId &&
								(status === "pending" ? previous.status === "pending" : previous.revision === payload.revision)
							)
						} catch {
							return false
						}
					})
					const index = reverseIndex < 0 ? -1 : saved.length - 1 - reverseIndex
					metadata.notebookChangesMessages =
						index >= 0 ? saved.map((entry, i) => (i === index ? message : entry)) : [...saved, message]
					if (!(await host.update(taskId, { metadata })).updated)
						throw new Error("The thread changed in another window. Try again.")
				}),
			)
		} catch (error) {
			Logger.warn(`[SdkTaskHistory] Could not save the notebook review row for ${taskId}:`, error)
		} finally {
			this.invalidateMetadataHistoryCache()
		}
	}

	/**
	 * Absolute path of the directory holding the task's on-disk artifacts: the SDK
	 * session folder (manifest json + messages json) for SDK tasks, or the legacy
	 * tasks/<id> folder for pre-SDK tasks. Undefined when the task is unknown.
	 */
	async getTaskDirPath(taskId: string): Promise<string | undefined> {
		const sdkRecord = await this.getSdkRecord(taskId)
		if (sdkRecord) {
			const messagesPath = typeof sdkRecord.messagesPath === "string" ? sdkRecord.messagesPath.trim() : ""
			if (messagesPath) {
				return path.dirname(messagesPath)
			}
			// Older records may lack messagesPath; fall back to the canonical
			// session directory when it exists on disk.
			const sessionDir = path.join(resolveSessionDataDir(), taskId)
			if (existsSync(sessionDir)) {
				return sessionDir
			}
		}
		return this.getLegacyTaskDirPath(taskId)
	}

	getLegacyTaskDirPath(taskId: string): string | undefined {
		const legacyTask = this.findLegacyTask(taskId)
		return legacyTask ? taskDirPath(taskId, legacyTask.dataDir) : undefined
	}

	/**
	 * The persisted session status ("completed" | "cancelled" | "failed" | ...).
	 * Persisted messages cannot distinguish a completed conversation from one
	 * interrupted mid-stream (both just end with assistant text), so reopening a
	 * task from History uses this status to decide between the Resume Task and
	 * Start New Task affordances.
	 */
	async getSessionStatus(taskId: string): Promise<SessionHistoryRecord["status"] | undefined> {
		if (this.isCloudTask(taskId)) {
			return (await this.options.cloud?.find(taskId))?.status
		}
		const sdkRecord = await this.getSdkRecord(taskId).catch(() => undefined)
		// Same completion rule as the message rebuild, so the reopened thread's trailing ask
		// (resume_completed_task vs resume_task) always matches its completion styling.
		return sdkRecord && lastTurnCompleted(sdkRecord) ? "completed" : sdkRecord?.status
	}

	async getTaskMode(taskId: string): Promise<"plan" | "act" | undefined> {
		return persistedTaskMode(await this.getSdkRecord(taskId))
	}

	async setTaskMode(taskId: string, mode: "plan" | "act"): Promise<void> {
		await this.serializeMetadataWrite(taskId, async () => {
			const wrote = await this.withHistoryHost(async (host) => {
				const record = await host.get(taskId)
				if (!record || record.metadata?.taskMode === mode) return false
				await host.update(taskId, { metadata: { ...record.metadata, taskMode: mode } })
				return true
			})
			if (wrote) this.invalidateMetadataHistoryCache("mode saved")
		})
	}

	/**
	 * Persists the saved-configuration selection a task was last using (see
	 * `TaskApiSelection`) so reopening the chat restores it. Reads it back via
	 * `findHistoryItem().apiSelection` or `getTaskApiSelection`.
	 */
	private readonly selectionWrites = new Map<string, Promise<unknown>>()

	setTaskApiSelection(taskId: string, selection: TaskApiSelection): Promise<void> {
		const captured = structuredClone(selection)
		return this.serializeMetadataWrite(taskId, async () => {
			const wrote = await this.withHistoryHost(async (host) => {
				const record = await host.get(taskId)
				if (!record) return false
				const metadata = {
					...record.metadata,
					apiSelection: captured,
					...(captured.modelSelectionV1 ? { modelSelectionV1: captured.modelSelectionV1 } : {}),
				}
				// Opening a thread records its selection; when nothing changed, a write would only make every
				// window re-read its history.
				if (isDeepStrictEqual(metadata, record.metadata)) return false
				await host.update(taskId, { metadata })
				return true
			})
			if (wrote) this.invalidateMetadataHistoryCache("model selection saved")
		})
	}

	/**
	 * Runs a read-modify-write of a thread's metadata after the earlier ones in this window, and while no
	 * other window is writing that thread's metadata. The store replaces metadata whole, so without the
	 * lock another window could read, wait, and then write back an older copy over a row or a rename
	 * saved in between.
	 */
	private serializeMetadataWrite<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.selectionWrites.get(taskId) ?? Promise.resolve()
		const lockDir = path.join(
			this.options.metadataLockDir ?? path.join(this.options.databaseDir ?? resolveDbDataDir(), "locks"),
			`metadata-${encodeURIComponent(taskId)}`,
		)
		const write = previous.catch(() => {}).then(() => withFileLock(lockDir, operation))
		this.selectionWrites.set(taskId, write)
		void write
			.finally(() => {
				if (this.selectionWrites.get(taskId) === write) this.selectionWrites.delete(taskId)
			})
			.catch(() => {})
		return write
	}

	async getTaskApiSelection(taskId: string): Promise<TaskApiSelection | undefined> {
		const record = await this.getSdkRecord(taskId)
		return readTaskApiSelection({
			...readTaskApiSelection(record?.metadata?.apiSelection),
			...(readTaskApiSelection({ modelSelectionV1: record?.metadata?.modelSelectionV1 }) ?? {}),
		})
	}

	async isLegacyTask(taskId: string): Promise<boolean> {
		if (this.isCloudTask(taskId)) {
			return false
		}
		const sdkRecord = await this.getSdkRecord(taskId)
		if (sdkRecord) {
			return (
				metadataBoolean(sdkRecord.metadata, "legacyTask") === true ||
				metadataBoolean(sdkRecord.metadata, "migratedFromLegacyTask") === true
			)
		}

		return this.findLegacyTask(taskId) !== undefined
	}

	async getLegacyResumeInitialMessages(taskId: string, fallbackMessages?: unknown[]): Promise<unknown[] | undefined> {
		const sdkRecord = await this.getSdkRecord(taskId)
		const legacyTask = sdkRecord ? undefined : this.findLegacyTask(taskId)
		if (legacyTask) {
			const legacyApiHistory = readApiConversationHistory(taskId, legacyTask.dataDir)
			if (legacyApiHistory.length > 0) {
				return legacyApiHistoryToSdkMessages(legacyApiHistory, legacyTask.item)
			}
		}

		if (!fallbackMessages) {
			return undefined
		}
		return appendLegacyResumeWarning(fallbackMessages as { role: string; content: unknown }[])
	}

	private updateSession(sessionId: string, item: HistoryItem): Promise<void> {
		return this.serializeMetadataWrite(sessionId, () => this.performUpdateSession(sessionId, item))
	}

	private async performUpdateSession(sessionId: string, item: HistoryItem): Promise<void> {
		const { metadata: writtenMetadata, updated } = await this.withHistoryHost(async (host) => {
			const existing = await host.get(sessionId)
			const metadata: Record<string, unknown> = {
				...(existing?.metadata ?? {}),
				...historyItemToSessionMetadata(item, existing?.model),
				// Preserve previews and stash flags when an activity/usage snapshot predates them.
				...Object.fromEntries(
					["lastLine", "isStashed", "stashedAt"].flatMap((key) =>
						existing?.metadata?.[key] !== undefined ? [[key, existing.metadata[key]]] : [],
					),
				),
				// User-owned fields are changed only by their dedicated operations.
				...Object.fromEntries(
					["threadTitle", "taskGroupId", "tags", "dismissedAutoTags", "referencedThreadIds"].map((key) => [
						key,
						existing?.metadata?.[key] ??
							(key === "tags" || key === "dismissedAutoTags" || key === "referencedThreadIds" ? [] : ""),
					]),
				),
				// History reads may predate live picker changes. Only explicit selection
				// writes may replace an existing authoritative selection.
				...(existing?.metadata?.apiSelection ? { apiSelection: existing.metadata.apiSelection } : {}),
				...(existing?.metadata?.modelSelectionV1 ? { modelSelectionV1: existing.metadata.modelSelectionV1 } : {}),
			}
			if (item.size === undefined) {
				const existingSize = existing?.metadata?.size
				if (existingSize !== undefined) {
					metadata.size = existingSize
				} else {
					delete metadata.size
				}
			}
			const result = await host.update(sessionId, {
				prompt: item.task,
				metadata,
				title: item.task,
			})
			return { metadata, updated: result.updated }
		})
		if (!updated) {
			// The write didn't land (e.g. the session was deleted, or an optimistic-
			// concurrency retry was exhausted by a racing writer). Patching the cache
			// here would show a fake "updated" record until the TTL expires, so
			// invalidate instead and let the next read re-enumerate from disk.
			this.invalidateMetadataHistoryCache()
			return
		}
		// The persistence adapter stamps `updatedAt` with the wall-clock write time
		// (see `nowIso()` in file-session-service.ts), not `item.ts`. Mirror that here
		// rather than deriving from `item.ts`: callers like toggleTaskFavorite() reuse
		// an old HistoryItem whose `ts` predates this write, which would otherwise let
		// the cached ordering diverge from what's on disk until the cache TTL expires.
		this.updateCachedSessionRecord(sessionId, {
			prompt: item.task,
			metadata: writtenMetadata,
			updatedAt: new Date().toISOString(),
		})
	}

	async updateTaskHistoryItem(item: HistoryItem): Promise<void> {
		if (this.isCloudTask(item.id)) {
			// Cloud records are owned by the control plane; nothing to persist locally.
			return
		}
		await this.updateSession(item.id, item)
	}

	/**
	 * Persists the task's cumulative subagent count so settled/history inbox
	 * rows keep showing a total. Writes are serialized per task and skipped
	 * unless the count grew.
	 */
	async updateTaskSubagentCount(taskId: string, total: number): Promise<void> {
		const pending = this.subagentCountWrites.get(taskId)
		const write = (pending ?? Promise.resolve()).then(async () => {
			const item = await this.findHistoryItem(taskId)
			if (!item || (item.subagentCount ?? 0) >= total) return
			await this.updateTaskHistoryItem({ ...item, subagentCount: total })
		})
		const tracked = write.finally(() => {
			if (this.subagentCountWrites.get(taskId) === tracked) this.subagentCountWrites.delete(taskId)
		})
		this.subagentCountWrites.set(taskId, tracked)
		return tracked
	}

	private async prepareSessionsDeletion(ids: string[]): Promise<void> {
		const results = await Promise.allSettled(ids.map((id) => this.prepareSessionDeletion(id)))
		for (const result of results) if (result.status === "rejected") throw result.reason
	}

	private async prepareSessionDeletion(sessionId: string): Promise<void> {
		await this.options.beforeDeleteSession?.(sessionId)
		await this.options.sessions.removeSession?.(sessionId)
		await this.activityWrites.get(sessionId)
		await this.subagentCountWrites.get(sessionId)
	}

	private async deleteSession(sessionId: string, prepared = false): Promise<void> {
		if (!prepared) {
			const release = this.options.sessions.beginTaskDeletion?.(sessionId)
			try {
				await this.prepareSessionDeletion(sessionId)
				return await this.deleteSession(sessionId, true)
			} finally {
				release?.()
			}
		}
		if (this.isCloudTask(sessionId)) {
			await this.options.cloud?.delete(sessionId)
			this.invalidateMetadataHistoryCache()
			return
		}
		// Asides survive parent deletion as independent tasks, including favorites.
		for (const record of await this.listHistory({ hydrate: false })) {
			const item = sessionHistoryRecordToHistoryItem(record)
			if (item.parentTaskId === sessionId && isAsideThread(item)) {
				await this.updateTaskHistoryItem({ ...item, parentTaskId: undefined, forkedAtTs: undefined })
			}
		}
		const legacyTask = this.findLegacyTask(sessionId)
		try {
			await this.withHistoryHost(async (host) => {
				await host.delete(sessionId)
			})
		} catch (error) {
			if (!legacyTask) {
				throw error
			}
			Logger.warn(`[SdkTaskHistory] SDK session missing while deleting legacy task: ${sessionId}`, error)
		}
		if (legacyTask) {
			deleteLegacyTask(sessionId, legacyTask.dataDir)
			this.legacyHistoryMemo = undefined
		}
		this.transcriptCache.evict(sessionId)
		this.invalidateMetadataHistoryCache()
	}

	async findHistoryItem(taskId: string): Promise<HistoryItem | undefined> {
		if (this.isCloudTask(taskId)) {
			const cloudRecord = await this.options.cloud?.find(taskId)
			return cloudRecord ? sessionHistoryRecordToHistoryItem(cloudRecord) : undefined
		}
		const sdkHistoryItem = await this.withHistoryHost(async (host) => {
			const sdkRecord = await host.get(taskId)
			if (!sdkRecord) {
				return undefined
			}

			const historyItem = sessionHistoryRecordToHistoryItem(sdkRecord as SessionHistoryRecord)
			if (historyItem.isStashed || historyItem.stashedAt) this.transcriptCache.evict(taskId)
			historyItem.size = await this.getCachedTaskSize(sdkRecord as SessionHistoryRecord)
			return historyItem
		})
		if (sdkHistoryItem) {
			return sdkHistoryItem
		}

		const legacyItem = this.findLegacyTask(taskId)?.item
		if (!legacyItem || legacyItem.isStashed || legacyItem.stashedAt) this.transcriptCache.evict(taskId)
		return legacyItem ? { ...legacyItem, isLegacy: true } : undefined
	}

	async deleteTaskFromState(id: string): Promise<HistoryItem[]> {
		return this.deleteTasksFromState([id])
	}

	/**
	 * What deleting `ids` deletes. An automation thread brings every step thread of its run that still sits
	 * under it, and their subagents; an item's run has its own root and stays. Threads `keep` protects (a
	 * favorite) stay with their subagents, and are moved out from under the automation thread first.
	 * Requested roots are read directly and descendants from every record, so an old automation past any
	 * listing limit still stops its run and takes its threads. Every automation's owner is checked before
	 * any run stops: one another window holds is left out (with its steps) instead of blocking the rest.
	 */
	private async planDeletion(
		ids: string[],
		releases: Array<(() => void) | undefined>,
		keep: (item: HistoryItem) => boolean = () => false,
	): Promise<DeletionPlan> {
		const requested = [...new Set(ids)]
		const automations = new Map<string, string>()
		const plan: DeletionPlan = { ids: requested, automations, owners: new Map(), detach: new Map(), blocked: new Map() }
		if (!this.options.stopAutomationForDeletion) return plan
		for (const id of requested) {
			if (this.isCloudTask(id)) continue
			const record = await this.withHistoryHost((host) => host.get(id)).catch(() => undefined)
			const automation = record ? sessionHistoryRecordToHistoryItem(record as SessionHistoryRecord).automation : undefined
			if (automation) automations.set(id, automation.runId)
		}
		if (!automations.size) return plan
		for (const [id, runId] of automations) {
			const reason = await this.options.automationDeletionBlocked?.(runId)
			if (!reason) continue
			plan.blocked.set(id, reason)
			automations.delete(id)
		}
		for (const [id, runId] of automations) {
			try {
				releases.push(await this.options.stopAutomationForDeletion(runId))
			} catch (error) {
				// Taken by another window since the check: leave it, like the ones found above.
				plan.blocked.set(id, error instanceof Error ? error.message : String(error))
				automations.delete(id)
			}
		}
		const history = (await this.listAllLocalHistory()).map(sessionHistoryRecordToHistoryItem)
		// A held automation keeps the steps under it, even ones requested on their own (Delete All).
		for (const item of history) {
			const root = item.parentTaskId ?? ""
			if (!item.isSubagent && item.automationStep && plan.blocked.has(root) && requested.includes(item.id))
				plan.blocked.set(item.id, plan.blocked.get(root) ?? "")
		}
		const owners = plan.owners
		// A step belongs to the automation thread it still sits under; one moved elsewhere is no longer its.
		for (const item of history) {
			const root = item.parentTaskId
			if (item.isSubagent || !item.automationStep || !root || automations.get(root) !== item.automationStep.runId) continue
			if (keep(item)) plan.detach.set(item.id, root)
			else owners.set(item.id, root)
		}
		// Subagents (nested ones too) belong to the thread that runs them.
		for (let grew = true; grew; ) {
			grew = false
			for (const item of history) {
				const owner = item.runtimeOwnerTaskId ?? item.parentTaskId ?? ""
				if (!item.isSubagent || owners.has(item.id) || !owners.has(owner)) continue
				owners.set(item.id, owner)
				grew = true
			}
		}
		// Leaves first: a thread goes only after everything under it went.
		const depth = (id: string): number => {
			const owner = owners.get(id)
			return owner ? 1 + depth(owner) : 0
		}
		plan.ids = [...new Set([...owners.keys(), ...requested])]
			.filter((id) => !plan.blocked.has(id))
			.sort((a, b) => depth(b) - depth(a))
		return plan
	}

	/**
	 * Deletes a plan's threads, leaves first. A thread whose child couldn't be deleted stays, and so does
	 * its owner, so nothing is left without the thread or run it belongs to; the caller can try again.
	 * Returns the ids still there.
	 */
	private async deletePlanned(plan: DeletionPlan): Promise<{ left: string[]; reason?: string }> {
		const kept = new Set<string>()
		let reason: string | undefined
		// A protected step leaves its automation thread first; if it can't, the automation thread stays too.
		for (const [id, root] of plan.detach) {
			try {
				await this.updateOwnedMetadata(id, "required", () => ({ parentTaskId: "", automationStep: null }))
			} catch (error) {
				Logger.error(`[SdkTaskHistory] Couldn't move a kept thread out of its automation: ${id}`, error)
				reason ??= error instanceof Error ? error.message : String(error)
				kept.add(root)
			}
		}
		for (const id of plan.ids) {
			if (kept.has(id)) continue
			try {
				await this.deleteSession(id, true)
				const runId = plan.automations.get(id)
				if (runId) this.options.automationDeleted?.(runId)
			} catch (error) {
				Logger.error(`[SdkTaskHistory] Failed to delete task history item: ${id}`, error)
				reason ??= error instanceof Error ? error.message : String(error)
				kept.add(id)
				for (let owner = plan.owners.get(id); owner; owner = plan.owners.get(owner)) kept.add(owner)
			}
		}
		return { left: plan.ids.filter((id) => kept.has(id)), reason }
	}

	async deleteTasksFromState(ids: string[]): Promise<HistoryItem[]> {
		const releases = [...new Set(ids)].map((id) => this.options.sessions.beginTaskDeletion?.(id))
		try {
			const plan = await this.planDeletion(ids, releases)
			for (const id of plan.ids) if (!ids.includes(id)) releases.push(this.options.sessions.beginTaskDeletion?.(id))
			await this.prepareSessionsDeletion(plan.ids)
			const { left, reason } = await this.deletePlanned(plan)
			const blockedReason = plan.blocked.values().next().value
			// Only held automations were asked for: say why, as is.
			if (!left.length && blockedReason && !plan.ids.length) throw new Error(blockedReason)
			if (left.length || plan.blocked.size)
				throw new ThreadsNotDeletedError([...left, ...plan.blocked.keys()], reason ?? blockedReason)
			return (await this.listHistory()).map(sessionHistoryRecordToHistoryItem)
		} finally {
			for (const release of releases) release?.()
		}
	}

	/**
	 * Deletes every thread (but favorites, with `preserveFavorites`). Returns how many went; `onLeft`
	 * hears about the ones still there, and why, so the user is told.
	 */
	async deleteAllTaskHistory(
		options: { preserveFavorites?: boolean; onLeft?: (left: string[], reason?: string) => void } = {},
	): Promise<number> {
		const releaseHistory = this.options.sessions.beginHistoryDeletion?.()
		const releases: Array<(() => void) | undefined> = []
		try {
			await this.options.sessions.waitForPendingStarts?.()
			// Every record, past any display page and listing limit: "Delete all" means all.
			const [all, listed] = await Promise.all([
				this.listAllLocalHistory(),
				// Also threads known only from their files, which the full listing doesn't read.
				this.listHistory({ hydrate: false, limit: Number.MAX_SAFE_INTEGER }),
			])
			const ids = new Set(all.map((record) => record.sessionId))
			const history = [...all, ...listed.filter((record) => !ids.has(record.sessionId))].filter(
				(item) => !item.isSubagent && !this.isCloudTask(item.sessionId),
			)
			const items = history.map(sessionHistoryRecordToHistoryItem)
			const favorite = (item: HistoryItem) => !!options.preserveFavorites && !!item.isFavorited
			// A kept automation thread keeps the step threads under it.
			const keptRoots = new Set(items.filter((item) => item.automation && favorite(item)).map((item) => item.id))
			const tasksToDelete = items
				.filter((item) => !favorite(item) && !(item.automationStep && keptRoots.has(item.parentTaskId ?? "")))
				.map((item) => ({ sessionId: item.id }))

			// Stop every targeted task before deleting any records.
			const plan = await this.planDeletion(
				tasksToDelete.map((item) => item.sessionId),
				releases,
				favorite,
			)
			for (const id of plan.ids) releases.push(this.options.sessions.beginTaskDeletion?.(id))
			await this.prepareSessionsDeletion(plan.ids)
			const { left, reason } = await this.deletePlanned(plan)
			if (left.length || plan.blocked.size)
				options.onLeft?.([...left, ...plan.blocked.keys()], reason ?? plan.blocked.values().next().value)
			return plan.ids.length - left.length
		} finally {
			for (const release of releases) release?.()
			releaseHistory?.()
		}
	}

	async updateTaskHistory(item: HistoryItem): Promise<HistoryItem[]> {
		await this.updateTaskHistoryItem(item)
		return (await this.listHistory()).map(sessionHistoryRecordToHistoryItem)
	}

	async toggleTaskSettled(taskId: string): Promise<void> {
		await this.setTasksSettled([taskId])
	}

	async setTasksSettled(taskIds: string[], value?: boolean): Promise<void> {
		await this.finishMetadataBatch(
			[...new Set(taskIds)].map((taskId) =>
				this.updateOwnedMetadata(taskId, "required", (metadata, record) => {
					this.activityUnsettled.delete(taskId)
					const item = sessionHistoryRecordToHistoryItem(record)
					const isSettled = value ?? !item.isSettled
					return {
						lastActivityTs: metadata.lastActivityTs ?? item.ts,
						isSettled,
						settledAt: isSettled ? Date.now() : 0,
						...(isSettled ? { isStashed: false, stashedAt: 0 } : {}),
					}
				}),
			),
		)
	}

	async toggleTaskStashed(taskId: string): Promise<void> {
		await this.setTasksStashed([taskId])
	}

	async setTasksStashed(taskIds: string[], value?: boolean): Promise<void> {
		await this.finishMetadataBatch(
			[...new Set(taskIds)].map((taskId) =>
				this.updateOwnedMetadata(taskId, "required", (metadata, record) => {
					const isStashed = value ?? !metadata.isStashed
					return {
						lastActivityTs: metadata.lastActivityTs ?? sessionHistoryRecordToHistoryItem(record).ts,
						isStashed,
						stashedAt: isStashed ? Date.now() : 0,
						...(isStashed ? { isSettled: false, settledAt: 0 } : {}),
					}
				}),
			),
		).finally(() => {
			for (const id of taskIds) this.transcriptCache.evict(id)
			this.requestTranscriptWarmup()
		})
	}

	private async finishMetadataBatch(writes: Promise<boolean>[]): Promise<void> {
		// Do not report failure while another write in this batch is still changing state.
		const results = await Promise.allSettled(writes)
		const failure = results.find((result) => result.status === "rejected")
		if (failure?.status === "rejected") throw failure.reason
	}

	async setTaskFavorite(taskId: string, isFavorited: boolean): Promise<void> {
		const legacy = this.findLegacyTask(taskId)?.item
		if (legacy && !(await this.getSdkRecord(taskId))) {
			await this.updateTaskHistoryItem({ ...legacy, isFavorited })
			return
		}
		await this.updateOwnedMetadata(taskId, "required", () => ({ isFavorited }))
	}

	async recordLastLine(taskId: string, lastLine: HistoryItem["lastLine"]): Promise<void> {
		if (!lastLine) return
		await this.updateOwnedMetadata(taskId, "best-effort", (metadata) => {
			const previous = readLastLine(metadata.lastLine)
			return previous?.author === lastLine.author && previous.text === lastLine.text ? undefined : { lastLine }
		})
	}

	async flushMetadataWrites(): Promise<void> {
		await Promise.allSettled([...this.selectionWrites.values()])
	}

	async saveThreadStatus(taskId: string, status: ExtensionState["sessionStatuses"][string]): Promise<void> {
		await this.updateOwnedMetadata(taskId, "best-effort", () => ({ vscodeThreadStatus: status }))
	}

	private updateOwnedMetadata(
		taskId: string,
		policy: "required" | "best-effort",
		update: (metadata: Record<string, unknown>, record: SessionHistoryRecord) => Record<string, unknown> | undefined,
	): Promise<boolean> {
		return this.serializeMetadataWrite(taskId, async () => {
			try {
				return await this.withHistoryHost(async (host) => {
					for (let attempt = 1; ; attempt++) {
						const record = await host.get(taskId)
						if (!record) {
							if (policy === "required") throw new Error("That thread no longer exists.")
							return false
						}
						const patch = update(record.metadata ?? {}, record)
						if (!patch) return false
						const result = await host.update(taskId, { metadata: { ...record.metadata, ...patch } })
						if (result.updated) return true
						// The SDK refuses a write whose record changed while it was applied. A thread that is starting
						// changes its status several times in a row, so read it again and retry before giving up.
						if (attempt >= METADATA_WRITE_ATTEMPTS)
							throw new Error("The thread changed in another window. Try again.")
						await new Promise((resolve) => setTimeout(resolve, METADATA_RETRY_MS * attempt))
					}
				})
			} catch (error) {
				if (policy === "required") throw error
				Logger.warn(`[SdkTaskHistory] Could not save thread bookkeeping for ${taskId} after retrying:`, error)
				return false
			} finally {
				// A rejected write may race deletion or an external edit. Never keep the old projection.
				this.invalidateMetadataHistoryCache()
			}
		})
	}

	async renameTask(taskId: string, title: string): Promise<void> {
		await this.updateOwnedMetadata(taskId, "required", () => ({ threadTitle: title.trim() }))
	}

	/**
	 * Title ownership flags for a thread: whether a title exists (user-set or
	 * generated) and whether generation already ran once.
	 */
	async getThreadTitleState(taskId: string): Promise<{ hasTitle: boolean; generated: boolean }> {
		const record = await this.getSdkRecord(taskId)
		const metadata = record?.metadata
		return {
			hasTitle: !!metadataString(metadata, "threadTitle")?.trim(),
			generated: metadataString(metadata, "threadTitleGenerated") === "true",
		}
	}

	/**
	 * Write a generated thread title — only while no title exists and the
	 * one-shot flag is unset. Returns whether the write landed; a user-set
	 * title or a previous generation both keep it from running twice.
	 */
	async applyGeneratedThreadTitle(taskId: string, title: string): Promise<boolean> {
		return this.updateOwnedMetadata(taskId, "best-effort", (metadata) => {
			if (metadataString(metadata, "threadTitle")?.trim()) return undefined
			if (metadataString(metadata, "threadTitleGenerated") === "true") return undefined
			return { threadTitle: title.trim(), threadTitleGenerated: "true" }
		})
	}

	async setThreadTags(taskId: string, tags: TaskTag[], dismissedAutoTags: string[]): Promise<void> {
		const capturedTags = tags.map((tag) => ({ ...tag }))
		const capturedDismissed = [...dismissedAutoTags]
		await this.updateOwnedMetadata(taskId, "required", () => ({ tags: capturedTags, dismissedAutoTags: capturedDismissed }))
	}

	/**
	 * Files a thread into a task. `detachFromAutomation` is for an automation step moved on its own: it
	 * becomes a plain thread, so deleting or moving its automation no longer takes it along.
	 */
	async setTaskGroup(
		taskId: string,
		taskGroupId: string | undefined,
		options: { detachFromAutomation?: boolean } = {},
	): Promise<void> {
		await this.updateOwnedMetadata(taskId, "required", () => ({
			taskGroupId: taskGroupId || "",
			...(options.detachFromAutomation ? { parentTaskId: "", automationStep: null } : {}),
		}))
	}

	/**
	 * Records thread ids the user referenced via `thread:` mentions in this
	 * conversation. The transcript tools (grep_threads/read_thread) refuse any
	 * id not on this list — persisted so access survives session rebuilds.
	 */
	async addReferencedThreads(taskId: string, threadIds: string[]): Promise<void> {
		const captured = [...new Set(threadIds)]
		await this.updateOwnedMetadata(taskId, "required", (metadata) => {
			const existing = metadataStringArray(metadata, "referencedThreadIds") ?? []
			const next = [...new Set([...existing, ...captured])]
			return next.length === existing.length ? undefined : { referencedThreadIds: next }
		})
	}

	/** Thread ids the user has mentioned in this conversation (durable allow-list). */
	async getReferencedThreads(taskId: string): Promise<string[]> {
		const record = await this.getSdkRecord(taskId).catch(() => undefined)
		return metadataStringArray(record?.metadata, "referencedThreadIds") ?? []
	}

	/**
	 * A thread's transcript as numbered user/assistant entries for the
	 * thread_transcript tools: live messages when the session is resident, the
	 * persisted transcript otherwise, ui_messages for pre-SDK tasks.
	 */
	async readSessionTranscript(taskId: string): Promise<TranscriptEntry[]> {
		const sdkRecord = await this.getSdkRecord(taskId)
		const legacyTask = this.findLegacyTask(taskId)
		if (!sdkRecord) {
			return legacyTask ? clineMessagesToTranscript(readUiMessages(taskId, legacyTask.dataDir)) : []
		}
		const sdkMessages = await this.readSessionMessages(taskId)
		return sdkMessagesToTranscript(sdkMessages)
	}

	/**
	 * The thread's raw SDK transcript (live messages when resident, persisted
	 * otherwise), unfiltered — indexes are positions in the session's messages
	 * array, matching ClineMessage.sdkMessageIndex and message-link anchors.
	 */
	async readSessionMessages(taskId: string): Promise<SdkMessage[]> {
		return (await this.withHistoryHost((host) => readCurrentMessages(host, taskId))) as SdkMessage[]
	}

	async addAutoTicketTags(taskId: string, text: string | undefined): Promise<boolean> {
		const detected = extractTicketTags(text)
		if (!detected.length) return false
		return this.updateOwnedMetadata(taskId, "best-effort", (metadata) => {
			const tags = mergeAutoTicketTags(
				metadataTaskTags(metadata, "tags"),
				detected,
				metadataStringArray(metadata, "dismissedAutoTags"),
			)
			return tags ? { tags } : undefined
		})
	}

	async markTaskActive(taskId: string): Promise<void> {
		if (this.isCloudTask(taskId) || this.activityUnsettled.has(taskId)) return
		const pending = this.activityWrites.get(taskId)
		if (pending) return pending
		const write = (async () => {
			const written = await this.updateOwnedMetadata(taskId, "best-effort", (_, record) => ({
				lastActivityTs: Date.now(),
				...(sessionHistoryRecordToHistoryItem(record).isSettled ? { isSettled: false, settledAt: 0 } : {}),
			}))
			if (written) this.activityUnsettled.add(taskId)
		})().finally(() => this.activityWrites.delete(taskId))
		this.activityWrites.set(taskId, write)
		return write
	}

	/** Stamps the time the user sent the thread a message (not the agent's replies). */
	async markUserMessage(taskId: string, text?: string): Promise<void> {
		await this.updateOwnedMetadata(taskId, "best-effort", () => ({
			isStashed: false,
			stashedAt: 0,
			lastUserMessageTs: Date.now(),
			...(text?.trim() ? { lastLine: makeLastLine("user", text) } : {}),
		}))
	}

	async updateTaskUsage(taskId: string | undefined, usage: TaskUsage): Promise<void> {
		Logger.log(
			`[SdkController] Task usage: tokensIn=${usage.tokensIn}, tokensOut=${usage.tokensOut}, cost=${usage.totalCost ?? 0}`,
		)

		if (!taskId || this.isCloudTask(taskId)) {
			return
		}

		const historyItem = await this.findHistoryItem(taskId)
		if (!historyItem) {
			return
		}

		historyItem.tokensIn = (historyItem.tokensIn || 0) + usage.tokensIn
		historyItem.tokensOut = (historyItem.tokensOut || 0) + usage.tokensOut
		historyItem.cacheReads = (historyItem.cacheReads || 0) + (usage.cacheReads ?? 0)
		historyItem.cacheWrites = (historyItem.cacheWrites || 0) + (usage.cacheWrites ?? 0)
		historyItem.totalCost = (historyItem.totalCost || 0) + (usage.totalCost ?? 0)
		historyItem.ts = Date.now()
		historyItem.lastActivityTs = historyItem.ts
		historyItem.isSettled = false
		historyItem.settledAt = undefined

		await this.updateTaskHistoryItem(historyItem)
	}

	private async getCachedTaskSize(record: SessionHistoryRecord): Promise<number | undefined> {
		// metadata.size is a display cache: fill it when absent, and let explicit item.size updates replace it.
		const cachedSize = metadataNumber(record.metadata, "size")
		if (cachedSize !== undefined && cachedSize >= 0) {
			return cachedSize
		}

		const artifactSize = await this.getSessionArtifactSize(record)
		if (artifactSize !== undefined) {
			await this.cacheTaskSize(record, artifactSize)
			return artifactSize
		}

		return undefined
	}

	private async getSessionArtifactSize(record: SessionHistoryRecord): Promise<number | undefined> {
		const messagesPath = typeof record.messagesPath === "string" ? record.messagesPath.trim() : ""
		if (!messagesPath) {
			return undefined
		}

		try {
			const size = await getFolderSize.loose(path.dirname(messagesPath), {
				bigint: false,
			})
			return Number.isFinite(size) ? size : undefined
		} catch (error) {
			Logger.warn(`[SdkTaskHistory] Failed to calculate SDK session size: ${record.sessionId}`, error)
			return undefined
		}
	}

	/**
	 * Saves the thread's size into its metadata: only that field, under the metadata lock and against the
	 * latest record, so a copy read before measuring never writes over a row or a rename saved since.
	 */
	private async cacheTaskSize(record: SessionHistoryRecord, size: number): Promise<void> {
		if (!Number.isFinite(size) || size < 0 || metadataNumber(record.metadata, "size") === size) {
			return
		}
		await this.updateOwnedMetadata(record.sessionId, "best-effort", (metadata) =>
			metadataNumber(metadata, "size") === size ? undefined : { size },
		)
	}
}
