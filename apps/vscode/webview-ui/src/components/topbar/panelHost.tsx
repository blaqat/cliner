import { useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { automationItemName } from "@/components/automations/builderNavigation"
import { docTitle } from "@/components/docEditor/DocFileEditor"
import type { RulesPanelItem, TopBarPanel } from "./topBarPanels"

export const PANEL_TITLES: Record<TopBarPanel, { title: string; icon: string; description: string }> = {
	mcp: { title: "MCP servers", icon: "server", description: "Turn MCP servers on or off for every chat." },
	rules: {
		title: "Rules & workflows",
		icon: "book",
		description: "Rules, workflows, skills, hooks and saved scripts for every chat.",
	},
}

/** The open item's name: a rule's file, a workflow's /command, a skill's folder, an automation's /name. */
export function rulesItemName(item: RulesPanelItem): string {
	if (item.kind === "share") return "Share a skillset"
	if (item.kind === "automation") return automationItemName(item.target)
	return docTitle(item.target)
}

// One element per panel that its content renders into. It's moved into whichever slot shows the
// panel (the overlay or the full page), so the content never remounts on the way.
const hosts = new Map<TopBarPanel, HTMLDivElement>()

export function panelHost(panel: TopBarPanel): HTMLDivElement {
	let host = hosts.get(panel)
	if (!host) {
		host = document.createElement("div")
		host.className = "flex min-h-0 flex-1 flex-col"
		host.dataset.panelHost = panel
		hosts.set(panel, host)
	}
	return host
}

// How many slots show each panel. The content stays mounted while any does (including an overlay
// that is animating out), and unmounts when none is left.
let slotCounts: ReadonlyMap<TopBarPanel, number> = new Map()
let mountedPanels: TopBarPanel[] = []
const listeners = new Set<() => void>()

function changeSlots(panel: TopBarPanel, delta: number) {
	const next = new Map(slotCounts)
	const count = (next.get(panel) ?? 0) + delta
	if (count > 0) next.set(panel, count)
	else next.delete(panel)
	slotCounts = next
	const panels = [...next.keys()].sort()
	if (panels.join() !== mountedPanels.join()) {
		mountedPanels = panels
		for (const listener of listeners) listener()
	}
}

function subscribe(listener: () => void) {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

/** The panels some slot shows: their content is rendered. */
export function useMountedPanels(): TopBarPanel[] {
	return useSyncExternalStore(subscribe, () => mountedPanels)
}

/** Where a panel's content shows: takes the panel's element while mounted. */
export function PanelSlot({ panel }: { panel: TopBarPanel }) {
	const ref = useRef<HTMLDivElement>(null)
	useLayoutEffect(() => {
		const slot = ref.current
		const host = panelHost(panel)
		if (!slot) return
		slot.appendChild(host)
		changeSlots(panel, 1)
		return () => {
			// Another slot may have taken it already.
			if (host.parentNode === slot) slot.removeChild(host)
			changeSlots(panel, -1)
		}
	}, [panel])
	return <div className="flex min-h-0 flex-1 flex-col" data-testid="top-bar-panel-slot" ref={ref} />
}
