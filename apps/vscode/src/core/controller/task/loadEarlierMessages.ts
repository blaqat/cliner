import type { LoadEarlierMessagesRequest, LoadEarlierMessagesResponse } from "@shared/proto/cline/task"
import type { Controller } from ".."

export async function loadEarlierMessages(
	controller: Controller,
	request: LoadEarlierMessagesRequest,
): Promise<LoadEarlierMessagesResponse> {
	return controller.loadEarlierMessages(request)
}
