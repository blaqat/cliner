import { describe, expect, it } from "vitest"
import { ticketToPr } from "../../../../../src/sdk/automations/automation-fixtures"
import { insertStep, kindsAt, moveBlock, moveNodeBy, moveStep, removeNode } from "./edits"
import { canvasNodes } from "./model"

const ids = (definition: { steps: { id: string }[] }) => definition.steps.map((step) => step.id)
const node = (definition: ReturnType<typeof ticketToPr>, key: string) => {
	const found = canvasNodes(definition).find((candidate) => candidate.key === key)
	if (!found) throw new Error(`no node ${key}`)
	return found
}

describe("canvas edits", () => {
	it("offers Open a task only first and once, and For each only once", () => {
		const definition = ticketToPr()
		expect(kindsAt(definition, 0)).toEqual([])
		expect(kindsAt(definition, 2)).toEqual(["thread", "together", "checkpoint", "each"])
		const noTask = { ...definition, steps: definition.steps.slice(1) }
		expect(kindsAt(noTask, 0)).toEqual(["thread", "together", "checkpoint", "each", "task"])
		const withEach = insertStep(noTask, 1, "each").definition
		expect(kindsAt(withEach, 3)).toEqual(["thread", "together", "checkpoint"])
	})

	it("inserts a blank step at a gap with a fresh id", () => {
		const { definition, id } = insertStep(ticketToPr(), 2, "thread")
		expect(id).toBe("thread")
		expect(ids(definition)).toEqual(["task", "research", "thread", "plan", "pick", "build"])
	})

	it("moves a step into a gap, but never Open a task or anything before it", () => {
		const definition = ticketToPr()
		expect(ids(moveStep(definition, 4, 1))).toEqual(["task", "build", "research", "plan", "pick"])
		expect(ids(moveStep(definition, 1, 5))).toEqual(["task", "plan", "pick", "build", "research"])
		expect(moveStep(definition, 1, 2)).toBe(definition)
		expect(moveBlock(definition, 0, 3)).toBe("Open a task always runs first")
		expect(moveBlock(definition, 2, 0)).toMatch(/Open a task runs first/)
		expect(moveStep(definition, 2, 0)).toBe(definition)
	})

	it("moves a step or a member one place, and says why when it can't", () => {
		const definition = ticketToPr()
		const down = moveNodeBy(definition, node(definition, "research"), 1)
		expect("definition" in down && ids(down.definition)).toEqual(["task", "plan", "research", "pick", "build"])
		expect(moveNodeBy(definition, node(definition, "research"), -1)).toEqual({
			reason: "Open a task runs first; this step can go after it",
		})
		expect(moveNodeBy(definition, node(definition, "build"), 1)).toEqual({ reason: "It's already the last step" })
		const member = moveNodeBy(definition, node(definition, "plan-b"), -1)
		expect(
			"definition" in member &&
				member.definition.steps[2].kind === "together" &&
				member.definition.steps[2].threads.map((t) => t.id),
		).toEqual(["plan-b", "plan-a"])
		expect(moveNodeBy(definition, node(definition, "plan-a"), -1)).toEqual({ reason: "It's already the first thread" })
		expect(moveNodeBy(definition, node(definition, "@inputs"), 1)).toEqual({ reason: "Inputs doesn't move" })
	})

	it("deletes a step or a member, keeping a together at two threads", () => {
		const definition = ticketToPr()
		const removed = removeNode(definition, node(definition, "research"))
		expect("definition" in removed && ids(removed.definition)).toEqual(["task", "plan", "pick", "build"])
		expect("label" in removed && removed.label).toBe("Research {{ticket}}")
		expect(removeNode(definition, node(definition, "plan-a"))).toEqual({
			reason: "Threads together needs at least 2 threads. Delete the whole step from its header instead.",
		})
		expect(removeNode(definition, node(definition, "@output"))).toMatchObject({
			reason: expect.stringMatching(/can't be deleted/),
		})
	})
})
