import { useSyncExternalStore } from "react"
import { HOME, type NavLocation, sameLocation } from "@/components/navigation/navHistory"
import {
	type DockZone,
	hasPane,
	layoutFits,
	leaf,
	MAX_PANES,
	type MoveDirection,
	movePane,
	movePaneInDirection,
	type PaneNode,
	paneCount,
	paneIds,
	paneRects,
	parseLayout,
	removePane,
	resizeDivider,
	splitPane,
} from "./paneLayout"

/** What "Open in new pane" can open: a thread (any kind), a task page, or a note. */
export type PaneItem =
	| { kind: "thread"; id: string }
	| { kind: "task"; id: string }
	| { kind: "note"; taskGroupId: string; slug: string }

/** The places a pane shows. Everything else (Settings, History, …) covers all panes. */
export type PaneLocation =
	| { kind: "home" }
	| { kind: "thread"; id: string }
	| { kind: "task"; id: string; page: "home" | "notebook" }

export interface PaneRecord {
	id: string
	/**
	 * The pane's Back history, oldest first. The focused pane's lives in the navigation provider
	 * while it's focused and is mirrored here; the others keep theirs here.
	 */
	stack: NavLocation[]
	/** When the pane was last focused (or opened): "Open in new pane" at the limit reuses the stalest. */
	focusedAt: number
	/** A note the pane's notebook opens at when it mounts (Open in new pane on a note). */
	note?: { taskGroupId: string; slug: string }
}

export interface PanesState {
	root: PaneNode
	panes: Record<string, PaneRecord>
	focusedId: string
	/**
	 * A focus switch on its way: the host hasn't shown the pane's place yet. Until it does, the
	 * pane keeps rendering its own snapshot and actions in it wait.
	 */
	pending?: { paneId: string; location: NavLocation; until: number }
	/** The pane whose last focus switch never landed: actions it held back are dropped, not replayed. */
	failedPaneId?: string
	/** The layout fits the view; without room only the focused pane shows, with a switcher. */
	room: boolean
	/** The view has panes (one view); Classic has none, so no "Open in new pane". */
	available: boolean
	/** Settings › Layout › Open /side in a new pane. */
	sideInNewPane: boolean
	/** The pane area's size in px, last measured. */
	size: { width: number; height: number }
}

/** A focus switch that hasn't landed after this long gives up waiting and takes what's on screen. */
export const FOCUS_PENDING_MS = 3000
const STORAGE_KEY = "oneView.panes"
const FIRST_PANE = "p1"

function initialState(): PanesState {
	return {
		root: leaf(FIRST_PANE),
		panes: { [FIRST_PANE]: { id: FIRST_PANE, stack: [HOME], focusedAt: 0 } },
		focusedId: FIRST_PANE,
		room: true,
		available: false,
		sideInNewPane: false,
		size: { width: 0, height: 0 },
	}
}

let state: PanesState = initialState()
let loaded = false
const listeners = new Set<() => void>()

function emit(): void {
	for (const listener of listeners) listener()
}

function update(next: Partial<PanesState>, persist = true): void {
	state = { ...state, ...next }
	if (persist) save()
	emit()
}

export function getPanesState(): PanesState {
	ensureLoaded()
	return state
}

export function subscribePanes(listener: () => void): () => void {
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}

export function usePanesState(): PanesState {
	return useSyncExternalStore(subscribePanes, getPanesState)
}

// ---- Places ----

/** The pane-able place a nav entry stands for, if it's one a pane can show. */
export function paneLocationOf(location: NavLocation | undefined): PaneLocation | undefined {
	switch (location?.kind) {
		case "home":
		case "search":
			return { kind: "home" }
		case "thread":
		case "walkthrough":
			return { kind: "thread", id: location.id }
		case "task":
			return { kind: "task", id: location.id, page: location.page }
		default:
			return undefined
	}
}

/** What a pane shows: the newest place in its history a pane can show (Home if none). */
export function paneLocation(record: PaneRecord | undefined): PaneLocation {
	if (!record) return { kind: "home" }
	for (let index = record.stack.length - 1; index >= 0; index--) {
		const location = paneLocationOf(record.stack[index])
		if (location) return location
	}
	return { kind: "home" }
}

export function samePaneLocation(a: PaneLocation, b: PaneLocation): boolean {
	if (a.kind !== b.kind) return false
	if (a.kind === "home") return true
	if (a.kind === "thread" && b.kind === "thread") return a.id === b.id
	return a.kind === "task" && b.kind === "task" && a.id === b.id && a.page === b.page
}

export function itemLocation(item: PaneItem): NavLocation {
	if (item.kind === "thread") return { kind: "thread", id: item.id }
	if (item.kind === "task") return { kind: "task", id: item.id, page: "home" }
	return { kind: "task", id: item.taskGroupId, page: "notebook" }
}

/** The threads shown in panes other than the focused one: the host keeps their views coming. */
export function unfocusedThreadIds(current: PanesState = getPanesState()): string[] {
	const ids = new Set<string>()
	for (const id of paneIds(current.root)) {
		if (id === current.focusedId && !current.pending) continue
		// Without room only the focused pane shows; the others needn't be watched.
		if (!current.room && id !== current.focusedId) continue
		const location = paneLocation(current.panes[id])
		if (location.kind === "thread") ids.add(location.id)
	}
	return [...ids]
}

// ---- Focus ----

/**
 * Applies a focus switch: the navigation layer swaps in the pane's history and shows its place.
 * Registered by the pane host, which has the navigation provider.
 */
export interface PaneNavigator {
	/** Shows `stack`'s last place in the focused view and makes it the Back history. Returns the history it replaced. */
	swapStack: (stack: NavLocation[]) => NavLocation[]
}

let navigator: PaneNavigator | undefined

export function registerPaneNavigator(next: PaneNavigator | undefined): void {
	navigator = next
}

let clock: () => number = () => Date.now()

/** Focuses a pane: the host switches its focused thread to the pane's. No-op for the focused pane. */
export function focusPane(id: string): void {
	ensureLoaded()
	if (!state.panes[id]) return
	if (id === state.focusedId) {
		if (state.panes[id].focusedAt === 0) touch(id)
		return
	}
	const panes = { ...state.panes }
	const replaced = navigator?.swapStack(panes[id].stack)
	const outgoing = panes[state.focusedId]
	if (replaced && outgoing) panes[state.focusedId] = { ...outgoing, stack: replaced }
	switchFocus(id, panes, state.root)
}

/** Makes `id` the focused pane of `root`; the host has been asked to show its place. */
function switchFocus(id: string, panes: Record<string, PaneRecord>, root: PaneNode): void {
	const target = panes[id]
	const location = target.stack[target.stack.length - 1] ?? HOME
	update({
		root,
		panes: { ...panes, [id]: { ...target, focusedAt: clock() } },
		focusedId: id,
		pending: { paneId: id, location, until: clock() + FOCUS_PENDING_MS },
		failedPaneId: undefined,
	})
}

function touch(id: string): void {
	const record = state.panes[id]
	if (record) update({ panes: { ...state.panes, [id]: { ...record, focusedAt: clock() } } })
}

export function focusNextPane(step: 1 | -1 = 1): void {
	const ids = paneIds(getPanesState().root)
	if (ids.length < 2) return
	const index = ids.indexOf(state.focusedId)
	focusPane(ids[(index + step + ids.length) % ids.length])
}

/**
 * The focused pane's place on screen changed (the user opened something there). Mirrors its
 * history, unless a focus switch is still landing; that ends once the place matches.
 */
export function syncFocusedPane(stack: NavLocation[], current: NavLocation): void {
	ensureLoaded()
	const pending = state.pending
	if (pending) {
		const arrived = sameLocation(pending.location, current) || samePane(pending.location, current)
		if (!arrived && clock() < pending.until) return
	}
	const record = state.panes[state.focusedId]
	if (!record) return
	const unchanged = !pending && record.stack.length === stack.length && record.stack.every((entry, i) => entry === stack[i])
	if (unchanged) return
	update({ panes: { ...state.panes, [record.id]: { ...record, stack } }, pending: undefined })
}

function samePane(a: NavLocation, b: NavLocation): boolean {
	const left = paneLocationOf(a)
	const right = paneLocationOf(b)
	return !!left && !!right && samePaneLocation(left, right)
}

/**
 * After a reload, with nothing on screen yet: shows the focused pane's saved place again. Its
 * history becomes the navigation's.
 */
export function restoreFocusedPane(): void {
	ensureLoaded()
	const record = state.panes[state.focusedId]
	if (!record || !navigator) return
	const location = record.stack[record.stack.length - 1] ?? HOME
	if (location.kind === "home") return
	navigator.swapStack(record.stack)
	update({ pending: { paneId: record.id, location, until: clock() + FOCUS_PENDING_MS } }, false)
}

/** A focus switch that never landed (the thread couldn't open) stops waiting: the pane takes what's on screen. */
export function expirePendingFocus(): void {
	if (state.pending && clock() >= state.pending.until) update({ pending: undefined, failedPaneId: state.pending.paneId }, false)
}

/** Whether pane `id` shows the live (focused) state: it's focused and no switch is landing. */
export function isPaneLive(current: PanesState, id: string): boolean {
	return current.focusedId === id && current.pending?.paneId !== id
}

// ---- Layout changes ----

let nextId = 2

function newPaneId(): string {
	while (state.panes[`p${nextId}`]) nextId++
	return `p${nextId++}`
}

export function canSplit(current: PanesState = getPanesState()): boolean {
	return paneCount(current.root) < MAX_PANES
}

/**
 * Splits pane `id` (the focused one by default); the new pane shows `stack` (Home by default) and
 * takes focus unless `focus` is false.
 */
export function splitPaneAt(
	side: Exclude<DockZone, "center">,
	options: { id?: string; stack?: NavLocation[]; focus?: boolean } = {},
): string | undefined {
	ensureLoaded()
	if (!canSplit()) return undefined
	const target = options.id ?? state.focusedId
	if (!state.panes[target]) return undefined
	const id = newPaneId()
	const root = splitPane(state.root, target, id, side)
	update({
		root,
		panes: { ...state.panes, [id]: { id, stack: options.stack ?? [HOME], focusedAt: options.focus === false ? clock() : 0 } },
	})
	if (options.focus !== false) focusPane(id)
	return id
}

/** Which side a new pane goes on: beside the focused pane when it's wider than tall, else below. */
export function preferredSplitSide(width: number, height: number): "right" | "bottom" {
	return height > 0 && width < height * 1.1 ? "bottom" : "right"
}

/** {@link preferredSplitSide} for the focused pane at its size on screen. */
export function preferredSideForFocused(current: PanesState = getPanesState()): "right" | "bottom" {
	const rect = paneRects(current.root).get(current.focusedId)
	if (!rect) return "right"
	return preferredSplitSide(rect.w * current.size.width, rect.h * current.size.height)
}

/** The pane "Open in new pane" would replace at the limit: the one focused longest ago. */
export function paneToReplace(current: PanesState = getPanesState()): string | undefined {
	if (canSplit(current)) return undefined
	return paneIds(current.root)
		.filter((id) => id !== current.focusedId)
		.sort((a, b) => (current.panes[a]?.focusedAt ?? 0) - (current.panes[b]?.focusedAt ?? 0))[0]
}

/**
 * Opens an item in a new pane beside the focused one (taking focus). At the limit it replaces
 * the pane focused longest ago instead. Returns the pane it went to.
 */
export function openInNewPane(item: PaneItem, options: { side?: "right" | "bottom"; focus?: boolean } = {}): string | undefined {
	ensureLoaded()
	const location = itemLocation(item)
	const focus = options.focus !== false
	const note = item.kind === "note" ? { taskGroupId: item.taskGroupId, slug: item.slug } : undefined
	const reuse = paneToReplace()
	if (reuse) {
		const record = state.panes[reuse]
		update({ panes: { ...state.panes, [reuse]: { ...record, stack: [location], focusedAt: clock(), note } } })
		if (focus) focusPane(reuse)
		return reuse
	}
	const id = splitPaneAt(options.side ?? "right", { stack: [location], focus })
	if (id && note) update({ panes: { ...state.panes, [id]: { ...state.panes[id], note } } }, false)
	return id
}

/** The note pane `id`'s notebook should open at, once: taking it clears it. */
export function takePaneNote(id: string, taskGroupId: string): string | undefined {
	const record = state.panes[id]
	if (!record?.note || record.note.taskGroupId !== taskGroupId) return undefined
	const { slug } = record.note
	state = { ...state, panes: { ...state.panes, [id]: { ...record, note: undefined } } }
	return slug
}

/** Closes a pane; its room goes to its neighbors. The last pane can't close. */
export function closePane(id: string = getPanesState().focusedId): void {
	ensureLoaded()
	if (!state.panes[id] || paneCount(state.root) < 2) return
	const root = removePane(state.root, id)
	if (!root) return
	const { [id]: _closed, ...panes } = state.panes
	if (id !== state.focusedId) {
		update({ root, panes })
		return
	}
	// Focus moves to the pane focused most recently before it; the closing pane's history goes with it.
	const next = paneIds(root).sort((a, b) => (panes[b]?.focusedAt ?? 0) - (panes[a]?.focusedAt ?? 0))[0]
	navigator?.swapStack(panes[next].stack)
	switchFocus(next, panes, root)
}

/** Drag and drop: an edge docks the pane there, the center swaps the two. */
export function dropPane(id: string, targetId: string, zone: DockZone): void {
	ensureLoaded()
	const root = movePane(state.root, id, targetId, zone)
	if (root !== state.root) update({ root })
}

/** Why Move in that direction can't happen, or undefined when it can. */
export function moveBlockedReason(
	id: string,
	direction: MoveDirection,
	current: PanesState = getPanesState(),
): string | undefined {
	if (paneCount(current.root) < 2) return "Only one pane"
	return movePaneInDirection(current.root, id, direction)
		? undefined
		: `Already at the ${direction === "up" ? "top" : direction === "down" ? "bottom" : direction} edge`
}

export function movePaneBy(id: string, direction: MoveDirection): void {
	ensureLoaded()
	const root = movePaneInDirection(state.root, id, direction)
	if (root) update({ root })
}

export function resizePanes(path: readonly number[], index: number, delta: number, persist = true): void {
	ensureLoaded()
	const root = resizeDivider(state.root, path, index, delta)
	if (root !== state.root) update({ root }, persist)
	else if (persist) save()
}

/** The pane host reports its size; the layout shows only when every pane gets its minimum. */
export function setPaneRoom(width: number, height: number): void {
	ensureLoaded()
	const room = layoutFits(state.root, width, height)
	if (room !== state.room || !state.available || width !== state.size.width || height !== state.size.height) {
		update({ room, available: true, size: { width, height } }, false)
	}
}

/** The pane host went away (Classic layout). */
export function setPanesUnavailable(): void {
	if (state.available) update({ available: false }, false)
}

export function setSideInNewPane(sideInNewPane: boolean): void {
	if (state.sideInNewPane !== sideInNewPane) update({ sideInNewPane }, false)
}

/** Replaces a pane's history (an unfocused pane's own navigation: Back, or a page it opened). */
export function setPaneStack(id: string, stack: NavLocation[]): void {
	ensureLoaded()
	const record = state.panes[id]
	if (!record || !stack.length) return
	update({ panes: { ...state.panes, [id]: { ...record, stack } } })
}

/** Unfocused panes showing a thread that's gone (deleted, or a failed start) go Home. */
export function dropGoneThreads(known: ReadonlySet<string>): void {
	ensureLoaded()
	let changed = false
	const panes = { ...state.panes }
	for (const record of Object.values(state.panes)) {
		if (record.id === state.focusedId) continue
		const location = paneLocation(record)
		if (location.kind === "thread" && !known.has(location.id)) {
			panes[record.id] = { ...record, stack: [HOME] }
			changed = true
		}
	}
	if (changed) update({ panes })
}

export function paneRect(id: string, current: PanesState = getPanesState()) {
	return paneRects(current.root).get(id)
}

// ---- Persistence (per window: the webview's own state, else localStorage) ----

interface SavedPanes {
	root: PaneNode
	focusedId: string
	panes: Record<string, { stack: NavLocation[]; focusedAt?: number }>
}

/** Only places a pane shows are worth keeping across a reload, and only a short history. */
const SAVED_STACK_LIMIT = 10

type WebviewApi = { getState?: () => unknown; setState?: (value: unknown) => void }

function webviewApi(): WebviewApi | undefined {
	return typeof window === "undefined"
		? undefined
		: ((window as unknown as { __clineVsCodeApi?: WebviewApi }).__clineVsCodeApi ?? undefined)
}

function readSaved(): unknown {
	try {
		const api = webviewApi()
		const fromWebview = api?.getState?.() as Record<string, unknown> | undefined
		if (fromWebview && typeof fromWebview === "object" && STORAGE_KEY in fromWebview) return fromWebview[STORAGE_KEY]
		const raw = localStorage.getItem(STORAGE_KEY)
		return raw ? JSON.parse(raw) : undefined
	} catch {
		return undefined
	}
}

function writeSaved(value: SavedPanes): void {
	try {
		const api = webviewApi()
		if (api?.setState && api.getState) {
			const previous = api.getState()
			api.setState({ ...(previous && typeof previous === "object" ? previous : {}), [STORAGE_KEY]: value })
			return
		}
		localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
	} catch {
		// Best effort: the layout still holds for this session.
	}
}

function savedStack(stack: NavLocation[]): NavLocation[] {
	const kept = stack.filter((location) => !!paneLocationOf(location)).slice(-SAVED_STACK_LIMIT)
	return kept.length ? kept : [HOME]
}

function save(): void {
	if (!loaded) return
	const panes: SavedPanes["panes"] = {}
	for (const record of Object.values(state.panes)) {
		panes[record.id] = { stack: savedStack(record.stack), focusedAt: record.focusedAt }
	}
	writeSaved({ root: state.root, focusedId: state.focusedId, panes })
}

/** A saved layout, checked; anything off starts over with one pane. */
export function restoreSaved(value: unknown): Pick<PanesState, "root" | "panes" | "focusedId"> | undefined {
	if (!value || typeof value !== "object") return undefined
	const saved = value as Partial<SavedPanes>
	const root = parseLayout(saved.root)
	if (!root) return undefined
	const panes: Record<string, PaneRecord> = {}
	for (const id of paneIds(root)) {
		const raw = saved.panes?.[id]
		const stack = Array.isArray(raw?.stack) ? raw.stack.filter((entry) => !!paneLocationOf(entry as NavLocation)) : []
		panes[id] = { id, stack: stack.length ? (stack as NavLocation[]) : [HOME], focusedAt: Number(raw?.focusedAt) || 0 }
	}
	const focusedId = typeof saved.focusedId === "string" && hasPane(root, saved.focusedId) ? saved.focusedId : paneIds(root)[0]
	return { root, panes, focusedId }
}

function ensureLoaded(): void {
	if (loaded) return
	loaded = true
	const restored = restoreSaved(readSaved())
	if (restored) state = { ...state, ...restored }
}

/**
 * The focused pane's saved history, for the navigation provider's first render after a reload:
 * the focused view opens where it was.
 */
export function initialFocusedStack(): NavLocation[] {
	const current = getPanesState()
	return current.panes[current.focusedId]?.stack ?? [HOME]
}

/** Tests only. */
export function resetPanesState(options: { clock?: () => number; restore?: boolean } = {}): void {
	state = initialState()
	loaded = !options.restore
	nextId = 2
	navigator = undefined
	clock = options.clock ?? (() => Date.now())
	emit()
}
