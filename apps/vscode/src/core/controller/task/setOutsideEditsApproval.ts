import { Empty } from "@shared/proto/cline/common"
import type { OutsideEditsApprovalRequest } from "@shared/proto/cline/task"
import type { Controller } from ".."

export async function setOutsideEditsApproval(controller: Controller, request: OutsideEditsApprovalRequest): Promise<Empty> {
	await controller.setOutsideEditsApproval(request.taskId, request.decisionId, request.approvalId)
	return Empty.create()
}
