import type { HistoryItem } from "@shared/HistoryItem"
import type { TaskGroupSummary } from "@shared/task-groups"
import { builderKey } from "@/components/automations/builderNavigation"
import { threadTitle } from "@/components/chat/chat-view/utils/threadUtils"
import { settingsPageForTarget } from "@/components/settings/settingsTargets"
import { PANEL_TITLES, rulesItemName } from "@/components/topbar/panelHost"
import type { RulesPanelItem, TopBarPanel } from "@/components/topbar/topBarPanels"

/** A place the sidebar can show. Back walks a stack of these. */
export type NavLocation =
	| { kind: "home" }
	| { kind: "search" }
	| { kind: "thread"; id: string }
	| { kind: "walkthrough"; id: string; authoredId?: string }
	| { kind: "task"; id: string; page: "home" | "notebook" }
	| { kind: "settings"; section?: string }
	| { kind: "history" }
	| { kind: "account" }
	| { kind: "mcp" }
	| { kind: "marketplace" }
	| { kind: "worktrees" }
	/** A title bar panel (MCP servers, Rules & workflows) as a full page. */
	| { kind: "panel"; panel: TopBarPanel }
	/** A rule, workflow or skill (or the share page) open on the Rules full page. */
	| { kind: "panelItem"; panel: "rules"; item: RulesPanelItem }

export const HOME: NavLocation = { kind: "home" }

/** Session history is short-lived; this only keeps a runaway session bounded. */
export const MAX_NAV_ENTRIES = 50

/**
 * The id a breadcrumb uses for this place, when it can appear in one. Matches
 * the `Crumb.id`s built by TaskHeader, TaskGroupPageHeader and SearchView.
 */
export function crumbIdFor(location: NavLocation): string | undefined {
	switch (location.kind) {
		case "home":
			return "home"
		case "search":
			return "search"
		case "walkthrough":
			return walkthroughId(location)
		case "thread":
			return location.id
		case "task":
			return location.page === "notebook" ? `notebook:${location.id}` : `task:${location.id}`
		default:
			return undefined
	}
}

/** A thread can hold several authored walkthroughs; the id keeps them distinct in history. */
const walkthroughId = (location: { id: string; authoredId?: string }) =>
	`walkthrough:${location.id}${location.authoredId ? `:${location.authoredId}` : ""}`

export function locationKey(location: NavLocation): string {
	switch (location.kind) {
		case "walkthrough":
			return walkthroughId(location)
		case "thread":
			return `thread:${location.id}`
		case "task":
			return `task:${location.id}:${location.page}`
		case "settings":
			return `settings:${location.section ?? ""}`
		case "panel":
			return `panel:${location.panel}`
		case "panelItem":
			return `panel:${location.panel}:${panelItemKey(location.item)}`
		default:
			return location.kind
	}
}

function panelItemKey(item: RulesPanelItem): string {
	if (item.kind === "doc") return `doc:${item.target.path}`
	if (item.kind === "automation") return `automation:${builderKey(item.target)}`
	return "share"
}

export function sameLocation(a: NavLocation | undefined, b: NavLocation | undefined): boolean {
	return !!a && !!b && locationKey(a) === locationKey(b)
}

/** Home is the root: arriving there drops everything before it, so Back never leaves Home. */
function resetAtHome(entries: NavLocation[]): NavLocation[] {
	const last = entries[entries.length - 1]
	return last?.kind === "home" && entries.length > 1 ? [last] : entries
}

/**
 * Records a visit. The last entry is where you are now.
 * - Arriving at Home (however you got there) resets the stack to just Home.
 * - Re-reporting the current place is a no-op.
 * - Arriving where Back would take you (A → B → A, e.g. a crumb back to the
 *   page you came from) pops instead of growing a loop.
 * - Settings' pages count as one place: moving between them replaces the entry,
 *   so Back and Done leave Settings for where you were, with nothing to go Back
 *   to Settings for.
 * - A panel item's page sits on its panel's page (added if missing); one item
 *   replaces another.
 */
export function pushLocation(entries: readonly NavLocation[], location: NavLocation): NavLocation[] {
	const current = entries[entries.length - 1]
	if (sameLocation(current, location)) return entries as NavLocation[]
	if (location.kind === "home") return [location]
	if (current?.kind === "settings") {
		if (location.kind === "settings") return [...entries.slice(0, -1), location]
		// Settings was the first thing open: nothing to go back to, Settings included.
		if (entries.length === 1) return [location]
	}
	if (sameLocation(entries[entries.length - 2], location)) return entries.slice(0, -1)
	// An item page always has its panel's page under it, so Back from the item reaches the panel's
	// list (on the tab it was on) before leaving the panel, even when the item went full page
	// straight from the overlay.
	if (location.kind === "panelItem") {
		const panel: NavLocation = { kind: "panel", panel: location.panel }
		if (current?.kind === "panelItem" && current.panel === location.panel) {
			return [...entries.slice(0, -1), location]
		}
		if (!sameLocation(current, panel)) return [...entries, panel, location].slice(-MAX_NAV_ENTRIES)
	}
	return [...entries, location].slice(-MAX_NAV_ENTRIES)
}

/**
 * Without the threads that have left history since they were visited (a failed start that Retry
 * replaced, a deleted thread): they can't be opened again. The current place always stays.
 */
export function withoutGoneThreads(entries: NavLocation[], history: readonly HistoryItem[]): NavLocation[] {
	const known = new Set(history.map((item) => item.id))
	const kept = entries.filter(
		(location, index) => location.kind !== "thread" || known.has(location.id) || index === entries.length - 1,
	)
	return kept.length === entries.length ? entries : kept
}

/** Entries saved under an old settings tab name open, and read, as the shell page it became. */
export function canonicalSettingsLocation(location: NavLocation): NavLocation {
	if (location.kind !== "settings") return location
	const section = settingsPageForTarget(location.section)
	return section ? { kind: "settings", section } : location
}

/** The stack after Back, or undefined when there is nowhere to go. */
export function popLocation(entries: readonly NavLocation[]): NavLocation[] | undefined {
	return entries.length > 1 ? resetAtHome(entries.slice(0, -1)) : undefined
}

/** The stack after jumping to `index` from the history list. */
export function jumpToLocation(entries: readonly NavLocation[], index: number): NavLocation[] | undefined {
	if (index < 0 || index >= entries.length - 1) return undefined
	return resetAtHome(entries.slice(0, index + 1))
}

export function backTarget(entries: readonly NavLocation[]): NavLocation | undefined {
	return entries.length > 1 ? entries[entries.length - 2] : undefined
}

/**
 * Back shows its destination's name only when that place is neither Home nor
 * already one of the current breadcrumbs; otherwise the arrow alone is clear.
 */
export function shouldNameBack(target: NavLocation | undefined, crumbIds: readonly string[]): boolean {
	if (!target || target.kind === "home") return false
	const crumbId = crumbIdFor(target)
	return !crumbId || !crumbIds.includes(crumbId)
}

const SETTINGS_SECTION_NAMES: Record<string, string> = {
	models: "Models",
	agent: "Agent",
	tools: "Tools",
	layout: "Layout",
	data: "Data & privacy",
	subagents: "Subagents",
	about: "About",
	debug: "Debug",
}

export interface LocationLabel {
	label: string
	/** Codicon name for the history list. */
	icon: string
	/** Extra context for the history list (e.g. the notebook's task). */
	detail?: string
}

/** Human names for places, looked up from current history and tasks. */
export function describeLocation(
	location: NavLocation,
	history: readonly HistoryItem[],
	taskGroups: readonly TaskGroupSummary[],
): LocationLabel {
	switch (location.kind) {
		case "walkthrough":
			return { label: "Walkthrough", icon: "diff", detail: location.authoredId ? "Authored" : undefined }
		case "home":
			return { label: "Home", icon: "home" }
		case "search":
			return { label: "Search", icon: "search" }
		case "thread": {
			const item = history.find((entry) => entry.id === location.id)
			const group = item?.taskGroupId ? taskGroups.find((entry) => entry.id === item.taskGroupId) : undefined
			const title = item ? threadTitle(item).replace(/\s+/g, " ").trim() : ""
			return { label: title || "Thread", icon: "comment-discussion", detail: group?.title }
		}
		case "task": {
			const title = taskGroups.find((entry) => entry.id === location.id)?.title ?? "Task"
			return location.page === "notebook"
				? { label: "Notebook", icon: "notebook", detail: title }
				: { label: title, icon: "tasklist" }
		}
		case "settings":
			return {
				label: "Settings",
				icon: "settings-gear",
				detail: SETTINGS_SECTION_NAMES[settingsPageForTarget(location.section) ?? ""],
			}
		case "history":
			return { label: "History", icon: "history" }
		case "account":
			return { label: "Account", icon: "account" }
		case "mcp":
			return { label: "MCP Servers", icon: "server" }
		case "marketplace":
			return { label: "Marketplace", icon: "extensions" }
		case "worktrees":
			return { label: "Worktrees", icon: "git-branch" }
		case "panel":
			return { label: PANEL_TITLES[location.panel].title, icon: PANEL_TITLES[location.panel].icon }
		case "panelItem":
			return {
				label: rulesItemName(location.item),
				icon: location.item.kind === "share" ? "package" : location.item.kind === "automation" ? "run-all" : "file",
				detail: PANEL_TITLES[location.panel].title,
			}
	}
}
