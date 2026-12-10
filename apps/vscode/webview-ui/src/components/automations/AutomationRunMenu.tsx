import { type AutomationRun, isActiveRun, isLiveRun, RUN_ELSEWHERE_REASON } from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"
import { useMemo, useState } from "react"
import { handleMenuKeyDown } from "@/components/chat/composer/menuKeyboard"
import { MenuItem } from "@/components/common/MenuItem"
import { HEADER_MENU_CLASS, MENU_SEPARATOR_CLASS } from "@/components/common/menuStyles"
import { toggleTaskSettled, toggleTaskStashed } from "@/components/inbox/sessionActions"
import { useSplitEntry } from "@/components/split/RowContextMenu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useAutomations } from "@/hooks/useAutomations"
import { cn } from "@/lib/utils"
import { openDeleteConfirm } from "./AutomationDeleteConfirm"
import { stepThreadsOf } from "./automationRunView"
import { errorText, pauseRun } from "./automationThreadActions"
import { openAutomationBuilder } from "./builderNavigation"
import { stopRun, useRunActions } from "./runActions"

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

/** What Delete… says it removes: the automation thread and its step threads (For each items stay in their tasks). */
export function deleteSummary(run: AutomationRun | undefined, history: readonly HistoryItem[]): string {
	const steps = run ? stepThreadsOf(history, run.id).length : 0
	const fanned = run?.steps.some((step) => step.kind === "each" && !!step.items?.length)
	return [
		steps ? `Deletes the automation and its ${plural(steps, "step thread")}` : "Deletes the automation thread",
		isActiveRun(run ?? { status: "done" }) ? "and stops its run" : "",
	]
		.filter(Boolean)
		.join(" ")
		.concat(fanned ? ". Each item’s automation stays in its own task." : ".")
}

interface AutomationRunMenuProps {
	run?: AutomationRun
	/** The automation thread. */
	item: HistoryItem
	history: readonly HistoryItem[]
	/** Starts renaming in place; absent where the title is renamed elsewhere (the header's breadcrumb). */
	onRename?: () => void
	/** Leave out Settle and Stash (the header has its own). */
	threadActions?: boolean
	triggerClassName?: string
	/** A menu action failed: the row or header shows why, in place. */
	onError: (message: string) => void
	/** Controlled open state, so a right-click on the row opens this same menu. */
	open?: boolean
	onOpenChange?: (open: boolean) => void
}

/**
 * The automation's ⋯ menu (shared MenuItem rows): Pause or Resume, Stop, Retry or Run again, Edit automation,
 * Rename, Settle, Stash and Delete…. A disabled row says why.
 */
export function AutomationRunMenu({
	run,
	item,
	history,
	onRename,
	threadActions = true,
	triggerClassName,
	onError,
	open: openProp,
	onOpenChange,
}: AutomationRunMenuProps) {
	const [openState, setOpenState] = useState(false)
	const open = openProp ?? openState
	const setOpen = (next: boolean) => {
		setOpenState(next)
		onOpenChange?.(next)
	}
	const splitEntry = useSplitEntry(useMemo(() => ({ kind: "thread" as const, id: item.id }), [item.id]))
	const { automations } = useAutomations()
	const path = automations.find((candidate) => candidate.name === (run?.automation ?? item.automation?.name))?.path
	const actions = useRunActions(
		run ?? { id: "", automation: "", title: "", values: {}, taskGroupId: "", status: "done", steps: [], startedAt: 0 },
	)
	const live = !!run && isLiveRun(run)
	const active = !!run && isActiveRun(run)
	const close = () => setOpen(false)
	const act = (work: () => unknown) => () => {
		close()
		onError("")
		try {
			Promise.resolve(work()).catch((err) => onError(errorText(err)))
		} catch (err) {
			onError(errorText(err))
		}
	}
	const noRun = "This run's record is gone."
	const retryLabel = run?.status === "done" ? "Run again" : "Retry"
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<button
					aria-label={`Automation actions for ${item.title || item.task}`}
					className={cn(
						"flex size-4.5 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description hover:bg-toolbar-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)",
						open && "bg-toolbar-hover text-foreground",
						triggerClassName,
					)}
					data-testid="automation-run-menu-button"
					onClick={(event) => event.stopPropagation()}
					onKeyDown={(event) => event.stopPropagation()}
					title="Automation actions"
					type="button">
					<span aria-hidden className="codicon codicon-ellipsis text-[12px]!" />
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				className={HEADER_MENU_CLASS}
				data-testid="automation-run-menu"
				onClick={(event) => event.stopPropagation()}
				onKeyDown={handleMenuKeyDown}
				side="bottom">
				<div aria-label="Automation actions" className="flex flex-col" role="menu">
					{splitEntry && (
						<MenuItem
							data-testid={splitEntry.testId}
							hint={splitEntry.hint}
							icon={splitEntry.icon}
							label={splitEntry.label}
							onClick={act(splitEntry.onSelect)}
							title={splitEntry.title}
						/>
					)}
					{run?.status === "paused" ? (
						<MenuItem
							disabled={run.elsewhere}
							icon="debug-continue"
							label="Resume"
							onClick={act(() => actions.retry())}
							reason={RUN_ELSEWHERE_REASON}
						/>
					) : (
						<MenuItem
							disabled={!live || run?.elsewhere}
							icon="debug-pause"
							label="Pause"
							onClick={act(() => run && pauseRun(run.id))}
							reason={run?.elsewhere ? RUN_ELSEWHERE_REASON : run ? "It isn't running." : noRun}
						/>
					)}
					<MenuItem
						disabled={!active || run?.elsewhere}
						icon="debug-stop"
						label="Stop"
						onClick={act(() => run && stopRun(run.id))}
						reason={run?.elsewhere ? RUN_ELSEWHERE_REASON : run ? "It has already ended." : noRun}
					/>
					<MenuItem
						disabled={!run || active || actions.busy}
						icon={run?.status === "done" ? "refresh" : "debug-restart"}
						label={retryLabel}
						onClick={act(() => (run?.status === "done" ? actions.runAgain() : actions.retry()))}
						reason={
							!run ? noRun : actions.busy ? "It's starting." : "It's still going. Stop it or wait for it to end."
						}
					/>
					<MenuItem
						disabled={!path}
						icon="edit"
						label="Edit automation"
						onClick={act(() => openAutomationBuilder({ path }))}
						reason={`/${run?.automation ?? item.automation?.name ?? "it"} isn't in your automations any more.`}
					/>
					{onRename && <MenuItem icon="pencil" label="Rename" onClick={act(onRename)} />}
					{threadActions && (
						<>
							<MenuItem
								icon={item.isSettled ? "discard" : "check"}
								label={item.isSettled ? "Unsettle" : "Settle"}
								onClick={act(() => toggleTaskSettled(item.id))}
							/>
							<MenuItem
								icon={item.isStashed ? "inbox" : "archive"}
								label={item.isStashed ? "Unstash" : "Stash"}
								onClick={act(() => toggleTaskStashed(item.id))}
							/>
						</>
					)}
					<hr className={MENU_SEPARATOR_CLASS} />
					<MenuItem
						data-testid="automation-run-delete"
						destructive
						icon="trash"
						label="Delete…"
						// Confirmed in place, under the row, naming what goes with it (one confirm at a time).
						onClick={act(() => openDeleteConfirm(item.id))}
						title={deleteSummary(run, history)}
					/>
				</div>
			</PopoverContent>
		</Popover>
	)
}
