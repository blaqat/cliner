import type { AutomationRun } from "@shared/automations"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { ticketToPr } from "./automation-fixtures"
import {
	AutomationCheckError,
	AutomationFixableError,
	AutomationRunner,
	type AutomationRunnerDeps,
	type AutomationThreadRow,
	classifyTurnEnd,
	type StartThreadInput,
	type StoredAutomationRun,
} from "./automation-runner"

const say = (sayKind: string, text: string): ClineMessage => ({ ts: 1, type: "say", say: sayKind as never, text })
const ask = (askKind: string, text: string): ClineMessage => ({ ts: 1, type: "ask", ask: askKind as never, text })

/** Lets the runner's awaits settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function harness(
	definition = ticketToPr(),
	overrides: Partial<Omit<AutomationRunnerDeps, "startThread">> & {
		/** Runs before the thread starts; throw to fail it. */
		startThread?: (input: StartThreadInput) => Promise<void>
		/** Thread ids are `<prefix>-1`, `<prefix>-2`… (a reloaded window's threads are new ones). */
		threadPrefix?: string
	} = {},
) {
	const started: (StartThreadInput & { threadId: string })[] = []
	const stopped: string[] = []
	const tasks: { ticket?: string; title: string }[] = []
	let latest: readonly AutomationRun[] = []
	let saved: readonly StoredAutomationRun[] = []
	let n = 0
	const runner = new AutomationRunner({
		findOrCreateTask: async (ticket, title) => {
			tasks.push({ ticket, title })
			return `group-${ticket}`
		},
		createTask: async (title, ticket) => {
			tasks.push({ title, ticket })
			return "group-new"
		},
		startThread: async (input) => {
			await overrides.startThread?.(input)
			const threadId = `${overrides.threadPrefix ?? "thread"}-${++n}`
			started.push({ ...input, threadId })
			return threadId
		},
		createRunThread: overrides.createRunThread,
		newThreadId: overrides.newThreadId,
		threadExists: overrides.threadExists,
		writeRunRow: overrides.writeRunRow,
		prepareThreadReply: overrides.prepareThreadReply,
		sendThreadMessage: overrides.sendThreadMessage,
		readThreadQuestion: overrides.readThreadQuestion,
		answerThreadQuestion: overrides.answerThreadQuestion,
		stopThread: async (id) => {
			stopped.push(id)
		},
		precheck: overrides.precheck,
		askForOutputs: overrides.askForOutputs,
		saveOutputNote: overrides.saveOutputNote,
		describeWaiting: overrides.describeWaiting,
		threadCost: overrides.threadCost,
		onChange: (runs) => {
			latest = runs
		},
		save: (runs) => {
			if (!overrides.save) {
				saved = runs
				return Promise.resolve()
			}
			return overrides.save(runs).then(() => {
				saved = runs
			})
		},
		load: overrides.load,
		newId: overrides.newId ?? (() => "run-1"),
		now: overrides.now ?? (() => 1000),
	})
	/** The thread's turn ended with this reply. */
	const finish = async (threadId: string, reply: string) => {
		runner.threadStatusChanged(threadId, "done", () => [say("completion_result", reply)])
		await flush()
	}
	return {
		runner,
		definition,
		started,
		stopped,
		tasks,
		finish,
		runs: () => latest,
		run: () => latest[latest.length - 1],
		saved: () => saved,
	}
}

describe("classifyTurnEnd", () => {
	it("uses the last reply: a completion, an Ask-mode response or plain text", () => {
		expect(classifyTurnEnd([say("text", "early"), say("completion_result", "Done.")])).toEqual({
			kind: "done",
			reply: "Done.",
		})
		expect(classifyTurnEnd([ask("plan_mode_respond", JSON.stringify({ response: "The plan" }))])).toEqual({
			kind: "done",
			reply: "The plan",
		})
		expect(classifyTurnEnd([say("text", "Answer"), say("api_req_started", "{}")])).toEqual({ kind: "done", reply: "Answer" })
	})

	it("treats a question for the user as waiting", () => {
		expect(classifyTurnEnd([say("text", "Hm"), ask("followup", JSON.stringify({ question: "Which?" }))])).toEqual({
			kind: "waiting",
		})
	})
})

it("waits for missing named outputs, accepts both answers, and reuses kept values after reload", async () => {
	const definition = ticketToPr()
	const [, research, , , build] = definition.steps
	if (research.kind !== "thread" || build.kind !== "thread") throw new Error("fixture changed")
	definition.steps = [research, build]
	research.outputs = [
		{ name: "findings", description: "The findings", saveAsNote: true },
		{ name: "risks", description: "The risks" },
		{ name: "details", description: "The details" },
	]
	build.prompt = "Findings: {{steps.research.findings}}. Risks: {{steps.research.risks}}. Details: {{steps.research.details}}."
	const asked: string[][] = []
	const noteWrites: string[] = []
	const h = harness(definition, {
		askForOutputs: async (_, names) => {
			asked.push(names)
		},
		saveOutputNote: async (_, __, output, value) => {
			noteWrites.push(value)
			return output.name
		},
	})
	await h.runner.start(definition, { ticket: "PROJ-1" })
	await flush()
	const id = h.started[0].threadId
	const tool = h.runner.outputsForThread(id)!
	tool.record("findings", "first line\nsecond line")
	await h.finish(id, "Research finished")
	expect(h.run().status).toBe("waiting")
	expect(h.run().steps[0].threads[0].missingOutputs).toEqual(["risks", "details"])
	await h.runner.answerMissingOutputs(h.run().id, id, true)
	expect(asked).toEqual([["risks", "details"]])
	h.runner.threadStatusChanged(id, "running", () => [])
	tool.record("risks", "one risk")
	await h.finish(id, "Added the risks")
	await h.runner.answerMissingOutputs(h.run().id, id, false)
	await flush()
	expect(h.started[1].prompt).toBe("Findings: first line\nsecond line. Risks: one risk. Details: .")
	expect(h.run().steps[0].threads[0].outputs).toContainEqual({
		name: "findings",
		firstLine: "first line",
		noteSlug: "findings",
	})
	expect(noteWrites).toEqual(["first line\nsecond line"])
	await h.finish(h.started[1].threadId, "Build finished")
	const restored = harness(definition, { load: async () => [...h.saved()] })
	await restored.runner.resume(h.run().id, definition, build.id)
	await flush()
	expect(restored.started[0].prompt).toBe(h.started[1].prompt)
	expect(restored.runner.outputValue(h.run().id, research.id, "findings")).toBe("first line\nsecond line")
})

describe("AutomationRunner", () => {
	it("runs Ticket to PR: task, thread, two threads together, a pick, then a worktree build", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-142" })
		await flush()
		expect(h.tasks).toEqual([{ ticket: "PROJ-142", title: "PROJ-142" }])
		expect(h.started).toHaveLength(1)
		expect(h.started[0]).toMatchObject({
			taskGroupId: "group-PROJ-142",
			title: "Research PROJ-142",
			prompt: "Read PROJ-142 and the code it touches.",
			model: "Sonnet 5.5",
			level: "medium",
			mode: "ask",
			worktree: true,
			worktreeScope: "task",
		})

		await h.finish("thread-1", "502s come from the gateway.")
		// Both plans start at once; Plan A gets the group's prompt, Plan B its own.
		expect(h.started.map((thread) => thread.title)).toEqual(["Research PROJ-142", "Plan A", "Plan B"])
		expect(h.started[1].prompt).toBe("Plan a fix for PROJ-142 using:\n\n502s come from the gateway.")
		expect(h.started[2].prompt).toBe("## Different\nPlan it differently: 502s come from the gateway.")
		expect(h.started.slice(1).map((thread) => [thread.taskGroupId, thread.worktreeScope])).toEqual([
			["group-PROJ-142", "task"],
			["group-PROJ-142", "task"],
		])
		expect(h.run().steps[2].threads.map((thread) => thread.status)).toEqual(["running", "running"])

		await h.finish("thread-3", "Plan B: jitter")
		expect(h.run().steps[2].status).toBe("running")
		await h.finish("thread-2", "Plan A: retry 5 times")

		// The checkpoint offers the group's threads and waits.
		expect(h.run().status).toBe("waiting")
		expect(h.run().steps[3]).toMatchObject({ status: "waiting", choices: ["Plan A", "Plan B"] })
		await expect(h.runner.answer("run-1", "pick", "Plan C")).rejects.toThrow("Pick one of")
		await h.runner.answer("run-1", "pick", "Plan A")
		await flush()

		// Build gets the picked thread's reply and the base default.
		expect(h.started[3]).toMatchObject({
			title: "Build PROJ-142",
			prompt: "Build this plan from main:\n\nPlan A: retry 5 times",
			mode: "act",
			worktree: true,
			model: "",
		})
		await h.finish("thread-4", "Built it.")
		expect(h.run().status).toBe("done")
		expect(h.run().steps.map((step) => step.status)).toEqual(["done", "done", "done", "done", "done"])
		expect(h.run().steps[4].threads[0]).toMatchObject({ threadId: "thread-4", reply: "Built it." })
		expect(h.saved().at(-1)?.status).toBe("done")
	})

	it("makes a task named after the automation when it has no task step and none was given", async () => {
		const definition = ticketToPr()
		definition.steps = definition.steps.slice(1, 2)
		const h = harness(definition)
		await h.runner.start(definition, { ticket: "PROJ-7" })
		expect(h.tasks).toEqual([{ title: "Ticket to PR · PROJ-7", ticket: "PROJ-7" }])
		expect(h.run().taskGroupId).toBe("group-new")

		const inTask = harness(definition)
		await inTask.runner.start(definition, { ticket: "PROJ-7" }, { taskGroupId: "mine" })
		await flush()
		expect(inTask.tasks).toEqual([])
		expect(inTask.started[0].taskGroupId).toBe("mine")
	})

	it("refuses to start without required arguments", async () => {
		const h = harness()
		await expect(h.runner.start(h.definition, {})).rejects.toThrow("Needs ticket")
	})

	it("waits while a thread asks the user something, then goes on", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-1" })
		await flush()
		h.runner.threadStatusChanged("thread-1", "done", () => [ask("followup", JSON.stringify({ question: "Which repo?" }))])
		expect(h.run().steps[1].threads[0].status).toBe("waiting")
		expect(h.started).toHaveLength(1)
		await h.finish("thread-1", "Found it")
		expect(h.started).toHaveLength(3)
	})

	it("a turn the user cancelled in the thread waits for them instead of finishing the step", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-1" })
		await flush()
		h.runner.threadStatusChanged(
			"thread-1",
			"done",
			() => [say("text", "half an answer")],
			() => true,
		)
		await flush()
		expect(h.run().steps[1].threads[0].status).toBe("waiting")
		expect(h.started).toHaveLength(1)
		await h.finish("thread-1", "The whole answer")
		expect(h.started[1].prompt).toContain("The whole answer")
	})

	it("waits on a thread that hit an error, so retrying it in the thread goes on", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-1" })
		await flush()
		h.runner.threadStatusChanged("thread-1", "error", () => [])
		await flush()
		expect(h.run().status).toBe("waiting")
		expect(h.run().steps[1].threads[0]).toMatchObject({ status: "waiting", waitingOn: expect.stringContaining("Retry") })
		await h.finish("thread-1", "Findings after a retry")
		expect(h.run().status).toBe("running")
		expect(h.started).toHaveLength(3)
	})

	it("says what a waiting thread needs, from its pending approval", async () => {
		const h = harness(undefined, { describeWaiting: () => "Approve a command: npm test" })
		await h.runner.start(h.definition, { ticket: "PROJ-1" })
		await flush()
		h.runner.threadStatusChanged("thread-1", "waiting", () => [])
		expect(h.run().status).toBe("waiting")
		expect(h.run().steps[1].threads[0].waitingOn).toBe("Approve a command: npm test")
		h.runner.threadStatusChanged("thread-1", "running", () => [])
		expect(h.run().status).toBe("running")
		expect(h.run().steps[1].threads[0].waitingOn).toBeUndefined()
	})

	it("fails the step a thread can't start in, saying why and where to fix it, and skips the rest", async () => {
		const h = harness(undefined, {
			startThread: async () => {
				throw new AutomationFixableError("Couldn't make its worktree: worktrees are turned off.", "worktrees")
			},
		})
		await h.runner.start(h.definition, { ticket: "PROJ-1" })
		await flush()
		expect(h.run().status).toBe("failed")
		expect(h.run().error).toBeUndefined()
		expect(h.run().steps[1]).toMatchObject({ status: "failed", fix: "worktrees" })
		expect(h.run().steps[1].threads[0]).toMatchObject({
			status: "failed",
			error: "Couldn't make its worktree: worktrees are turned off.",
			fix: "worktrees",
		})
		expect(h.run().steps.map((step) => step.status)).toEqual(["done", "failed", "skipped", "skipped", "skipped"])
	})

	it("checks the workspace before anything runs", async () => {
		const h = harness(undefined, {
			precheck: async () => [{ message: "“Build” runs in a new worktree, but worktrees are off.", fix: "worktrees" }],
		})
		await expect(h.runner.start(h.definition, { ticket: "PROJ-1" })).rejects.toBeInstanceOf(AutomationCheckError)
		expect(h.tasks).toEqual([])
		expect(h.started).toEqual([])
		expect(h.run()).toBeUndefined()
	})

	it("retries the failed step after the cause is fixed, keeping finished steps and their replies", async () => {
		let failBuild = true
		const definition = ticketToPr()
		const h = harness(definition, {
			startThread: async (input) => {
				if (input.mode === "act" && input.worktree && failBuild)
					throw new AutomationFixableError("Couldn't make its worktree.", "worktrees")
			},
		})
		await h.runner.start(definition, { ticket: "PROJ-9" })
		await flush()
		await h.finish("thread-1", "Research notes")
		await h.finish("thread-2", "Plan A text")
		await h.finish("thread-3", "Plan B text")
		await h.runner.answer("run-1", "pick", "Plan B")
		await flush()
		expect(h.run().status).toBe("failed")
		expect(h.run().steps[4].status).toBe("failed")

		failBuild = false
		await h.runner.resume("run-1", definition)
		await flush()
		// Only Build ran again, with the picked plan's full reply.
		expect(h.started.at(-1)).toMatchObject({ title: "Build PROJ-9", prompt: "Build this plan from main:\n\nPlan B text" })
		expect(
			h
				.run()
				.steps.slice(0, 4)
				.map((step) => step.status),
		).toEqual(["done", "done", "done", "done"])
		expect(h.run().steps[1].threads[0].threadId).toBe("thread-1")
		expect(h.run()).toMatchObject({ id: "run-1", status: "running", resumedAt: 1000 })
		const buildThread = h.run().steps[4].threads[0].threadId as string
		await h.finish(buildThread, "Built.")
		expect(h.run().status).toBe("done")
	})

	it("resumes from an earlier step, running it and everything after it again", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-2" })
		await flush()
		await h.finish("thread-1", "Notes v1")
		await h.runner.stop("run-1")
		await flush()
		await expect(h.runner.resume("run-1", h.definition, "build")).rejects.toThrow("can't run yet")
		await h.runner.resume("run-1", h.definition, "research")
		await flush()
		expect(h.started.at(-1)?.title).toBe("Research PROJ-2")
		expect(h.run().steps[2].status).toBe("pending")
	})

	it("retrying a together step keeps the threads that replied", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-3" })
		await flush()
		await h.finish("thread-1", "Notes")
		await h.finish("thread-2", "Plan A text")
		await h.runner.stop("run-1")
		await flush()
		const before = h.started.length
		await h.runner.resume("run-1", h.definition)
		await flush()
		expect(h.started.slice(before).map((thread) => thread.title)).toEqual(["Plan B"])
		expect(h.run().steps[2].threads[0]).toMatchObject({ status: "done", threadId: "thread-2" })
	})

	it("reserves a resume while precheck awaits and releases it when precheck fails", async () => {
		let check: (() => Promise<never[]>) | undefined
		const h = harness(undefined, { precheck: () => check?.() ?? Promise.resolve([]) })
		await h.runner.start(h.definition, { ticket: "PROJ-3" })
		await flush()
		await h.runner.stop("run-1")
		await flush()
		let rejectCheck!: (error: Error) => void
		check = () =>
			new Promise((_, reject) => {
				rejectCheck = reject
			})
		const first = h.runner.resume("run-1", h.definition)
		await flush()
		const duplicate = h.runner.resume("run-1", h.definition)
		await expect(duplicate).rejects.toThrow("already running")
		rejectCheck(new Error("precheck failed"))
		await expect(first).rejects.toThrow("precheck failed")
		check = undefined
		await h.runner.resume("run-1", h.definition)
		await flush()
		expect(h.started).toHaveLength(2)
		await h.runner.stop("run-1")
	})

	it.each(["go back", "run again"])("reruns every thread of a completed final together step on %s", async (action) => {
		const definition = ticketToPr()
		definition.steps = definition.steps.slice(2, 3)
		const h = harness(definition)
		await h.runner.start(definition, { ticket: "PROJ-3" })
		await flush()
		await h.finish("thread-1", "A")
		await h.finish("thread-2", "B")
		expect(h.run().status).toBe("done")
		if (action === "go back") await h.runner.resume("run-1", definition, definition.steps[0].id)
		else {
			;(h.runner as unknown as { deps: { newId: () => string } }).deps.newId = () => "run-2"
			await h.runner.runAgain("run-1", definition)
		}
		await flush()
		expect(h.started.slice(2).map((thread) => thread.title)).toEqual(["Plan A", "Plan B"])
		await h.runner.stop(h.run().id)
	})

	it("explicitly going back to a stopped together step reruns its finished threads too", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-3" })
		await flush()
		await h.finish("thread-1", "Notes")
		await h.finish("thread-2", "A")
		await h.runner.stop("run-1")
		await flush()
		await h.runner.resume("run-1", h.definition, h.definition.steps[2].id)
		await flush()
		expect(h.started.slice(3).map((thread) => thread.title)).toEqual(["Plan A", "Plan B"])
		await h.runner.stop("run-1")
	})

	it("resumes after VS Code restarts, from the replies kept on disk", async () => {
		const first = harness()
		await first.runner.start(first.definition, { ticket: "PROJ-4" })
		await flush()
		await first.finish("thread-1", "Kept research")
		const stored = first.saved()
		expect(stored.at(-1)?.outputs?.research).toBe("Kept research")

		const started: StartThreadInput[] = []
		const runner = new AutomationRunner({
			findOrCreateTask: async () => "g",
			createTask: async () => "g",
			startThread: async (input) => {
				started.push(input)
				return `t-${started.length}`
			},
			stopThread: async () => {},
			onChange: () => {},
			load: async () => structuredClone([...stored]),
			now: () => 2000,
		})
		await runner.load()
		expect(runner.list()[0]).toMatchObject({ status: "stopped" })
		await runner.resume("run-1", first.definition)
		await flush()
		expect(started[0].prompt).toBe("Plan a fix for PROJ-4 using:\n\nKept research")
	})

	it("retries a previously finished step when editing adds a required output", async () => {
		const definition = ticketToPr()
		const [, research, , , build] = definition.steps
		if (research.kind !== "thread" || build.kind !== "thread") throw new Error("fixture changed")
		definition.steps = [research, build]
		const h = harness(definition)
		await h.runner.start(definition, { ticket: "PROJ-1" })
		await flush()
		await h.finish(h.started[0].threadId, "Old research")
		await h.runner.stop(h.run().id)

		research.outputs = [{ name: "findings", description: "Findings" }]
		build.prompt = "Findings: {{steps.research.findings}}"
		await expect(h.runner.resume(h.run().id, definition, build.id)).rejects.toThrow("Resume from an earlier step")
		await h.runner.resume(h.run().id, definition)
		await flush()
		const restarted = h.started[2]
		expect(restarted.title).toBe(h.started[0].title)
		await h.finish(restarted.threadId, "Still missing findings")
		expect(h.run().steps[0].threads[0].missingOutputs).toEqual(["findings"])
		expect(h.started).toHaveLength(3)
		await h.runner.answerMissingOutputs(h.run().id, restarted.threadId, false)
		await flush()
		expect(h.started[3].prompt).toBe("Findings: ")
		await h.runner.stop(h.run().id)
	})

	it("clears an interrupted missing-output wait and resumes with a fresh thread", async () => {
		const definition = ticketToPr()
		const [, research] = definition.steps
		if (research.kind !== "thread") throw new Error("fixture changed")
		definition.steps = [research]
		research.outputs = [{ name: "findings", description: "Findings" }]
		const first = harness(definition)
		await first.runner.start(definition, { ticket: "PROJ-1" })
		await flush()
		await first.finish(first.started[0].threadId, "Missing findings")
		expect(first.run().steps[0].threads[0].missingOutputs).toEqual(["findings"])

		const restored = harness(definition, { load: async () => structuredClone([...first.saved()]) })
		await restored.runner.load()
		const stopped = restored.runner.list()[0]
		expect(stopped.status).toBe("stopped")
		const [thread] = stopped.steps[0].threads
		expect(thread.status).toBe("stopped")
		expect(thread.waitingOn).toBeUndefined()
		expect(thread.missingOutputs).toBeUndefined()
		await restored.runner.resume(stopped.id, definition)
		await flush()
		expect(restored.started).toHaveLength(1)
		await restored.runner.stop(stopped.id)
		await first.runner.stop(stopped.id)
	})

	it("runs again fresh with the same values in the same task", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-5" }, { taskGroupId: "mine" })
		await flush()
		await h.runner.stop("run-1")
		let next = 2
		;(h.runner as unknown as { deps: { newId: () => string } }).deps.newId = () => `run-${next++}`
		const again = await h.runner.runAgain("run-1", h.definition)
		expect(again).toMatchObject({ id: "run-2", values: { ticket: "PROJ-5", base: "main" }, status: "running" })
	})

	it.each([
		{ limit: 1, spent: 1.2, displayLimit: "$1.00", displaySpent: "$1.20" },
		{ limit: 0.001, spent: 0.00123456, displayLimit: "$0.001", displaySpent: "$0.001235" },
	])("stops at a $displayLimit cost limit and allows it again on resume", async ({
		limit,
		spent,
		displayLimit,
		displaySpent,
	}) => {
		const definition = { ...ticketToPr(), costLimit: limit }
		const costs: Record<string, number> = {}
		const h = harness(definition, { threadCost: (id) => costs[id] })
		await h.runner.start(definition, { ticket: "PROJ-6" })
		await flush()
		costs["thread-1"] = limit / 2
		h.runner.threadStatusChanged("thread-1", "running", () => [])
		expect(h.run().status).toBe("running")
		costs["thread-1"] = spent
		h.runner.threadStatusChanged("thread-1", "running", () => [])
		await flush()
		expect(h.run().status).toBe("stopped")
		expect(h.run().error).toBe(
			`Stopped at its ${displayLimit} cost limit (${displaySpent} spent). Resume to allow another ${displayLimit}.`,
		)
		expect(h.stopped).toEqual(["thread-1"])
		await h.runner.resume("run-1", definition)
		await flush()
		expect(h.run().status).toBe("running")
	})

	it("restores the exact sub-cent limit in a saved stop message", async () => {
		const h = harness(undefined, {
			load: async () => [
				{
					id: "legacy",
					title: "Cost test",
					automation: "cost-test",
					taskGroupId: "task",
					values: {},
					steps: [],
					status: "stopped",
					startedAt: 1,
					endedAt: 2,
					costLimit: 0.001,
					error: "Stopped at its $0.00 cost limit ($0.00 spent). Resume to allow another $0.00.",
				},
			],
		})
		await h.runner.load()
		expect(h.runner.list()[0].error).toBe(
			"Stopped at its $0.001 cost limit (less than $0.01 spent). Resume to allow another $0.001.",
		)
	})

	it("stops running threads and keeps what finished", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-1" })
		await flush()
		await h.finish("thread-1", "Findings")
		await h.runner.stop("run-1")
		await flush()
		expect(h.stopped.sort()).toEqual(["thread-2", "thread-3"])
		expect(h.run().status).toBe("stopped")
		expect(h.run().error).toBeUndefined()
		expect(h.run().steps.map((step) => step.status)).toEqual(["done", "done", "stopped", "skipped", "skipped"])
		expect(h.started).toHaveLength(3)
	})

	it("stops at a checkpoint without starting anything else", async () => {
		const h = harness()
		await h.runner.start(h.definition, { ticket: "PROJ-1" })
		await flush()
		await h.finish("thread-1", "Findings")
		await h.finish("thread-2", "A")
		await h.finish("thread-3", "B")
		await h.runner.stop("run-1")
		await flush()
		expect(h.run().status).toBe("stopped")
		expect(h.run().steps[3].status).toBe("stopped")
		expect(h.started).toHaveLength(3)
	})

	it("shows a run that was going when VS Code closed as stopped", async () => {
		const running: AutomationRun = {
			id: "old",
			automation: "x",
			title: "X",
			values: {},
			taskGroupId: "g",
			status: "running",
			startedAt: 1,
			steps: [
				{ id: "a", kind: "thread", title: "A", status: "running", threads: [] },
				{ id: "b", kind: "thread", title: "B", status: "pending", threads: [] },
			],
		}
		const runner = new AutomationRunner({
			findOrCreateTask: async () => "",
			createTask: async () => "",
			startThread: async () => "",
			stopThread: async () => {},
			onChange: () => {},
			load: async () => [running],
			now: () => 5,
		})
		await runner.load()
		expect(runner.list()[0]).toMatchObject({ status: "stopped", endedAt: 5 })
		expect(runner.list()[0].steps.map((step) => step.status)).toEqual(["stopped", "skipped"])
	})
})

function threadedHarness(definition: ReturnType<typeof ticketToPr>, overrides: Parameters<typeof harness>[1] = {}) {
	const roots: { run: AutomationRun; id: string }[] = []
	const rows: { threadId: string; row: AutomationThreadRow }[] = []
	let next = 0
	let now = 1000
	const h = harness(definition, {
		createRunThread: async (run) => {
			const id = `root-${run.id}`
			roots.push({ run: structuredClone(run), id })
			return id
		},
		writeRunRow: async (threadId, _runId, row) => {
			rows.push({ threadId, row })
		},
		newId: () => `run-${++next}`,
		now: () => ++now,
		...overrides,
	})
	return { ...h, roots, rows }
}

describe("automation threads", () => {
	it("creates a root and step rows, saves free text with attachments, and exposes the full final output", async () => {
		const definition = ticketToPr()
		const [task, , , checkpoint, build] = definition.steps
		if (checkpoint.kind !== "checkpoint" || build.kind !== "thread") throw new Error("fixture changed")
		checkpoint.choicesFrom = ""
		checkpoint.choices = []
		build.prompt = "Build from the feedback."
		definition.steps = [task, checkpoint, build]
		definition.output = "Result: {{steps.build}}"
		const h = threadedHarness(definition)
		const run = await h.runner.start(
			definition,
			{ ticket: "PROJ-123" },
			{
				taskGroupId: "composer-task",
				context: { text: "Original context", images: ["start-image"] },
			},
		)
		await flush()
		expect(h.roots).toHaveLength(1)
		expect(h.roots[0].run.taskGroupId).toBe("composer-task")
		expect(h.tasks).toEqual([])
		expect(run.threadId).toBe("root-run-1")
		expect(h.rows.map(({ row }) => row.kind)).toEqual(["step", "step", "followup"])
		expect(h.rows[2].row).toMatchObject({ kind: "followup", options: ["Continue"] })

		// Typing the same text as a button still counts as free text.
		await h.runner.submitToRun(run.id, { text: "Continue", images: ["answer-image"], files: ["/answer.txt"] })
		await flush()
		expect(h.run().steps[1].answers).toEqual([{ text: "Continue", choice: false, ts: expect.any(Number) }])
		expect(h.started[0]).toMatchObject({
			taskGroupId: "composer-task",
			parentTaskId: run.threadId,
			automationStep: { runId: run.id, stepId: build.id, specId: build.id },
			images: ["start-image", "answer-image"],
			files: ["/answer.txt"],
		})
		expect(h.started[0].prompt).toContain("## From you")
		expect(h.started[0].prompt).toContain("Continue")
		expect(h.started[0].prompt).toContain("Original context")
		const reply = "long reply ".repeat(90).trim()
		await h.finish(h.started[0].threadId, reply)
		expect(h.run().status).toBe("done")
		expect(h.run().output).toMatch(/…$/)
		expect(h.runner.outputValue(run.id, "@output", "")).toBe(`Result: ${reply}`)
		expect(h.rows.map(({ row }) => row.kind)).toEqual(["step", "step", "followup", "answer", "step", "output"])
	})

	it("sends replyTo rounds to the existing prompt thread and reuses its new reply", async () => {
		const definition = ticketToPr()
		const [, research, , checkpoint, build] = definition.steps
		if (checkpoint.kind !== "checkpoint" || research.kind !== "thread" || build.kind !== "thread")
			throw new Error("fixture changed")
		checkpoint.choicesFrom = ""
		checkpoint.choices = ["Use this"]
		checkpoint.replyTo = research.id
		build.prompt = "Use {{steps.research}} and {{steps.pick}}."
		definition.steps = [research, checkpoint, build]
		const replies: { id: string; text: string }[] = []
		const h = threadedHarness(definition, {
			sendThreadMessage: async (id, { text }) => {
				replies.push({ id, text })
			},
		})
		const run = await h.runner.start(definition, { ticket: "PROJ-123" })
		await flush()
		await h.finish("thread-1", "First research")
		await h.runner.submitToRun(run.id, { text: "Please include latency." })
		await flush()
		expect(replies).toEqual([{ id: "thread-1", text: "Please include latency." }])
		expect(h.run().steps[0].status).toBe("running")
		await h.runner.submitToRun(run.id, { text: "Remember the deadline." })
		await h.finish("thread-1", "Research with latency")
		expect(h.run().status).toBe("waiting")
		const asks = h.rows.flatMap(({ row }) => (row.kind === "followup" ? [row.decisionId] : []))
		expect(new Set(asks).size).toBe(2)
		await h.runner.submitToRun(run.id, { text: "Use this" }, asks[1], "Use this")
		await flush()
		expect(h.started[1].prompt).toBe("Use Research with latency and Use this.\n\n## From you\n\nRemember the deadline.")
		expect(h.run().steps[1].answers?.map(({ text, choice }) => [text, choice])).toEqual([
			["Please include latency.", false],
			["Use this", true],
		])
	})

	it("resolves step questions by thread id and keeps approvals out of the question action", async () => {
		const definition = ticketToPr()
		definition.steps = [definition.steps[1]]
		let question: { text: string; options: string[] } | undefined = { text: "Which?", options: ["A", "B"] }
		const answers: string[][] = []
		const h = threadedHarness(definition, {
			readThreadQuestion: () => question,
			answerThreadQuestion: async (id, text) => {
				answers.push([id, text])
			},
		})
		const run = await h.runner.start(definition, { ticket: "PROJ-123" })
		await flush()
		h.runner.threadStatusChanged("thread-1", "waiting", () => [])
		expect(h.run().steps[0].threads[0].question).toEqual(question)
		await expect(h.runner.answerStepQuestion("wrong-run", "thread-1", "A")).rejects.toThrow()
		await h.runner.answerStepQuestion(run.id, "thread-1", "A")
		expect(answers).toEqual([["thread-1", "A"]])
		question = undefined
		h.runner.threadStatusChanged("thread-1", "waiting", () => [])
		await expect(h.runner.answerStepQuestion(run.id, "thread-1", "A")).rejects.toThrow()
	})

	it("keeps a finished turn on pause and resumes after reload in the same root", async () => {
		const definition = ticketToPr()
		const [, first, , , second] = definition.steps
		definition.steps = [first, second]
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "PROJ-123" })
		await flush()
		await h.runner.pause(run.id)
		await h.finish("thread-1", "Kept result")
		expect(h.started).toHaveLength(1)
		expect(h.run()).toMatchObject({ status: "paused", steps: [{ status: "done" }, { status: "pending" }] })

		const restored = threadedHarness(definition, { load: async () => [...h.saved()] })
		await restored.runner.resume(run.id, definition)
		await flush()
		expect(restored.roots).toEqual([])
		expect(restored.started[0]).toMatchObject({ parentTaskId: run.threadId, automationStep: { stepId: second.id } })
		expect(restored.run().steps[0].threads[0].reply).toBe("Kept result")

		await h.runner.resume(run.id, definition)
		await flush()
		expect(h.started).toHaveLength(2)
		expect(h.roots).toHaveLength(1)
	})

	it("pauses For each items and aggregates the final output from their own threads", async () => {
		const definition = ticketToPr()
		const [, body] = definition.steps
		if (body.kind !== "thread") throw new Error("fixture changed")
		body.prompt = "Work on {{item}}"
		definition.steps = [
			{
				kind: "each",
				id: "each",
				title: "Each ticket",
				items: "T-10, T-20",
				ticket: "{{item}}",
				newTaskTitle: "",
				atOnce: 1,
			},
			body,
		]
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "PROJ-123" })
		await flush()
		const item = h.runs().find((entry) => entry.parent)!
		expect(item.title).toBe(`${run.title} · T-10`)
		expect(h.started[0].parentTaskId).toBe(item.threadId)
		await h.runner.pause(run.id)
		await h.finish("thread-1", "Ticket one")
		expect(h.started).toHaveLength(1)
		expect(h.runs().map((entry) => entry.status)).toEqual(["paused", "paused"])
		await h.runner.resume(run.id, definition)
		await flush()
		expect(h.roots).toHaveLength(3)
		expect(h.runs()[0].steps[0].items?.map(({ threadId }) => threadId)).toEqual(["root-run-2", "root-run-3"])
		await h.finish("thread-2", "Ticket two")
		expect(h.runner.outputValue(run.id, "@output", "")).toBe("### T-10\n\nTicket one\n\n### T-20\n\nTicket two")
	})

	it("persists seen and deletes a stopped run without creating an ending row during deletion", async () => {
		const definition = ticketToPr()
		definition.steps = [definition.steps[1]]
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "PROJ-123" })
		await flush()
		await h.runner.markSeen(run.id)
		expect(h.saved()[0].seenAt).toBeGreaterThan(0)
		const release = await h.runner.stopForDeletion(run.id)
		expect(h.stopped).toEqual(["thread-1"])
		expect(h.rows.every(({ row }) => row.kind !== "output")).toBe(true)
		h.runner.remove(run.id)
		release()
		expect(h.saved()).toEqual([])
	})

	it("leaves an old run threadless on retry and makes a new root on Run again", async () => {
		const definition = ticketToPr()
		definition.steps = [definition.steps[1]]
		const old = harness(definition)
		const run = await old.runner.start(definition, { ticket: "PROJ-123" })
		await flush()
		await old.runner.stop(run.id)
		await flush()
		let next = 40
		const restored = threadedHarness(definition, {
			load: async () => [...old.saved()],
			newId: () => `run-${++next}`,
		})
		await restored.runner.resume(run.id, definition)
		await flush()
		expect(restored.roots).toEqual([])
		expect(restored.run().threadId).toBeUndefined()
		await restored.finish("thread-1", "Done")
		const fresh = await restored.runner.runAgain(run.id, definition)
		expect(fresh.threadId).toBe("root-run-41")
	})
})

describe("review fixes", () => {
	/** Ask you with fixed choices, then a Prompt thread that gets what the user said. */
	function askThenBuild(choices: string[]) {
		const definition = ticketToPr()
		const [, , , checkpoint, build] = definition.steps
		if (checkpoint.kind !== "checkpoint" || build.kind !== "thread") throw new Error("fixture changed")
		checkpoint.choicesFrom = ""
		checkpoint.choices = choices
		build.prompt = "Go."
		definition.steps = [checkpoint, build]
		return definition
	}
	const followups = (rows: { row: AutomationThreadRow }[]) => rows.flatMap(({ row }) => (row.kind === "followup" ? [row] : []))

	it("saves an Ask you answer before the thread shows it, and writes a missing answer row on load", async () => {
		const definition = askThenBuild(["Ship", "Hold"])
		const rows: AutomationThreadRow[] = []
		let atRow: StoredAutomationRun[] = []
		const h = threadedHarness(definition, {
			writeRunRow: async (_threadId, _runId, row) => {
				if (row.kind === "answer") {
					// The window closes here: the row never lands.
					atRow = structuredClone([...h.saved()])
					throw new Error("closed")
				}
				rows.push(row)
			},
		})
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		const [asked] = followups(rows.map((row) => ({ row })))
		await h.runner.submitToRun(run.id, { text: "" }, asked.decisionId, "Ship")
		expect(atRow[0].userContext).toEqual([expect.objectContaining({ decisionId: asked.decisionId, selected: "Ship" })])
		expect(atRow[0].steps[0].answers).toEqual([{ text: "Ship", choice: true, ts: expect.any(Number) }])

		const repaired: AutomationThreadRow[] = []
		const restored = threadedHarness(definition, {
			load: async () => structuredClone(atRow),
			writeRunRow: async (_threadId, _runId, row) => {
				repaired.push(row)
			},
		})
		await restored.runner.load()
		expect(repaired).toContainEqual({
			kind: "answer",
			decisionId: asked.decisionId,
			answer: { text: "Ship", images: undefined, files: undefined },
			selected: "Ship",
		})
		expect(restored.run().status).toBe("stopped")

		// Resume goes on with the saved answer instead of asking the same question again.
		await restored.runner.resume(run.id, definition)
		await flush()
		expect(repaired.filter((row) => row.kind === "followup")).toEqual([])
		expect(restored.run().steps[0]).toMatchObject({ status: "done", choice: "Ship" })
		expect(restored.run().steps[0].answers).toHaveLength(1)
		expect(restored.started).toHaveLength(1)
		expect(restored.started[0].prompt).toContain("## From you")
		expect(restored.started[0].prompt).toContain("Ship")
	})

	it("turns an answer away when the run can't be saved, so the question stays open", async () => {
		const definition = askThenBuild(["Ship"])
		let failing = false
		const h = threadedHarness(definition, {
			save: async () => {
				if (failing) throw new Error("disk full")
			},
		})
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		const [asked] = followups(h.rows)
		failing = true
		await expect(h.runner.submitToRun(run.id, { text: "" }, asked.decisionId, "Ship")).rejects.toThrow("disk full")
		expect(h.rows.some(({ row }) => row.kind === "answer")).toBe(false)
		failing = false
		await h.runner.submitToRun(run.id, { text: "" }, asked.decisionId, "Ship")
		await flush()
		expect(h.started).toHaveLength(1)
	})

	it("saves the automation thread's id before making it, and drops it on load when it was never made", async () => {
		const definition = askThenBuild(["Ship"])
		let atCreate: StoredAutomationRun[] = []
		const h = threadedHarness(definition, {
			newThreadId: () => "planned-root",
			createRunThread: async (_run, _context, threadId) => {
				atCreate = structuredClone([...h.saved()])
				return threadId ?? "unplanned"
			},
		})
		const run = await h.runner.start(definition, { ticket: "P-1" }, { taskGroupId: "g" })
		expect(run.threadId).toBe("planned-root")
		expect(atCreate[0]).toMatchObject({ id: run.id, threadId: "planned-root", threadPending: true })
		await flush()
		expect(h.saved()[0].threadPending).toBeUndefined()

		const never = threadedHarness(definition, {
			load: async () => structuredClone(atCreate),
			threadExists: async () => false,
		})
		await never.runner.load()
		expect(never.run()).toMatchObject({ status: "stopped", threadId: undefined })
		const made = threadedHarness(definition, { load: async () => structuredClone(atCreate), threadExists: async () => true })
		await made.runner.load()
		expect(made.run()).toMatchObject({ status: "stopped", threadId: "planned-root" })
	})

	it("keeps the picked option, what was typed with it, and its attachments apart", async () => {
		const definition = askThenBuild(["Ship", "Hold"])
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		const [asked] = followups(h.rows)
		await h.runner.submitToRun(
			run.id,
			{ text: "only staging", images: ["shot"], files: ["/notes.md"] },
			asked.decisionId,
			"Ship",
		)
		await flush()
		expect(h.rows.find(({ row }) => row.kind === "answer")?.row).toEqual({
			kind: "answer",
			decisionId: asked.decisionId,
			answer: { text: "only staging", images: ["shot"], files: ["/notes.md"] },
			selected: "Ship",
		})
		expect(h.run().steps[0].choice).toBe("Ship")
		expect(h.started[0].prompt).toContain("## From you\n\nWhich plan should Build use?\n\nShip\n\nonly staging")
		expect(h.started[0]).toMatchObject({ images: ["shot"], files: ["/notes.md"] })
	})

	it("ignores the old turn a reply's thread reports while it's reloaded, and asks again from the new reply", async () => {
		const definition = ticketToPr()
		const [, research, , checkpoint] = definition.steps
		if (checkpoint.kind !== "checkpoint" || research.kind !== "thread") throw new Error("fixture changed")
		checkpoint.choicesFrom = ""
		checkpoint.choices = ["Approve"]
		checkpoint.replyTo = research.id
		checkpoint.question = "Approve {{steps.research}}?"
		definition.steps = [research, checkpoint]
		const oldTurn = () => h.runner.threadStatusChanged("thread-1", "done", () => [say("completion_result", "first")])
		const h = threadedHarness(definition, {
			// Reloading an unloaded thread reports its last turn as ended, before and while the reply goes out.
			prepareThreadReply: async () => oldTurn(),
			sendThreadMessage: async () => oldTurn(),
		})
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		await h.finish("thread-1", "first")
		expect(followups(h.rows).map((row) => row.question)).toEqual(["Approve first?"])
		await h.runner.submitToRun(run.id, { text: "Tighten it." })
		await flush()
		expect(h.run().steps[0].status).toBe("running")
		expect(followups(h.rows)).toHaveLength(1)
		await h.finish("thread-1", "revised")
		// The question is filled again from the new reply.
		expect(followups(h.rows).map((row) => row.question)).toEqual(["Approve first?", "Approve revised?"])
	})

	it("doesn't hang when the reply's turn ends while it's still being sent", async () => {
		const definition = ticketToPr()
		const [, research, , checkpoint] = definition.steps
		if (checkpoint.kind !== "checkpoint" || research.kind !== "thread") throw new Error("fixture changed")
		checkpoint.choicesFrom = ""
		checkpoint.choices = ["Approve"]
		checkpoint.replyTo = research.id
		definition.steps = [research, checkpoint]
		const h = threadedHarness(definition, {
			// Offline: the turn starts and fails before the send returns.
			sendThreadMessage: async (id) => {
				h.runner.threadStatusChanged(id, "running", () => [])
				h.runner.threadStatusChanged(id, "error", () => [say("error", "Unauthorized")])
			},
		})
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		await h.finish("thread-1", "first")
		await h.runner.submitToRun(run.id, { text: "Tighten it." })
		await flush()
		expect(h.run().status).toBe("failed")
		expect(h.run().steps[0].threads[0].error).toBe("Unauthorized")
	})

	it("turns away an answer meant for an earlier question", async () => {
		const definition = ticketToPr()
		definition.steps = [definition.steps[1]]
		let question = { text: "Which?", options: ["A"], decisionId: "q-2" }
		const answers: unknown[][] = []
		const h = threadedHarness(definition, {
			readThreadQuestion: () => question,
			answerThreadQuestion: async (...args) => {
				answers.push(args)
			},
		})
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		h.runner.threadStatusChanged("thread-1", "waiting", () => [])
		await expect(h.runner.answerStepQuestion(run.id, "thread-1", "A", "q-1")).rejects.toThrow("no longer asking")
		await h.runner.answerStepQuestion(run.id, "thread-1", "A", "q-2")
		expect(answers).toEqual([["thread-1", "A", "q-2"]])
		question = { ...question, decisionId: "q-3" }

		const ask = askThenBuild(["Ship"])
		const other = threadedHarness(ask)
		const asking = await other.runner.start(ask, { ticket: "P-1" })
		await flush()
		const [asked] = followups(other.rows)
		expect(other.run().steps[0].decisionId).toBe(asked.decisionId)
		await expect(
			other.runner.answerQuestion(asking.id, "pick", { text: "Ship", choice: true }, "an-earlier-round"),
		).rejects.toThrow("isn't waiting")
	})

	it("resumes an item through its paused For each, never on its own", async () => {
		const definition = ticketToPr()
		const [, first, , , second] = definition.steps
		if (first.kind !== "thread" || second.kind !== "thread") throw new Error("fixture changed")
		second.worktree = false
		definition.steps = [
			{ kind: "each", id: "each", title: "Each", items: "T-1, T-2", ticket: "{{item}}", newTaskTitle: "", atOnce: 1 },
			first,
			second,
		]
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		const item = h.runs().find((entry) => entry.parent)!
		await h.runner.pause(run.id)
		await h.finish("thread-1", "first done")
		expect(h.runs().map((entry) => entry.status)).toEqual(["paused", "paused"])
		await h.runner.resume(item.id, definition)
		await flush()
		expect(h.runs().map((entry) => entry.status)).toEqual(["running", "running"])
		expect(h.started).toHaveLength(2)
	})

	it("while paused, Send adds context and an answer waits for Resume, before and after a reload", async () => {
		const definition = askThenBuild(["Ship"])
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		const [asked] = followups(h.rows)
		await h.runner.pause(run.id)
		await expect(h.runner.submitToRun(run.id, { text: "" }, asked.decisionId, "Ship")).rejects.toThrow("paused")
		// The composer attaches the shown question's id to typed text: while paused that's context too.
		await h.runner.submitToRun(run.id, { text: "Mind the cache." }, asked.decisionId)
		expect(h.run().steps[0].answers).toBeUndefined()

		const restored = threadedHarness(definition, { load: async () => structuredClone([...h.saved()]) })
		await restored.runner.load()
		await restored.runner.submitToRun(run.id, { text: "And the logs." })
		expect(restored.run().steps[0].answers).toBeUndefined()
		expect(restored.saved()[0].userContext?.map((entry) => entry.text)).toEqual(["Mind the cache.", "And the logs."])
	})

	it("doesn't keep context whose row couldn't be written, so sending it again adds it once", async () => {
		const definition = ticketToPr()
		const [, early] = definition.steps
		definition.steps = [early]
		let failRow = true
		const h = threadedHarness(definition, {
			writeRunRow: async (_threadId, _runId, row) => {
				if (row.kind === "answer" && failRow) throw new Error("disk full")
			},
		})
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		await expect(h.runner.submitToRun(run.id, { text: "once" })).rejects.toThrow("disk full")
		failRow = false
		await h.runner.submitToRun(run.id, { text: "once" })
		await flush()
		expect(h.saved()[0].userContext?.map((entry) => entry.text)).toEqual(["once"])
	})

	it("hands context added while a step ran to that step's retry", async () => {
		const definition = ticketToPr()
		const [, early, , , late] = definition.steps
		if (early.kind !== "thread" || late.kind !== "thread") throw new Error("fixture changed")
		late.worktree = false
		late.prompt = "Late."
		definition.steps = [early, late]
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		await h.runner.submitToRun(run.id, { text: "use the staging db" })
		h.runner.threadStatusChanged("thread-1", "error", () => [say("error", "Rate limited")])
		await flush()
		expect(h.run().status).toBe("failed")
		await h.runner.resume(run.id, definition)
		await flush()
		expect(h.started[1].prompt).toContain("## From you\n\nuse the staging db")
		await h.finish(h.started[1].threadId, "early reply")
		expect(h.started[2].prompt).toContain("use the staging db")
	})

	it("doesn't hand an earlier step answers given after it when the run goes back to it", async () => {
		const definition = ticketToPr()
		const [, early, , checkpoint, late] = definition.steps
		if (checkpoint.kind !== "checkpoint" || early.kind !== "thread" || late.kind !== "thread")
			throw new Error("fixture changed")
		checkpoint.choicesFrom = ""
		checkpoint.choices = []
		late.worktree = false
		late.prompt = "Late."
		definition.steps = [early, checkpoint, late]
		const h = threadedHarness(definition)
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		await h.finish("thread-1", "early reply")
		await h.runner.submitToRun(run.id, { text: "future feedback" })
		await flush()
		expect(h.started[1].prompt).toContain("future feedback")
		await h.finish("thread-2", "late reply")
		expect(h.run().status).toBe("done")
		await h.runner.resume(run.id, definition, early.id)
		await flush()
		expect(h.started[2].prompt).not.toContain("From you")
	})

	it("keeps a paused run's spend across a reload, so Resume doesn't grant a fresh cost allowance", async () => {
		const definition = ticketToPr()
		const [, first, , , second] = definition.steps
		if (second.kind !== "thread") throw new Error("fixture changed")
		second.worktree = false
		definition.steps = [first, second]
		definition.costLimit = 1
		const costs: Record<string, number> = { "thread-1": 0.8 }
		const h = threadedHarness(definition, { threadCost: (id) => costs[id] })
		const run = await h.runner.start(definition, { ticket: "P-1" })
		await flush()
		h.runner.threadStatusChanged("thread-1", "running", () => [])
		await h.runner.pause(run.id)
		await h.finish("thread-1", "spent most of it")

		// After the reload the first thread isn't loaded, so only its saved spend says what it cost.
		const later: Record<string, number> = { "next-1": 0.3 }
		const restored = threadedHarness(definition, {
			load: async () => structuredClone([...h.saved()]),
			threadCost: (id) => later[id],
			threadPrefix: "next",
		})
		await restored.runner.resume(run.id, definition)
		await flush()
		restored.runner.threadStatusChanged("next-1", "running", () => [])
		await flush()
		expect(restored.run()).toMatchObject({ status: "stopped", error: expect.stringContaining("cost limit") })
	})
})
