import type { ClineMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import type { WorktreeSummary } from "@shared/thread-worktrees"
import { FolderIcon, MessageSquareDashedIcon, SplitIcon } from "lucide-react"
import { type ReactNode, useEffect, useMemo, useState } from "react"
import { closeSideThread, openSideThread, reopenSideThread } from "@/components/chat/chat-view/utils/asideUtils"
import { buildThreadPath, type LineageRow } from "@/components/chat/chat-view/utils/threadUtils"
import { useBranchTaskSuggestion } from "@/components/chat/composer/BranchTaskSuggestion"
import { AUTO_COMPACT_PERCENT, useComposerContextUsage } from "@/components/chat/composer/ContextUsageIndicator"
import { contextUsagePercent, formatChatCost } from "@/components/chat/composer/contextUsage"
import { TASK_MENU_CLASS, TaskPickerMenu } from "@/components/chat/composer/WherePill"
import { SubagentDecisionControls } from "@/components/chat/SubagentDecisionControls"
import { cwdBasename, isTaskCwdOutsideWorkspace } from "@/components/chat/task-header/TaskWorkingDirectoryBadge"
import { MENU_ICON_CLASS, MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from "@/components/common/menuStyles"
import { usePaneEntry, useRowContextMenu } from "@/components/common/RowContextMenu"
import { STATUS_LABEL } from "@/components/inbox/SessionStatusIcon"
import { openTask, stopSubagent } from "@/components/inbox/sessionActions"
import { formatListTime } from "@/components/oneView/listTime"
import { useTaskGroup } from "@/components/taskGroup/useTaskGroup"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { worktreeStatusText } from "@/components/worktrees/ThreadWorktreeActions"
import { threadWorktreeAction, useWorktree } from "@/components/worktrees/useWorktree"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import {
	type AgentRow,
	agentUsage,
	buildAgentRows,
	changedFiles,
	groupStepRows,
	isLiveAgent,
	isSideRow,
	shortTokens,
	splitAgentRows,
} from "./threadPanelModel"
import { PANEL_SECTION_LABEL, PANEL_SECTIONS, type PanelSection, useThreadPanelPrefs } from "./threadPanelPrefs"
import { useSubagentLineage } from "./useSubagentLineage"

const ROW_CLASS = "flex min-h-6 min-w-0 items-center gap-1.75 py-px pr-2 pl-3 text-[12px]"
const ACTION_ROW_CLASS = cn(
	ROW_CLASS,
	"w-full cursor-pointer border-0 bg-transparent text-left text-description hover:bg-list-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)",
)
const META_CLASS = "shrink-0 whitespace-nowrap text-[11px] text-description"
const SUB_CLASS = "flex flex-wrap items-center gap-1.25 pr-2 pb-1 pl-8.25 text-[11px] text-description"
const MINI_BUTTON_CLASS =
	"inline-flex h-4.5 shrink-0 cursor-pointer items-center gap-0.75 whitespace-nowrap rounded-xs border border-editor-group-border bg-button-secondary-background px-1.5 text-[11px] text-button-secondary-foreground hover:bg-button-secondary-background-hover"
const ROW_ICON_BUTTON_CLASS =
	"flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description hover:bg-toolbar-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"

const DOT_CLASS: Record<string, string> = {
	running: "bg-link animate-breathe motion-reduce:animate-none",
	waiting: "bg-warning",
	subagents: "bg-(--vscode-charts-purple)",
	done: "bg-success",
	error: "bg-error",
	stopped: "bg-description",
}

export const StatusDot = ({ status, label }: { status: string; label?: string }) => (
	<span
		aria-label={label ?? STATUS_LABEL[status as keyof typeof STATUS_LABEL] ?? status}
		className={cn("inline-block size-1.75 shrink-0 rounded-full", DOT_CLASS[status] ?? "bg-description")}
		role="img"
	/>
)

/** A section: an uppercase header that folds (remembered), then its rows. */
const Section = ({
	section,
	count,
	right,
	children,
}: {
	section: PanelSection
	count?: ReactNode
	right?: ReactNode
	children: ReactNode
}) => {
	const { folded, toggleFolded } = useThreadPanelPrefs()
	const open = !folded.includes(section)
	return (
		<section
			className="border-0 border-b border-solid border-border-panel py-1.25 last:border-b-0"
			data-section={section}
			data-testid="thread-panel-section">
			<button
				aria-expanded={open}
				className="flex h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent pr-2.5 pl-2 text-left select-none hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
				onClick={() => toggleFolded(section)}
				type="button">
				<span
					aria-hidden
					className={cn(
						"codicon codicon-chevron-down text-[12px] text-description transition-transform duration-150 motion-reduce:transition-none",
						!open && "-rotate-90",
					)}
				/>
				<span className="whitespace-nowrap text-[10.5px] font-semibold uppercase tracking-wider text-description">
					{PANEL_SECTION_LABEL[section]}
				</span>
				{count !== undefined && <span className="min-w-0 truncate text-[10.5px] text-description/75">{count}</span>}
				<span className="flex-1" />
				{right}
			</button>
			{open && <div>{children}</div>}
		</section>
	)
}

// ---- Working directory ----

/** The yellow working-directory tag, when this thread runs in a folder outside the open workspace. */
const WorkingDirectoryRow = ({ cwd }: { cwd?: string }) => {
	const { workspaceRoots, platform } = useExtensionState()
	if (!isTaskCwdOutsideWorkspace(cwd, workspaceRoots, platform)) return null
	const path = (cwd ?? "").trim()
	return (
		<div
			className="border-0 border-b border-solid border-border-panel py-1.5"
			data-testid="thread-panel-cwd"
			title={`This thread's working directory is ${path}, which is outside the current workspace. Cline reads and edits files and runs commands there.`}>
			<div className={ROW_CLASS}>
				<span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-solid border-(--vscode-editorWarning-foreground)/60 px-1.5 text-(--vscode-editorWarning-foreground)">
					<FolderIcon className="shrink-0" size={11} />
					<span className="ph-no-capture min-w-0 truncate text-[11px]">{cwdBasename(path, platform)}</span>
				</span>
				<span className="min-w-0 truncate text-[11px] text-description">outside this workspace</span>
			</div>
			<div className={cn(SUB_CLASS, "ph-no-capture break-all pl-3 pb-0")}>{path}</div>
		</div>
	)
}

// ---- Branch & changes ----

const WhereSection = ({ item, messages }: { item: HistoryItem; messages: readonly ClineMessage[] }) => {
	const { currentBranch, navigateToWalkthrough, navigateToTaskGroup, sessionStatuses } = useExtensionState()
	const worktree = useWorktree(item.id)
	const mapping = worktree.state?.mapping
	const groupId = mapping?.taskGroupId
	const [summary, setSummary] = useState<WorktreeSummary>()
	const status = sessionStatuses?.[item.id]
	const files = useMemo(() => changedFiles(messages), [messages])
	// In a worktree git knows every changed file, including ones changed by commands or inside
	// nested submodules; the thread's edit tools only know their own.
	const changedCount = mapping && summary && !groupId ? Math.max(files.length, summary.changedFiles) : files.length
	useEffect(() => {
		if (!mapping) return
		let cancelled = false
		threadWorktreeAction("summary", item.id)
			.then((result) => {
				if (!cancelled) setSummary(result.summary)
			})
			.catch(() => undefined)
		return () => {
			cancelled = true
		}
		// Refreshed when the thread's run status moves (a turn ends, edits land).
	}, [mapping, item.id, status, files.length])

	return (
		<Section section="where">
			{mapping ? (
				<>
					<div className={ROW_CLASS} title={mapping.branch}>
						<span
							aria-hidden
							className="codicon codicon-git-branch shrink-0 text-[13px] text-(--vscode-charts-green)"
						/>
						<span className="min-w-0 flex-1 truncate font-mono">{mapping.branch}</span>
						{groupId ? (
							<button className={MINI_BUTTON_CLASS} onClick={() => navigateToTaskGroup(groupId)} type="button">
								Task worktree
							</button>
						) : (
							<span className={META_CLASS}>worktree</span>
						)}
					</div>
					{summary && (
						<div className={SUB_CLASS}>
							{groupId ? "Task worktree · " : ""}
							{worktreeStatusText(summary)}
						</div>
					)}
				</>
			) : (
				<div className={ROW_CLASS}>
					<span aria-hidden className="codicon codicon-git-branch shrink-0 text-[13px] text-description" />
					<span className="min-w-0 flex-1 truncate font-mono">{currentBranch || "Your workspace"}</span>
					<span className={META_CLASS}>workspace</span>
				</div>
			)}
			<div
				className={ROW_CLASS}
				title={
					changedCount > files.length
						? `${[...files, "Open the walkthrough for the whole diff"].join("\n")}`
						: files.join("\n") || undefined
				}>
				<span aria-hidden className="codicon codicon-diff shrink-0 text-[13px] text-description" />
				<span className="min-w-0 flex-1 truncate">
					{changedCount ? (
						<>
							Changes{" "}
							<span className="text-description">· {changedCount === 1 ? "1 file" : `${changedCount} files`}</span>
						</>
					) : (
						<span className="text-description">No file changes yet</span>
					)}
				</span>
			</div>
			<div className={ROW_CLASS}>
				<span aria-hidden className="codicon codicon-list-ordered shrink-0 text-[13px] text-description" />
				<span className="min-w-0 flex-1 truncate">Walkthrough</span>
				<button className={MINI_BUTTON_CLASS} onClick={() => navigateToWalkthrough()} type="button">
					Open
				</button>
			</div>
		</Section>
	)
}

// ---- Agents ----

const KIND_LABEL: Record<AgentRow["kind"], string> = {
	side: "Side thread",
	btw: "Side question",
	subagent: "Subagent",
	step: "Step thread",
}

const KindIcon = ({ kind }: { kind: AgentRow["kind"] }) =>
	kind === "subagent" ? (
		<span aria-hidden className="codicon codicon-hubot shrink-0 text-[12px] text-description" />
	) : kind === "step" ? (
		<span aria-hidden className="codicon codicon-run-all shrink-0 text-[12px] text-description" />
	) : kind === "btw" ? (
		<MessageSquareDashedIcon aria-hidden className="size-3 shrink-0 text-description" />
	) : (
		<SplitIcon aria-hidden className="size-3 shrink-0 text-description" />
	)

function agentMeta(row: AgentRow, now: number): string {
	const status =
		row.tucked && row.kind !== "subagent"
			? row.kind === "btw"
				? "side question"
				: "closed"
			: row.status === "waiting"
				? "needs you"
				: row.status === "subagents"
					? "waiting on subagents"
					: row.status === "running"
						? "running"
						: row.status === "error"
							? "error"
							: row.status === "stopped"
								? "stopped"
								: "done"
	return row.ts && !isLiveAgent(row) ? `${status} · ${formatListTime(row.ts, now)}` : status
}

const AgentRowView = ({
	row,
	mainId,
	onOpenPreview,
	decision,
}: {
	row: AgentRow
	mainId: string
	onOpenPreview?: (row: LineageRow) => void
	decision?: ClineMessage
}) => {
	const [stop, setStop] = useState<"idle" | "stopping" | "failed">("idle")
	const live = isLiveAgent(row)
	// A row that left its live state needs no Stop state anymore.
	useEffect(() => {
		if (!live) setStop("idle")
	}, [live])
	const usage = row.kind === "subagent" ? agentUsage(row) : undefined
	const now = Date.now()
	const open = () => {
		if (row.kind === "subagent") {
			if (row.previewOnly) onOpenPreview?.({ id: row.id, title: row.title, status: row.status, previewOnly: true })
			else void openTask(row.id)
			return
		}
		// A step thread is a thread of its own, not a side thread of the automation.
		if (row.kind === "step") {
			void openTask(row.id)
			return
		}
		if (row.tucked) void reopenSideThread(row.id).catch(() => undefined)
		void openSideThread(row.id).catch((error) => console.error("Failed to open side thread:", error))
	}
	const canOpen = row.kind !== "subagent" || !row.previewOnly || !!onOpenPreview
	// A preview-only subagent has no thread of its own to show in a pane.
	const previewOnly = row.kind === "subagent" && !!row.previewOnly
	const paneEntry = usePaneEntry(
		useMemo(() => (previewOnly ? undefined : { kind: "thread" as const, id: row.id }), [previewOnly, row.id]),
	)
	const { onContextMenu, menu } = useRowContextMenu([paneEntry])
	return (
		<>
			<div
				className="group/agent flex min-w-0 items-center hover:bg-list-hover"
				data-kind={row.kind}
				data-testid="agent-row">
				<button
					aria-label={`Open ${KIND_LABEL[row.kind].toLowerCase()} ${row.title}`}
					className={cn(
						ROW_CLASS,
						"min-w-0 flex-1 border-0 bg-transparent text-left text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)",
						canOpen ? "cursor-pointer" : "cursor-default",
						row.tucked && "text-description",
					)}
					disabled={!canOpen}
					onClick={open}
					onContextMenu={onContextMenu}
					title={`${KIND_LABEL[row.kind]}: ${row.title}`}
					type="button">
					<StatusDot status={row.status} />
					<KindIcon kind={row.kind} />
					<span className="min-w-0 flex-1 truncate">{row.title}</span>
					{row.access && (
						<span
							aria-label={row.access === "write" ? "Can edit" : "Read-only"}
							className={cn(
								"codicon shrink-0 text-[12px]",
								row.access === "write" ? "codicon-edit text-warning" : "codicon-eye text-description",
							)}
							role="img"
						/>
					)}
					<span
						className={cn(
							META_CLASS,
							row.status === "waiting" && !row.tucked && "text-warning",
							stop === "failed" && "text-error",
							((live && row.kind !== "step") || (row.kind !== "subagent" && row.kind !== "step" && !row.tucked)) &&
								"group-hover/agent:hidden group-focus-within/agent:hidden",
						)}
						data-testid="agent-meta">
						{stop === "stopping" ? "stopping…" : stop === "failed" ? "couldn't stop" : agentMeta(row, now)}
					</span>
				</button>
				{live && row.kind === "subagent" && (
					<button
						aria-label={`Stop ${row.title}`}
						className={cn(ROW_ICON_BUTTON_CLASS, "mr-1 hidden group-hover/agent:flex group-focus-within/agent:flex")}
						disabled={stop === "stopping"}
						onClick={() => {
							setStop("stopping")
							// Stays "stopping" until the row leaves its live state.
							void stopSubagent(row.parentTaskId ?? mainId, row.id).then((ok) => {
								if (!ok) setStop("failed")
							})
						}}
						title={stop === "failed" ? "Couldn't stop it. Try again" : "Stop this subagent; this thread continues"}
						type="button">
						<span aria-hidden className="codicon codicon-debug-stop text-[13px]" />
					</button>
				)}
				{row.kind !== "subagent" && row.kind !== "step" && !row.tucked && (
					<button
						aria-label={`Close ${row.title}`}
						className={cn(ROW_ICON_BUTTON_CLASS, "mr-1 hidden group-hover/agent:flex group-focus-within/agent:flex")}
						onClick={() => void closeSideThread(row.id).catch((error) => console.error("Failed to close:", error))}
						title={live ? "Stop and close · stays under Main" : "Close · stays under Main"}
						type="button">
						<span aria-hidden className="codicon codicon-close text-[13px]" />
					</button>
				)}
			</div>
			{menu}
			{usage && (
				<div className={cn(SUB_CLASS, "pb-0.5")} data-testid="agent-usage">
					{usage}
				</div>
			)}
			{decision && (
				<div className={SUB_CLASS}>
					<SubagentDecisionControls compact key={decision.decisionId} message={decision} />
				</div>
			)}
		</>
	)
}

/** This thread's side threads, subagents and step threads (one list, split between two sections). */
function useAgentRows(item: HistoryItem): AgentRow[] {
	const { taskHistory, sessionStatuses } = useExtensionState()
	const lineage = useSubagentLineage()
	return useMemo(
		() => buildAgentRows(item.id, taskHistory ?? [], sessionStatuses, lineage?.children ?? []),
		[item.id, taskHistory, sessionStatuses, lineage?.children],
	)
}

/** A section listing agent rows: live and recent up front, the rest behind Show more. */
const AgentListSection = ({
	section,
	item,
	rows,
	empty,
	onOpenSubagentPreview,
	children,
}: {
	section: "side" | "agents"
	item: HistoryItem
	rows: AgentRow[]
	empty: string
	onOpenSubagentPreview?: (row: LineageRow) => void
	/** Actions under the rows. */
	children?: ReactNode
}) => {
	const { pendingSubagentDecisions } = useExtensionState()
	const [showMore, setShowMore] = useState(false)
	const { shown, more } = splitAgentRows(rows)
	const attention = rows.filter((row) => row.status === "waiting" && !row.tucked).length
	const listed = showMore ? [...shown, ...more] : shown
	return (
		<Section
			count={rows.length || undefined}
			right={attention ? <span className="text-[11px] text-warning">{attention} needs you</span> : undefined}
			section={section}>
			{groupStepRows(listed).map((entry) => {
				const view = (row: AgentRow) => (
					<AgentRowView
						decision={pendingSubagentDecisions?.find((pending) => pending.taskId === row.id)?.message}
						key={row.id}
						mainId={item.id}
						onOpenPreview={onOpenSubagentPreview}
						row={row}
					/>
				)
				if (!("stepId" in entry && "rows" in entry)) return view(entry)
				return (
					<div className="min-w-0" data-step-group={entry.stepId} key={`step:${entry.stepId}`}>
						<div className={cn(SUB_CLASS, "pl-3")}>{entry.rows.length} threads side by side</div>
						<div className="ml-3 border-l border-(--vscode-panel-border)">{entry.rows.map(view)}</div>
					</div>
				)
			})}
			{rows.length === 0 && <div className={cn(SUB_CLASS, "pl-3")}>{empty}</div>}
			{more.length > 0 && (
				<button className={ACTION_ROW_CLASS} onClick={() => setShowMore((value) => !value)} type="button">
					<span
						aria-hidden
						className={cn("codicon text-[12px]", showMore ? "codicon-chevron-up" : "codicon-chevron-down")}
					/>
					<span className="min-w-0 flex-1 truncate">{showMore ? "Show less" : `Show ${more.length} more`}</span>
				</button>
			)}
			{children}
		</Section>
	)
}

const SideThreadsSection = ({ item, onNewSideThread }: { item: HistoryItem; onNewSideThread?: () => void }) => {
	const rows = useAgentRows(item).filter(isSideRow)
	const canStart = !!onNewSideThread && !item.isSubagent && !item.automation
	return (
		<AgentListSection
			empty={
				canStart
					? "No side threads yet. Start one to ask or try something without derailing this thread."
					: "An automation thread has no side threads; its step threads are under Agents."
			}
			item={item}
			rows={rows}
			section="side">
			{canStart && (
				<button className={ACTION_ROW_CLASS} onClick={onNewSideThread} type="button">
					<SplitIcon aria-hidden className="size-3 shrink-0" />
					<span className="min-w-0 flex-1 truncate">New side thread</span>
					<kbd className="text-[10px]">/side</kbd>
				</button>
			)}
		</AgentListSection>
	)
}

const AgentsSection = ({
	item,
	onOpenSubagentPreview,
}: {
	item: HistoryItem
	onOpenSubagentPreview?: (row: LineageRow) => void
}) => {
	const rows = useAgentRows(item).filter((row) => !isSideRow(row))
	const live = rows.filter((row) => row.kind === "subagent" && isLiveAgent(row))
	const [stopAll, setStopAll] = useState<{ state: "idle" | "stopping" } | { state: "failed"; count: number }>({
		state: "idle",
	})
	const liveCount = live.length
	// Nothing left to stop: drop a pending or failed Stop all.
	useEffect(() => {
		if (liveCount === 0) setStopAll({ state: "idle" })
	}, [liveCount])
	const stopEvery = () => {
		setStopAll({ state: "stopping" })
		void Promise.all(live.map((row) => stopSubagent(row.parentTaskId ?? item.id, row.id))).then((results) => {
			const failed = results.filter((ok) => !ok).length
			setStopAll(failed ? { state: "failed", count: failed } : { state: "stopping" })
		})
	}
	return (
		<AgentListSection
			empty={
				item.automation
					? "This automation hasn't started a step thread yet."
					: "No subagents yet. Cline starts them when a job splits into parallel parts."
			}
			item={item}
			onOpenSubagentPreview={onOpenSubagentPreview}
			rows={rows}
			section="agents">
			{live.length > 1 && (
				<button
					className={cn(ACTION_ROW_CLASS, stopAll.state === "failed" && "text-error")}
					data-testid="stop-all-subagents"
					disabled={stopAll.state === "stopping"}
					onClick={stopEvery}
					type="button">
					<span aria-hidden className="codicon codicon-debug-stop shrink-0 text-[12px]" />
					<span className="min-w-0 flex-1 truncate">
						{stopAll.state === "stopping"
							? "Stopping subagents…"
							: stopAll.state === "failed"
								? `Couldn't stop ${stopAll.count}. Try again`
								: `Stop all ${live.length} subagents`}
					</span>
				</button>
			)}
		</AgentListSection>
	)
}

// ---- Notes ----

/** A note this thread wrote or read; right-click offers Open in new pane. */
const NoteLinkRow = ({
	taskGroupId,
	slug,
	name,
	kind,
	onOpen,
}: {
	taskGroupId: string
	slug: string
	name: string
	kind: "wrote" | "read"
	onOpen: () => void
}) => {
	const paneEntry = usePaneEntry(useMemo(() => ({ kind: "note" as const, taskGroupId, slug }), [taskGroupId, slug]))
	const { onContextMenu, menu } = useRowContextMenu([paneEntry])
	return (
		<>
			<button
				className={cn(ACTION_ROW_CLASS, "text-foreground")}
				data-testid="thread-panel-note-link"
				onClick={onOpen}
				onContextMenu={onContextMenu}
				type="button">
				<span
					aria-hidden
					className={cn(
						"codicon shrink-0 text-[12px]",
						kind === "wrote" ? "codicon-edit text-(--vscode-charts-purple)" : "codicon-eye text-description",
					)}
				/>
				<span className="min-w-0 flex-1 truncate">{name}</span>
				<span className={META_CLASS}>{kind}</span>
			</button>
			{menu}
		</>
	)
}

const TaskNotes = ({ taskGroupId, threadId }: { taskGroupId: string; threadId: string }) => {
	const { navigateToTaskGroup } = useExtensionState()
	const { details, missing } = useTaskGroup(taskGroupId)
	const row = details?.threads.find((thread) => thread.threadId === threadId)
	const name = (slug: string) => details?.notes.find((note) => note.slug === slug)?.name ?? slug
	const wrote = row?.wrote ?? []
	const read = (row?.read ?? []).filter((slug) => !wrote.includes(slug))
	const openNotebook = () => navigateToTaskGroup(taskGroupId, "notebook")
	return (
		<Section count={details ? `· ${details.group.title}` : undefined} section="notes">
			{missing ? (
				<div className={cn(SUB_CLASS, "pl-3")}>This thread's task is gone, so it has no notebook.</div>
			) : (
				<>
					{wrote.map((slug) => (
						<NoteLinkRow
							key={`w:${slug}`}
							kind="wrote"
							name={name(slug)}
							onOpen={openNotebook}
							slug={slug}
							taskGroupId={taskGroupId}
						/>
					))}
					{read.map((slug) => (
						<NoteLinkRow
							key={`r:${slug}`}
							kind="read"
							name={name(slug)}
							onOpen={openNotebook}
							slug={slug}
							taskGroupId={taskGroupId}
						/>
					))}
					{details && !wrote.length && !read.length && (
						<div className={cn(SUB_CLASS, "pl-3")}>This thread hasn't read or written a note yet.</div>
					)}
					<button className={ACTION_ROW_CLASS} onClick={openNotebook} type="button">
						<span aria-hidden className="codicon codicon-book shrink-0 text-[12px]" />
						<span className="min-w-0 flex-1 truncate">Open the task's notebook</span>
						<span aria-hidden className="codicon codicon-chevron-right text-[12px]" />
					</button>
				</>
			)}
		</Section>
	)
}

const NotesSection = ({ item }: { item: HistoryItem }) => {
	const { taskHistory } = useExtensionState()
	const suggestion = useBranchTaskSuggestion()
	const [open, setOpen] = useState(false)
	const taskGroupId = buildThreadPath(item, taskHistory ?? []).taskGroupId
	if (taskGroupId) return <TaskNotes taskGroupId={taskGroupId} threadId={item.id} />
	return (
		<Section section="notes">
			<div className={cn(SUB_CLASS, "pl-3")}>Notes belong to a task, and this thread isn't in one.</div>
			{!item.isSubagent && (
				<Popover onOpenChange={setOpen} open={open}>
					<PopoverTrigger asChild>
						<button className={ACTION_ROW_CLASS} type="button">
							<span aria-hidden className="codicon codicon-tasklist shrink-0 text-[12px]" />
							<span className="min-w-0 flex-1 truncate">File into a task…</span>
						</button>
					</PopoverTrigger>
					<PopoverContent align="start" className={cn(TASK_MENU_CLASS, "motion-reduce:animate-none")} side="bottom">
						<TaskPickerMenu onClose={() => setOpen(false)} suggestion={suggestion} />
					</PopoverContent>
				</Popover>
			)}
		</Section>
	)
}

// ---- Context & cost ----

export interface ThreadUsage {
	totalCost?: number
	lastApiReqTotalTokens?: number
}

const ContextSection = ({ usage }: { usage: ThreadUsage }) => {
	const { mode, useAutoCondense } = useExtensionState()
	const lineage = useSubagentLineage()
	const { contextWindow } = useComposerContextUsage(mode, usage.totalCost)
	const percent = contextUsagePercent(usage.lastApiReqTotalTokens, contextWindow)
	const subagentCost = (lineage?.children ?? []).reduce((sum, row) => sum + (row.cost ?? 0), 0)
	const autoCompact = useAutoCondense !== false
	const cost = formatChatCost(usage.totalCost)
	return (
		<Section count={percent !== undefined ? `${Math.round(percent)}%` : undefined} section="context">
			<div className="flex min-w-0 items-center gap-2 py-1 pr-2.5 pl-3 text-[11px]">
				{percent !== undefined && contextWindow ? (
					<>
						<div
							aria-label={`Context ${Math.round(percent)}% used`}
							className="relative h-1 min-w-10 flex-1 rounded-full bg-input-border"
							role="img"
							title={autoCompact ? `Auto-compact at ${AUTO_COMPACT_PERCENT}%` : "Auto-compact is off"}>
							<i
								className="absolute inset-y-0 left-0 rounded-full bg-foreground/70"
								style={{ width: `${Math.max(2, percent)}%` }}
							/>
							{autoCompact && (
								<b
									className="absolute -top-0.75 -bottom-0.75 w-0.5 rounded-xs bg-description"
									style={{ left: `${AUTO_COMPACT_PERCENT}%` }}
								/>
							)}
						</div>
						<span className="shrink-0 font-mono text-description">
							{shortTokens(usage.lastApiReqTotalTokens ?? 0)} / {shortTokens(contextWindow)}
						</span>
					</>
				) : (
					<span className="text-description">Context use shows after the first reply.</span>
				)}
			</div>
			<div className={ROW_CLASS}>
				<span className="min-w-0 flex-1 truncate">
					Cost
					{subagentCost > 0 && <span className="text-description"> · subagents {formatChatCost(subagentCost)}</span>}
				</span>
				<span className="shrink-0 font-mono">{cost ?? "$0.00"}</span>
			</div>
		</Section>
	)
}

// ---- Panel ----

interface ThreadPanelProps {
	item: HistoryItem
	messages: readonly ClineMessage[]
	usage: ThreadUsage
	onNewSideThread?: () => void
	onOpenSubagentPreview?: (row: LineageRow) => void
}

/** The sections of "This thread", in order, minus the ones the user turned off. One scroll region: its parent. */
export const ThreadPanelSections = ({ item, messages, usage, onNewSideThread, onOpenSubagentPreview }: ThreadPanelProps) => {
	const { hidden, showAll } = useThreadPanelPrefs()
	const visible = PANEL_SECTIONS.filter((section) => !hidden.includes(section))
	// A warning, not a section: it can't be turned off.
	const cwd = <WorkingDirectoryRow cwd={item.cwdOnTaskInitialization} />
	if (visible.length === 0)
		return (
			<>
				{cwd}
				<div className="flex flex-col items-start gap-1.5 px-3 py-3 text-[12px] text-description">
					<span>Every section is turned off.</span>
					<button className={MINI_BUTTON_CLASS} onClick={showAll} type="button">
						Show all sections
					</button>
				</div>
			</>
		)
	return (
		<div data-testid="thread-panel-sections">
			{cwd}
			{visible.map((section) =>
				section === "where" ? (
					<WhereSection item={item} key={section} messages={messages} />
				) : section === "side" ? (
					<SideThreadsSection item={item} key={section} onNewSideThread={onNewSideThread} />
				) : section === "agents" ? (
					<AgentsSection item={item} key={section} onOpenSubagentPreview={onOpenSubagentPreview} />
				) : section === "notes" ? (
					<NotesSection item={item} key={section} />
				) : (
					<ContextSection key={section} usage={usage} />
				),
			)}
		</div>
	)
}

/** "Sections" menu in the panel header: which sections show (remembered). */
export const PanelSectionsMenu = () => {
	const { hidden, toggleShown } = useThreadPanelPrefs()
	const [open, setOpen] = useState(false)
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<button
					aria-label="Choose sections"
					className={cn(ROW_ICON_BUTTON_CLASS, open && "bg-toolbar-hover text-foreground")}
					data-testid="thread-panel-sections-menu"
					title="Choose what this panel shows"
					type="button">
					<span aria-hidden className="codicon codicon-settings text-[13px]" />
				</button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-48 p-1 motion-reduce:animate-none" side="bottom">
				<div className="flex flex-col" role="menu">
					<div className="px-2 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-description">Show</div>
					{PANEL_SECTIONS.map((section) => (
						<button
							aria-checked={!hidden.includes(section)}
							className={MENU_ITEM_CLASS}
							key={section}
							onClick={() => toggleShown(section)}
							role="menuitemcheckbox"
							type="button">
							<span
								aria-hidden
								className={cn(MENU_ICON_CLASS, hidden.includes(section) ? "codicon-blank" : "codicon-check")}
							/>
							<span className="flex-1">{PANEL_SECTION_LABEL[section]}</span>
						</button>
					))}
					<hr className={MENU_SEPARATOR_CLASS} />
					<div className="px-2 pb-1 text-[10.5px] text-description">Folded sections stay folded, too.</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}

export { MINI_BUTTON_CLASS, ROW_ICON_BUTTON_CLASS }
