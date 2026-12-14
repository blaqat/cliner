import { type AutomationDefinition, type AutomationTogetherStep, blankThread, validateAutomation } from "@shared/automations"
import { describe, expect, it } from "vitest"
import { ticketToPr } from "../../../../../src/sdk/automations/automation-fixtures"
import { shipTickets } from "./fixtures"
import { type CanvasBox, dataEdgePath, layoutAutomation, STACK_AT_MOST } from "./layout"
import { INPUTS_KEY, OUTPUT_KEY } from "./model"

const bottom = (box: CanvasBox) => box.y + box.height

describe("layoutAutomation", () => {
	it("the fixtures are valid automations", () => {
		expect(validateAutomation(ticketToPr())).toEqual([])
		expect(validateAutomation(shipTickets())).toEqual([])
	})

	it("lays out top to bottom: Inputs, every step and member, Output, with a + on every gap", () => {
		const layout = layoutAutomation(ticketToPr(), 340)
		expect(layout.nodes.map((node) => node.key)).toEqual([
			INPUTS_KEY,
			"task",
			"research",
			"plan",
			"plan-a",
			"plan-b",
			"pick",
			"build",
			OUTPUT_KEY,
		])
		const { boxes } = layout
		for (const [above, below] of [
			[INPUTS_KEY, "task"],
			["task", "research"],
			["research", "plan"],
			["plan-b", "pick"],
			["pick", "build"],
			["build", OUTPUT_KEY],
		])
			expect(boxes[below].y).toBeGreaterThan(bottom(boxes[above]))
		// One "+" per place a step can go, in order, each between the nodes it sits between.
		expect(layout.handles.map((handle) => handle.index)).toEqual([0, 1, 2, 3, 4, 5])
		const research = layout.handles[1]
		expect(research.y).toBeGreaterThan(bottom(boxes.task))
		expect(research.y).toBeLessThan(boxes.research.y)
		expect(layout.height).toBeGreaterThan(bottom(boxes[OUTPUT_KEY]))
	})

	it("fits the width with gutters, and centers a capped column when wide", () => {
		const narrow = layoutAutomation(ticketToPr(), 340)
		expect(narrow.column).toEqual({ x: 16, width: 308 })
		expect(narrow.boxes.research).toMatchObject({ x: 16, width: 308 })
		const wide = layoutAutomation(ticketToPr(), 1200)
		expect(wide.column.width).toBe(640)
		expect(wide.column.x).toBe(280)
	})

	it("stacks together members with a bracket at sidebar widths, and puts them side by side when wide", () => {
		const narrow = layoutAutomation(ticketToPr(), STACK_AT_MOST)
		expect(narrow.stacked).toBe(true)
		const a = narrow.boxes["plan-a"]
		const b = narrow.boxes["plan-b"]
		expect(b.y).toBeGreaterThan(bottom(a))
		expect(a.x).toBeGreaterThan(narrow.column.x)
		expect(narrow.edges.map((edge) => edge.key)).toEqual(expect.arrayContaining(["plan:fork", "plan:bracket", "plan:join"]))
		// Stacked, the choices don't get member edges: the join runs on to the Ask you.
		expect(narrow.edges.filter((edge) => edge.kind === "choice")).toEqual([])
		expect(narrow.chipColumns).toEqual({})

		const wide = layoutAutomation(ticketToPr(), 700)
		expect(wide.stacked).toBe(false)
		expect(wide.boxes["plan-a"].y).toBe(wide.boxes["plan-b"].y)
		expect(wide.boxes["plan-b"].x).toBeGreaterThan(wide.boxes["plan-a"].x + wide.boxes["plan-a"].width)
		expect(wide.edges.filter((edge) => edge.key.endsWith(":fork")).map((edge) => edge.key)).toEqual([
			"plan-a:fork",
			"plan-b:fork",
		])
	})

	it("runs each member into its choice chip when the next Ask you picks between them", () => {
		const layout = layoutAutomation(ticketToPr(), 700)
		const choices = layout.edges.filter((edge) => edge.kind === "choice")
		expect(choices.map((edge) => edge.key)).toEqual(["plan-a:choice", "plan-b:choice"])
		expect(layout.chipColumns).toEqual({ pick: 2 })
		// No join: the members end in the chips, at the Ask you's top edge.
		expect(layout.edges.some((edge) => edge.key.endsWith(":join"))).toBe(false)
		expect(layout.edges.some((edge) => edge.key === "pick:in")).toBe(false)
		for (const edge of choices) expect(edge.d.endsWith(`V ${layout.boxes.pick.y}`)).toBe(true)
		// Chip x's are spread across the card: the first left of center, the second right.
		const chipX = (d: string) => Number(/H (\d+(?:\.\d+)?) V \d+$/.exec(d)?.[1])
		const center = layout.boxes.pick.x + layout.boxes.pick.width / 2
		expect(chipX(choices[0].d)).toBeLessThan(center)
		expect(chipX(choices[1].d)).toBeGreaterThan(center)
	})

	it("joins the members when what follows isn't their Ask you", () => {
		const definition = ticketToPr()
		const pick = definition.steps[3]
		if (pick.kind !== "checkpoint") throw new Error("fixture changed")
		definition.steps[3] = { ...pick, choicesFrom: "", choices: ["Go"] }
		const layout = layoutAutomation(definition, 700)
		expect(layout.edges.filter((edge) => edge.kind === "choice")).toEqual([])
		expect(layout.edges.map((edge) => edge.key)).toEqual(expect.arrayContaining(["plan-a:join", "plan-b:join", "pick:in"]))
	})

	it("wraps many members into rows, routing the second row through a channel between columns", () => {
		const definition = ticketToPr()
		const plan = definition.steps[2] as AutomationTogetherStep
		plan.threads = ["a", "b", "c", "d", "e"].map((id) => blankThread(`plan-${id}`, `Plan ${id}`))
		const layout = layoutAutomation(definition, 700)
		const rows = [...new Set(plan.threads.map((thread) => layout.boxes[thread.id].y))]
		expect(rows).toHaveLength(2)
		expect(layout.boxes["plan-e"].y).toBeGreaterThan(bottom(layout.boxes["plan-a"]))
		const fork = layout.edges.find((edge) => edge.key === "plan-e:fork")
		// Down to the first row's bus, over to the channel, down to the second row's bus, over and down.
		expect(fork?.d.match(/V/g)).toHaveLength(3)
		for (const thread of plan.threads) {
			const box = layout.boxes[thread.id]
			expect(box.x).toBeGreaterThanOrEqual(layout.column.x)
			expect(box.x + box.width).toBeLessThanOrEqual(layout.column.x + layout.column.width)
		}
	})

	it("frames the steps after For each, with the last + inside the frame and Output after it", () => {
		const layout = layoutAutomation(shipTickets(), 340)
		expect(layout.frames).toHaveLength(1)
		const frame = layout.frames[0]
		expect(frame.key).toBe("each")
		const inside = (box: CanvasBox) =>
			box.x > frame.x &&
			box.x + box.width < frame.x + frame.width &&
			box.y > frame.y &&
			bottom(box) < frame.y + frame.height
		for (const key of ["each", "research", "plan", "plan-a", "plan-b", "pick", "build", "review"])
			expect(inside(layout.boxes[key])).toBe(true)
		expect(inside(layout.boxes.triage)).toBe(false)
		expect(layout.boxes[OUTPUT_KEY].y).toBeGreaterThan(frame.y + frame.height)
		const last = layout.handles.at(-1)
		expect(last?.index).toBe(7)
		expect(last && last.y < frame.y + frame.height && last.y > bottom(layout.boxes.review)).toBe(true)
		// The "+" before For each is outside the frame; the one after it, inside.
		expect(layout.handles[1].y).toBeLessThan(frame.y)
		expect(layout.handles[2].y).toBeGreaterThan(frame.y)
	})

	it("draws a dashed back-edge from an Ask you to the thread its answers go to", () => {
		const layout = layoutAutomation(shipTickets(), 340)
		const back = layout.edges.filter((edge) => edge.kind === "back")
		expect(back.map((edge) => edge.key)).toEqual(["review:back"])
		const review = layout.boxes.review
		const build = layout.boxes.build
		expect(back[0].d.startsWith(`M ${review.x + review.width} `)).toBe(true)
		expect(back[0].d.endsWith(`H ${build.x + build.width}`)).toBe(true)
		expect(back[0].arrow).toBeTruthy()
		expect(layout.labels).toEqual([expect.objectContaining({ key: "review:back", text: "answers go back" })])
		// It runs in the right gutter, inside the canvas.
		const gutterX = Number(/H (\d+) V/.exec(back[0].d)?.[1])
		expect(gutterX).toBeGreaterThan(layout.column.x + layout.column.width)
		expect(gutterX).toBeLessThan(layout.width)
	})

	it("uses measured heights, and moves everything below an inline inspector down", () => {
		const base = layoutAutomation(ticketToPr(), 340)
		const taller = layoutAutomation(ticketToPr(), 340, { heights: { research: base.boxes.research.height + 40 } })
		expect(taller.boxes.plan.y - base.boxes.plan.y).toBe(40)
		expect(taller.boxes.task.y).toBe(base.boxes.task.y)

		const open = layoutAutomation(ticketToPr(), 340, { inspector: { key: "research", height: 200 } })
		expect(open.inspector).toMatchObject({ x: base.boxes.research.x, width: base.boxes.research.width, height: 200 })
		expect(open.inspector?.y).toBeGreaterThan(bottom(open.boxes.research))
		expect(open.boxes.plan.y).toBeGreaterThan((open.inspector?.y ?? 0) + 200)
		expect(open.boxes.plan.y - base.boxes.plan.y).toBe(214)
	})

	it("puts an inspector for a member under its row when side by side", () => {
		const open = layoutAutomation(ticketToPr(), 700, { inspector: { key: "plan-b", height: 120 } })
		const row = Math.max(bottom(open.boxes["plan-a"]), bottom(open.boxes["plan-b"]))
		expect(open.inspector?.y).toBeGreaterThan(row)
		expect(open.inspector?.width).toBe(open.column.width)
		expect(open.boxes.pick.y).toBeGreaterThan((open.inspector?.y ?? 0) + 120)
	})

	it("leaves room for output ports under a card", () => {
		const plain = layoutAutomation(ticketToPr(), 340)
		const definition: AutomationDefinition = ticketToPr()
		const research = definition.steps[1]
		if (research.kind !== "thread") throw new Error("fixture changed")
		research.outputs = [{ name: "summary", description: "A summary" }]
		const ported = layoutAutomation(definition, 340)
		expect(ported.boxes.plan.y - plain.boxes.plan.y).toBe(8)
	})

	it("lays out an empty automation as Inputs, a +, and Output", () => {
		const layout = layoutAutomation({ name: "", title: "", description: "", arguments: [], steps: [] }, 0)
		expect(layout.nodes.map((node) => node.key)).toEqual([INPUTS_KEY, OUTPUT_KEY])
		expect(layout.handles.map((handle) => handle.index)).toEqual([0])
		expect(layout.width).toBe(240)
	})
})

describe("dataEdgePath", () => {
	const column = { x: 16 }
	it("connects cards at the column's left edge on their left sides, through the gutter", () => {
		const path = dataEdgePath(
			{ key: "a", x: 16, y: 0, width: 300, height: 50 },
			{ key: "b", x: 26, y: 200, width: 280, height: 60 },
			column,
		)
		expect(path.d.startsWith("M 16 14 C ")).toBe(true)
		expect(path.d.endsWith(", 26 214")).toBe(true)
		const controlX = Number(/C (-?\d+)/.exec(path.d)?.[1])
		expect(controlX).toBeLessThan(16)
		expect(path.arrow).toBe("M 21 210.5 L 26 214 L 21 217.5")
	})

	it("connects a member further right at its bottom and top", () => {
		const path = dataEdgePath(
			{ key: "a", x: 200, y: 100, width: 150, height: 50 },
			{ key: "b", x: 400, y: 300, width: 150, height: 50 },
			column,
		)
		expect(path.d.startsWith("M 275 150 ")).toBe(true)
		expect(path.d.endsWith(", 475 300")).toBe(true)
		expect(path.arrow).toBe("M 471.5 295 L 475 300 L 478.5 295")
	})
})
