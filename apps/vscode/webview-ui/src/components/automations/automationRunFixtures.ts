import type { AutomationRun, AutomationRunThread } from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"

/**
 * Fixture runs and history for the automation thread UI (tests and the visual check page): one run in each
 * state the list row, cards and chip show.
 */

export const member = (
	id: string,
	title: string,
	status: AutomationRunThread["status"],
	extra: Partial<AutomationRunThread> = {},
) =>
	({
		id,
		threadId: status === "pending" ? undefined : `t-${id}`,
		title,
		model: "Opus 5.5",
		level: "high",
		mode: "act",
		worktree: false,
		status,
		...extra,
	}) satisfies AutomationRunThread

/** Research done, Plan (two together) done, Build running, Review not started. */
export function runningRun(id = "run-a"): AutomationRun {
	return {
		id,
		automation: "ticket-to-pr",
		title: "Ticket to PR · P-12",
		values: { ticket: "P-12", base: "main" },
		taskGroupId: "g1",
		status: "running",
		startedAt: 1_000,
		threadId: `auto-${id}`,
		context: { text: "Keep the API stable.", files: ["/repo/docs/api.md"] },
		steps: [
			{
				id: "research",
				kind: "thread",
				title: "Research",
				status: "done",
				startedAt: 10_000,
				endedAt: 130_000,
				threads: [member("research", "Research", "done", { reply: "The gateway returns 502s under load." })],
			},
			{
				id: "plan",
				kind: "together",
				title: "Plan",
				status: "done",
				startedAt: 130_000,
				endedAt: 190_000,
				threads: [member("plan-a", "Plan A", "done"), member("plan-b", "Plan B", "done")],
			},
			{
				id: "build",
				kind: "thread",
				title: "Build",
				status: "running",
				startedAt: 190_000,
				threads: [member("build", "Build", "running")],
			},
			{
				id: "review",
				kind: "thread",
				title: "Review",
				status: "pending",
				threads: [member("review", "Review", "pending")],
			},
		],
	}
}

/** Waiting at an Ask you step with two choices. */
export function askingRun(id = "run-b"): AutomationRun {
	const run = runningRun(id)
	run.status = "waiting"
	run.title = "Ticket to PR · P-13"
	run.steps[2] = {
		id: "pick",
		kind: "checkpoint",
		title: "Pick a plan",
		status: "waiting",
		threads: [],
		question: "Which plan should Build follow?",
		choices: ["Plan A", "Plan B"],
	}
	return run
}

/** Build's thread waits on its own ask_followup_question. */
export function threadQuestionRun(id = "run-c"): AutomationRun {
	const run = runningRun(id)
	run.status = "waiting"
	run.steps[2] = {
		...run.steps[2],
		status: "running",
		threads: [
			member("build", "Build", "waiting", {
				question: { text: "Use the v2 client?", options: ["Yes", "No, keep v1"] },
			}),
		],
	}
	return run
}

/** Build's thread waits on a tool approval. */
export function approvalRun(id = "run-d"): AutomationRun {
	const run = runningRun(id)
	run.status = "waiting"
	run.steps[2] = {
		...run.steps[2],
		status: "running",
		threads: [member("build", "Build", "waiting", { waitingOn: "Approve an edit to src/app.ts" })],
	}
	return run
}

export function failedRun(id = "run-e"): AutomationRun {
	const run = runningRun(id)
	run.status = "failed"
	run.endedAt = 9_000
	run.steps[2] = {
		...run.steps[2],
		status: "failed",
		threads: [member("build", "Build", "failed", { error: "The model limit was reached.", fix: "models" })],
	}
	return run
}

/** Stopped at Build when VS Code closed; Resume goes on from there. */
export function stoppedRun(id = "run-s"): AutomationRun {
	const run = runningRun(id)
	run.status = "stopped"
	run.title = "Ticket to PR · P-15"
	run.endedAt = 9_000
	run.error = "VS Code closed while it ran. Resume to go on."
	run.steps[2] = { ...run.steps[2], status: "stopped", endedAt: 9_000, threads: [member("build", "Build", "stopped")] }
	return run
}

export function pausedRun(id = "run-f"): AutomationRun {
	const run = runningRun(id)
	run.status = "paused"
	run.steps[2] = { ...run.steps[2], status: "pending", threads: [member("build", "Build", "pending")] }
	return run
}

export function doneRun(id = "run-g"): AutomationRun {
	const run = runningRun(id)
	run.status = "done"
	run.endedAt = 60_000
	run.output = "## Summary\n\nOpened PR #42 with the retry fix."
	run.steps = run.steps.map((step) => ({
		...step,
		status: "done",
		threads: step.threads.map((thread) => ({
			...thread,
			status: "done",
			threadId: thread.threadId ?? `t-${thread.id}`,
			...(thread.id === "review" ? { outputs: [{ name: "summary", firstLine: "Opened PR #42" }] } : {}),
		})),
	}))
	return run
}

/** A For each parent: 2 of 3 items done, one on Build. */
export function eachRun(id = "run-h"): AutomationRun {
	const run = runningRun(id)
	run.title = "Tickets to PRs"
	run.steps = [
		{
			id: "tickets",
			kind: "each",
			title: "For each ticket",
			status: "running",
			threads: [],
			items: [
				{ item: "P-1 Login", label: "P-1", status: "done", runId: "item-1" },
				{ item: "P-2 Logout", label: "P-2", status: "done", runId: "item-2" },
				{ item: "P-3 Signup", label: "P-3", status: "running", at: "Build", runId: "item-3" },
			],
		},
	]
	return run
}

export function automationItem(run: AutomationRun, extra: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id: run.threadId as string,
		ts: 5_000,
		task: `/${run.automation} ticket=${run.values.ticket}`,
		title: run.title,
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		taskGroupId: run.taskGroupId,
		automation: { runId: run.id, name: run.automation },
		...extra,
	}
}

/** The step threads of a run, under its automation thread. */
export function stepItems(run: AutomationRun): HistoryItem[] {
	return run.steps.flatMap((step) =>
		step.threads
			.filter((thread) => thread.threadId)
			.map((thread) => ({
				id: thread.threadId as string,
				ts: 4_000,
				task: thread.title,
				title: thread.title,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0.12,
				taskGroupId: run.taskGroupId,
				parentTaskId: run.threadId,
				automationStep: { runId: run.id, stepId: step.id, specId: thread.id },
			})),
	)
}
