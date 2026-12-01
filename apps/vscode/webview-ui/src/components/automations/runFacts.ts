import {
	type AutomationFix,
	type AutomationRun,
	type AutomationRunStep,
	type AutomationRunStepStatus,
	formatAutomationCost,
	runActiveMs,
	runThreadIds,
} from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"

/** Thread ids of a run and, for a For each, of its items' runs. */
function threadIdsWithItems(run: AutomationRun, runs: readonly AutomationRun[] | undefined): string[] {
	const items = (runs ?? []).filter((candidate) => candidate.parent?.runId === run.id)
	return [...runThreadIds(run), ...items.flatMap(runThreadIds)]
}

/** Dollars spent by the run's threads so far (from their history rows), its For each items' included. */
export function runCost(
	run: AutomationRun,
	history: readonly HistoryItem[] | undefined,
	runs?: readonly AutomationRun[],
): number {
	const ids = new Set(threadIdsWithItems(run, runs))
	return (history ?? []).filter((item) => ids.has(item.id)).reduce((sum, item) => sum + (item.totalCost ?? 0), 0)
}

/** "4 min", "45 s", "1 h 5 min". */
export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000))
	if (seconds < 60) return `${seconds} s`
	const minutes = Math.round(seconds / 60)
	if (minutes < 60) return `${minutes} min`
	return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/**
 * A step's elapsed time from the host's `startedAt`/`endedAt`: up to `endedAt` once it ended, else up to
 * now while the run is live, else up to when the run paused or ended. "" when there's no start time (never
 * a time counted from 0).
 */
export function stepElapsed(
	step: Pick<AutomationRunStep, "status" | "startedAt" | "endedAt">,
	run: Pick<AutomationRun, "status" | "endedAt" | "pausedAt">,
	now: number,
): string {
	if (step.status === "pending" || step.status === "skipped" || !step.startedAt || step.startedAt <= 0) return ""
	const live = run.status === "running" || run.status === "waiting"
	const end = step.endedAt ?? (live ? now : (run.pausedAt ?? run.endedAt))
	if (!end || end < step.startedAt) return ""
	return formatElapsed(end - step.startedAt)
}

/** The step a run is on (running or waiting), else the first that didn't finish. */
export function currentStep(run: AutomationRun): { step: AutomationRunStep; number: number } | undefined {
	const live = run.steps.findIndex((step) => step.status === "running" || step.status === "waiting")
	const index = live >= 0 ? live : run.steps.findIndex((step) => step.status !== "done")
	return index >= 0 ? { step: run.steps[index], number: index + 1 } : undefined
}

/** The run's status in a few words: "Running", "Failed at step 3". The task page's header says this. */
export function runStatusText(run: AutomationRun): string {
	const at = currentStep(run)
	switch (run.status) {
		case "running":
			return "Running"
		case "waiting":
			return "Waiting for you"
		case "paused":
			return at ? `Paused before step ${at.number}` : "Paused"
		case "done":
			return "Done"
		case "failed":
			return at ? `Failed at step ${at.number}` : "Failed"
		case "stopped":
			return at ? `Stopped at step ${at.number}` : "Stopped"
	}
}

/** "4 min · $0.31": the run's time (not counting the pause before a resume) and spend. */
export function runTimeAndCost(
	run: AutomationRun,
	history: readonly HistoryItem[] | undefined,
	now: number,
	runs?: readonly AutomationRun[],
): string {
	const cost = runCost(run, history, runs)
	const limit = run.costLimit ? ` of ${formatAutomationCost(run.costLimit)}` : ""
	return [formatElapsed(runActiveMs(run, now)), cost > 0 ? `${formatAutomationCost(cost)}${limit}` : ""]
		.filter(Boolean)
		.join(" · ")
}

/** 0–1, for the run bar's progress line. */
export function runFraction(run: AutomationRun): number {
	return run.steps.length ? run.steps.filter((step) => step.status === "done").length / run.steps.length : 0
}

/** What the run needs from the user right now, and where to do it. */
export interface RunNeed {
	/** "Approve an edit to src/a.ts", "Pick a plan". */
	text: string
	stepId: string
	/** The thread to open; absent for an Ask you step (answered on the task page). */
	threadId?: string
}

export function runNeeds(run: AutomationRun): RunNeed[] {
	return run.steps.flatMap((step): RunNeed[] => {
		if (step.kind === "checkpoint" && step.status === "waiting")
			return [{ text: step.question?.trim() ? `Pick: ${step.question.trim()}` : "Pick how to go on", stepId: step.id }]
		// An item waiting is answered in its own task: the step's rows link there.
		if (step.items?.length)
			return step.items
				.filter((item) => item.status === "waiting")
				.map((item) => ({ text: `${item.label} needs you in its task`, stepId: step.id }))
		return step.threads
			.filter((thread) => thread.status === "waiting" && thread.threadId)
			.map((thread) => ({
				text: `${thread.waitingOn ?? "Needs your answer"}${step.threads.length > 1 ? ` (${thread.title})` : ""}`,
				stepId: step.id,
				threadId: thread.threadId,
			}))
	})
}

/** Why a finished run stopped short, and where the fix is: the failed thread's error, else the run's. */
export function runFailure(run: AutomationRun): { message: string; fix?: AutomationFix; stepId?: string } | undefined {
	for (const step of run.steps) {
		if (step.status !== "failed") continue
		const thread = step.threads.find((candidate) => candidate.status === "failed" && candidate.error)
		if (thread) return { message: thread.error as string, fix: thread.fix ?? step.fix, stepId: step.id }
		if (step.error) return { message: step.error, fix: step.fix, stepId: step.id }
	}
	return run.error ? { message: run.error, fix: run.fix } : undefined
}

/** The run that started this thread. */
export function runForThread(runs: readonly AutomationRun[], threadId: string | undefined): AutomationRun | undefined {
	if (!threadId) return undefined
	return runs.find((run) => runThreadIds(run).includes(threadId))
}

export const STEP_STATUS_LABELS: Record<AutomationRunStepStatus, string> = {
	pending: "Not started",
	running: "Running",
	waiting: "Waiting for you",
	done: "Done",
	failed: "Failed",
	stopped: "Stopped",
	skipped: "Skipped",
}

export const FIX_LABELS: Record<AutomationFix, string> = {
	worktrees: "Open Worktrees settings",
	models: "Open Models settings",
	automation: "Edit the automation",
	folder: "Open folder…",
	repository: "Open folder…",
	commit: "Open Source Control",
}
