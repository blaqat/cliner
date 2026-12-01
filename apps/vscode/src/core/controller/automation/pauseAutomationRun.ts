import { Empty, StringRequest } from "@shared/proto/cline/common"
import { Controller } from ".."

/** Pauses a run: no new step starts; running steps finish their turn. Resume goes on from the next step. */
export async function pauseAutomationRun(_controller: Controller, _request: StringRequest): Promise<Empty> {
	// Contract stub for fork.74; the runner implements it.
	throw new Error("Pausing automations isn't built yet.")
}
