import { useSyncExternalStore } from "react"
import type { ThreadPanelData } from "@/components/threadPanel/ThreadPanelHost"

/**
 * "This thread" (and the side-thread column) are once per window, for the focused pane. The
 * focused pane's chat publishes its panel data here; the pane host renders the panel from it.
 */
let data: ThreadPanelData | undefined
const listeners = new Set<() => void>()

export function setFocusedPanelData(next: ThreadPanelData | undefined): void {
	if (data === next) return
	data = next
	for (const listener of listeners) listener()
}

export function useFocusedPanelData(): ThreadPanelData | undefined {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		() => data,
	)
}
