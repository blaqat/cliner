import {
	type AutomationRun,
	type AutomationRunStatus,
	type AutomationRunStep,
	type AutomationRunStepStatus,
	type AutomationStepKind,
	hasUnseenFailure,
	isActiveRun,
	isLiveRun,
	RUN_ELSEWHERE_REASON,
} from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"
import { runFailure } from "./runFacts"

/**
 * What the automation thread's list row, its cards and the composer's automations chip show about a
 * run: plain functions over the run stream, so every place says the same thing.
 */

/** Codicon for an automation thread (list rows, strip tabs, the thread header). */
export const AUTOMATION_GLYPH = "run-all"

export const STEP_KIND_ICONS: Record<AutomationStepKind, string> = {
	task: "tasklist",
	thread: "comment",
	together: "split-horizontal",
	checkpoint: "question",
	each: "list-ordered",
}

/** A step's status with its threads in mind: a running step with a thread waiting on you is waiting. */
export function liveStepStatus(step: AutomationRunStep): AutomationRunStepStatus {
	if (step.status !== "running") return step.status
	const waiting =
		step.threads.some((thread) => thread.status === "waiting") || (step.items ?? []).some((item) => item.status === "waiting")
	return waiting ? "waiting" : "running"
}

// ---------------------------------------------------------------------------
// Pills: one per step, in run order
// ---------------------------------------------------------------------------

export interface RunPill {
	stepId: string
	title: string
	kind: AutomationStepKind
	status: AutomationRunStepStatus
	/** Threads together: one segment per member. */
	segments?: { title: string; status: AutomationRunStepStatus }[]
	/** For each: "2/5" (items done of all). */
	count?: string
	/** "Plan · Running" for the pill's tooltip. */
	tooltip: string
}

export const STEP_STATUS_WORDS: Record<AutomationRunStepStatus, string> = {
	pending: "Not started",
	running: "Running",
	waiting: "Needs you",
	done: "Done",
	failed: "Failed",
	stopped: "Stopped",
	skipped: "Skipped",
}

export function runPills(run: AutomationRun): RunPill[] {
	return run.steps.map((step) => {
		const status = liveStepStatus(step)
		const pill: RunPill = {
			stepId: step.id,
			title: step.title,
			kind: step.kind,
			status,
			tooltip: `${step.title} · ${STEP_STATUS_WORDS[status]}`,
		}
		if (step.kind === "together" && step.threads.length > 1) {
			pill.segments = step.threads.map((thread) => ({ title: thread.title, status: thread.status }))
			pill.tooltip = `${pill.tooltip}\n${step.threads.map((thread) => `${thread.title}: ${STEP_STATUS_WORDS[thread.status]}`).join("\n")}`
		}
		if (step.kind === "each" && step.items?.length) {
			const done = step.items.filter((item) => item.status === "done").length
			pill.count = `${done}/${step.items.length}`
			pill.tooltip = `${pill.tooltip} · ${done} of ${step.items.length} items done`
		}
		return pill
	})
}

/** Running blue: the charts color, else the link color for themes without one. */
const RUNNING_BLUE = "bg-[var(--vscode-charts-blue,var(--vscode-textLink-foreground))]"

/** Pill fill or outline per status; theme tokens only. */
export const PILL_TONE: Record<AutomationRunStepStatus, string> = {
	done: "bg-success border-transparent",
	running: `${RUNNING_BLUE} border-transparent`,
	waiting: "bg-warning border-transparent",
	failed: "bg-error border-transparent",
	stopped: "bg-description/40 border-transparent",
	skipped: "bg-description/25 border-transparent",
	pending: "bg-transparent border-dashed border-description/60",
}

// ---------------------------------------------------------------------------
// The run's dot and its words
// ---------------------------------------------------------------------------

/** The row's status dot: blue running (it pulses), yellow waiting, green done, red failed, muted otherwise. */
export const RUN_DOT_TONE: Record<AutomationRunStatus, string> = {
	running: `${RUNNING_BLUE} animate-pulse motion-reduce:animate-none`,
	waiting: "bg-warning",
	done: "bg-success",
	failed: "bg-error",
	stopped: "bg-description/50",
	paused: "bg-description/50",
}

export const RUN_STATUS_WORDS: Record<AutomationRunStatus, string> = {
	running: "Running",
	waiting: "Needs you",
	paused: "Paused",
	done: "Done",
	failed: "Failed",
	stopped: "Stopped",
}

/** Steps done of all, for "2/4". */
export function stepsDone(run: AutomationRun): string {
	return `${run.steps.filter((step) => step.status === "done" || step.status === "skipped").length}/${run.steps.length}`
}

/** The last step that finished, for "Paused after Research". */
export function lastFinishedStep(run: AutomationRun): AutomationRunStep | undefined {
	return [...run.steps].reverse().find((step) => step.status === "done")
}

/** The step a run is on: running or waiting, else the first not finished. */
export function stepOn(run: AutomationRun): AutomationRunStep | undefined {
	return (
		run.steps.find((step) => step.status === "running" || step.status === "waiting") ??
		run.steps.find((step) => step.status !== "done" && step.status !== "skipped")
	)
}

/** "Paused after Research", or "Pausing: Research finishes its turn" while a step is still going. */
export function pausedLine(run: AutomationRun): string {
	const going = run.steps.find((step) => step.status === "running" || step.status === "waiting")
	if (going) return `Pausing: ${going.title} finishes its turn first`
	const after = lastFinishedStep(run)
	return after ? `Paused after ${after.title}` : "Paused before the first step"
}

/** One short line under the row (or in the chip's popover) when nothing more specific shows. */
export function runStatusLine(run: AutomationRun): string {
	switch (run.status) {
		case "running": {
			const at = stepOn(run)
			return at ? `Step ${run.steps.indexOf(at) + 1} of ${run.steps.length}: ${at.title}` : "Running"
		}
		case "waiting":
			return "Needs you"
		case "paused":
			return pausedLine(run)
		case "done":
			return "Done"
		case "failed": {
			const failure = runFailure(run)
			const step = run.steps.find((candidate) => candidate.id === failure?.stepId)
			return `Failed${step ? ` at ${step.title}` : ""}${failure ? `: ${readableFailure(failure.message).summary}` : ""}`
		}
		case "stopped": {
			// Say why when the host did (its cost limit, or VS Code closing), not just where.
			const at = stepOn(run)
			const where = at ? `Stopped at ${at.title}` : "Stopped"
			return run.error ? `${where}: ${readableFailure(run.error).summary}` : where
		}
	}
}

/**
 * What tells runs of one automation apart in a list: the argument values the title doesn't already show,
 * else when it started ("2:14 PM" today, "Nov 30, 2:14 PM" before).
 */
export function runDistinguisher(
	run: Pick<AutomationRun, "title" | "values" | "startedAt">,
	now = Date.now(),
	locale?: string,
): string {
	const values = Object.values(run.values ?? {})
		.map((value) => value.trim().split("\n")[0] ?? "")
		.filter((value) => value && !run.title.includes(value))
	if (values.length) return values.join(" · ")
	if (!run.startedAt) return ""
	const started = new Date(run.startedAt)
	const time = started.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
	return started.toDateString() === new Date(now).toDateString()
		? time
		: `${started.toLocaleDateString(locale, { month: "short", day: "numeric" })}, ${time}`
}

/**
 * A failure in plain words, with the raw text kept for Details: a trailing "(HTTP 500 from POST http://…)" or
 * a URL becomes "(HTTP 500)" in the summary. `detail` is the whole message when the summary leaves some out.
 */
export function readableFailure(message: string, max = 160): { summary: string; detail?: string } {
	const text = message.trim()
	const lines = text.split("\n")
	let summary = lines[0] ?? ""
	// "(HTTP 500 from POST http://host/path)" at the end, or anywhere: the status is enough here.
	summary = summary.replace(/\s*\((?:[^()]*?)\bHTTP\s+(\d{3})\b[^()]*\)/i, (_match, code: string) => ` (HTTP ${code})`)
	// Bare URLs read as noise in one line; Details still has them.
	summary = summary
		.replace(/\s*\b(?:from|to|at)?\s*(?:GET|POST|PUT|PATCH|DELETE)?\s*https?:\/\/[^\s)]*[^\s.,;:)]/gi, "")
		.replace(/\s+([.,:;)])/g, "$1")
		.replace(/\s{2,}/g, " ")
		.trim()
	if (!summary) summary = firstLine(text, max)
	if (summary.length > max) summary = `${summary.slice(0, max - 1)}…`
	return summary === text ? { summary } : { summary, detail: text }
}

/**
 * An automation thread's rows with its earlier endings folded: a resumed run that ended again writes a new
 * output row each time. Of the rows for endings before the latest (all of them while the run goes again),
 * only the last stays; its line says how many there were.
 */
export function collapseAutomationEndings<T extends { say?: string }>(rows: T[], runActive: boolean): T[] {
	const outputs = rows.flatMap((row, index) => (row.say === "automation_output" ? [index] : []))
	const earlier = runActive ? outputs : outputs.slice(0, -1)
	if (earlier.length < 2) return rows
	const folded = new Set(earlier.slice(0, -1))
	return rows.filter((_, index) => !folded.has(index))
}

export function firstLine(text: string, max = 140): string {
	const line = text.trim().split("\n")[0] ?? ""
	return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

// ---------------------------------------------------------------------------
// What the run needs from you
// ---------------------------------------------------------------------------

export type RunQuestion =
	/** An Ask you step: answered with answerAutomationQuestion. */
	| { kind: "ask"; stepId: string; text: string; options: string[]; replyTo?: string; decisionId?: string }
	/** A step thread's ask_followup_question: answered with answerStepQuestion. */
	| { kind: "thread"; stepId: string; threadId: string; text: string; options: string[]; decisionId?: string }
	/** A tool approval or missing outputs: only "Go to it" (never answered from outside). */
	| { kind: "approval"; stepId: string; threadId?: string; text: string }
	/** A For each item's run needs you: it's answered in that item's automation thread. */
	| { kind: "item"; stepId: string; runId?: string; text: string }

/** Options an Ask you step offers: its choices, else a plain Continue. */
export function askOptions(step: AutomationRunStep): string[] {
	return step.choices?.length ? step.choices : ["Continue"]
}

/** The first thing the run waits on you for, in step order. */
export function runQuestion(run: AutomationRun): RunQuestion | undefined {
	if (!isLiveRun(run)) return undefined
	for (const step of run.steps) {
		if (step.kind === "checkpoint" && step.status === "waiting")
			return {
				kind: "ask",
				stepId: step.id,
				text: step.question?.trim() || "Pick how to go on",
				options: askOptions(step),
				decisionId: step.decisionId,
			}
		const item = step.items?.find((candidate) => candidate.status === "waiting")
		if (item) return { kind: "item", stepId: step.id, runId: item.runId, text: `${item.label} needs you` }
		for (const thread of step.threads) {
			if (thread.status !== "waiting" || !thread.threadId) continue
			if (thread.question)
				return {
					kind: "thread",
					stepId: step.id,
					threadId: thread.threadId,
					text: thread.question.text,
					options: thread.question.options,
					decisionId: thread.question.decisionId,
				}
			return {
				kind: "approval",
				stepId: step.id,
				threadId: thread.threadId,
				text: thread.missingOutputs?.length
					? `Missing outputs: ${thread.missingOutputs.join(", ")}`
					: (thread.waitingOn ?? "Needs your answer in its thread"),
			}
		}
	}
	return undefined
}

/** Inline option buttons before "More…". */
export const INLINE_OPTIONS = 4

// ---------------------------------------------------------------------------
// The automation thread and its step threads
// ---------------------------------------------------------------------------

/** The run an automation thread belongs to. */
export function runForAutomationThread(
	runs: readonly AutomationRun[],
	item: Pick<HistoryItem, "id" | "automation"> | undefined,
): AutomationRun | undefined {
	if (!item?.automation) return undefined
	return runs.find((run) => run.id === item.automation?.runId) ?? runs.find((run) => run.threadId === item.id)
}

/** A step's threads in history (the step threads under the automation thread). */
export function stepThreadsOf(history: readonly HistoryItem[], runId: string): HistoryItem[] {
	return history.filter((item) => item.automationStep?.runId === runId)
}

/** A thread's subagents (to show under the running step). */
export function subagentsOf(history: readonly HistoryItem[], threadId: string): HistoryItem[] {
	return history.filter((item) => item.isSubagent && item.parentTaskId === threadId)
}

/** A For each item's automation thread, if its run has one. */
export function itemThreadId(runs: readonly AutomationRun[], runId: string | undefined): string | undefined {
	return runId ? runs.find((run) => run.id === runId)?.threadId : undefined
}

// ---------------------------------------------------------------------------
// The composer's automations chip
// ---------------------------------------------------------------------------

/** "3 threads side by side · 1 done": a Threads together step's group line. */
export function togetherLine(step: Pick<AutomationRunStep, "threads">): string {
	const done = step.threads.filter((thread) => thread.status === "done").length
	return `${step.threads.length} threads side by side${done ? ` · ${done} done` : ""}`
}

/** Runs the chip lists: active ones (newest first), then unseen failures. For each items stay in their parent. */
export function chipRuns(runs: readonly AutomationRun[]): AutomationRun[] {
	// Runs from before automation threads have nothing to open, so the chip leaves them out.
	const top = runs.filter((run) => !run.parent && run.threadId)
	const active = top.filter(isActiveRun).reverse()
	const failed = top.filter((run) => !isActiveRun(run) && hasUnseenFailure(run)).reverse()
	return [...active, ...failed]
}

export interface ChipSummary {
	text: string
	/** The warning color: a run needs you. */
	needsYou: boolean
	/** The red dot: a failure the user hasn't seen. */
	unseenFailure: boolean
}

/** What the chip says, or undefined when there's nothing to show. */
export function chipSummary(runs: readonly AutomationRun[]): ChipSummary | undefined {
	const listed = chipRuns(runs)
	if (listed.length === 0) return undefined
	const active = listed.filter(isActiveRun)
	const unseenFailure = listed.some(hasUnseenFailure)
	const needsYou = active.some((run) => run.status === "waiting")
	if (active.length === 1) {
		const run = active[0]
		return { text: run.status === "waiting" ? "Needs you" : `${run.title} · ${stepsDone(run)}`, needsYou, unseenFailure }
	}
	if (active.length > 1) return { text: `${active.length} automations`, needsYou, unseenFailure }
	return {
		text: listed.length === 1 ? `${listed[0].title} failed` : `${listed.length} automations failed`,
		needsYou,
		unseenFailure,
	}
}

// ---------------------------------------------------------------------------
// The automation thread's composer
// ---------------------------------------------------------------------------

export type AutomationComposerState =
	| { kind: "answer"; placeholder: string }
	| { kind: "context"; placeholder: string }
	| { kind: "ended"; reason: string }
	/** The run isn't in the run stream (yet, or its record is gone). */
	| { kind: "unknown"; reason: string }
	/** Another open VS Code window runs it; this one only watches. */
	| { kind: "elsewhere"; reason: string }

export function automationComposerState(run: AutomationRun | undefined, name: string): AutomationComposerState {
	if (!run)
		return {
			kind: "unknown",
			reason: "This automation's run isn't loaded. Its rows stay; start /" + name + " to run it again.",
		}
	if (!isActiveRun(run))
		return {
			kind: "ended",
			reason:
				run.status === "stopped"
					? "This automation stopped. Resume it to go on from where it stopped."
					: run.status === "failed"
						? "This automation failed. Retry it to go on from the failed step."
						: `This automation has ended. Run it again from ⋯ or start /${name} in a thread.`,
		}
	if (run.elsewhere) return { kind: "elsewhere", reason: RUN_ELSEWHERE_REASON }
	// Paused, Send adds context, and does so the same way after a restart; the question waits for Resume.
	if (run.status === "paused")
		return {
			kind: "context",
			placeholder: run.steps.some((step) => step.kind === "checkpoint" && step.status === "waiting")
				? "Paused: add context for the next steps, or resume to answer"
				: "Paused: add context for the next steps",
		}
	const question = runQuestion(run)
	if (question?.kind === "ask") return { kind: "answer", placeholder: "Answer, or pick an option above" }
	return { kind: "context", placeholder: "Add context for the next steps" }
}

// ---------------------------------------------------------------------------
// Row fold state (per run, in localStorage)
// ---------------------------------------------------------------------------

const FOLD_KEY = "automations.rowFolds"

export function readRowFolds(): Record<string, boolean> {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(FOLD_KEY) ?? "{}")
		return value && typeof value === "object" ? (value as Record<string, boolean>) : {}
	} catch {
		return {}
	}
}

export function writeRowFold(runId: string, open: boolean): void {
	try {
		const folds = readRowFolds()
		folds[runId] = open
		// Keep the newest hundred or so.
		const entries = Object.entries(folds).slice(-100)
		localStorage.setItem(FOLD_KEY, JSON.stringify(Object.fromEntries(entries)))
	} catch {
		// Best effort: the fold still works for this session.
	}
}
