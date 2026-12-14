import type { String, StringRequest } from "@shared/proto/cline/common"
import type { Controller } from ".."

export async function getSubagentReport(controller: Controller, request: StringRequest): Promise<String> {
	return { value: controller.getSubagentReport(request.value) }
}
