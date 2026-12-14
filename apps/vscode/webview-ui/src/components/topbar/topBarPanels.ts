import { useSyncExternalStore } from "react"
import type { AutomationBuilderTarget } from "@/components/automations/builderNavigation"
import type { DocFileTarget } from "@/components/docEditor/DocFileEditor"

/** The panels the view's title bar opens as an overlay (not chat-specific, so not in the composer). */
export type TopBarPanel = "mcp" | "rules"

/** What the Rules panel shows in place of its list: a rule, workflow or skill, an automation, or the share page. */
export type RulesPanelItem =
	| { kind: "doc"; target: DocFileTarget }
	| { kind: "share" }
	| { kind: "automation"; target: AutomationBuilderTarget }

interface TopBarPanelsState {
	/** The panel in the overlay. */
	overlay: TopBarPanel | null
	/** The panel open as a full page in the webview. */
	page: TopBarPanel | null
	/** The Rules panel's open item, wherever the panel is shown. */
	rulesItem: RulesPanelItem | undefined
}

let state: TopBarPanelsState = { overlay: null, page: null, rulesItem: undefined }
const listeners = new Set<() => void>()
// What had focus before the overlay became a page: the page gives it back when it closes.
let pageReturnFocus: HTMLElement | null = null

function set(patch: Partial<TopBarPanelsState>): void {
	const next = { ...state, ...patch }
	if (next.overlay === state.overlay && next.page === state.page && next.rulesItem === state.rulesItem) return
	state = next
	for (const listener of listeners) listener()
}

/**
 * Opens a panel in the overlay, or closes the overlay with null. A panel already open as a page is
 * on screen, so it isn't opened over itself.
 */
export function openTopBarPanel(panel: TopBarPanel | null): void {
	if (panel && panel === state.page) {
		set({ overlay: null })
		return
	}
	set({ overlay: panel })
}

/**
 * A title bar button: opens its panel, or closes it when it is already the one open (clicking the
 * same icon again). The other button switches the content.
 */
export function toggleTopBarPanel(panel: TopBarPanel): void {
	openTopBarPanel(state.overlay === panel ? null : panel)
}

export function getTopBarPanel(): TopBarPanel | null {
	return state.overlay
}

/**
 * Shows a panel as a full page. Its content moves there as it is (tab, open item, unsaved edits),
 * and leaves the overlay if it was there. `item` opens (or, with null, closes) the Rules panel's
 * item; left out, whatever is open stays open. `returnFocus` is where focus goes when the page
 * closes (the overlay passes what had focus before it opened).
 */
export function openTopBarPage(panel: TopBarPanel, item?: RulesPanelItem | null, returnFocus?: HTMLElement | null): void {
	if (!state.page) pageReturnFocus = returnFocus === undefined ? returnFocusCandidate() : returnFocus
	set({
		page: panel,
		overlay: state.overlay === panel ? null : state.overlay,
		rulesItem: item === undefined ? state.rulesItem : (item ?? undefined),
	})
}

export function closeTopBarPage(): void {
	if (!state.page) return
	set({ page: null })
}

export function getTopBarPage(): TopBarPanel | null {
	return state.page
}

/** Takes what had focus before the page opened (once), so the page can give it back. */
export function takePageReturnFocus(): HTMLElement | null {
	const target = pageReturnFocus
	pageReturnFocus = null
	return target
}

export function setRulesPanelItem(item: RulesPanelItem | undefined): void {
	set({ rulesItem: item })
}

export function getRulesPanelItem(): RulesPanelItem | undefined {
	return state.rulesItem
}

function returnFocusCandidate(): HTMLElement | null {
	const active = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null)
	// Focus inside the overlay goes with it; there's nothing there to return to.
	return active && active !== document.body && !active.closest("[data-testid='top-bar-panel']") ? active : null
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

export function useTopBarPanel(): TopBarPanel | null {
	return useSyncExternalStore(subscribe, getTopBarPanel)
}

export function useTopBarPage(): TopBarPanel | null {
	return useSyncExternalStore(subscribe, getTopBarPage)
}

export function useRulesPanelItem(): RulesPanelItem | undefined {
	return useSyncExternalStore(subscribe, getRulesPanelItem)
}

/** Back to nothing open; for tests. */
export function resetTopBarPanelsForTest(): void {
	state = { overlay: null, page: null, rulesItem: undefined }
	pageReturnFocus = null
	for (const listener of listeners) listener()
}

/**
 * Run on an automation in the rules overlay: the composer listens and starts `/name `. An event,
 * because the overlay lives above every view rather than inside the composer.
 */
export const SLASH_COMMAND_DRAFT_EVENT = "cline:slash-command-draft"

export function requestSlashCommandDraft(name: string): void {
	document.dispatchEvent(new CustomEvent<string>(SLASH_COMMAND_DRAFT_EVENT, { detail: name }))
}
