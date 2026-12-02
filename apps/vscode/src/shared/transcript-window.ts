import type { ClineMessage } from "./ExtensionMessage"
import type { MinimapTurn } from "./minimap-turns"

export type EarlierTurn = Omit<MinimapTurn, "index" | "startIndex" | "endIndex" | "streaming">

export interface TranscriptWindowState {
	threadId: string
	/** The first transcript row shown after the separate task header. */
	start: number
	beforeTs?: number
	nextCount: number
	earlierIds: number[]
	earlierTurns: EarlierTurn[]
	earlierUsage: ClineMessage[]
	earlierSubagents: ClineMessage[]
	earlierHasSubagentReport: boolean
	earlierHasCompletion: boolean
	earlierWrapUpRows?: ClineMessage[]
	earlierAutomationOutputs: number
	lastEarlierAutomationOutputTs?: number
	boundaryAnswerTs?: number
}

export function isUsageRow(row: ClineMessage): boolean {
	return (
		row.type === "say" &&
		(row.say === "api_req_started" ||
			row.say === "api_req_finished" ||
			row.say === "subagent_usage" ||
			row.say === "deleted_api_reqs" ||
			row.say === "compaction")
	)
}
