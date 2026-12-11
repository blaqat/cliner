import { useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"

/**
 * The window's state for a pane's chrome, read through a selector: a part that shows only a title or
 * a loading overlay renders when what it shows changes, not with every state post (as reading the
 * context would). `WindowStatePublisher`, rendered before the panes, hands each state over.
 */
let current: ExtensionStateContextType | undefined
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

/** Renders nothing: hands the window's state to the panes' selectors. Render it before the panes. */
export function WindowStatePublisher(): null {
	const state = useExtensionState()
	// Set as it renders, so panes rendering after it in the same pass read this state.
	current = state
	useLayoutEffect(() => {
		for (const listener of [...listeners]) listener()
	}, [state])
	return null
}

/** What `select` picks from the window's state; a pick `isEqual` to the last keeps the last (and renders nothing). */
export function useWindowStateSelector<T>(select: (state: ExtensionStateContextType) => T, isEqual: (a: T, b: T) => boolean): T {
	const cache = useRef<{ state: ExtensionStateContextType; select: typeof select; value: T }>()
	const getSnapshot = () => {
		const state = current
		if (!state) throw new Error("useWindowStateSelector needs a WindowStatePublisher rendered before it")
		const cached = cache.current
		if (cached && cached.state === state && cached.select === select) return cached.value
		const picked = select(state)
		const value = cached && isEqual(cached.value, picked) ? cached.value : picked
		cache.current = { state, select, value }
		return value
	}
	return useSyncExternalStore(subscribe, getSnapshot)
}

/** Each field the same. */
export function sameFields<T extends object>(a: T, b: T): boolean {
	return (Object.keys(a) as (keyof T)[]).every((key) => Object.is(a[key], b[key]))
}
