import { StringRequest } from "@shared/proto/cline/common"
import { describe, expect, it, vi } from "vitest"
import { deleteAutomationThread } from "./deleteAutomationThread"

const controllerFor = (description: string | undefined) => ({
	describeAutomationDeletion: vi.fn(async () => description),
	deleteTasksFromState: vi.fn(async () => []),
	postStateToWebview: vi.fn(async () => {}),
})

describe("deleteAutomationThread", () => {
	it("deletes an automation thread the way Delete does, without the native dialog", async () => {
		const controller = controllerFor("Deletes the automation and its 2 step threads.")
		await deleteAutomationThread(controller as never, StringRequest.create({ value: "auto-1" }))
		expect(controller.deleteTasksFromState).toHaveBeenCalledWith(["auto-1"])
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("refuses any other thread: those still confirm through deleteTasksWithIds", async () => {
		const controller = controllerFor(undefined)
		await expect(deleteAutomationThread(controller as never, StringRequest.create({ value: "plain" }))).rejects.toThrow(
			"isn't an automation thread",
		)
		expect(controller.deleteTasksFromState).not.toHaveBeenCalled()
	})
})
