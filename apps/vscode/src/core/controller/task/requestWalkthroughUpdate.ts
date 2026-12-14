import { Empty, type StringRequest } from "@shared/proto/cline/common"
import type { WalkthroughRequest } from "@shared/Walkthrough"
import { walkthroughService } from "@/services/walkthrough/service"
import type { Controller } from ".."

export async function requestWalkthroughUpdate(controller: Controller, request: StringRequest): Promise<Empty> {
	await walkthroughService(controller).requestUpdate(JSON.parse(request.value) as WalkthroughRequest)
	return Empty.create()
}
