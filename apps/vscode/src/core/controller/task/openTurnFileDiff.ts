import { Empty, type StringRequest } from "@shared/proto/cline/common"
import type { TurnFileDiffRequest } from "@shared/turn-files"
import { walkthroughService } from "@/services/walkthrough/service"
import type { Controller } from ".."

export async function openTurnFileDiff(controller: Controller, request: StringRequest): Promise<Empty> {
	await walkthroughService(controller).openTurnDiff(JSON.parse(request.value) as TurnFileDiffRequest)
	return Empty.create()
}
