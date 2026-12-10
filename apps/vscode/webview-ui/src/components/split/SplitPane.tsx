import type { HistoryItem } from "@shared/HistoryItem"
import {
	type KeyboardEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react"
import { asideTitle } from "@/components/chat/chat-view/utils/threadUtils"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { InlineNotice } from "@/components/common/InlineNotice"
import { openTask } from "@/components/inbox/sessionActions"
import { SideThreadComposer } from "@/components/sideThreads/SideThreadComposer"
import { SideThreadTranscript } from "@/components/sideThreads/SideThreadTranscript"
import { isPhaseRunning, useSideThreadView } from "@/components/sideThreads/useSideThread"
import { NotebookView } from "@/components/taskGroup/NotebookView"
import { TaskGroupView } from "@/components/taskGroup/TaskGroupView"
import { requestOpenNote, useTaskGroup } from "@/components/taskGroup/useTaskGroup"
import { StatusDot } from "@/components/threadPanel/ThreadPanel"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useElementWidth } from "@/hooks/useElementWidth"
import { cn } from "@/lib/utils"
import { InSplitContext } from "./InSplitContext"
import {
	clampSplitWidth,
	closeSplit,
	dismissSplitNotice,
	openSplitHere,
	readSplitWidth,
	registerSplitNavigator,
	SPLIT_MIN_ROOM,
	SPLIT_MIN_WIDTH,
	SPLIT_RESIZE_STEP,
	type SplitItem,
	setSideInSplit,
	setSplitRoom,
	setSplitUnavailable,
	useSplitState,
	writeSplitWidth,
} from "./splitStore"

/** A side thread (forked from another), not a subagent or an automation step. */
function isSideThread(item: HistoryItem): boolean {
	return !item.isSubagent && !item.automationStep && !!item.parentTaskId
}

function threadTitle(item: HistoryItem): string {
	return isSideThread(item) ? asideTitle(item) : item.title?.trim() || item.task || "Thread"
}

/**
 * The main view plus, when there's room, the split pane to its right: one item (a thread, a task
 * page or a note) with a draggable divider whose width is remembered. Below {@link SPLIT_MIN_ROOM}
 * the split stays closed and Open in split opens items full width instead.
 */
export const SplitHost = ({ children }: { children: ReactNode }) => {
	const ref = useRef<HTMLDivElement>(null)
	const width = useElementWidth(ref)
	const { item, notice } = useSplitState()
	const { navigateToTaskGroup, sideInSplit } = useExtensionState()
	const [splitWidth, setSplitWidth] = useState(readSplitWidth)
	const room = width >= SPLIT_MIN_ROOM
	const paneWidth = clampSplitWidth(splitWidth, width)

	useLayoutEffect(() => {
		if (width > 0) setSplitRoom(room)
	}, [room, width])
	useEffect(() => () => setSplitUnavailable(), [])
	useEffect(() => setSideInSplit(!!sideInSplit), [sideInSplit])
	useEffect(() => {
		registerSplitNavigator({
			openThread: (id) => void openTask(id),
			openTaskGroup: (id) => navigateToTaskGroup(id),
			openNote: (taskGroupId, slug) => {
				// Named for its task, so another task's open notebook can't take it.
				requestOpenNote(slug, taskGroupId)
				navigateToTaskGroup(taskGroupId, "notebook")
			},
		})
		return () => registerSplitNavigator(undefined)
	}, [navigateToTaskGroup])
	useCloseWhenGone(item)

	const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button > 0) return
		event.preventDefault()
		const startX = event.clientX
		const startWidth = paneWidth
		const containerWidth = width
		let latest = startWidth
		const onMove = (move: PointerEvent) => {
			// The pane is on the right: dragging left widens it.
			latest = clampSplitWidth(startWidth - (move.clientX - startX), containerWidth)
			setSplitWidth(latest)
		}
		const onUp = () => {
			window.removeEventListener("pointermove", onMove)
			window.removeEventListener("pointerup", onUp)
			writeSplitWidth(latest)
		}
		window.addEventListener("pointermove", onMove)
		window.addEventListener("pointerup", onUp)
	}
	const onResizeKey = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
		event.preventDefault()
		const next = clampSplitWidth(paneWidth + (event.key === "ArrowLeft" ? SPLIT_RESIZE_STEP : -SPLIT_RESIZE_STEP), width)
		setSplitWidth(next)
		writeSplitWidth(next)
	}

	const shown = room && item
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden" data-testid="split-host" ref={ref}>
			<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				{notice && (
					<InlineNotice
						actions={
							<button
								className="cursor-pointer border-0 bg-transparent p-0 text-xs text-link hover:underline"
								onClick={dismissSplitNotice}
								type="button">
								Dismiss
							</button>
						}
						className="mx-2 mt-1 shrink-0"
						data-testid="split-notice"
						tone="info">
						<span className="min-w-0 flex-1">{notice}</span>
					</InlineNotice>
				)}
				{children}
			</div>
			{shown && (
				<aside
					aria-label="Split"
					className="relative flex min-h-0 shrink-0 flex-col border-0 border-l border-solid border-editor-group-border bg-background"
					data-testid="split-pane"
					style={{ width: paneWidth }}>
					{/* biome-ignore lint/a11y/useSemanticElements: a focusable splitter has no semantic element */}
					<div
						aria-label="Resize the split"
						aria-orientation="vertical"
						aria-valuemin={SPLIT_MIN_WIDTH}
						aria-valuenow={paneWidth}
						className="absolute top-0 bottom-0 -left-0.5 z-10 w-1 cursor-col-resize outline-none transition-colors duration-150 hover:bg-(--vscode-sash-hoverBorder) focus-visible:bg-(--vscode-focusBorder) motion-reduce:transition-none"
						data-testid="split-resize"
						onKeyDown={onResizeKey}
						onPointerDown={startResize}
						role="separator"
						tabIndex={0}
					/>
					<SplitPane item={item} />
				</aside>
			)}
		</div>
	)
}

/** The split closes when its item is deleted or stashed, and says why. */
function useCloseWhenGone(item: SplitItem | undefined): void {
	const { taskHistory } = useExtensionState()
	// Only an item once seen in the history counts as gone; a row the list never had isn't "deleted".
	const seen = useRef<string>()
	const threadId = item?.kind === "thread" ? item.id : undefined
	useEffect(() => {
		if (!threadId) {
			seen.current = undefined
			return
		}
		const found = taskHistory?.find((entry) => entry.id === threadId)
		if (found) {
			seen.current = threadId
			if (found.isStashed) closeSplit(`Closed the split: “${threadTitle(found)}” was stashed.`)
			return
		}
		if (seen.current === threadId) closeSplit("Closed the split: its thread was deleted.")
	}, [threadId, taskHistory])
}

const SplitPane = ({ item }: { item: SplitItem }) => {
	const content =
		item.kind === "thread" ? (
			<SplitThread id={item.id} key={`thread:${item.id}`} />
		) : item.kind === "task" ? (
			<SplitTask id={item.id} key={`task:${item.id}`} />
		) : (
			<SplitNote key={`note:${item.taskGroupId}:${item.slug}`} slug={item.slug} taskGroupId={item.taskGroupId} />
		)
	return <InSplitContext.Provider value={true}>{content}</InSplitContext.Provider>
}

/** Title, Open here (into the main view) and Close. No top bar or minimap of its own. */
const SplitHeader = ({ icon, title, extra }: { icon: string; title: string; extra?: ReactNode }) => (
	<div
		className="flex h-8 shrink-0 items-center gap-1 border-0 border-b border-solid border-editor-group-border pr-1 pl-2.5"
		data-testid="split-header">
		<span aria-hidden className={cn("codicon shrink-0 text-[13px]! text-description", `codicon-${icon}`)} />
		<span className="ph-no-capture min-w-0 flex-1 truncate text-[12px] font-semibold" data-testid="split-title" title={title}>
			{title}
		</span>
		{extra}
		<HeaderIconButton
			data-testid="split-open-here"
			icon="arrow-swap"
			label="Open here"
			onClick={openSplitHere}
			tooltip="Open it in the main view (closes the split)"
		/>
		<HeaderIconButton data-testid="split-close" icon="close" label="Close the split" onClick={() => closeSplit()} />
	</div>
)

const LINK_CLASS = "shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"

/**
 * A thread in the split: its latest rows, read-light, with This thread collapsed. A side thread
 * keeps its small composer (it takes messages without focus); any other thread is view-only here,
 * and Open here gives it the full view.
 */
const SplitThread = ({ id }: { id: string }) => {
	const { sessionStatuses } = useExtensionState()
	const { item, view } = useSideThreadView(id)
	const scrollRef = useRef<HTMLDivElement>(null)
	const messages = view?.messages ?? []
	const running = isPhaseRunning(view?.phase)
	const status = sessionStatuses?.[id] ?? (running ? "running" : "done")
	const side = !!item && isSideThread(item)

	const lastKey = `${messages.length}:${messages.at(-1)?.text?.length ?? 0}`
	// biome-ignore lint/correctness/useExhaustiveDependencies: follows the newest row, like the chat
	useEffect(() => {
		const element = scrollRef.current
		if (element) element.scrollTop = element.scrollHeight
	}, [lastKey])

	if (!item)
		return (
			<>
				<SplitHeader icon="comment-discussion" title="Thread" />
				<div className="flex flex-col items-start gap-1.5 p-3 text-[12px] text-description">
					<span>This thread isn't in your history.</span>
					<button className={LINK_CLASS} onClick={() => closeSplit()} type="button">
						Close the split
					</button>
				</div>
			</>
		)

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-testid="split-thread">
			<SplitHeader
				extra={<StatusDot status={status} />}
				icon={item.isSubagent ? "hubot" : side ? "split-horizontal" : "comment-discussion"}
				title={threadTitle(item)}
			/>
			{/* This thread stays collapsed in the split; its full panel is in the main view. */}
			<button
				aria-expanded={false}
				className="flex h-6 shrink-0 cursor-pointer items-center gap-1 border-0 border-b border-solid border-editor-group-border bg-transparent px-2.5 text-left text-[11px] text-description hover:bg-list-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
				data-testid="split-thread-panel"
				onClick={openSplitHere}
				title="Collapsed in the split. Open it here to see its panel."
				type="button">
				<span aria-hidden className="codicon codicon-chevron-right text-[12px]!" />
				<span className="min-w-0 flex-1 truncate">This thread</span>
				<span className="shrink-0">Open here to expand</span>
			</button>
			<div className="min-h-0 flex-1 overflow-y-auto px-3 py-2" ref={scrollRef}>
				{view?.earlier ? (
					<div className="mb-2 flex items-center gap-1.5 text-[11px] text-description" data-testid="split-earlier">
						<span className="min-w-0 flex-1">
							{view.earlier} earlier message{view.earlier === 1 ? "" : "s"} not shown here.
						</span>
						<button className={LINK_CLASS} onClick={openSplitHere} type="button">
							Open here
						</button>
					</div>
				) : null}
				{view ? (
					messages.length ? (
						<SideThreadTranscript messages={messages} onOpenFull={openSplitHere} running={running} />
					) : (
						<span className="text-[12px] text-description">No messages yet.</span>
					)
				) : (
					<span className="flex items-center gap-1.5 text-[12px] text-description">
						<span
							aria-hidden
							className="codicon codicon-loading codicon-modifier-spin text-[12px] motion-reduce:animate-none"
						/>
						Loading…
					</span>
				)}
			</div>
			{side ? (
				<SideThreadComposer onOpenFull={openSplitHere} openFullLabel="Open here" sideId={id} />
			) : (
				<div
					className="flex shrink-0 items-center gap-1.5 border-0 border-t border-solid border-editor-group-border px-3 py-1.5 text-[11px] text-description"
					data-testid="split-view-only">
					<span className="min-w-0 flex-1">View only in the split. Open it here to reply or approve.</span>
					<button className={LINK_CLASS} onClick={openSplitHere} type="button">
						Open here
					</button>
				</div>
			)}
		</div>
	)
}

/** A task page in the split; closes (with a note) if the task is deleted. */
const SplitTask = ({ id }: { id: string }) => {
	const { details, missing } = useTaskGroup(id)
	useEffect(() => {
		if (missing) closeSplit("Closed the split: its task was deleted.")
	}, [missing])
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-testid="split-task">
			<SplitHeader icon="tasklist" title={details?.group.title ?? "Task"} />
			<TaskGroupView taskGroupId={id} />
		</div>
	)
}

/** A note page in the split (its notebook, opened at the note); closes if the note is deleted. */
const SplitNote = ({ taskGroupId, slug }: { taskGroupId: string; slug: string }) => {
	const { details, missing } = useTaskGroup(taskGroupId)
	const note = details?.notes.find((entry) => entry.slug === slug)
	const gone = missing || (!!details && !note)
	useEffect(() => {
		if (gone) closeSplit("Closed the split: its note was deleted.")
	}, [gone])
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-testid="split-note">
			<SplitHeader icon="book" title={note?.name ?? "Note"} />
			<NotebookView initialNote={slug} taskGroupId={taskGroupId} />
		</div>
	)
}
