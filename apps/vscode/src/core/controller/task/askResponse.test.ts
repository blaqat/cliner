import type { AskResponseRequest } from "@shared/proto/cline/task"
import { describe, expect, it, vi } from "vitest"
import type { Controller } from ".."
import { askResponse } from "./askResponse"

describe("askResponse", () => {
	it("hands an automation thread's send to the thread it came from, whatever is focused by then", async () => {
		const handleWebviewAskResponse = vi.fn()
		const submitAutomationResponse = vi.fn(async (threadId: string) => threadId === "auto-root")
		const controller = {
			task: { taskId: "other-thread", handleWebviewAskResponse },
			submitAutomationResponse,
		} as unknown as Controller
		await askResponse(controller, {
			taskId: "auto-root",
			responseType: "messageResponse",
			text: "Add this",
			images: ["shot.png"],
			files: [],
			decisionId: "",
		} as unknown as AskResponseRequest)
		expect(submitAutomationResponse).toHaveBeenCalledWith(
			"auto-root",
			expect.objectContaining({ text: "Add this", images: ["shot.png"] }),
			undefined,
			undefined,
		)
		expect(handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("turns an automation thread's failure into a rejection, so the draft goes back to the composer", async () => {
		const controller = {
			task: { taskId: "auto-root", handleWebviewAskResponse: vi.fn() },
			submitAutomationResponse: vi.fn(async () => {
				throw new Error("This automation has ended.")
			}),
		} as unknown as Controller
		await expect(
			askResponse(controller, {
				taskId: "auto-root",
				responseType: "messageResponse",
				text: "Late",
				images: [],
				files: [],
				decisionId: "",
			} as unknown as AskResponseRequest),
		).rejects.toThrow("has ended")
	})
})
