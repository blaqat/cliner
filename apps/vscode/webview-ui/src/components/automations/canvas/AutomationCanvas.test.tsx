import { type AutomationDefinition, validateAutomation } from "@shared/automations"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { ticketToPr } from "../../../../../src/sdk/automations/automation-fixtures"
import { AutomationCanvas } from "./AutomationCanvas"
import { shipTickets } from "./fixtures"

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ modelSettings: undefined, navigateToSettings: vi.fn() }),
}))

// The add-step menu is a Radix popover, which measures itself.
beforeAll(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class ResizeObserver {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
})

let latest: AutomationDefinition
function Harness({ initial }: { initial: AutomationDefinition }) {
	const [definition, setDefinition] = useState(initial)
	latest = definition
	return <AutomationCanvas definition={definition} issues={validateAutomation(definition)} onChange={setDefinition} />
}

const card = (key: string) =>
	key === "@inputs"
		? screen.getByTestId("builder-node-inputs")
		: key === "@output"
			? screen.getByTestId("builder-node-output")
			: screen.getByTestId(`builder-step-${key}`)
const key = (element: Element, name: string, options: Partial<KeyboardEventInit> = {}) =>
	fireEvent.keyDown(element, { key: name, ...options })
const ids = () => latest.steps.map((step) => step.id)

describe("AutomationCanvas", () => {
	it("is a tree: one tab stop, and arrows, Home and End move the selection", () => {
		render(<Harness initial={ticketToPr()} />)
		const tree = screen.getByRole("tree", { name: "Automation steps" })
		const items = within(tree).getAllByRole("treeitem")
		expect(items.map((item) => item.getAttribute("data-node-key"))).toEqual([
			"@inputs",
			"task",
			"research",
			"plan",
			"plan-a",
			"plan-b",
			"pick",
			"build",
			"@output",
		])
		expect(items.filter((item) => item.tabIndex === 0)).toEqual([card("@inputs")])
		expect(card("plan-a")).toHaveAttribute("aria-level", "2")

		card("@inputs").focus()
		key(card("@inputs"), "ArrowDown")
		expect(card("task")).toHaveAttribute("aria-selected", "true")
		expect(card("task")).toHaveFocus()
		expect(card("task").tabIndex).toBe(0)
		expect(card("@inputs").tabIndex).toBe(-1)
		key(card("task"), "End")
		expect(card("@output")).toHaveFocus()
		key(card("@output"), "ArrowUp")
		expect(card("build")).toHaveFocus()
		key(card("build"), "Home")
		expect(card("@inputs")).toHaveFocus()
	})

	it("moves into a together's threads with → and back out with ←", () => {
		render(<Harness initial={ticketToPr()} />)
		card("plan").focus()
		key(card("plan"), "ArrowRight")
		expect(card("plan-a")).toHaveFocus()
		key(card("plan-a"), "ArrowRight")
		expect(card("plan-b")).toHaveFocus()
		key(card("plan-b"), "ArrowLeft")
		key(card("plan-a"), "ArrowLeft")
		expect(card("plan")).toHaveFocus()
	})

	it("Enter opens the inspector with focus in it, Esc closes it and returns to the node", () => {
		render(<Harness initial={ticketToPr()} />)
		card("research").focus()
		key(card("research"), "Enter")
		const inspector = screen.getByTestId("builder-inspector")
		expect(inspector).toHaveAccessibleName("Edit Research {{ticket}}")
		expect(screen.getByTestId("builder-title-research")).toHaveFocus()
		key(screen.getByTestId("builder-title-research"), "Escape")
		expect(screen.queryByTestId("builder-inspector")).not.toBeInTheDocument()
		expect(card("research")).toHaveFocus()
		// Clicking a node selects it and opens it too.
		fireEvent.click(card("@output"))
		expect(screen.getByTestId("builder-output")).toBeInTheDocument()
		key(card("@output"), "Escape")
		expect(screen.queryByTestId("builder-inspector")).not.toBeInTheDocument()
	})

	it("reorders with Alt+arrows, and says why when it can't", () => {
		render(<Harness initial={ticketToPr()} />)
		card("research").focus()
		key(card("research"), "ArrowDown", { altKey: true })
		expect(ids()).toEqual(["task", "plan", "research", "pick", "build"])
		expect(card("research")).toHaveFocus()
		key(card("research"), "ArrowUp", { altKey: true })
		key(card("research"), "ArrowUp", { altKey: true })
		expect(ids()).toEqual(["task", "research", "plan", "pick", "build"])
		expect(screen.getByTestId("builder-notice")).toHaveTextContent("Open a task runs first")
		card("plan-b").focus()
		key(card("plan-b"), "ArrowLeft", { altKey: true })
		const plan = latest.steps[2]
		expect(plan.kind === "together" && plan.threads.map((thread) => thread.id)).toEqual(["plan-b", "plan-a"])
	})

	it("Delete removes the node with an inline Undo (button or ⌘/Ctrl+Z)", () => {
		render(<Harness initial={ticketToPr()} />)
		card("research").focus()
		key(card("research"), "Delete")
		expect(ids()).toEqual(["task", "plan", "pick", "build"])
		expect(card("plan")).toHaveFocus()
		expect(screen.getByTestId("builder-undo")).toHaveTextContent("Deleted “Research {{ticket}}”")
		key(card("plan"), "z", { ctrlKey: true })
		expect(ids()).toEqual(["task", "research", "plan", "pick", "build"])
		expect(card("research")).toHaveFocus()
		expect(screen.queryByTestId("builder-undo")).not.toBeInTheDocument()

		key(card("research"), "Backspace")
		fireEvent.click(within(screen.getByTestId("builder-undo")).getByRole("button", { name: "Undo" }))
		expect(ids()).toEqual(["task", "research", "plan", "pick", "build"])

		// A together keeps two threads; Inputs stays.
		card("plan-a").focus()
		key(card("plan-a"), "Delete")
		expect(screen.getByTestId("builder-notice")).toHaveTextContent("needs at least 2 threads")
		card("@inputs").focus()
		key(card("@inputs"), "Delete")
		expect(screen.getByTestId("builder-notice")).toHaveTextContent("Inputs can't be deleted")
	})

	it("adds a step from the + on an edge, at that place", async () => {
		render(<Harness initial={ticketToPr()} />)
		// Nothing goes before Open a task.
		expect(screen.queryByTestId("builder-insert-0")).not.toBeInTheDocument()
		expect(screen.getByTestId("builder-insert-2")).toHaveAccessibleName("Add a step after “Research {{ticket}}”")
		fireEvent.click(screen.getByTestId("builder-insert-2"))
		const menu = await screen.findByRole("menu", { name: "Add a step" })
		expect(within(menu).queryByText("Open a task")).not.toBeInTheDocument()
		await act(async () => fireEvent.click(within(menu).getByTestId("builder-add-checkpoint")))
		expect(ids()).toEqual(["task", "research", "pick-2", "plan", "pick", "build"])
		expect(screen.getByTestId("builder-inspector")).toHaveAccessibleName("Edit Ask you")
	})

	it("moves a step by dragging it onto an edge", () => {
		render(<Harness initial={ticketToPr()} />)
		fireEvent.dragStart(card("build"))
		// Its own edges and the one before Open a task aren't drop targets.
		expect(screen.queryByTestId("builder-drop-4")).not.toBeInTheDocument()
		expect(screen.queryByTestId("builder-drop-5")).not.toBeInTheDocument()
		expect(screen.queryByTestId("builder-drop-0")).not.toBeInTheDocument()
		fireEvent.dragOver(screen.getByTestId("builder-drop-1"))
		fireEvent.drop(screen.getByTestId("builder-drop-1"))
		expect(ids()).toEqual(["task", "build", "research", "plan", "pick"])
		expect(screen.queryByTestId("builder-drop-1")).not.toBeInTheDocument()
	})

	it("shows the For each frame, choice chips, where answers go, uses and problems", () => {
		const definition = shipTickets()
		render(<Harness initial={{ ...definition, output: "{{steps.nowhere}}" }} />)
		expect(card("each")).toHaveTextContent("For each item in {{steps.triage.list}}")
		expect(card("each")).toHaveTextContent("3 at once · finds each item's task by {{item}}")
		expect(card("each")).not.toHaveTextContent("usestriage.listitem")
		expect(card("research")).toHaveAttribute("aria-level", "2")
		expect(screen.getByTestId("builder-choices-pick")).toHaveTextContent("Plan APlan B")
		expect(screen.getByTestId("builder-choices-review")).toHaveTextContent("Ship it")
		expect(card("review")).toHaveTextContent("Typed answers go back to Build {{item}}")
		expect(screen.getByText("answers go back")).toBeInTheDocument()
		expect(card("triage")).toHaveTextContent("tickets")
		expect(within(card("triage")).getByLabelText("Outputs: list")).toBeInTheDocument()
		expect(card("plan")).toHaveTextContent("usesitemresearch")
		// The final output's problem is on the Output node and in the summary, which selects it.
		expect(screen.getByTestId("builder-issues-@output")).toHaveTextContent("{{steps.nowhere}} isn't a step")
		fireEvent.click(screen.getByTestId("builder-problem-@output"))
		expect(screen.getByTestId("builder-output")).toHaveValue("{{steps.nowhere}}")
	})

	it("removing a choice argument leaves the next one's choices alone", () => {
		const definition = ticketToPr()
		render(
			<Harness
				initial={{
					...definition,
					arguments: [
						...definition.arguments,
						{ name: "env", kind: "choice", required: false, description: "", choices: ["staging", "prod"] },
						{ name: "size", kind: "choice", required: false, description: "", choices: ["small", "large"] },
					],
				}}
			/>,
		)
		fireEvent.click(card("@inputs"))
		fireEvent.click(screen.getByRole("button", { name: "Remove env" }))
		const survivor = within(screen.getByTestId("builder-arg-size")).getByLabelText("Choices")
		expect(survivor).toHaveValue("small, large")
		fireEvent.focus(survivor)
		fireEvent.blur(survivor)
		expect(latest.arguments.slice(2)).toEqual([
			{ name: "size", kind: "choice", required: false, description: "", choices: ["small", "large"] },
		])
	})

	it("says when an Ask you's choices source moved below it, and offers fixed choices", () => {
		render(<Harness initial={ticketToPr()} />)
		card("plan").focus()
		key(card("plan"), "ArrowDown", { altKey: true })
		expect(ids()).toEqual(["task", "research", "pick", "plan", "build"])
		fireEvent.click(card("pick"))
		expect(screen.getByTestId("builder-choices-from-pick")).toHaveValue("plan")
		expect(screen.getByTestId("builder-choices-missing-pick")).toHaveTextContent(
			"“Plan” runs after this step now, so its threads can't be the choices.",
		)
		fireEvent.click(screen.getByRole("button", { name: "use fixed choices" }))
		const pick = latest.steps[2]
		expect(pick.kind === "checkpoint" && pick.choicesFrom).toBe("")
		expect(screen.queryByTestId("builder-choices-missing-pick")).not.toBeInTheDocument()
		expect(validateAutomation(latest).filter((issue) => issue.at === "pick")).toEqual([])
	})

	it("removing a thread from a together's editor has the same Undo as Delete", () => {
		render(<Harness initial={ticketToPr()} />)
		fireEvent.click(card("plan"))
		fireEvent.click(screen.getByTestId("builder-add-member-plan"))
		const plan = () => {
			const step = latest.steps[2]
			return step.kind === "together" ? step.threads.map((thread) => thread.id) : []
		}
		expect(plan()).toEqual(["plan-a", "plan-b", "plan-c"])
		fireEvent.click(screen.getByRole("button", { name: "Remove Plan A" }))
		expect(plan()).toEqual(["plan-b", "plan-c"])
		// The together's editor stays open, and Undo brings the thread back with its settings.
		expect(screen.getByTestId("builder-inspector")).toBeInTheDocument()
		expect(screen.getByTestId("builder-undo")).toHaveTextContent("Deleted “Plan A”")
		fireEvent.click(within(screen.getByTestId("builder-undo")).getByRole("button", { name: "Undo" }))
		expect(plan()).toEqual(["plan-a", "plan-b", "plan-c"])
		const step = latest.steps[2]
		expect(step.kind === "together" && step.threads[0].model).toBe("Opus 5.5")
	})

	it("edits where an Ask you's typed answers go", () => {
		render(<Harness initial={shipTickets()} />)
		fireEvent.click(card("review"))
		const replyTo = screen.getByTestId("builder-reply-to-review")
		// Only earlier Prompt thread steps in the same item run.
		expect(
			within(replyTo)
				.getAllByRole("option")
				.map((option) => option.textContent),
		).toEqual(["The next steps", "Research {{item}}", "Build {{item}}"])
		fireEvent.change(replyTo, { target: { value: "" } })
		const review = latest.steps.at(-1)
		expect(review?.kind === "checkpoint" && review.replyTo).toBeUndefined()
		expect(screen.queryByText("answers go back")).not.toBeInTheDocument()
	})
})
