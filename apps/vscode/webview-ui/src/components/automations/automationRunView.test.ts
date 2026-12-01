import { describe, expect, it } from "vitest"
import {
	approvalRun,
	askingRun,
	automationItem,
	doneRun,
	eachRun,
	failedRun,
	pausedRun,
	runningRun,
	stepItems,
	threadQuestionRun,
} from "./automationRunFixtures"
import {
	automationComposerState,
	chipRuns,
	chipSummary,
	collapseAutomationEndings,
	pausedLine,
	readableFailure,
	runDistinguisher,
	runForAutomationThread,
	runPills,
	runQuestion,
	runStatusLine,
	stepThreadsOf,
} from "./automationRunView"

describe("runPills", () => {
	it("has one pill per step in order, splitting Threads together into members", () => {
		const pills = runPills(runningRun())
		expect(pills.map((pill) => [pill.stepId, pill.status])).toEqual([
			["research", "done"],
			["plan", "done"],
			["build", "running"],
			["review", "pending"],
		])
		expect(pills[1].segments?.map((segment) => segment.title)).toEqual(["Plan A", "Plan B"])
		expect(pills[2].tooltip).toBe("Build · Running")
	})

	it("counts For each items and marks a step waiting when a thread in it waits", () => {
		expect(runPills(eachRun())[0]).toMatchObject({ count: "2/3", status: "running" })
		expect(runPills(approvalRun())[2].status).toBe("waiting")
	})
})

describe("runQuestion", () => {
	it("asks an Ask you step's question with its choices, or a plain Continue", () => {
		expect(runQuestion(askingRun())).toEqual({
			kind: "ask",
			stepId: "pick",
			text: "Which plan should Build follow?",
			options: ["Plan A", "Plan B"],
		})
		const plain = askingRun()
		plain.steps[2].choices = []
		expect(runQuestion(plain)).toMatchObject({ kind: "ask", options: ["Continue"] })
	})

	it("offers a step thread's own question, and only Go to it for a tool approval", () => {
		expect(runQuestion(threadQuestionRun())).toEqual({
			kind: "thread",
			stepId: "build",
			threadId: "t-build",
			text: "Use the v2 client?",
			options: ["Yes", "No, keep v1"],
		})
		expect(runQuestion(approvalRun())).toEqual({
			kind: "approval",
			stepId: "build",
			threadId: "t-build",
			text: "Approve an edit to src/app.ts",
		})
	})

	it("names the question it shows, so a stale button can't answer a later one", () => {
		const asking = askingRun()
		asking.steps[2].decisionId = "round-2"
		expect(runQuestion(asking)).toMatchObject({ kind: "ask", decisionId: "round-2" })
		const thread = threadQuestionRun()
		const waiting = thread.steps.flatMap((step) => step.threads).find((entry) => entry.question)!
		waiting.question = { ...waiting.question!, decisionId: "q-7" }
		expect(runQuestion(thread)).toMatchObject({ kind: "thread", decisionId: "q-7" })
	})

	it("asks nothing of a run that isn't live", () => {
		expect(runQuestion(failedRun())).toBeUndefined()
		expect(runQuestion(pausedRun())).toBeUndefined()
	})
})

describe("runStatusLine", () => {
	it("says the step it's on, where it paused, and why it failed", () => {
		expect(runStatusLine(runningRun())).toBe("Step 3 of 4: Build")
		expect(runStatusLine(pausedRun())).toBe("Paused after Plan")
		expect(runStatusLine(failedRun())).toBe("Failed at Build: The model limit was reached.")
	})

	it("says why a run stopped when the host gave a reason, like its cost limit", () => {
		const stopped = {
			...runningRun(),
			status: "stopped" as const,
			error: "Stopped at its $1.00 cost limit ($1.10 spent). Resume to allow another $1.00.",
		}
		expect(runStatusLine(stopped)).toBe(
			"Stopped at Build: Stopped at its $1.00 cost limit ($1.10 spent). Resume to allow another $1.00.",
		)
		expect(runStatusLine({ ...stopped, error: undefined })).toBe("Stopped at Build")
	})
})

describe("the composer's automations chip", () => {
	it("says nothing with no active run or unseen failure", () => {
		expect(chipSummary([doneRun()])).toBeUndefined()
		expect(chipSummary([{ ...failedRun(), seenAt: 10_000 }])).toBeUndefined()
	})

	it("names one active run with its progress, or Needs you when it waits", () => {
		expect(chipSummary([runningRun(), doneRun()])).toEqual({
			text: "Ticket to PR · P-12 · 2/4",
			needsYou: false,
			unseenFailure: false,
		})
		expect(chipSummary([askingRun()])).toMatchObject({ text: "Needs you", needsYou: true })
	})

	it("counts several, and dots an unseen failure", () => {
		expect(chipSummary([runningRun(), askingRun(), failedRun()])).toEqual({
			text: "2 automations",
			needsYou: true,
			unseenFailure: true,
		})
		expect(chipSummary([failedRun()])).toMatchObject({ text: "Ticket to PR · P-12 failed", unseenFailure: true })
	})

	it("lists paused runs too, but not For each items on their own", () => {
		const item = { ...runningRun("item-1"), parent: { runId: "run-h", stepId: "tickets", item: "P-1", index: 0, total: 3 } }
		expect(chipRuns([pausedRun(), item]).map((run) => run.id)).toEqual(["run-f"])
	})
})

describe("pausedLine", () => {
	it("says the run is still pausing while a step finishes its turn, then where it paused", () => {
		const paused = pausedRun()
		expect(pausedLine(paused)).toMatch(/^Paused (after|before)/)
		const pausing = {
			...paused,
			steps: paused.steps.map((step, index) => (index === 0 ? { ...step, status: "running" as const } : step)),
		}
		expect(pausedLine(pausing)).toBe(`Pausing: ${paused.steps[0].title} finishes its turn first`)
	})
})

describe("the automation thread's composer", () => {
	it("is closed with the reason while another window owns the run", () => {
		expect(automationComposerState({ ...askingRun(), elsewhere: true }, "ticket-to-pr")).toMatchObject({
			kind: "elsewhere",
			reason: expect.stringContaining("another VS Code window"),
		})
	})

	it("answers an Ask you, adds context while active, and is closed once the run ended", () => {
		expect(automationComposerState(askingRun(), "ticket-to-pr")).toEqual({
			kind: "answer",
			placeholder: "Answer, or pick an option above",
		})
		expect(automationComposerState(runningRun(), "ticket-to-pr")).toMatchObject({
			placeholder: "Add context for the next steps",
		})
		expect(automationComposerState(pausedRun(), "ticket-to-pr")).toEqual({
			kind: "context",
			placeholder: "Paused: add context for the next steps",
		})
		// Paused at an Ask you, Send still adds context (before and after a reload); Resume, then answer.
		expect(automationComposerState({ ...askingRun(), status: "paused" }, "ticket-to-pr")).toEqual({
			kind: "context",
			placeholder: "Paused: add context for the next steps, or resume to answer",
		})
		expect(automationComposerState(doneRun(), "ticket-to-pr")).toEqual({
			kind: "ended",
			reason: "This automation has ended. Run it again from ⋯ or start /ticket-to-pr in a thread.",
		})
		expect(automationComposerState(undefined, "ticket-to-pr").kind).toBe("unknown")
	})
})

describe("automation threads in history", () => {
	it("finds an automation thread's run and its step threads", () => {
		const run = runningRun()
		expect(runForAutomationThread([doneRun(), run], automationItem(run))).toBe(run)
		expect(runForAutomationThread([run], { id: "x" })).toBeUndefined()
		const history = [automationItem(run), ...stepItems(run)]
		expect(stepThreadsOf(history, run.id).map((item) => item.id)).toEqual(["t-research", "t-plan-a", "t-plan-b", "t-build"])
	})
})

describe("readableFailure", () => {
	it("keeps the HTTP status and drops the request line from the summary; Details has all of it", () => {
		const raw = "mock failure FAIL (HTTP 500 from POST http://127.0.0.1:18721/team/openai/responses)"
		expect(readableFailure(raw)).toEqual({ summary: "mock failure FAIL (HTTP 500)", detail: raw })
	})

	it("drops a bare URL and keeps the rest", () => {
		expect(readableFailure("Couldn't reach https://api.example.com/v1/chat. Check the network.").summary).toBe(
			"Couldn't reach. Check the network.",
		)
	})

	it("leaves a plain message as it is, with nothing more to show", () => {
		expect(readableFailure("The model limit was reached.")).toEqual({ summary: "The model limit was reached." })
	})

	it("shows the first line and keeps the rest for Details", () => {
		expect(readableFailure("Tool failed\nstack line 1\nstack line 2")).toEqual({
			summary: "Tool failed",
			detail: "Tool failed\nstack line 1\nstack line 2",
		})
	})
})

describe("collapseAutomationEndings", () => {
	const rows = [
		{ say: "task" },
		{ say: "automation_step", n: 1 },
		{ say: "automation_output", n: 1 },
		{ say: "automation_step", n: 2 },
		{ say: "automation_output", n: 2 },
		{ say: "automation_step", n: 3 },
		{ say: "automation_output", n: 3 },
	]
	const outputs = (list: typeof rows) => list.filter((row) => row.say === "automation_output").map((row) => row.n)

	it("keeps the last earlier ending and the latest one once the run ended", () => {
		expect(outputs(collapseAutomationEndings(rows, false))).toEqual([2, 3])
	})

	it("keeps only the last ending while the run goes again (every ending is earlier)", () => {
		expect(outputs(collapseAutomationEndings(rows, true))).toEqual([3])
	})

	it("leaves the step cards and a single ending alone", () => {
		expect(collapseAutomationEndings(rows, false).filter((row) => row.say === "automation_step")).toHaveLength(3)
		const once = rows.slice(0, 3)
		expect(collapseAutomationEndings(once, false)).toBe(once)
	})
})

describe("runDistinguisher", () => {
	const now = new Date(2026, 11, 1, 18, 0).getTime()
	it("shows the argument values the title doesn't", () => {
		expect(runDistinguisher({ title: "QA ask", values: { topic: "orchids", tone: "dry" }, startedAt: now }, now)).toBe(
			"orchids · dry",
		)
		expect(
			runDistinguisher({ title: "Ticket to PR · P-12", values: { ticket: "P-12", base: "main" }, startedAt: now }, now),
		).toBe("main")
	})

	it("falls back to when it started: the time today, the date and time before", () => {
		const today = new Date(2026, 11, 1, 14, 5).getTime()
		const earlier = new Date(2026, 10, 30, 9, 30).getTime()
		expect(runDistinguisher({ title: "QA ask", values: {}, startedAt: today }, now, "en-US")).toBe("2:05 PM")
		expect(runDistinguisher({ title: "QA ask", values: { topic: " " }, startedAt: earlier }, now, "en-US")).toBe(
			"Nov 30, 9:30 AM",
		)
	})
})
