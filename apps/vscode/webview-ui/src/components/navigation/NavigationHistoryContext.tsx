import { EmptyRequest } from "@shared/proto/cline/common"
import type React from "react"
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { openTask } from "@/components/inbox/sessionActions"
import { retargetFocusedPane } from "@/components/panes/paneStore"
import {
	DEFAULT_SETTINGS_PAGE,
	type SettingsNavigationTarget,
	settingsPageForTarget,
} from "@/components/settings/settingsTargets"
import {
	closeTopBarPage,
	openTopBarPage,
	type RulesPanelItem,
	type TopBarPanel,
	useRulesPanelItem,
	useTopBarPage,
} from "@/components/topbar/topBarPanels"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"
import {
	backTarget,
	canonicalSettingsLocation,
	describeLocation,
	HOME,
	jumpToLocation,
	type LocationLabel,
	locationKey,
	type NavLocation,
	popLocation,
	pushLocation,
	sameLocation,
	withoutGoneThreads,
} from "./navHistory"

/** What ChatView lends the history layer: its thread and search state live there. */
export interface ChatNavigationControls {
	closeThread: () => void
	openSearch: (query: string) => void
	closeSearch: () => void
}

export interface NavigationHistory {
	/** Oldest first; the last entry is the current place. */
	entries: NavLocation[]
	current: NavLocation
	/** Where Back goes, if anywhere. */
	backTarget?: NavLocation
	back: () => void
	/** Jumps to an earlier entry from the history list. */
	jumpTo: (index: number) => void
	/** Goes somewhere and records it, ignoring the in-between screens on the way. */
	navigate: (location: NavLocation) => void
	describe: (location: NavLocation) => LocationLabel
	registerChat: (controls: ChatNavigationControls) => () => void
	reportSearch: (open: boolean, query?: string) => void
	reportSettingsSection: (section: string | undefined) => void
	/**
	 * Panes: makes `stack` the Back history and shows its last place, returning the history it
	 * replaced. Focusing another pane swaps its history in. Always asks the host for the place, even
	 * one the view seems to show already, so an earlier switch still in flight can't land after it.
	 * It never closes a chat (the outgoing pane keeps its drafts). Only the app's provider has it.
	 */
	swapStack?: (stack: NavLocation[]) => NavLocation[]
	/** Panes: makes `stack` the Back history without going anywhere (a reload restoring it). */
	adoptStack?: (stack: NavLocation[]) => void
}

/** Exported for stories and tests that stand in a history; the app uses NavigationHistoryProvider. */
export const NavigationHistoryContext = createContext<NavigationHistory | undefined>(undefined)

/** The history layer, or undefined outside the provider (isolated component tests). */
export function useNavigationHistory(): NavigationHistory | undefined {
	return useContext(NavigationHistoryContext)
}

// A restore runs several state changes (close the overlay, then open the thread
// over RPC); screens seen on the way there aren't visits.
const RESTORE_WINDOW_MS = 2000

interface ViewState {
	showSettings: boolean
	settingsSection?: string
	showHistory: boolean
	showMarketplace: boolean
	showMcp: boolean
	showAccount: boolean
	showWorktrees: boolean
	showWalkthrough?: boolean
	/** Set when the open walkthrough page shows an agent-authored doc, not the thread diff. */
	walkthroughAuthoredId?: string
	taskGroupView: { id: string; page: "home" | "notebook" } | null
	threadId?: string
	searchOpen: boolean
	/** A title bar panel open as a full page, over everything else, with the Rules panel's open item. */
	panelPage?: { panel: TopBarPanel; rulesItem?: RulesPanelItem }
}

/** The place on screen, in the order App and ChatView pick what to render. */
export function deriveLocation(view: ViewState): NavLocation {
	if (view.panelPage) {
		const { panel, rulesItem } = view.panelPage
		return panel === "rules" && rulesItem ? { kind: "panelItem", panel, item: rulesItem } : { kind: "panel", panel }
	}
	if (view.showSettings) return { kind: "settings", section: view.settingsSection }
	if (view.showHistory) return { kind: "history" }
	if (view.showMarketplace) return { kind: "marketplace" }
	if (view.showMcp) return { kind: "mcp" }
	if (view.showAccount) return { kind: "account" }
	if (view.showWalkthrough && view.threadId)
		return { kind: "walkthrough", id: view.threadId, authoredId: view.walkthroughAuthoredId }
	if (view.showWorktrees) return { kind: "worktrees" }
	if (view.taskGroupView) return { kind: "task", id: view.taskGroupView.id, page: view.taskGroupView.page }
	if (view.threadId) return { kind: "thread", id: view.threadId }
	if (view.searchOpen) return { kind: "search" }
	return HOME
}

const EMPTY_VIEW: ViewState = {
	showSettings: false,
	showHistory: false,
	showMarketplace: false,
	showMcp: false,
	showAccount: false,
	showWorktrees: false,
	taskGroupView: null,
	searchOpen: false,
}

export const NavigationHistoryProvider = ({ children }: { children: React.ReactNode }) => {
	const state = useExtensionState()
	const {
		showSettings,
		settingsNavigationRequest,
		showHistory,
		showMarketplace,
		showMcp,
		showAccount,
		showWorktrees,
		showWalkthrough,
		walkthroughAuthoredId,
		taskGroupView,
		currentTaskItem,
		taskHistory,
		taskGroups,
	} = state
	const panelPage = useTopBarPage()
	const rulesItem = useRulesPanelItem()
	const [searchOpen, setSearchOpen] = useState(false)
	const [settingsSection, setSettingsSection] = useState<string>()
	const searchQueryRef = useRef("")
	const chatRef = useRef<ChatNavigationControls>()
	const pendingRef = useRef<{ location: NavLocation; until: number }>()
	const actionsRef = useRef(state)
	actionsRef.current = state

	// Before SettingsView reports its tab, it opens on the requested one (or the first).
	const section = settingsSection ?? settingsPageForTarget(settingsNavigationRequest?.target) ?? DEFAULT_SETTINGS_PAGE
	// Where you are under a full panel page.
	const base = useMemo(
		() =>
			deriveLocation({
				showSettings,
				settingsSection: section,
				showHistory,
				showMarketplace,
				showMcp,
				showAccount,
				showWorktrees,
				showWalkthrough,
				walkthroughAuthoredId,
				taskGroupView,
				threadId: currentTaskItem?.id,
				searchOpen,
			}),
		[
			showSettings,
			section,
			showHistory,
			showMarketplace,
			showMcp,
			showAccount,
			showWorktrees,
			showWalkthrough,
			walkthroughAuthoredId,
			taskGroupView,
			currentTaskItem?.id,
			searchOpen,
		],
	)
	const current = useMemo(
		() => (panelPage ? deriveLocation({ ...EMPTY_VIEW, panelPage: { panel: panelPage, rulesItem } }) : base),
		[panelPage, rulesItem, base],
	)

	// Going somewhere else (a title bar button, a thread opening) leaves the full panel page.
	const baseKey = locationKey(base)
	const lastBaseKeyRef = useRef(baseKey)
	useEffect(() => {
		if (lastBaseKeyRef.current === baseKey) return
		lastBaseKeyRef.current = baseKey
		closeTopBarPage()
	}, [baseKey])

	const [visited, setEntries] = useState<NavLocation[]>([current])
	const visitedRef = useRef(visited)
	visitedRef.current = visited
	const entries = useMemo(() => withoutGoneThreads(visited, taskHistory ?? []), [visited, taskHistory])

	useEffect(() => {
		const pending = pendingRef.current
		if (pending) {
			if (sameLocation(pending.location, current) || Date.now() > pending.until) {
				pendingRef.current = undefined
			} else {
				return
			}
		}
		setEntries((previous) => pushLocation(previous, current))
	}, [current])

	const goTo = useCallback((location: NavLocation, swap = false) => {
		const actions = actionsRef.current
		const chat = chatRef.current
		const threadOpen = !!actions.currentTaskItem
		pendingRef.current = { location, until: Date.now() + RESTORE_WINDOW_MS }
		// A pane switching focus lets go of the host's focused thread without closing any chat, and
		// asks for a thread even when it seems on screen already.
		const release = () => void TaskServiceClient.clearTask(EmptyRequest.create({})).catch(() => {})
		// The focused pane going somewhere itself while its switch lands (or failed) waits for this place now.
		if (!swap) retargetFocusedPane(location)
		if (location.kind === "panel") {
			openTopBarPage(location.panel, null)
			return
		}
		if (location.kind === "panelItem") {
			openTopBarPage(location.panel, location.item)
			return
		}
		closeTopBarPage()
		switch (location.kind) {
			case "settings":
				actions.navigateToSettings(location.section as SettingsNavigationTarget | undefined)
				return
			case "history":
				actions.navigateToHistory()
				return
			case "account":
				actions.navigateToAccount()
				return
			case "worktrees":
				actions.navigateToWorktrees()
				return
			case "marketplace":
				actions.navigateToMarketplace()
				return
			case "mcp":
				actions.navigateToChat()
				actions.setShowMcp(true)
				return
			case "task":
				actions.navigateToTaskGroup(location.id, location.page)
				// A pane on a task page has no thread: the last pane's leaves the host's focus (it keeps running).
				if (swap) release()
				return
			case "walkthrough":
				actions.navigateToWalkthrough(location.authoredId)
				if (swap || actions.currentTaskItem?.id !== location.id) void openTask(location.id)
				return
			case "thread":
				actions.navigateToChat()
				chat?.closeSearch()
				if (swap || actions.currentTaskItem?.id !== location.id) void openTask(location.id)
				return
			case "search":
				actions.navigateToChat()
				if (swap) release()
				else if (threadOpen) chat?.closeThread()
				chat?.openSearch(searchQueryRef.current)
				return
			case "home":
				actions.navigateToChat()
				chat?.closeSearch()
				if (swap) release()
				else if (threadOpen) chat?.closeThread()
				return
		}
	}, [])

	const restore = useCallback(
		(next: NavLocation[] | undefined) => {
			if (!next) return
			const entries = next.map(canonicalSettingsLocation)
			setEntries(entries)
			goTo(entries[entries.length - 1])
		},
		[goTo],
	)

	const swapStack = useCallback(
		(stack: NavLocation[]) => {
			const previous = visitedRef.current
			const next = (stack.length ? stack : [HOME]).map(canonicalSettingsLocation)
			setEntries(next)
			goTo(next[next.length - 1], true)
			return previous
		},
		[goTo],
	)
	const adoptStack = useCallback((stack: NavLocation[]) => {
		if (stack.length) setEntries(stack.map(canonicalSettingsLocation))
	}, [])

	const back = useCallback(() => restore(popLocation(entries)), [entries, restore])
	const jumpTo = useCallback((index: number) => restore(jumpToLocation(entries, index)), [entries, restore])
	const navigate = useCallback(
		(location: NavLocation) => {
			if (sameLocation(location, current)) return
			goTo(location)
		},
		[current, goTo],
	)

	const describe = useCallback(
		(location: NavLocation) => describeLocation(location, taskHistory ?? [], taskGroups ?? []),
		[taskHistory, taskGroups],
	)

	const registerChat = useCallback((controls: ChatNavigationControls) => {
		chatRef.current = controls
		return () => {
			if (chatRef.current === controls) chatRef.current = undefined
		}
	}, [])
	const reportSearch = useCallback((open: boolean, query?: string) => {
		setSearchOpen(open)
		if (query !== undefined) searchQueryRef.current = query
	}, [])
	const reportSettingsSection = useCallback((next: string | undefined) => setSettingsSection(next), [])

	const value = useMemo<NavigationHistory>(
		() => ({
			entries,
			current,
			backTarget: backTarget(entries),
			back,
			jumpTo,
			navigate,
			describe,
			registerChat,
			reportSearch,
			reportSettingsSection,
			swapStack,
			adoptStack,
		}),
		[
			entries,
			current,
			back,
			jumpTo,
			navigate,
			describe,
			registerChat,
			reportSearch,
			reportSettingsSection,
			swapStack,
			adoptStack,
		],
	)

	return <NavigationHistoryContext.Provider value={value}>{children}</NavigationHistoryContext.Provider>
}
