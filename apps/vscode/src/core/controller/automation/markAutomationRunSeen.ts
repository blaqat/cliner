import { Empty, StringRequest } from "@shared/proto/cline/common"
import { Controller } from ".."

/** The user opened the run's automation thread: a failure it had is no longer unseen. */
export async function markAutomationRunSeen(controller: Controller, request: StringRequest): Promise<Empty> {
	await controller.automations.runner.markSeen(request.value)
	await controller.automations.flushed()
	return Empty.create({})
}
