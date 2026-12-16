import type { AutomationRun } from "@shared/automations"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { openInNewPane } from "@/components/panes/paneStore"
import { focusedPaneLocation, setUpPanes } from "@/components/panes/paneTestUtils"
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
	deleteThread: vi.fn(),
	settled: vi.fn(),
	navigate: vi.fn(),
	currentTaskItem: undefined as { id: string } | undefined,
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		taskHistory: [],
		navigateToTaskGroup: vi.fn(),
		navigateToSettings: vi.fn(),
		currentTaskItem: mocks.currentTaskItem,
	}),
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
		deleteAutomationThread: (request: unknown) => mocks.deleteThread(request),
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
		expect(within(steps).getByTestId("automation-run-step-plan")).toHaveTextContent("Plan A")
		// Threads together hang off one bracket under their step.
		const together = within(steps).getByTestId("automation-run-together-plan")
		expect(together).toHaveTextContent("Plan APlan B")
		expect(within(steps).getByTestId("automation-run-step-plan")).toHaveTextContent("2 threads side by side")
		expect(within(steps).queryByTestId("automation-run-together-research")).not.toBeInTheDocument()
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

	it("a finished For each still lists its items when unfolded", () => {
		const run = eachRun()
		run.status = "done"
		run.steps[0] = {
			...run.steps[0],
			status: "done",
			items: run.steps[0].items?.map((item) => ({ ...item, status: "done" as const, at: undefined })),
		}
		const { row } = renderRow(run)
		fireEvent.click(within(row).getByTestId("automation-row-fold"))
		const step = within(row).getByTestId("automation-run-step-tickets")
		expect(step).toHaveTextContent("P-1")
		expect(step).toHaveTextContent("P-3")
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

	it("stopped: where and why, with Resume", async () => {
		const run = failedRun()
		run.status = "stopped"
		run.error = "VS Code closed while it ran. Resume to go on."
		run.steps[2] = { ...run.steps[2], status: "stopped", threads: [] }
		const { row, onOpen } = renderRow(run)
		const line = within(row).getByTestId("automation-run-stopped")
		expect(line).toHaveTextContent("Stopped at Build: VS Code closed while it ran. Resume to go on.")
		fireEvent.click(within(line).getByTestId("automation-run-resume"))
		await waitFor(() => expect(mocks.resume).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-e" })))
		expect(onOpen).not.toHaveBeenCalled()
	})

	it("a long, technical failure reads short, with Details for all of it", () => {
		const run = failedRun()
		run.steps[2].threads[0].error = "mock failure FAIL (HTTP 500 from POST http://127.0.0.1:18721/team/openai/responses)"
		run.steps[2].threads[0].fix = undefined
		const { row, onOpen } = renderRow(run)
		const line = within(row).getByTestId("automation-run-failed")
		expect(line).toHaveTextContent("Failed at Build: mock failure FAIL (HTTP 500)")
		expect(line).not.toHaveTextContent("127.0.0.1")
		fireEvent.click(within(line).getByTestId("automation-failure-details"))
		expect(line).toHaveTextContent("http://127.0.0.1:18721/team/openai/responses")
		expect(onOpen).not.toHaveBeenCalled()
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

	it("⋯ menu: Pause, Stop, disabled Retry with why, and Delete… confirmed in place, naming the step threads", async () => {
		mocks.pause.mockRejectedValueOnce(new Error("Pausing automations isn't built yet."))
		mocks.deleteThread.mockResolvedValue({})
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
		// No native dialog: an inline confirm that names what goes.
		expect(mocks.deleteTasks).not.toHaveBeenCalled()
		const confirm = within(row).getByTestId("automation-delete-confirm")
		expect(confirm).toHaveTextContent("Delete “Ticket to PR · P-12” and its 4 step threads? Its run stops first.")
		expect(within(confirm).getByTestId("automation-delete-steps")).toHaveTextContent("Research")
		expect(within(confirm).getByTestId("automation-delete-steps")).toHaveTextContent("Plan B")
		fireEvent.click(within(confirm).getByTestId("automation-delete-confirm-button"))
		await waitFor(() => expect(mocks.deleteThread).toHaveBeenCalledWith(expect.objectContaining({ value: "auto-run-a" })))
		await waitFor(() => expect(within(row).queryByTestId("automation-delete-confirm")).not.toBeInTheDocument())
	})

	it("shows one delete confirm at a time; Cancel and Esc close it, and a failure says why in place", async () => {
		const a = runningRun()
		const b = doneRun()
		const history = [automationItem(a), automationItem(b), ...stepItems(a), ...stepItems(b)]
		setAutomationRunsForTest([a, b])
		render(
			<>
				<AutomationThreadRow history={history} item={automationItem(a)} onOpen={vi.fn()} run={a} runs={[a, b]} />
				<AutomationThreadRow history={history} item={automationItem(b)} onOpen={vi.fn()} run={b} runs={[a, b]} />
			</>,
		)
		const [rowA, rowB] = screen.getAllByTestId("automation-thread-row")
		const askDelete = async (row: HTMLElement) => {
			fireEvent.click(within(row).getByTestId("automation-run-menu-button"))
			await waitFor(() => expect(screen.getAllByTestId("automation-run-menu")).toHaveLength(1))
			fireEvent.click(within(screen.getByTestId("automation-run-menu")).getByTestId("automation-run-delete"))
			await waitFor(() => expect(screen.queryByTestId("automation-run-menu")).not.toBeInTheDocument())
		}
		await askDelete(rowA)
		await askDelete(rowA)
		expect(screen.getAllByTestId("automation-delete-confirm")).toHaveLength(1)
		await askDelete(rowB)
		expect(within(rowA).queryByTestId("automation-delete-confirm")).not.toBeInTheDocument()
		const confirm = within(rowB).getByTestId("automation-delete-confirm")
		mocks.deleteThread.mockRejectedValueOnce(new Error("The thread changed in another window. Try again."))
		fireEvent.click(within(confirm).getByTestId("automation-delete-confirm-button"))
		expect(await within(confirm).findByTestId("automation-delete-error")).toHaveTextContent(
			"Couldn’t delete: The thread changed in another window. Try again.",
		)
		fireEvent.keyDown(confirm, { key: "Escape" })
		expect(screen.queryByTestId("automation-delete-confirm")).not.toBeInTheDocument()
		await askDelete(rowB)
		fireEvent.click(within(screen.getByTestId("automation-delete-confirm")).getByText("Cancel"))
		expect(screen.queryByTestId("automation-delete-confirm")).not.toBeInTheDocument()
	})

	it("two runs of one automation read apart: values the title doesn't show, else the start time", () => {
		const a = runningRun("run-1")
		const b = runningRun("run-2")
		a.title = b.title = "QA ask"
		a.values = { topic: "orchids" }
		b.values = { topic: "ferns" }
		const history = [automationItem(a), automationItem(b)]
		setAutomationRunsForTest([a, b])
		render(
			<>
				<AutomationThreadRow history={history} item={automationItem(a)} onOpen={vi.fn()} run={a} runs={[a, b]} />
				<AutomationThreadRow history={history} item={automationItem(b)} onOpen={vi.fn()} run={b} runs={[a, b]} />
			</>,
		)
		expect(screen.getAllByTestId("automation-row-secondary").map((node) => node.textContent)).toEqual(["orchids", "ferns"])
	})

	it("says when its run isn't loaded", () => {
		const run = runningRun()
		render(<AutomationThreadRow history={[]} item={automationItem(run)} onOpen={vi.fn()} runs={[]} />)
		expect(screen.getByTestId("automation-row-no-run")).toHaveTextContent("/ticket-to-pr · its run isn’t loaded")
	})
})

describe("AutomationThreadRow › panes", () => {
	beforeEach(() => {
		setUpPanes()
		mocks.currentTaskItem = undefined
	})

	it("right-clicking a step's thread offers Open in new pane, without opening it here", () => {
		const { row, onOpen } = renderRow(runningRun())
		fireEvent.click(within(row).getByTestId("automation-row-fold"))
		fireEvent.contextMenu(within(row).getByTitle("Open Plan B"))
		fireEvent.click(within(screen.getByTestId("row-context-menu")).getByTestId("open-in-new-pane"))
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: "t-plan-b" })
		expect(onOpen).not.toHaveBeenCalled()
	})

	it("marks a step thread open in another pane", () => {
		openInNewPane({ kind: "thread", id: "t-plan-b" }, { focus: false })
		const { row } = renderRow(runningRun())
		fireEvent.click(within(row).getByTestId("automation-row-fold"))
		expect(within(row).getByTitle("Open Plan B · Open in another pane")).toHaveAttribute("data-in-other-pane", "true")
		expect(within(row).getByTitle("Open Plan A")).not.toHaveAttribute("data-in-other-pane")
		expect(within(row).getByTitle("Open Plan B · Open in another pane").className).toContain("bg-selection/15")
	})

	it("gives the step thread on screen the active mark (left bar and selection)", () => {
		mocks.currentTaskItem = { id: "t-plan-a" }
		openInNewPane({ kind: "thread", id: "t-plan-b" }, { focus: false })
		const { row } = renderRow(runningRun())
		fireEvent.click(within(row).getByTestId("automation-row-fold"))
		const active = within(row).getByTitle("Open Plan A")
		expect(active).toHaveAttribute("aria-current", "true")
		expect(active.className).toContain("bg-selection/40")
		expect(active.className).toContain("shadow-[inset_2px_0_0_var(--vscode-focusBorder)]")
		expect(within(row).getByTitle("Open Plan B · Open in another pane").className).not.toContain("inset_2px")
	})
})
