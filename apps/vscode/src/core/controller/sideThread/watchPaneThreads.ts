import { Empty, type StringArrayRequest } from "@shared/proto/cline/common"
import type { Controller } from ".."

/** The threads shown in panes other than the focused one; an empty list stops watching. */
export async function watchPaneThreads(controller: Controller, request: StringArrayRequest): Promise<Empty> {
	controller.watchPaneThreads(request.value)
	return Empty.create({})
}
