import { String, type StringRequest } from "@shared/proto/cline/common"
import { walkthroughService } from "@/services/walkthrough/service"
import type { Controller } from ".."

/** Request `{ taskId }`; returns TurnFilesResult (shared/turn-files.ts) as JSON. */
export async function getTurnFiles(controller: Controller, request: StringRequest): Promise<String> {
	const { taskId } = JSON.parse(request.value) as { taskId: string }
	const result = await walkthroughService(controller).turnFiles(taskId)
	return String.create({ value: JSON.stringify(result) })
}
