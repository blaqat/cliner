import {
	type AutomationFix,
	type AutomationRun,
	type AutomationRunStep,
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
function formatElapsed(ms: number): string {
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

export const FIX_LABELS: Record<AutomationFix, string> = {
	worktrees: "Open Worktrees settings",
	models: "Open Models settings",
	automation: "Edit the automation",
	folder: "Open folder…",
	repository: "Open folder…",
	commit: "Open Source Control",
}
