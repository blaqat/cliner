import { useMemo } from "react"
import { buildSubagentLineage, type SubagentLineage } from "@/components/chat/chat-view/utils/threadUtils"
import { useExtensionState } from "@/context/ExtensionStateContext"

/** The focused thread's subagent lineage, recomputed from extension state. */
export function useSubagentLineage(): SubagentLineage | undefined {
	const { currentTaskItem, taskHistory, sessionStatuses, clineMessages, subagentView, transcriptWindow } = useExtensionState()
	return useMemo(
		() =>
			buildSubagentLineage(
				currentTaskItem,
				taskHistory ?? [],
				sessionStatuses,
				transcriptWindow?.earlierSubagents.length
					? [...transcriptWindow.earlierSubagents, ...clineMessages]
					: clineMessages,
				subagentView?.parentTaskId,
			),
		[
			currentTaskItem,
			taskHistory,
			sessionStatuses,
			clineMessages,
			subagentView?.parentTaskId,
			transcriptWindow?.earlierSubagents,
		],
	)
}
