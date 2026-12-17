import { CheckIcon } from "lucide-react"
import { type KeyboardEvent, type ReactNode, useMemo } from "react"
import { AutomationThreadRow } from "@/components/automations/AutomationThreadRow"
import { runForAutomationThread } from "@/components/automations/automationRunView"
import { rowActionEntries, usePaneEntry, useRowContextMenu } from "@/components/common/RowContextMenu"
import type { InboxRow } from "@/components/inbox/inboxUtils"
import { SessionStatusIcon } from "@/components/inbox/SessionStatusIcon"
import { toggleTaskSettled, toggleTaskStashed } from "@/components/inbox/sessionActions"
import { ROW_META_CLASS, RowActions, RowTagChips, threadRowActions } from "@/components/inbox/TaskGroupRow"
import { ThreadCwdTag } from "@/components/inbox/ThreadCwdTag"
import { threadStatusLabel } from "@/components/inbox/threadStatus"
import { treeRowStyle } from "@/components/inbox/treeGeometry"
import { ACTIVE_ROW, OPEN_IN_PANE_HINT, OPEN_IN_PANE_ROW } from "@/components/panes/paneHighlight"
import { useOtherPaneThreadIds } from "@/components/panes/paneStore"
import type { SearchRow } from "@/components/search/searchUtils"
import type { EffectiveTag } from "@/components/taskGroup/effectiveThreadTags"
import { noteFileAction } from "@/components/taskGroup/useTaskGroup"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { cn } from "@/lib/utils"
import { findSubstringRegions } from "@/utils/highlight"
import { formatListTime, listTimeTitle } from "./listTime"
import { focusSnippet, type RowLine, rowLine, type ThreadHit } from "./threadListModel"

/** Focusable list row: ↑/↓ move between these, Enter/Space opens. */
export const ROW_ATTR = "data-list-row"

// Same horizontal geometry as the home inbox's rows (1px border, padding, icon column), so the task connector lines up.
const ROW_CLASS =
	"group relative cursor-pointer rounded-xs border border-transparent outline-none hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"

const WHO_CLASS: Record<RowLine["kind"], string> = {
	you: "text-link",
	agent: "text-success",
	ask: "text-warning",
	working: "",
	plain: "",
}

const activate = (open: () => void) => (event: KeyboardEvent) => {
	if (event.target !== event.currentTarget) return
	if (event.key === "Enter" || event.key === " ") {
		event.preventDefault()
		open()
	}
}

/** `text` with each case-insensitive hit of `query` in bold. */
export const Hit = ({ text, query }: { text: string; query: string }) => {
	const regions = findSubstringRegions(text, query)
	if (regions.length === 0) return <>{text}</>
	const parts: ReactNode[] = []
	let next = 0
	for (const [start, end] of regions) {
		parts.push(text.slice(next, start))
		parts.push(
			<mark className="bg-transparent font-bold text-foreground" data-testid="one-view-hit" key={start}>
				{text.slice(start, end + 1)}
			</mark>,
		)
		next = end + 1
	}
	parts.push(text.slice(next))
	return <>{parts}</>
}

/** Spinner, ● waiting for you, ✓ done, the error dot, or the subagents hourglass. */
export const RowStatusIcon = ({ row }: { row: InboxRow }) => {
	if (row.status === "done" && !row.settled) {
		return <CheckIcon aria-label="Done" className="size-3 shrink-0 text-success" role="img" />
	}
	const label =
		row.status === "subagents"
			? threadStatusLabel({
					status: row.status,
					liveSubagents: row.liveSubagentCount,
					liveSubthreads: row.liveSubthreadCount,
					attentionSubagents: row.attentionSubagentCount,
				})
			: undefined
	return (
		<SessionStatusIcon
			className={row.status === "waiting" ? "size-2" : undefined}
			label={label}
			settled={row.settled}
			status={row.status}
		/>
	)
}

interface ThreadRowProps {
	row: InboxRow
	now: number
	current: boolean
	onOpen: (threadId: string) => void
	/** What matched while searching. */
	hit?: ThreadHit
	query?: string
	/** Its tags, ahead of the last line. A thread in a task leaves out the task's: its row shows them. */
	tags?: readonly EffectiveTag[]
}

/** Status, title and time over its tags and last line ("You: …", "Agent: …", "Needs you: …"); hover swaps the time for Stash and Settle. */
export const ThreadRow = (props: ThreadRowProps) =>
	props.row.item.automation ? <AutomationListRow {...props} /> : <PlainThreadRow {...props} />

/**
 * An automation thread: its run's pills, question, failure or output under the title (see
 * AutomationThreadRow). Its step threads aren't listed again; they're in its unfolded body, and search hits
 * in them roll up to it.
 */
const AutomationListRow = ({ row, now, current, onOpen, hit, query = "", tags = [] }: ThreadRowProps) => {
	const runs = useAutomationRuns()
	const { taskHistory } = useExtensionState()
	const { item, settled, activityTs } = row
	const run = runForAutomationThread(runs, item)
	const title = item.title?.trim() || run?.title || item.task
	const snippet = hit?.snippet ? focusSnippet(hit.snippet, query) : undefined
	return (
		<AutomationThreadRow
			current={current}
			detail={
				(tags.length > 0 || snippet) && (
					<div className="flex min-w-0 items-center gap-1 overflow-hidden text-[11px] leading-4">
						<RowTagChips tags={tags} />
						{snippet && (
							<span className="ph-no-capture min-w-0 truncate text-description" data-testid="one-view-row-line">
								<Hit query={query} text={snippet} />
							</span>
						)}
					</div>
				)
			}
			history={taskHistory ?? []}
			item={item}
			meta={
				<span
					className="shrink-0 text-[10px] text-description tabular-nums"
					data-testid="one-view-row-time"
					title={listTimeTitle(row, now)}>
					{formatListTime(activityTs, now)}
				</span>
			}
			onOpen={onOpen}
			rowAttrs={{ [ROW_ATTR]: "" }}
			run={run}
			runs={runs}
			settled={settled}
			testId="one-view-row"
			titleNode={query ? <Hit query={query} text={title} /> : undefined}
		/>
	)
}

const PlainThreadRow = ({ row, now, current, onOpen, hit, query = "", tags = [] }: ThreadRowProps) => {
	const { item, settled, activityTs } = row
	const title = item.title?.trim() || item.task
	const line = rowLine(row, now)
	const open = () => onOpen(item.id)
	const snippet = hit?.snippet ? focusSnippet(hit.snippet, query) : undefined
	const actions = threadRowActions(title, {
		stashed: !!item.isStashed,
		settled,
		onStash: () => void toggleTaskStashed(item.id),
		onSettle: () => void toggleTaskSettled(item.id),
	})
	const paneEntry = usePaneEntry(useMemo(() => ({ kind: "thread" as const, id: item.id }), [item.id]))
	const { onContextMenu, menu } = useRowContextMenu([paneEntry, ...rowActionEntries(actions, title)])
	const otherPaneIds = useOtherPaneThreadIds()
	const inOtherPane = !current && otherPaneIds.has(item.id)
	return (
		<div
			{...{ [ROW_ATTR]: "" }}
			aria-current={current ? "true" : undefined}
			className={cn(
				ROW_CLASS,
				"grid gap-x-2 py-1",
				current && ACTIVE_ROW,
				inOtherPane && OPEN_IN_PANE_ROW,
				settled && "opacity-55 hover:opacity-90",
			)}
			data-current={current || undefined}
			data-in-other-pane={inOtherPane || undefined}
			data-status={row.status}
			data-testid="one-view-row"
			data-thread-id={item.id}
			onClick={open}
			onContextMenu={onContextMenu}
			onKeyDown={activate(open)}
			role="button"
			style={treeRowStyle("minmax(0,1fr)")}
			tabIndex={0}
			title={inOtherPane ? `${title} · ${OPEN_IN_PANE_HINT}` : undefined}>
			<div className="flex h-4.5 items-center justify-center">
				<RowStatusIcon row={row} />
			</div>
			<div className="min-w-0">
				<div className="flex h-5 min-w-0 items-center gap-1.5">
					<span className="ph-no-capture min-w-0 flex-1 truncate text-[13px] text-foreground">
						{query ? <Hit query={query} text={title} /> : title}
					</span>
					<ThreadCwdTag cwd={item.cwdOnTaskInitialization} />
					<span
						className={cn("shrink-0 text-[10px] text-description tabular-nums", ROW_META_CLASS)}
						data-testid="one-view-row-time"
						title={listTimeTitle(row, now)}>
						{formatListTime(activityTs, now)}
					</span>
					{/* Hover or focus swaps the time for Stash and Settle; the title's ellipsis moves left for them. */}
					<RowActions actions={actions} className="self-center" />
				</div>
				<div
					className="flex min-w-0 items-center gap-1 overflow-hidden text-[11px] leading-4"
					data-testid="one-view-row-detail">
					<RowTagChips tags={tags} />
					<span className="ph-no-capture min-w-0 truncate text-description" data-testid="one-view-row-line">
						{snippet ? (
							<>
								{hit?.author && (
									<span className={cn("font-medium", WHO_CLASS[hit.author])}>
										{hit.author === "you" ? "You:" : "Agent:"}{" "}
									</span>
								)}
								<Hit query={query} text={snippet} />
							</>
						) : (
							<span
								className={cn(
									line.kind === "ask" && !line.prefix && "text-warning",
									line.kind === "working" &&
										"animate-shimmer bg-linear-90 from-foreground to-description bg-[length:200%_100%] bg-clip-text text-transparent motion-reduce:animate-none motion-reduce:text-description",
								)}>
								{line.prefix && <span className={cn("font-medium", WHO_CLASS[line.kind])}>{line.prefix} </span>}
								{line.text}
							</span>
						)}
					</span>
				</div>
			</div>
			{menu}
		</div>
	)
}

/** A notebook note that matched the search; opens the note page. Hovering adds Open as file. */
export const NoteRow = ({ row, query, onOpen }: { row: SearchRow; query: string; onOpen: (row: SearchRow) => void }) => {
	const open = () => onOpen(row)
	return (
		<div
			{...{ [ROW_ATTR]: "" }}
			className={cn(ROW_CLASS, "grid gap-x-2 py-1")}
			data-testid="one-view-note-row"
			onClick={open}
			onKeyDown={activate(open)}
			role="button"
			style={treeRowStyle()}
			tabIndex={0}>
			<span
				aria-hidden
				className="codicon codicon-book flex h-4.5 items-center text-[12px]! text-(--vscode-charts-purple)"
			/>
			<div className="min-w-0">
				<div className="ph-no-capture truncate text-[13px] text-foreground">
					<Hit query={query} text={row.title} />
				</div>
				{row.snippet && (
					<div className="ph-no-capture truncate text-[11px] leading-4 text-description">
						<Hit query={query} text={focusSnippet(row.snippet, query)} />
					</div>
				)}
			</div>
			{row.taskGroupId ? <RowActions actions={[noteFileAction(row.taskGroupId, row.id)]} /> : <span />}
		</div>
	)
}
