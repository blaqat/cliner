import { paneIds } from "./paneLayout"
import { getPanesState, type PaneLocation, paneLocation, resetPanesState, setPaneRoom } from "./paneStore"

/** Tests: one pane in a view with room for four, as in a wide editor tab. */
export function setUpPanes(width = 1400, height = 900): void {
	resetPanesState()
	setPaneRoom(width, height)
}

/** Tests: what each pane shows, in layout order. */
export function paneLocations(): PaneLocation[] {
	const state = getPanesState()
	return paneIds(state.root).map((id) => paneLocation(state.panes[id]))
}

/** Tests: what the focused pane shows. */
export function focusedPaneLocation(): PaneLocation {
	const state = getPanesState()
	return paneLocation(state.panes[state.focusedId])
}
