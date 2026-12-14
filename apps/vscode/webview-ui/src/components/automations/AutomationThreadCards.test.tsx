import type { ClineMessage } from "@shared/ExtensionMessage"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { setAutomationRunsForTest } from "@/hooks/useAutomationRuns"
import { AutomationsChip } from "./AutomationsChip"
import { AutomationInputsRow, AutomationOutputCard, AutomationReplyToNote, AutomationStepCard } from "./AutomationThreadCards"
import { AutomationThreadHeader } from "./AutomationThreadHeader"
import { askingRun, automationItem, doneRun, eachRun, failedRun, runningRun, threadQuestionRun } from "./automationRunFixtures"
import { clearRunStartsForTest } from "./runActions"

const mocks = vi.hoisted(() => ({
	answer: vi.fn(),
	answerStep: vi.fn(),
	resume: vi.fn(),
	check: vi.fn(),
	readOutput: vi.fn(),
	createNote: vi.fn(),
	notebookAction: vi.fn(),
	navigate: vi.fn(),
	seen: vi.fn(),
	automations: [] as unknown[],
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		taskHistory: [],
		taskGroups: [{ id: "g1", title: "P-12 work" }],
		navigateToTaskGroup: vi.fn(),
		navigateToSettings: vi.fn(),
		navigateToWalkthrough: vi.fn(),
	}),
}))
vi.mock("@/components/navigation/NavigationHistoryContext", () => ({
	useNavigationHistory: () => ({ navigate: mocks.navigate }),
}))
vi.mock("@/components/inbox/useThreadStatuses", () => ({ useThreadStatuses: () => ({}) }))
vi.mock("@/hooks/useAutomations", () => ({
	useAutomations: () => ({ automations: mocks.automations }),
}))
vi.mock("@/services/grpc-client", () => ({
	AutomationServiceClient: {
		answerAutomationQuestion: (request: unknown) => mocks.answer(request),
		answerStepQuestion: (request: unknown) => mocks.answerStep(request),
		resumeAutomationRun: (request: unknown) => mocks.resume(request),
		checkAutomationRun: (request: unknown) => mocks.check(request),
		readAutomationOutput: (request: unknown) => mocks.readOutput(request),
		pauseAutomationRun: vi.fn(async () => ({})),
		stopAutomationRun: vi.fn(async () => ({})),
		markAutomationRunSeen: (request: unknown) => mocks.seen(request),
		subscribeToAutomationRuns: vi.fn(() => () => {}),
	},
	TaskGroupServiceClient: {
		createNote: (request: unknown) => mocks.createNote(request),
		notebookAction: (request: unknown) => mocks.notebookAction(request),
	},
	WorktreeServiceClient: { threadWorktreeAction: vi.fn(async () => ({ summaryJson: "" })) },
}))

const row = (say: "automation_step" | "automation_output" | "task", text: string, ts = 100): ClineMessage => ({
	ts,
	type: "say",
	say,
	text,
})

beforeEach(() => {
	vi.clearAllMocks()
	clearRunStartsForTest()
	mocks.automations = []
	mocks.check.mockResolvedValue({ problemsJson: "[]" })
	mocks.resume.mockResolvedValue({})
	mocks.answerStep.mockResolvedValue({})
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
})

describe("the automation thread's first row", () => {
	it("shows /name, argument chips, the context and attachments", () => {
		const run = runningRun()
		setAutomationRunsForTest([run])
		render(<AutomationInputsRow item={automationItem(run)} message={row("task", "/ticket-to-pr ticket=P-12")} />)
		const inputs = screen.getByTestId("automation-inputs")
		expect(inputs).toHaveTextContent("/ticket-to-pr")
		expect(
			within(inputs)
				.getAllByTestId("automation-input-arg")
				.map((chip) => chip.textContent),
		).toEqual(["ticket:P-12", "base:main"])
		expect(inputs).toHaveTextContent("Context from you")
		expect(inputs).toHaveTextContent("Keep the API stable.")
		expect(inputs).toHaveTextContent("api.md")
	})
})

describe("automation_step cards", () => {
	it("a Prompt thread: its thread with model, mode and workspace, Open, and the reply", () => {
		const run = runningRun()
		setAutomationRunsForTest([run])
		render(<AutomationStepCard message={row("automation_step", '{"runId":"run-a","stepId":"research"}', 10_000)} />)
		const card = screen.getByTestId("automation-step-card-research")
		expect(card).toHaveTextContent("Research")
		expect(card).toHaveTextContent("Done")
		expect(card).toHaveTextContent("2 min")
		expect(card).toHaveTextContent("Opus 5.5 · Act · workspace")
		expect(card).toHaveTextContent("The gateway returns 502s under load.")
		fireEvent.click(within(card).getByText("Open"))
		expect(mocks.navigate).toHaveBeenCalledWith({ kind: "thread", id: "t-research" })
	})

	it("Threads together: one group under the step, a sub-row per member", () => {
		setAutomationRunsForTest([runningRun()])
		render(<AutomationStepCard message={row("automation_step", '{"runId":"run-a","stepId":"plan"}')} />)
		const card = screen.getByTestId("automation-step-card-plan")
		const group = within(card).getByTestId("automation-together-plan")
		expect(group).toHaveTextContent("2 threads side by side · 2 done")
		expect(within(group).getByTestId("automation-step-thread-plan-a")).toBeInTheDocument()
		expect(within(group).getByTestId("automation-step-thread-plan-b")).toBeInTheDocument()
	})

	it("a step thread's question with its options inline", async () => {
		setAutomationRunsForTest([threadQuestionRun()])
		render(<AutomationStepCard message={row("automation_step", '{"runId":"run-c","stepId":"build"}')} />)
		const card = screen.getByTestId("automation-step-card-build")
		expect(card).toHaveAttribute("data-status", "waiting")
		expect(card).toHaveTextContent("Asks: Use the v2 client?")
		fireEvent.click(within(card).getByText("Yes"))
		await waitFor(() => expect(mocks.answerStep).toHaveBeenCalledWith(expect.objectContaining({ text: "Yes" })))
	})

	it("a failed step: the error, its fix and Retry", async () => {
		setAutomationRunsForTest([failedRun()])
		render(<AutomationStepCard message={row("automation_step", '{"runId":"run-e","stepId":"build"}')} />)
		const card = screen.getByTestId("automation-step-card-build")
		expect(card).toHaveTextContent("The model limit was reached.")
		expect(within(card).getByTestId("run-fix-models")).toBeInTheDocument()
		fireEvent.click(within(card).getByTestId("automation-step-retry-build"))
		await waitFor(() => expect(mocks.resume).toHaveBeenCalled())
	})

	it("For each: the items with status, the step each is on, and Open for an item's automation", () => {
		const parent = eachRun()
		const item = { ...runningRun("item-3"), threadId: "auto-item-3" }
		setAutomationRunsForTest([parent, item])
		render(<AutomationStepCard message={row("automation_step", '{"runId":"run-h","stepId":"tickets"}')} />)
		const items = screen.getByTestId("automation-step-items")
		expect(items).toHaveTextContent("P-3Running · Build")
		fireEvent.click(within(items).getByText("Open"))
		expect(mocks.navigate).toHaveBeenCalledWith({ kind: "thread", id: "auto-item-3" })
	})

	it("says so when the run isn't loaded", () => {
		setAutomationRunsForTest([])
		render(<AutomationStepCard message={row("automation_step", '{"runId":"gone","stepId":"x"}')} />)
		expect(screen.getByTestId("automation-card-missing")).toHaveTextContent("its run isn’t loaded")
	})
})

describe("the Ask you question", () => {
	it("says where typed answers go when they go back to an earlier thread", () => {
		const run = askingRun()
		mocks.automations = [
			{
				name: "ticket-to-pr",
				definition: {
					steps: [{ kind: "checkpoint", id: "pick", replyTo: "research", choices: [], choicesFrom: "", question: "" }],
				},
			},
		]
		setAutomationRunsForTest([run])
		render(<AutomationReplyToNote item={automationItem(run)} />)
		expect(screen.getByTestId("automation-reply-to-note")).toHaveTextContent(
			"Typing an answer sends it to Research; pick an option to go on.",
		)
	})
})

describe("automation_output", () => {
	it("the last one shows the final output with Copy and Save to notebook, then outputs by step", async () => {
		mocks.readOutput.mockResolvedValue({ value: "Full output text" })
		mocks.createNote.mockResolvedValue({ path: "/notes/g1/ticket-to-pr-output.md" })
		mocks.notebookAction.mockResolvedValue({ json: "{}" })
		setAutomationRunsForTest([doneRun()])
		render(<AutomationOutputCard latest message={row("automation_output", '{"runId":"run-g"}')} />)
		const card = screen.getByTestId("automation-output-card")
		expect(card).toHaveTextContent("Final output")
		expect(card).toHaveTextContent("Opened PR #42 with the retry fix.")
		expect(within(card).getByTestId("automation-output-items")).toHaveTextContent("Review")
		fireEvent.click(within(card).getByText("Save to notebook"))
		await waitFor(() =>
			expect(mocks.notebookAction).toHaveBeenCalledWith(
				expect.objectContaining({
					taskGroupId: "g1",
					slug: "ticket-to-pr-output",
					action: "save",
					content: "Full output text",
				}),
			),
		)
		expect(within(card).getByText("Open note")).toBeInTheDocument()
	})

	it("a failed read of a trimmed output saves nothing and offers Try again; the preview says it's one", async () => {
		const run = doneRun()
		run.output = "## Summary\n\nThe start of a long output…"
		setAutomationRunsForTest([run])
		mocks.readOutput.mockRejectedValueOnce(new Error("That output is no longer available."))
		mocks.createNote.mockResolvedValue({ path: "/notes/g1/ticket-to-pr-output.md" })
		mocks.notebookAction.mockResolvedValue({ json: "{}" })
		render(<AutomationOutputCard latest message={row("automation_output", '{"runId":"run-g"}')} />)
		const card = screen.getByTestId("automation-output-card")
		expect(within(card).getByTestId("automation-output-preview")).toHaveTextContent("A preview")
		fireEvent.click(within(card).getByText("Save to notebook"))
		const failed = await within(card).findByTestId("automation-output-read-failed")
		expect(failed).toHaveTextContent("nothing was copied or saved: That output is no longer available.")
		expect(mocks.createNote).not.toHaveBeenCalled()
		expect(mocks.notebookAction).not.toHaveBeenCalled()

		mocks.readOutput.mockResolvedValueOnce({ value: "The whole long output" })
		fireEvent.click(within(failed).getByRole("button", { name: "Try again" }))
		await waitFor(() =>
			expect(mocks.notebookAction).toHaveBeenCalledWith(expect.objectContaining({ content: "The whole long output" })),
		)
		expect(within(card).queryByTestId("automation-output-read-failed")).not.toBeInTheDocument()
		// Saving read the full text but shows nothing new in place: the labels stay, and the preview is still one.
		expect(within(card).getByTestId("automation-output-saved")).toHaveTextContent("Saved to the notebook · Open note")
		const openFull = within(card).getByTitle("The whole output, here")
		expect(openFull).toHaveTextContent("Open full text")
		expect(within(card).getByTestId("automation-output-preview")).toBeInTheDocument()
		fireEvent.click(openFull)
		await waitFor(() => expect(within(card).queryByTestId("automation-output-preview")).not.toBeInTheDocument())
		expect(openFull).toHaveTextContent("Show less")
	})

	it("a failed read of an untrimmed output copies the output it already has", async () => {
		const writeText = vi.fn(async () => {})
		vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
		setAutomationRunsForTest([doneRun()])
		mocks.readOutput.mockRejectedValueOnce(new Error("That output is no longer available."))
		render(<AutomationOutputCard latest message={row("automation_output", '{"runId":"run-g"}')} />)
		fireEvent.click(within(screen.getByTestId("automation-output-card")).getAllByText("Copy")[0])
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("## Summary\n\nOpened PR #42 with the retry fix."))
		expect(screen.queryByTestId("automation-output-read-failed")).not.toBeInTheDocument()
		vi.unstubAllGlobals()
	})

	it("an earlier ending is one line", () => {
		setAutomationRunsForTest([doneRun()])
		render(
			<AutomationOutputCard
				latest={false}
				message={row("automation_output", '{"runId":"run-g","status":"failed","stepTitle":"Review"}')}
			/>,
		)
		expect(screen.getByTestId("automation-output-earlier")).toHaveTextContent("Ended failed at Review · resumed")
	})

	it("a failed run's ending says why, with Retry", () => {
		setAutomationRunsForTest([failedRun()])
		render(<AutomationOutputCard latest message={row("automation_output", '{"runId":"run-e"}')} />)
		const card = screen.getByTestId("automation-output-card")
		expect(card).toHaveTextContent("Ended · Failed")
		expect(within(card).getByTestId("automation-run-retry")).toBeInTheDocument()
	})

	it("a failed run's ending shows the failure, never an earlier step's reply as its final output", () => {
		const run = failedRun()
		run.output = "Research said: the gateway returns 502s."
		setAutomationRunsForTest([run])
		render(<AutomationOutputCard latest message={row("automation_output", '{"runId":"run-e"}')} />)
		const card = screen.getByTestId("automation-output-card")
		expect(card).not.toHaveTextContent("Final output")
		expect(card).not.toHaveTextContent("the gateway returns 502s")
		expect(within(card).queryByText("Save to notebook")).not.toBeInTheDocument()
		expect(within(card).getByTestId("automation-run-failed")).toHaveTextContent(
			"Failed at Build: The model limit was reached.",
		)
	})

	it("a stopped run's ending offers Resume", () => {
		const run = failedRun()
		run.status = "stopped"
		run.error = "VS Code closed while it ran. Resume to go on."
		run.steps[2] = { ...run.steps[2], status: "stopped", threads: [] }
		setAutomationRunsForTest([run])
		render(<AutomationOutputCard latest message={row("automation_output", '{"runId":"run-e"}')} />)
		const card = screen.getByTestId("automation-output-card")
		expect(within(card).getByTestId("automation-run-stopped")).toHaveTextContent(
			"Stopped at Build: VS Code closed while it ran. Resume to go on.",
		)
		expect(within(card).getByTestId("automation-run-resume")).toHaveTextContent("Resume")
	})

	it("several earlier endings read as one line that counts them", () => {
		setAutomationRunsForTest([doneRun()])
		render(
			<AutomationOutputCard
				endings={4}
				latest={false}
				message={row("automation_output", '{"runId":"run-g","status":"failed","stepTitle":"Broken"}')}
			/>,
		)
		expect(screen.getByTestId("automation-output-earlier")).toHaveTextContent(
			"Ended 3 times, last failed at Broken · resumed",
		)
	})
})

describe("the automation thread's header", () => {
	it("goes on from a chosen step, in this thread, once the run has ended", async () => {
		const failed = failedRun()
		setAutomationRunsForTest([failed])
		render(<AutomationThreadHeader item={automationItem(failed)} onShowInputsAndOutputs={vi.fn()} />)
		fireEvent.click(screen.getByTestId("automation-header-resume-from"))
		const choose = screen.getByTestId(`run-resume-step-${failed.id}`)
		expect(
			within(choose)
				.getAllByRole("radio")
				.map((option) => option.closest("label")?.textContent),
		).toEqual(["1 · ResearchDone", "2 · PlanDone", "3 · BuildFailed"])
		// Nothing is picked until the user picks; the button says so.
		expect(screen.getByTestId(`run-resume-go-${failed.id}`)).toBeDisabled()
		expect(screen.getByTestId(`run-resume-go-${failed.id}`)).toHaveTextContent("Pick a step above")
		// Clicking a step's text picks it.
		fireEvent.click(within(choose).getByText("1 · Research"))
		expect(within(choose).getAllByRole("radio")[0]).toBeChecked()
		fireEvent.click(screen.getByRole("button", { name: "Go on from Research" }))
		await waitFor(() =>
			expect(mocks.resume).toHaveBeenCalledWith(expect.objectContaining({ runId: failed.id, stepId: "research" })),
		)
		expect(screen.queryByTestId(`run-resume-chooser-${failed.id}`)).not.toBeInTheDocument()
	})

	it("says why it can't while the run is going", () => {
		const running = runningRun()
		setAutomationRunsForTest([running])
		render(<AutomationThreadHeader item={automationItem(running)} onShowInputsAndOutputs={vi.fn()} />)
		expect(screen.getByTestId("automation-header-resume-from")).toBeDisabled()
		expect(screen.getByTestId("automation-header-resume-from")).toHaveAccessibleName("Resume from a step…")
	})
})

describe("AutomationsChip", () => {
	it("shows nothing without an active run or unseen failure", () => {
		setAutomationRunsForTest([doneRun()])
		const { container } = render(<AutomationsChip />)
		expect(container).toBeEmptyDOMElement()
	})

	it("one run: its title and progress; opens a popover that never opened by itself", async () => {
		setAutomationRunsForTest([runningRun()])
		render(<AutomationsChip />)
		expect(screen.queryByTestId("automations-chip-popover")).not.toBeInTheDocument()
		const chip = screen.getByTestId("automations-chip")
		expect(chip).toHaveTextContent("Ticket to PR · P-12 · 2/4")
		fireEvent.click(chip)
		const popover = await screen.findByTestId("automations-chip-popover")
		const entry = within(popover).getByTestId("automations-chip-run-run-a")
		expect(entry).toHaveTextContent("Step 3 of 4: Build")
		fireEvent.click(within(entry).getByText("Open"))
		expect(mocks.navigate).toHaveBeenCalledWith({ kind: "thread", id: "auto-run-a" })
	})

	it("several runs, Needs you in the warning color, and a red dot for an unseen failure", async () => {
		setAutomationRunsForTest([runningRun(), askingRun(), failedRun()])
		render(<AutomationsChip />)
		const chip = screen.getByTestId("automations-chip")
		expect(chip).toHaveTextContent("2 automations")
		expect(chip.className).toContain("text-warning")
		expect(screen.getByTestId("automations-chip-failure-dot")).toBeInTheDocument()
		fireEvent.click(chip)
		const popover = await screen.findByTestId("automations-chip-popover")
		expect(
			within(popover)
				.getAllByTestId("automation-run-option")
				.map((option) => option.textContent),
		).toEqual(["Plan A", "Plan B"])
		expect(within(popover).getByTestId("automations-chip-run-run-e")).toHaveTextContent("Failed at Build")
	})

	it("clears a failed run, one at a time or all failed at once; a running run has no Clear", async () => {
		mocks.seen.mockReset().mockResolvedValue({})
		setAutomationRunsForTest([runningRun(), failedRun(), failedRun("run-e2")])
		render(<AutomationsChip />)
		fireEvent.click(screen.getByTestId("automations-chip"))
		const popover = await screen.findByTestId("automations-chip-popover")
		expect(within(popover).queryByTestId("automations-chip-clear-run-a")).not.toBeInTheDocument()
		fireEvent.click(within(popover).getByTestId("automations-chip-clear-run-e"))
		expect(mocks.seen).toHaveBeenCalledWith(expect.objectContaining({ value: "run-e" }))
		mocks.seen.mockClear()
		fireEvent.click(within(popover).getByTestId("automations-chip-clear-failed"))
		expect(mocks.seen.mock.calls.map(([request]) => (request as { value: string }).value).sort()).toEqual(["run-e", "run-e2"])
	})

	it("leaves out runs from before automation threads: there's nothing to open", () => {
		setAutomationRunsForTest([{ ...failedRun(), threadId: undefined }])
		const { container } = render(<AutomationsChip />)
		expect(container).toBeEmptyDOMElement()
	})
})
