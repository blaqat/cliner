import { String, type StringRequest } from "@shared/proto/cline/common"
import type { WalkthroughRequest } from "@shared/Walkthrough"
import { walkthroughService } from "@/services/walkthrough/service"
import type { Controller } from ".."

export async function postWalkthroughRoundup(controller: Controller, request: StringRequest): Promise<String> {
	const result = await walkthroughService(controller).postRoundup(JSON.parse(request.value) as WalkthroughRequest)
	return String.create({ value: JSON.stringify(result) })
}
