import type { AutomationRun } from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"
import { type KeyboardEvent, type ReactNode, useState } from "react"
import { renameTask } from "@/components/inbox/sessionActions"
import { ACTIVE_ROW, OPEN_IN_PANE_HINT, OPEN_IN_PANE_ROW } from "@/components/panes/paneHighlight"
import { useOtherPaneThreadIds } from "@/components/panes/paneStore"
import { cn } from "@/lib/utils"
import { AutomationDeleteConfirm, useDeleteConfirmOpen } from "./AutomationDeleteConfirm"
import { AutomationRunMenu } from "./AutomationRunMenu"
import {
	AutomationGlyph,
	OutputChip,
	RunDot,
	RunEndLine,
	RunPills,
	RunQuestionLine,
	RunStepList,
	useOpenThread,
} from "./AutomationRunParts"
import { readRowFolds, runDistinguisher, runQuestion, runStatusLine, writeRowFold } from "./automationRunView"

export interface AutomationThreadRowProps {
	/** The automation thread. */
	item: HistoryItem
	/** Its run, from the run stream; absent until the stream has it (or after its record was removed). */
	run?: AutomationRun
	runs: readonly AutomationRun[]
	history: readonly HistoryItem[]
	current?: boolean
	settled?: boolean
	onOpen: (threadId: string) => void
	/** The title, with search hits marked. */
	titleNode?: ReactNode
	/** Tag chips or a search snippet, shown under the title when there are any. */
	detail?: ReactNode
	/** The time slot on the first line. */
	meta?: ReactNode
	/** Extra props for the focusable row (the list's ↑/↓ attribute). */
	rowAttrs?: Record<string, string>
	className?: string
	testId?: string
}

/**
 * An automation thread in a thread list: status dot, the automation glyph, its title, ⋯ and a fold chevron;
 * then, folded, a pill per step, or what it needs from you with the options inline, or why it failed with
 * Retry, or where it paused with Resume, and once done an Output chip. Unfolded, its steps with their
 * threads nested. The row is one tab stop; its buttons are reachable inside it.
 */
export function AutomationThreadRow({
	item,
	run,
	runs,
	history,
	current,
	settled,
	onOpen,
	titleNode,
	detail,
	meta,
	rowAttrs,
	className,
	testId = "automation-thread-row",
}: AutomationThreadRowProps) {
	const title = item.title?.trim() || run?.title || item.task
	const [open, setOpen] = useState(() => (run ? readRowFolds()[run.id] : undefined) ?? false)
	const [renaming, setRenaming] = useState(false)
	// Right-click opens the row's ⋯ menu (same items) instead of the browser's.
	const [menuOpen, setMenuOpen] = useState(false)
	const [draft, setDraft] = useState(title)
	const [error, setError] = useState("")
	const openThread = useOpenThread(onOpen)
	const question = run ? runQuestion(run) : undefined
	const secondary = run ? runDistinguisher(run) : ""
	const confirmingDelete = useDeleteConfirmOpen(item.id)
	const toggle = () => {
		const next = !open
		setOpen(next)
		if (run) writeRowFold(run.id, next)
	}
	const finishRename = (save: boolean) => {
		setRenaming(false)
		const next = draft.trim().replace(/\s+/g, " ")
		if (save && next && next !== title) void renameTask(item.id, next)
	}
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.target !== event.currentTarget) return
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault()
			onOpen(item.id)
		} else if (event.key === "ArrowRight" && !open) {
			event.preventDefault()
			toggle()
		} else if (event.key === "ArrowLeft" && open) {
			event.preventDefault()
			toggle()
		}
	}
	const showLine = !open && run && run.status === "running" && !question
	const otherPaneIds = useOtherPaneThreadIds()
	const inOtherPane = !current && otherPaneIds.has(item.id)
	return (
		<div
			{...rowAttrs}
			aria-current={current ? "true" : undefined}
			aria-expanded={open}
			className={cn(
				"group relative my-px cursor-pointer rounded-xs border bg-(--vscode-editorWidget-background)/40 px-2 py-1 outline-none hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)",
				question ? "border-warning/50" : run?.status === "failed" ? "border-error/40" : "border-editor-group-border",
				current && ACTIVE_ROW,
				inOtherPane && OPEN_IN_PANE_ROW,
				settled && "opacity-55 hover:opacity-90",
				className,
			)}
			data-current={current || undefined}
			data-in-other-pane={inOtherPane || undefined}
			data-run-status={run?.status}
			data-testid={testId}
			data-thread-id={item.id}
			onClick={() => onOpen(item.id)}
			onContextMenu={(event) => {
				event.preventDefault()
				event.stopPropagation()
				setMenuOpen(true)
			}}
			onKeyDown={onKeyDown}
			role="button"
			tabIndex={0}
			title={inOtherPane ? `${title} · ${OPEN_IN_PANE_HINT}` : undefined}>
			<div className="flex h-5 min-w-0 items-center gap-1.5">
				{run ? <RunDot run={run} /> : <span className="size-3 shrink-0" />}
				<AutomationGlyph />
				{renaming ? (
					<input
						aria-label="Automation title"
						autoFocus
						className="h-5 min-w-0 flex-1 rounded-xs border border-(--vscode-focusBorder) bg-input-background px-1 text-[13px] text-input-foreground outline-none"
						onBlur={() => finishRename(true)}
						onChange={(event) => setDraft(event.target.value)}
						onClick={(event) => event.stopPropagation()}
						onKeyDown={(event) => {
							event.stopPropagation()
							if (event.key === "Enter") finishRename(true)
							if (event.key === "Escape") finishRename(false)
						}}
						value={draft}
					/>
				) : (
					<>
						<span
							className="ph-no-capture min-w-0 truncate text-[13px] text-foreground"
							title={inOtherPane ? `${title} · ${OPEN_IN_PANE_HINT}` : title}>
							{titleNode ?? title}
						</span>
						{/* Runs of the same automation read alike: its argument values, or when it started. */}
						<span
							className="ph-no-capture min-w-0 flex-1 truncate text-[11px] text-description"
							data-testid="automation-row-secondary"
							title={secondary || undefined}>
							{secondary}
						</span>
					</>
				)}
				{meta}
				<AutomationRunMenu
					history={history}
					item={item}
					onError={setError}
					onOpenChange={setMenuOpen}
					onRename={() => {
						setDraft(title)
						setRenaming(true)
					}}
					open={menuOpen}
					run={run}
				/>
				<button
					aria-expanded={open}
					aria-label={open ? `Fold ${title}` : `Show the steps of ${title}`}
					className="flex size-4.5 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description hover:bg-toolbar-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
					data-testid="automation-row-fold"
					onClick={(event) => {
						event.stopPropagation()
						toggle()
					}}
					onKeyDown={(event) => event.stopPropagation()}
					title={open ? "Fold" : "Show steps"}
					type="button">
					<span
						aria-hidden
						className={cn(
							"codicon codicon-chevron-down text-[12px]! transition-transform duration-150 motion-reduce:transition-none",
							open && "rotate-180",
						)}
					/>
				</button>
			</div>
			<div className="flex min-w-0 flex-col gap-1 pl-[18px]">
				{detail}
				{run && !open && <RunPills className="mt-0.5" run={run} />}
				{showLine && (
					<div className="truncate text-[11px] leading-4 text-description" data-testid="automation-row-line">
						{runStatusLine(run)}
					</div>
				)}
				{run && open && <RunStepList history={history} onOpenThread={openThread} run={run} runs={runs} />}
				{run && question && <RunQuestionLine onOpenThread={openThread} question={question} run={run} />}
				{run && <RunEndLine run={run} />}
				{!run && (
					<div className="truncate text-[11px] leading-4 text-description" data-testid="automation-row-no-run">
						{item.automation ? `/${item.automation.name}` : "Automation"} · its run isn’t loaded
					</div>
				)}
				{error && (
					<div className="text-[11px] leading-4 text-error" role="alert">
						{error}
					</div>
				)}
			</div>
			{run?.status === "done" && (
				<div className="mt-1 pl-[18px]">
					<OutputChip onOpenThread={openThread} run={run} />
				</div>
			)}
			{confirmingDelete && <AutomationDeleteConfirm history={history} item={item} run={run} />}
		</div>
	)
}
