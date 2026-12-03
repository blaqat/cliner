import { type AutomationRun, hasUnseenFailure, isLiveRun, RUN_ELSEWHERE_REASON } from "@shared/automations"
import { useState } from "react"
import { LinkButton } from "@/components/common/LinkButton"
import { COMPOSER_MENU_SCROLL_CLASS } from "@/components/common/menuStyles"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { cn } from "@/lib/utils"
import { RunDot, RunEndLine, RunPills, RunQuestionLine, useOpenThread } from "./AutomationRunParts"
import { chipRuns, chipSummary, runQuestion, runStatusLine } from "./automationRunView"
import { type AutomationJump, errorText, markRunSeen, pauseRun } from "./automationThreadActions"
import { stopRun } from "./runActions"

/** One run in the popover: title (opens it), pills, status line, inline options, Open, Pause or Resume, Stop. */
function ChipRunEntry({ run, onOpen }: { run: AutomationRun; onOpen: (threadId: string, jump?: AutomationJump) => void }) {
	const [error, setError] = useState("")
	const question = runQuestion(run)
	const live = isLiveRun(run)
	const act = (work: () => Promise<unknown>) => {
		setError("")
		work().catch((err) => setError(errorText(err)))
	}
	return (
		<li
			className={cn(
				"min-w-0 rounded-xs border px-2 py-1.5",
				question ? "border-warning/50" : hasUnseenFailure(run) ? "border-error/40" : "border-menu-foreground/10",
			)}
			data-testid={`automations-chip-run-${run.id}`}>
			<div className="flex min-w-0 items-center gap-1.5">
				<RunDot run={run} />
				<span className="ph-no-capture min-w-0 flex-1 truncate text-[12px] font-medium" title={run.title}>
					{run.title}
				</span>
			</div>
			<RunPills className="mt-1 pl-4.5" run={run} />
			<div className="mt-1 flex min-w-0 flex-col gap-1 pl-4.5">
				{question ? (
					<RunQuestionLine onOpenThread={onOpen} question={question} run={run} />
				) : run.status === "failed" || run.status === "paused" || run.status === "stopped" ? (
					<RunEndLine run={run} />
				) : (
					<div className="truncate text-[11px] text-description">{runStatusLine(run)}</div>
				)}
				<div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px]">
					{run.threadId && <LinkButton onClick={() => onOpen(run.threadId as string)}>Open</LinkButton>}
					{!live && hasUnseenFailure(run) && (
						<LinkButton
							data-testid={`automations-chip-clear-${run.id}`}
							onClick={() => markRunSeen(run.id)}
							title="Take it off this list. Its thread stays, with the error.">
							Clear
						</LinkButton>
					)}
					{live && (
						<LinkButton
							disabled={run.elsewhere}
							onClick={() => act(() => pauseRun(run.id))}
							title={run.elsewhere ? RUN_ELSEWHERE_REASON : undefined}>
							Pause
						</LinkButton>
					)}
					{(live || run.status === "paused") && (
						<LinkButton
							disabled={run.elsewhere}
							onClick={() => act(() => stopRun(run.id))}
							title={run.elsewhere ? RUN_ELSEWHERE_REASON : undefined}>
							Stop
						</LinkButton>
					)}
				</div>
				{run.elsewhere && (
					<div className="text-[11px] text-description" data-testid="automation-chip-elsewhere">
						{RUN_ELSEWHERE_REASON}
					</div>
				)}
				{error && (
					<div className="text-[11px] text-error" role="alert">
						{error}
					</div>
				)}
			</div>
		</li>
	)
}

/**
 * The composer's automations chip: "<title> · 2/4" for one active run ("Needs you" in the warning color while
 * it waits), "3 automations" for several, with a red dot for a failure you haven't opened. Clicking it opens a
 * popover with each active run and unseen failure. It never opens by itself.
 */
export function AutomationsChip({ className }: { className?: string }) {
	const runs = useAutomationRuns()
	const [open, setOpen] = useState(false)
	const openThread = useOpenThread()
	const summary = chipSummary(runs)
	if (!summary) return null
	const listed = chipRuns(runs)
	const failed = listed.filter((run) => !isLiveRun(run) && hasUnseenFailure(run))
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<button
					aria-label={`Automations: ${summary.text}${summary.unseenFailure ? " (a run failed)" : ""}`}
					className={cn(
						"relative flex h-5 min-w-0 max-w-[60%] shrink cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-1 text-[11px] hover:bg-toolbar-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)",
						summary.needsYou ? "text-warning" : "text-description hover:text-foreground",
						open && "bg-toolbar-hover text-foreground",
						className,
					)}
					data-testid="automations-chip"
					title="Running automations"
					type="button">
					<span aria-hidden className="codicon codicon-run-all shrink-0 text-[12px]!" />
					<span className="ph-no-capture min-w-0 truncate">{summary.text}</span>
					{summary.unseenFailure && (
						<span
							aria-hidden
							className="size-1.5 shrink-0 rounded-full bg-error"
							data-testid="automations-chip-failure-dot"
						/>
					)}
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				className={cn(
					"flex w-80 max-w-[calc(100vw-16px)] flex-col p-1.5 motion-reduce:animate-none",
					COMPOSER_MENU_SCROLL_CLASS,
				)}
				collisionPadding={8}
				data-testid="automations-chip-popover"
				side="top">
				<div className="flex items-center gap-2 px-1 pb-1">
					<span className="min-w-0 flex-1 text-[10.5px] font-medium uppercase tracking-wider text-description">
						Automations
					</span>
					{failed.length > 1 && (
						<LinkButton
							className="shrink-0 text-[11px]"
							data-testid="automations-chip-clear-failed"
							onClick={() => {
								for (const run of failed) markRunSeen(run.id)
							}}
							title="Take every failed run off this list. Their threads stay, with the errors.">
							Clear all failed
						</LinkButton>
					)}
				</div>
				<ul className="m-0 flex list-none flex-col gap-1 p-0">
					{listed.map((run) => (
						<ChipRunEntry
							key={run.id}
							onOpen={(threadId, jump) => {
								setOpen(false)
								openThread(threadId, jump)
							}}
							run={run}
						/>
					))}
				</ul>
			</PopoverContent>
		</Popover>
	)
}

/** Inside a thread: a slim line under the composer card, there only when the chip has something to show. */
export function AutomationsChipLine() {
	const runs = useAutomationRuns()
	if (!chipSummary(runs)) return null
	return (
		<div className="-mt-1 flex min-w-0 justify-end px-3 pb-1.5" data-testid="automations-chip-line">
			<AutomationsChip />
		</div>
	)
}
