import type { AutomationRun } from "@shared/automations"
import { useEffect, useSyncExternalStore } from "react"
import { markRunSeen } from "./automationThreadActions"

function subscribeVisibility(listener: () => void): () => void {
	document.addEventListener("visibilitychange", listener)
	return () => document.removeEventListener("visibilitychange", listener)
}

/** Whether the webview is showing: false while VS Code hides the panel or the sidebar is collapsed. */
function usePageVisible(): boolean {
	return useSyncExternalStore(
		subscribeVisibility,
		() => document.visibilityState !== "hidden",
		() => true,
	)
}

/**
 * The open automation thread marks its run seen: once per opening, and again when the run ends while
 * it's open. Only while it's on screen (`shown`, and the webview showing), so a run that fails behind
 * another view or a hidden panel keeps its red dot until the user looks.
 */
export function useMarkAutomationThreadSeen(run: AutomationRun | undefined, isAutomationThread: boolean, shown: boolean): void {
	const pageVisible = usePageVisible()
	const visible = shown && pageVisible
	const runId = run && isAutomationThread ? run.id : undefined
	// Changes when the run ends (or ends again after a resume) while the thread stays open.
	const ending = run ? `${run.status}:${run.endedAt ?? ""}` : ""
	// biome-ignore lint/correctness/useExhaustiveDependencies: `ending` re-marks a run that ends while open
	useEffect(() => {
		if (runId && visible) markRunSeen(runId)
	}, [runId, ending, visible])
}
