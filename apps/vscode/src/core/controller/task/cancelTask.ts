import { Empty } from "@shared/proto/cline/common"
import type { CancelTaskRequest } from "@shared/proto/cline/task"
import { Controller } from ".."

/**
 * Cancel the currently running task. A request naming a thread stops that thread only: the host
 * refuses it when another thread is focused, and never stops whatever focus moved to meanwhile.
 */
export async function cancelTask(controller: Controller, request: CancelTaskRequest): Promise<Empty> {
	await controller.cancelTask(request.taskId || undefined)
	return Empty.create()
}
