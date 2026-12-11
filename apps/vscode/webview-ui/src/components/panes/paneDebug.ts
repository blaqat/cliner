import { createContext, type RefObject, useContext, useEffect } from "react"

/**
 * Pane diagnostics, off unless something sets `window.__paneDebug = { counts: {}, log: [] }` (a test,
 * or a debugger attached to the webview). Then list mounts, list placements, loading overlays and
 * renders of the pane's parts are counted per pane, so a pane that flashes or re-renders needlessly
 * can be measured. Off, each call is one property read.
 */
interface PaneDebug {
	counts: Record<string, number>
	log?: string[]
}

function sink(): PaneDebug | undefined {
	return typeof window === "undefined" ? undefined : (window as unknown as { __paneDebug?: PaneDebug }).__paneDebug
}

/**
 * The id of the pane a component renders in, for diagnostics only. Its value never changes for a
 * pane, so reading it never re-renders anything (unlike the pane's scope, which changes on focus).
 */
export const PaneIdContext = createContext<string | undefined>(undefined)

/** Whether diagnostics are on (to skip work that only feeds them). */
export function paneDebugOn(): boolean {
	return !!sink()
}

/** Counts `event` for a pane: its id, or an element inside it. */
export function paneDebug(event: string, pane: string | Element | null | undefined): void {
	const debug = sink()
	if (!debug) return
	const id = typeof pane === "string" ? pane : (pane?.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId ?? "-")
	const key = `${id}:${event}`
	debug.counts[key] = (debug.counts[key] ?? 0) + 1
	if (!event.endsWith(".render")) debug.log?.push(`${Math.round(performance.now())} ${key}`)
}

/** Counts a component's mounts and unmounts, in the pane that holds `ref`'s element. */
export function usePaneDebugMount(name: string, ref: RefObject<Element | null>): void {
	useEffect(() => {
		if (!sink()) return
		const pane = ref.current?.closest("[data-pane-id]") ?? null
		paneDebug(`${name}.mount`, pane)
		return () => paneDebug(`${name}.unmount`, pane)
	}, [name, ref])
}

/** Counts each render of a component, in its pane (`pane`, else the one it renders in; "-" outside panes). */
export function usePaneDebugRender(name: string, pane?: string): void {
	const paneId = useContext(PaneIdContext)
	if (sink()) paneDebug(`${name}.render`, pane ?? paneId ?? "-")
}
