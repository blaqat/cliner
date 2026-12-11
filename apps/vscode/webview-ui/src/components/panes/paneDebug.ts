import { type RefObject, useEffect } from "react"

/**
 * Pane diagnostics, off unless something sets `window.__paneDebug = { counts: {}, log: [] }` (a test,
 * or a debugger attached to the webview). Then list mounts, list placements and loading overlays are
 * counted per pane, so a pane that flashes can be measured. Off, each call is one property read.
 */
interface PaneDebug {
	counts: Record<string, number>
	log?: string[]
}

function sink(): PaneDebug | undefined {
	return typeof window === "undefined" ? undefined : (window as unknown as { __paneDebug?: PaneDebug }).__paneDebug
}

/** Counts `event` for a pane: its id, or an element inside it. */
export function paneDebug(event: string, pane: string | Element | null | undefined): void {
	const debug = sink()
	if (!debug) return
	const id = typeof pane === "string" ? pane : (pane?.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId ?? "-")
	const key = `${id}:${event}`
	debug.counts[key] = (debug.counts[key] ?? 0) + 1
	debug.log?.push(`${Math.round(performance.now())} ${key}`)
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
