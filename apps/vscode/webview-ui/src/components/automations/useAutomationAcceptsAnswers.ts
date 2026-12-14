import type { HistoryItem } from "@shared/HistoryItem"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { automationComposerState, runForAutomationThread } from "./automationRunView"

/**
 * Automation threads accept answers while waiting on a question. Other threads use their usual controls.
 */
export function useAutomationAcceptsAnswers(item: HistoryItem | undefined): boolean {
	const runs = useAutomationRuns(!!item?.automation)
	if (!item?.automation) return true
	return automationComposerState(runForAutomationThread(runs, item), item.automation.name).kind === "answer"
}
