import { type AutomationRun, isActiveRun, isLiveRun } from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"
import { useState } from "react"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { useAutomations } from "@/hooks/useAutomations"
import { cn } from "@/lib/utils"
import { RunDot } from "./AutomationRunParts"
import { RUN_STATUS_WORDS, runForAutomationThread, runStatusLine } from "./automationRunView"
import { errorText, pauseRun } from "./automationThreadActions"
import { openAutomationBuilder } from "./builderNavigation"
import { ProblemList, stopRun, useRunActions } from "./runActions"
import { runTimeAndCost } from "./runFacts"

interface AutomationThreadHeaderProps {
	item: HistoryItem
	/** Scrolls the thread to its inputs (first row), then the output card. */
	onShowInputsAndOutputs: () => void
	now?: number
}

const EMPTY_RUN: AutomationRun = {
	id: "",
	automation: "",
	title: "",
	values: {},
	taskGroupId: "",
	status: "done",
	steps: [],
	startedAt: 0,
}

/**
 * The automation thread's line under its header: where the run is, its time and cost, and Pause or
 * Resume, Stop, Retry or Run again, Edit automation, and Inputs & outputs.
 */
export function AutomationThreadHeader({ item, onShowInputsAndOutputs, now = Date.now() }: AutomationThreadHeaderProps) {
	const runs = useAutomationRuns()
	const { taskHistory } = useExtensionState()
	const { automations } = useAutomations()
	const run = runForAutomationThread(runs, item)
	const actions = useRunActions(run ?? EMPTY_RUN)
	const [error, setError] = useState("")
	const path = automations.find((candidate) => candidate.name === (run?.automation ?? item.automation?.name))?.path
	const act = (work: () => unknown) => {
		setError("")
		try {
			Promise.resolve(work()).catch((err) => setError(errorText(err)))
		} catch (err) {
			setError(errorText(err))
		}
	}
	const live = !!run && isLiveRun(run)
	const active = !!run && isActiveRun(run)
	return (
		<div className="px-4 pb-1" data-testid="automation-thread-header">
			<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px]">
				{run && <RunDot run={run} />}
				<span
					className={cn(
						"min-w-0 truncate",
						run?.status === "failed" ? "text-error" : run?.status === "waiting" ? "text-warning" : "text-description",
					)}
					data-testid="automation-thread-status"
					title={run ? runStatusLine(run) : undefined}>
					{run ? (run.status === "running" ? runStatusLine(run) : RUN_STATUS_WORDS[run.status]) : "Run not loaded"}
				</span>
				{run && (
					<span className="shrink-0 text-description tabular-nums">
						· {runTimeAndCost(run, taskHistory, now, runs)}
					</span>
				)}
				<span className="ml-auto flex shrink-0 items-center gap-0.5">
					{run?.status === "paused" ? (
						<HeaderIconButton
							data-testid="automation-header-resume"
							disabled={actions.busy}
							icon="debug-continue"
							label="Resume"
							onClick={() => act(() => actions.retry())}
							tooltip="Resume: go on from the next step"
						/>
					) : (
						<HeaderIconButton
							data-testid="automation-header-pause"
							disabled={!live}
							icon="debug-pause"
							label="Pause"
							onClick={() => run && act(() => pauseRun(run.id))}
							tooltip={
								live ? "Pause: no new step starts; running steps finish their turn" : "Pause (it isn't running)"
							}
						/>
					)}
					<HeaderIconButton
						data-testid="automation-header-stop"
						disabled={!active}
						icon="debug-stop"
						label="Stop"
						onClick={() => run && act(() => stopRun(run.id))}
						tooltip={active ? "Stop: running threads stop now" : "Stop (it has already ended)"}
					/>
					<HeaderIconButton
						data-testid="automation-header-retry"
						disabled={!run || active || actions.busy}
						icon={run?.status === "done" ? "refresh" : "debug-restart"}
						label={run?.status === "done" ? "Run again" : "Retry"}
						onClick={() => act(() => (run?.status === "done" ? actions.runAgain() : actions.retry()))}
						tooltip={
							!run
								? "Its run isn't loaded"
								: active
									? `${run.status === "done" ? "Run again" : "Retry"} (stop it or wait for it to end first)`
									: run.status === "done"
										? "Run again: a fresh run in a new automation thread"
										: "Retry: go on from the step that didn't finish, in this thread"
						}
					/>
					<HeaderIconButton
						data-testid="automation-header-edit"
						disabled={!path}
						icon="edit"
						label="Edit automation"
						onClick={() => openAutomationBuilder({ path })}
						tooltip={path ? "Edit automation" : "Edit automation (it isn't in your automations any more)"}
					/>
					<HeaderIconButton
						data-testid="automation-header-io"
						icon="symbol-parameter"
						label="Inputs & outputs"
						onClick={onShowInputsAndOutputs}
						tooltip="Inputs & outputs: jump to the inputs, then to the output"
					/>
				</span>
			</div>
			{error && (
				<div className="mt-0.5 text-[11px] text-error" role="alert">
					{error}
				</div>
			)}
			{run && !!actions.problems?.length && (
				<div className="mt-0.5 text-[11px]">
					<ProblemList automation={run.automation} onRecheck={actions.onRecheck} problems={actions.problems} />
				</div>
			)}
		</div>
	)
}
