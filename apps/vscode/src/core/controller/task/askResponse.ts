import { normalizeProvenance } from "@shared/composer-provenance"
import { Empty } from "@shared/proto/cline/common"
import { AskResponseRequest } from "@shared/proto/cline/task"
import { Logger } from "@/shared/services/Logger"
import { THREAD_NOT_FOCUSED } from "@/shared/thread-focus"
import { ClineAskResponse } from "../../../shared/WebviewMessage"
import { Controller } from ".."

/**
 * Handles a response from the webview for a previous ask operation
 *
 * @param controller The controller instance
 * @param request The request containing response type, optional text and optional images
 * @returns Empty response
 */
export async function askResponse(controller: Controller, request: AskResponseRequest): Promise<Empty> {
	try {
		const provenance = normalizeProvenance(request.provenance)
		// An automation thread's send goes to its run, bound to the thread it came from: focus may have
		// moved on by now, and that must neither drop it nor deliver it elsewhere.
		if (
			request.taskId &&
			(await controller.submitAutomationResponse?.(
				request.taskId,
				{ text: request.text, images: request.images, files: request.files, provenance },
				request.decisionId || undefined,
				request.selectedOption,
			))
		)
			return Empty.create()
		// A response named its thread (a pane's Send or approval): another thread focused by now must
		// never receive it. Rejecting returns the draft to the composer that sent it.
		if (request.taskId && controller.task?.taskId !== request.taskId) throw new Error(THREAD_NOT_FOCUSED)
		if (!controller.task) {
			Logger.warn("askResponse: No active task to receive response")
			return Empty.create()
		}

		// Map the string responseType to the ClineAskResponse enum
		let responseType: ClineAskResponse
		switch (request.responseType) {
			case "yesButtonClicked":
				responseType = "yesButtonClicked"
				break
			case "noButtonClicked":
				responseType = "noButtonClicked"
				break
			case "messageResponse":
				responseType = "messageResponse"
				break
			default:
				Logger.warn(`askResponse: Unknown response type: ${request.responseType}`)
				return Empty.create()
		}

		if (
			!request.taskId &&
			request.selectedOption !== undefined &&
			(await controller.submitAutomationResponse?.(
				controller.task.taskId,
				{ text: request.text, images: request.images, files: request.files, provenance },
				request.decisionId || undefined,
				request.selectedOption,
			))
		)
			return Empty.create()

		// Call the task's handler for webview responses
		await controller.task.handleWebviewAskResponse(
			responseType,
			request.text,
			request.images,
			request.files,
			request.decisionId,
			provenance,
		)
		// The error row is already showing. Rejecting is what returns the draft to the composer.
		const failure = controller.takeFollowUpFailure?.()
		if (failure) throw new Error(failure)

		return Empty.create()
	} catch (error) {
		Logger.error("Error in askResponse handler:", error)
		throw error
	}
}
