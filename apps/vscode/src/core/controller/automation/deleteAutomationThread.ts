import { Empty, StringRequest } from "@shared/proto/cline/common"
import { Controller } from ".."

/**
 * Deletes an automation thread the user confirmed in place (the row's inline confirm names what goes): its
 * run stops if active, its step threads and their subagents go with it, and its run record is removed. It's
 * deleteTasksWithIds without the native dialog, so it takes only an automation thread.
 */
export async function deleteAutomationThread(controller: Controller, request: StringRequest): Promise<Empty> {
	const id = request.value
	if (!id) throw new Error("Missing the automation thread's id.")
	if (!(await controller.describeAutomationDeletion(id))) throw new Error("That thread isn't an automation thread.")
	await controller.deleteTasksFromState([id])
	await controller.postStateToWebview()
	return Empty.create({})
}
