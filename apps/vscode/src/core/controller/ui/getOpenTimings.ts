import { type EmptyRequest, String } from "@shared/proto/cline/common"
import { openTimingsReport } from "@/sdk/open-timings"
import type { Controller } from "../index"

/** The recent thread-open timings, for Settings › About › Copy open timings. */
export async function getOpenTimings(_controller: Controller, _request: EmptyRequest): Promise<String> {
	return String.create({ value: openTimingsReport() })
}
