import type { HistoryItem } from "@shared/HistoryItem"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { automationComposerState, runForAutomationThread } from "./automationRunView"

/**
 * Whether an automation thread takes an answer to its question now: not while it's paused (Resume first),
 * ended, or run by another window. Any other thread always does.
 */
export function useAutomationAcceptsAnswers(item: HistoryItem | undefined): boolean {
	const runs = useAutomationRuns(!!item?.automation)
	if (!item?.automation) return true
	return automationComposerState(runForAutomationThread(runs, item), item.automation.name).kind === "answer"
}
