import { Empty, StringRequest } from "@shared/proto/cline/common"
import { Controller } from ".."

/** Pauses a run: no new step starts; running steps finish their turn. Resume goes on from the next step. */
export async function pauseAutomationRun(controller: Controller, request: StringRequest): Promise<Empty> {
	await controller.automations.runner.pause(request.value)
	await controller.automations.flushed()
	return Empty.create({})
}
