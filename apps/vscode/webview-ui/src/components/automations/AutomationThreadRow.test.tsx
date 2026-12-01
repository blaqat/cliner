import type { AutomationRun } from "@shared/automations"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { setAutomationRunsForTest } from "@/hooks/useAutomationRuns"
import { AutomationThreadRow } from "./AutomationThreadRow"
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
import { takeAutomationJump } from "./automationThreadActions"
import { clearRunStartsForTest } from "./runActions"

const mocks = vi.hoisted(() => ({
	answer: vi.fn(),
	answerStep: vi.fn(),
	pause: vi.fn(),
	stop: vi.fn(),
	resume: vi.fn(),
	check: vi.fn(),
	readOutput: vi.fn(),
	deleteTasks: vi.fn(),
	settled: vi.fn(),
	navigate: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ taskHistory: [], navigateToTaskGroup: vi.fn(), navigateToSettings: vi.fn() }),
}))
vi.mock("@/components/navigation/NavigationHistoryContext", () => ({
	useNavigationHistory: () => ({ navigate: mocks.navigate }),
}))
vi.mock("@/services/grpc-client", () => ({
	AutomationServiceClient: {
		answerAutomationQuestion: (request: unknown) => mocks.answer(request),
		answerStepQuestion: (request: unknown) => mocks.answerStep(request),
		pauseAutomationRun: (request: unknown) => mocks.pause(request),
		stopAutomationRun: (request: unknown) => mocks.stop(request),
		resumeAutomationRun: (request: unknown) => mocks.resume(request),
		checkAutomationRun: (request: unknown) => mocks.check(request),
		readAutomationOutput: (request: unknown) => mocks.readOutput(request),
		listAutomations: vi.fn(async () => ({ automations: [] })),
		subscribeToAutomationRuns: vi.fn(() => () => {}),
	},
	TaskServiceClient: {
		deleteTasksWithIds: (request: unknown) => mocks.deleteTasks(request),
		toggleTaskSettled: (request: unknown) => mocks.settled(request),
		toggleTaskStashed: vi.fn(async () => ({})),
		renameTask: vi.fn(async () => ({})),
	},
}))

function renderRow(run: AutomationRun, extra: Partial<Parameters<typeof AutomationThreadRow>[0]> = {}) {
	const onOpen = vi.fn()
	setAutomationRunsForTest([run])
	const history = [automationItem(run), ...stepItems(run)]
	render(<AutomationThreadRow history={history} item={automationItem(run)} onOpen={onOpen} run={run} runs={[run]} {...extra} />)
	return { onOpen, row: screen.getByTestId("automation-thread-row") }
}

beforeEach(() => {
	vi.clearAllMocks()
	// The ⋯ menu is a Radix popover.
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
	clearRunStartsForTest()
	const store = new Map<string, string>()
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, value),
	})
	mocks.answer.mockResolvedValue({})
	mocks.answerStep.mockResolvedValue({})
	mocks.check.mockResolvedValue({ problemsJson: "[]" })
	mocks.resume.mockResolvedValue({})
	takeAutomationJump("auto-run-a")
})

describe("AutomationThreadRow", () => {
	it("folded: status dot, glyph, title and a pill per step; Enter opens the automation thread", () => {
		const { row, onOpen } = renderRow(runningRun())
		expect(within(row).getByTestId("automation-run-dot")).toHaveAttribute("data-status", "running")
		expect(within(row).getByLabelText("Automation")).toBeInTheDocument()
		expect(row).toHaveTextContent("Ticket to PR · P-12")
		const pills = within(row).getByTestId("automation-run-pills")
		expect(within(pills).getByTestId("automation-pill-build")).toHaveAttribute("data-status", "running")
		expect(within(pills).getByTestId("automation-pill-review")).toHaveAttribute("title", "Review · Not started")
		expect(within(row).getByTestId("automation-row-line")).toHaveTextContent("Step 3 of 4: Build")
		fireEvent.keyDown(row, { key: "Enter" })
		expect(onOpen).toHaveBeenCalledWith("auto-run-a")
	})

	it("unfolds to its steps with their threads nested, and remembers the fold", () => {
		const { row, onOpen } = renderRow(runningRun())
		fireEvent.click(within(row).getByTestId("automation-row-fold"))
		const steps = within(row).getByTestId("automation-run-steps")
		expect(within(steps).getByTestId("automation-run-step-plan")).toHaveTextContent("Plan APlan B")
		expect(within(steps).getByTestId("automation-run-step-review")).toBeInTheDocument()
		expect(within(row).queryByTestId("automation-run-pills")).not.toBeInTheDocument()
		fireEvent.click(within(steps).getByTitle("Open Plan B"))
		expect(onOpen).toHaveBeenCalledWith("t-plan-b")
		expect(onOpen).toHaveBeenCalledTimes(1)
		expect(JSON.parse(localStorage.getItem("automations.rowFolds") ?? "{}")).toEqual({ "run-a": true })
	})

	it("a For each step lists its items with the step each is on", () => {
		const run = eachRun()
		const { row } = renderRow(run)
		expect(within(row).getByTestId("automation-pill-tickets")).toHaveTextContent("2/3")
		fireEvent.click(within(row).getByTestId("automation-row-fold"))
		expect(within(row).getByTestId("automation-run-step-tickets")).toHaveTextContent("P-3· Build")
	})

	it("waiting at Ask you: the question with its options inline, answered from the row", async () => {
		const { row, onOpen } = renderRow(askingRun())
		expect(row).toHaveTextContent("Needs you: Which plan should Build follow?")
		const options = within(row).getAllByTestId("automation-run-option")
		expect(options.map((option) => option.textContent)).toEqual(["Plan A", "Plan B"])
		fireEvent.click(options[1])
		await waitFor(() =>
			expect(mocks.answer).toHaveBeenCalledWith(
				expect.objectContaining({ runId: "run-b", stepId: "pick", text: "Plan B", choice: true }),
			),
		)
		expect(onOpen).not.toHaveBeenCalled()
		fireEvent.click(within(row).getByTestId("automation-run-answer"))
		expect(onOpen).toHaveBeenCalledWith("auto-run-b")
		expect(takeAutomationJump("auto-run-b")).toBe("composer")
	})

	it("says why an answer didn't go through", async () => {
		mocks.answer.mockRejectedValueOnce(new Error("Answering automations from here isn't built yet."))
		const { row } = renderRow(askingRun())
		fireEvent.click(within(row).getAllByTestId("automation-run-option")[0])
		expect(await within(row).findByRole("alert")).toHaveTextContent("isn't built yet")
	})

	it("answers a step thread's question through answerStepQuestion; Answer… opens that thread", async () => {
		const { row, onOpen } = renderRow(threadQuestionRun())
		expect(row).toHaveTextContent("Needs you: Use the v2 client?")
		fireEvent.click(within(row).getByText("No, keep v1"))
		await waitFor(() =>
			expect(mocks.answerStep).toHaveBeenCalledWith(
				expect.objectContaining({ runId: "run-c", threadId: "t-build", text: "No, keep v1" }),
			),
		)
		fireEvent.click(within(row).getByTestId("automation-run-answer"))
		expect(onOpen).toHaveBeenCalledWith("t-build")
	})

	it("only offers Go to it for a tool approval", () => {
		const { row, onOpen } = renderRow(approvalRun())
		expect(row).toHaveTextContent("Needs you: Approve an edit to src/app.ts")
		expect(within(row).queryByTestId("automation-run-option")).not.toBeInTheDocument()
		fireEvent.click(within(row).getByTestId("automation-run-go"))
		expect(onOpen).toHaveBeenCalledWith("t-build")
	})

	it("shows More… after four options", () => {
		const run = askingRun()
		run.steps[2].choices = ["One", "Two", "Three", "Four", "Five"]
		const { row } = renderRow(run)
		expect(within(row).getAllByTestId("automation-run-option")).toHaveLength(4)
		expect(within(row).getByText("More…")).toBeInTheDocument()
	})

	it("failed: where and why in one line, the fix and Retry", async () => {
		const { row } = renderRow(failedRun())
		const line = within(row).getByTestId("automation-run-failed")
		expect(line).toHaveTextContent("Failed at Build: The model limit was reached.")
		expect(within(line).getByTestId("run-fix-models")).toBeInTheDocument()
		fireEvent.click(within(line).getByTestId("automation-run-retry"))
		await waitFor(() => expect(mocks.resume).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-e" })))
	})

	it("paused: after which step, with Resume", async () => {
		const { row } = renderRow(pausedRun())
		expect(within(row).getByTestId("automation-run-paused")).toHaveTextContent("Paused after Plan")
		fireEvent.click(within(row).getByTestId("automation-run-resume"))
		await waitFor(() => expect(mocks.resume).toHaveBeenCalled())
	})

	it("done: an Output chip that opens the output and copies it", async () => {
		const writeText = vi.fn(async () => {})
		Object.assign(navigator, { clipboard: { writeText } })
		mocks.readOutput.mockResolvedValue({ value: "the whole output" })
		const { row, onOpen } = renderRow(doneRun())
		const chip = within(row).getByTestId("automation-output-chip")
		fireEvent.click(within(chip).getByText("Output"))
		expect(onOpen).toHaveBeenCalledWith("auto-run-g")
		expect(takeAutomationJump("auto-run-g")).toBe("output")
		fireEvent.click(within(chip).getByLabelText("Copy the final output"))
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("the whole output"))
		expect(mocks.readOutput).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-g", stepId: "@output" }))
	})

	it("⋯ menu: Pause, Stop, disabled Retry with why, and Delete through the host's confirm", async () => {
		mocks.pause.mockRejectedValueOnce(new Error("Pausing automations isn't built yet."))
		mocks.deleteTasks.mockResolvedValue({})
		const { row } = renderRow(runningRun())
		fireEvent.click(within(row).getByTestId("automation-run-menu-button"))
		const menu = await screen.findByTestId("automation-run-menu")
		expect(within(menu).getByText("Retry").closest("button")).toBeDisabled()
		expect(menu).toHaveTextContent("It's still going. Stop it or wait for it to end.")
		expect(within(menu).getByTestId("automation-run-delete")).toHaveAttribute(
			"title",
			"Deletes the automation and its 4 step threads and stops its run.",
		)
		fireEvent.click(within(menu).getByText("Pause"))
		expect(await within(row).findByRole("alert")).toHaveTextContent("Pausing automations isn't built yet.")
		fireEvent.click(within(row).getByTestId("automation-run-menu-button"))
		fireEvent.click(within(await screen.findByTestId("automation-run-menu")).getByTestId("automation-run-delete"))
		expect(mocks.deleteTasks).toHaveBeenCalledWith(expect.objectContaining({ value: ["auto-run-a"] }))
	})

	it("says when its run isn't loaded", () => {
		const run = runningRun()
		render(<AutomationThreadRow history={[]} item={automationItem(run)} onOpen={vi.fn()} runs={[]} />)
		expect(screen.getByTestId("automation-row-no-run")).toHaveTextContent("/ticket-to-pr · its run isn’t loaded")
	})
})
