import { createContext, useContext } from "react"

/** Which pane a component renders in. Undefined outside panes (Classic, tests, the rest of the app). */
export interface PaneScopeValue {
	paneId: string
	/** The focused pane: keyboard shortcuts, auto-focus and host-bound effects are its alone. */
	focused: boolean
	/** It shows the controller's real state (focused, and no switch still landing). */
	live: boolean
	/**
	 * Why the pane can't act at all, when its focus switch failed: its composer is disabled with
	 * this reason (the pane offers Retry). Undefined otherwise.
	 */
	blocked?: string
}

export const PaneScopeContext = createContext<PaneScopeValue | undefined>(undefined)

export function usePaneScope(): PaneScopeValue | undefined {
	return useContext(PaneScopeContext)
}

/**
 * Whether this component's pane is the focused one (always true outside panes). Global effects
 * (shortcuts, auto-focus, subscriptions that act on "the" composer) run only there, so several
 * mounted chats don't all answer one key.
 */
export function useIsActivePane(): boolean {
	const scope = useContext(PaneScopeContext)
	return !scope || scope.focused
}
