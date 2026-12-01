import { Empty, StringRequest } from "@shared/proto/cline/common"
import { Controller } from ".."

/** The user opened the run's automation thread: a failure it had is no longer unseen. */
export async function markAutomationRunSeen(_controller: Controller, _request: StringRequest): Promise<Empty> {
	// Contract stub for fork.74; the runner implements it.
	return Empty.create({})
}
