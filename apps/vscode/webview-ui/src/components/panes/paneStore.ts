import { useMemo, useRef, useSyncExternalStore } from "react"
import { HOME, locationKey, type NavLocation, pushLocation, sameLocation } from "@/components/navigation/navHistory"
import {
	type DockZone,
	fitSizes,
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
	/**
	 * The note the pane's notebook shows: set by Open in new pane on a note (which bumps `request`,
	 * so a notebook already open there moves to it) and by picking a note in the pane. Saved.
	 */
	note?: PaneNote
}

export interface PaneNote {
	taskGroupId: string
	slug: string
	/** Bumped by each Open in new pane on a note: a mounted notebook opens it again. */
	request?: number
}

/**
 * A focus switch: the host has been asked to show a pane's place. Until it does, the pane renders
 * its own snapshot, and an action started there waits, tied to this switch's generation.
 */
export interface FocusSwitch {
	paneId: string
	location: NavLocation
	/** New for every switch (and retarget): an action held for one switch never runs for another. */
	generation: number
	/** When a switch still waiting gives up (it fails then). */
	until: number
	/**
	 * The host never showed the place. The pane stays not live: its composer is disabled with the
	 * reason and a Retry, and nothing it does reaches the thread the host shows instead.
	 */
	failed?: boolean
	/** Failed: what the host showed then. The host going anywhere else after is a new place, taken. */
	hostKey?: string
}

export interface PanesState {
	root: PaneNode
	panes: Record<string, PaneRecord>
	focusedId: string
	/** The focused pane's switch, while it's landing or after it failed. Always for the focused pane. */
	focusSwitch?: FocusSwitch
	/** The last switch that landed: only actions held for it may run. Cleared by the next switch. */
	landed?: { paneId: string; generation: number }
	/** The layout fits the view; without room only the focused pane shows, with a switcher. */
	room: boolean
	/** The view has panes (one view); Classic has none, so no "Open in new pane". */
	available: boolean
	/** The pane area's size in px, last measured. */
	size: { width: number; height: number }
}

/** A focus switch that hasn't landed after this long fails: the pane says so and offers Retry. */
export const FOCUS_PENDING_MS = 3000
/** Why a pane whose switch failed can't act. */
export const PANE_SWITCH_FAILED = "This pane couldn't open its thread, so it can't send or approve. Retry, or close the pane."
/** Why a pane still opening its thread doesn't act yet. */
export const PANE_SWITCH_PENDING = "This pane is still opening its thread."
/** Why an action whose pane shows another thread than the host does is refused. */
export const PANE_THREAD_MISMATCH = "This pane's thread isn't the one open right now, so nothing was sent."
const STORAGE_KEY = "oneView.panes"
const FIRST_PANE = "p1"

function initialState(): PanesState {
	return {
		root: leaf(FIRST_PANE),
		panes: { [FIRST_PANE]: { id: FIRST_PANE, stack: [HOME], focusedAt: 0 } },
		focusedId: FIRST_PANE,
		room: true,
		available: false,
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

/**
 * A part of the panes' state: the caller renders again only when that part changes (by `equal`), not
 * on every change to any pane (a focus switch elsewhere).
 */
export function usePanesSelector<T>(select: (current: PanesState) => T, equal: (a: T, b: T) => boolean = Object.is): T {
	const cache = useRef<{ state: PanesState; select: (current: PanesState) => T; value: T }>()
	const read = () => {
		const current = getPanesState()
		const cached = cache.current
		if (cached && cached.state === current && cached.select === select) return cached.value
		const value = select(current)
		const kept = cached && equal(cached.value, value) ? cached.value : value
		cache.current = { state: current, select, value: kept }
		return kept
	}
	return useSyncExternalStore(subscribePanes, read)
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

/** The threads shown in visible panes. */
export function visiblePaneThreadIds(current: PanesState = getPanesState()): string[] {
	const ids = new Set<string>()
	for (const id of paneIds(current.root)) {
		// Without room only the focused pane shows; the others needn't be watched.
		if (!current.room && id !== current.focusedId) continue
		const location = paneLocation(current.panes[id])
		if (location.kind === "thread") ids.add(location.id)
	}
	return [...ids]
}

/**
 * Threads open in a pane other than the focused one (with two or more panes). Lists and tabs mark
 * them apart from the focused thread (the blue one) and from threads no pane shows.
 */
export function otherPaneThreadIds(current: PanesState = getPanesState()): string[] {
	if (!current.available || paneCount(current.root) < 2) return []
	const focused = paneLocation(current.panes[current.focusedId])
	const ids = new Set<string>()
	for (const id of paneIds(current.root)) {
		if (id === current.focusedId) continue
		const location = paneLocation(current.panes[id])
		if (location.kind !== "thread") continue
		if (focused.kind === "thread" && focused.id === location.id) continue
		ids.add(location.id)
	}
	return [...ids].sort()
}

/**
 * Tasks whose page or notebook is open in a pane other than the focused one (with two or more
 * panes), marked like {@link otherPaneThreadIds}. The task the focused pane shows isn't one.
 */
export function otherPaneTaskIds(current: PanesState = getPanesState()): string[] {
	if (!current.available || paneCount(current.root) < 2) return []
	const focused = paneLocation(current.panes[current.focusedId])
	const ids = new Set<string>()
	for (const id of paneIds(current.root)) {
		if (id === current.focusedId) continue
		const location = paneLocation(current.panes[id])
		if (location.kind !== "task") continue
		if (focused.kind === "task" && focused.id === location.id) continue
		ids.add(location.id)
	}
	return [...ids].sort()
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, at) => id === b[at])

/** {@link otherPaneThreadIds}, rendering again only when that set changes. */
export function useOtherPaneThreadIds(): ReadonlySet<string> {
	const ids = usePanesSelector(otherPaneThreadIds, sameIds)
	return useMemo(() => new Set(ids), [ids])
}

/** {@link otherPaneTaskIds}, rendering again only when that set changes. */
export function useOtherPaneTaskIds(): ReadonlySet<string> {
	const ids = usePanesSelector(otherPaneTaskIds, sameIds)
	return useMemo(() => new Set(ids), [ids])
}

// ---- Focus ----

/**
 * Applies a focus switch: the navigation layer swaps in the pane's history and shows its place.
 * Registered by the pane host, which has the navigation provider.
 */
export interface PaneNavigator {
	/**
	 * Makes `stack` the Back history and asks the host for its last place, even when the view
	 * already seems to show it (an earlier switch still in flight must not land after this one).
	 * Returns the history it replaced.
	 */
	swapStack: (stack: NavLocation[]) => NavLocation[]
	/** Makes `stack` the Back history without going anywhere (the view already shows its last place). */
	adoptStack?: (stack: NavLocation[]) => void
}

let navigator: PaneNavigator | undefined

export function registerPaneNavigator(next: PaneNavigator | undefined): void {
	navigator = next
}

let clock: () => number = () => Date.now()
let generation = 0
/** The place the host showed at the last sync, so a failure knows what it failed against. */
let lastHostKey: string | undefined

/** The pane already showing a thread, if this layout is active. */
export function findThreadPane(threadId: string, current = getPanesState()): string | undefined {
	if (!current.available) return undefined
	return paneIds(current.root).find((id) => {
		const location = paneLocation(current.panes[id])
		return location.kind === "thread" && location.id === threadId
	})
}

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
	update({
		root,
		panes: { ...panes, [id]: { ...target, focusedAt: clock() } },
		focusedId: id,
		focusSwitch: newSwitch(id, target.stack),
		landed: undefined,
	})
}

function newSwitch(paneId: string, stack: NavLocation[]): FocusSwitch {
	return { paneId, location: stack[stack.length - 1] ?? HOME, generation: ++generation, until: clock() + FOCUS_PENDING_MS }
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

/** Retry on a pane whose switch failed: asks the host for its place again, as a new switch. */
export function retryPaneFocus(id: string = getPanesState().focusedId): void {
	ensureLoaded()
	const record = state.panes[id]
	if (!record || id !== state.focusedId || !state.focusSwitch?.failed) return
	navigator?.swapStack(record.stack)
	update({ focusSwitch: newSwitch(id, record.stack), landed: undefined }, false)
}

/**
 * The focused pane goes somewhere itself (a row in the list, Back) while its switch is landing or
 * after it failed: that place is what it waits for now. Actions held for the old switch are dropped.
 */
export function retargetFocusedPane(location: NavLocation): void {
	ensureLoaded()
	const current = state.focusSwitch
	if (!current || !paneLocationOf(location)) return
	const record = state.panes[current.paneId]
	if (!record) return
	const stack = pushLocation(record.stack, location)
	update(
		{
			panes: { ...state.panes, [record.id]: { ...record, stack } },
			focusSwitch: newSwitch(record.id, stack),
			landed: undefined,
		},
		false,
	)
}

/**
 * The focused pane's place on screen changed. A switch still landing waits for its own place and
 * nothing else: a pane never takes on another thread because the host happens to show it. Once the
 * place arrives (or, after a failure, the host goes somewhere new), the pane follows the view.
 */
export function syncFocusedPane(stack: NavLocation[], current: NavLocation, hostThreadId?: string): void {
	ensureLoaded()
	lastHostKey = locationKey(current)
	const pending = state.focusSwitch
	let landed = state.landed
	if (pending) {
		const arrived =
			(sameLocation(pending.location, current) || samePane(pending.location, current)) &&
			// A task page shows at once, but the host lets go of the last pane's thread a moment later.
			// Live before that, the page would see that thread as its own and leave for Home.
			!(hostThreadId && paneLocationOf(pending.location)?.kind !== "thread")
		if (arrived) {
			landed = { paneId: pending.paneId, generation: pending.generation }
		} else if (!pending.failed) {
			// Past the deadline the switch fails here too, not only when its timer runs.
			if (clock() >= pending.until) markFailed()
			return
		} else if (pending.hostKey === undefined || pending.hostKey === lastHostKey || !paneLocationOf(current)) {
			return
		}
	}
	const record = state.panes[state.focusedId]
	if (!record) return
	const unchanged = !pending && record.stack.length === stack.length && record.stack.every((entry, i) => entry === stack[i])
	if (unchanged) return
	update({ panes: { ...state.panes, [record.id]: { ...record, stack } }, focusSwitch: undefined, landed })
}

function samePane(a: NavLocation, b: NavLocation): boolean {
	const left = paneLocationOf(a)
	const right = paneLocationOf(b)
	return !!left && !!right && samePaneLocation(left, right)
}

function markFailed(): void {
	if (!state.focusSwitch || state.focusSwitch.failed) return
	update({ focusSwitch: { ...state.focusSwitch, failed: true, hostKey: lastHostKey } }, false)
}

/**
 * After a reload: the focused pane's saved history becomes the navigation's again. With nothing on
 * screen yet its place opens; when the host already shows a place (`onScreen`), that place goes on
 * top of the saved history, so Back still reaches what was there.
 */
export function restoreFocusedPane(onScreen?: NavLocation): void {
	ensureLoaded()
	const record = state.panes[state.focusedId]
	if (!record || !navigator) return
	if (onScreen) {
		const stack = pushLocation(record.stack, onScreen)
		navigator.adoptStack?.(stack)
		update({ panes: { ...state.panes, [record.id]: { ...record, stack } } })
		return
	}
	const location = record.stack[record.stack.length - 1] ?? HOME
	if (location.kind === "home" || location.kind === "search") {
		// Home is already on screen: only the Back history comes back.
		navigator.adoptStack?.(record.stack)
		return
	}
	navigator.swapStack(record.stack)
	update({ focusSwitch: newSwitch(record.id, record.stack), landed: undefined }, false)
}

/** A switch that never lands (the thread couldn't open) fails: the pane says so and offers Retry. */
export function expirePendingFocus(): void {
	if (state.focusSwitch && !state.focusSwitch.failed && clock() >= state.focusSwitch.until) markFailed()
}

/** Whether pane `id` shows the live (focused) state: it's focused and no switch is landing or failed. */
export function isPaneLive(current: PanesState, id: string): boolean {
	return current.focusedId === id && current.focusSwitch?.paneId !== id
}

/** Why the focused pane `id` can't act yet (its switch failed or is landing); undefined otherwise. */
export function paneBlockReason(current: PanesState, id: string): string | undefined {
	if (current.focusedId !== id || current.focusSwitch?.paneId !== id) return undefined
	return current.focusSwitch.failed ? PANE_SWITCH_FAILED : PANE_SWITCH_PENDING
}

/**
 * The check every action in a pane makes right before it runs: the pane must be live, and the
 * thread the action names (the one the host shows) must be the pane's own. Returns why not, or
 * undefined to go ahead. Outside panes (Classic, tests) there's nothing to check.
 */
export function paneActionBlocked(paneId: string | undefined, threadId: string | undefined): string | undefined {
	if (!paneId) return undefined
	const current = getPanesState()
	const record = current.panes[paneId]
	if (!record) return undefined
	if (!isPaneLive(current, paneId)) return paneBlockReason(current, paneId) ?? PANE_SWITCH_PENDING
	const location = paneLocation(record)
	const expected = location.kind === "thread" ? location.id : undefined
	return (threadId || undefined) === expected ? undefined : PANE_THREAD_MISMATCH
}

// ---- Notices: something a pane didn't do, said in that pane ----

const notices = new Map<string, { text: string; seq: number }>()
const noticeListeners = new Set<() => void>()
let noticeSeq = 0

function emitNotices(): void {
	for (const listener of noticeListeners) listener()
}

/** Says in pane `id` why something didn't happen there (a dropped click, a refused send). */
export function notifyPane(id: string, text: string): void {
	notices.set(id, { text, seq: ++noticeSeq })
	emitNotices()
}

export function clearPaneNotice(id: string): void {
	if (notices.delete(id)) emitNotices()
}

export function usePaneNotice(id: string): { text: string; seq: number } | undefined {
	return useSyncExternalStore(
		(listener) => {
			noticeListeners.add(listener)
			return () => {
				noticeListeners.delete(listener)
			}
		},
		() => notices.get(id),
	)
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
	const note = item.kind === "note" ? { taskGroupId: item.taskGroupId, slug: item.slug, request: ++noteRequest } : undefined
	const reuse = paneToReplace()
	if (reuse) {
		const record = state.panes[reuse]
		update({ panes: { ...state.panes, [reuse]: { ...record, stack: [location], focusedAt: clock(), note } } })
		if (focus) focusPane(reuse)
		return reuse
	}
	const id = splitPaneAt(options.side ?? "right", { stack: [location], focus })
	if (id && note) update({ panes: { ...state.panes, [id]: { ...state.panes[id], note } } })
	return id
}

let noteRequest = 0

/** The note pane `id`'s notebook for `taskGroupId` shows (or should open), if any. */
export function paneNote(id: string, taskGroupId: string, current: PanesState = getPanesState()): PaneNote | undefined {
	const note = current.panes[id]?.note
	return note?.taskGroupId === taskGroupId ? note : undefined
}

/** The pane's notebook picked a note (or went back to the list): remembered, and saved for a reload. */
export function setPaneNote(id: string, note: { taskGroupId: string; slug: string } | undefined): void {
	ensureLoaded()
	const record = state.panes[id]
	if (!record) return
	if (record.note?.taskGroupId === note?.taskGroupId && record.note?.slug === note?.slug) return
	update({ panes: { ...state.panes, [id]: { ...record, note: note && { ...note, request: record.note?.request } } } })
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
	const { width, height } = state.size
	// A divider stops where a pane next to it would go under its minimum.
	const moved = resizeDivider(state.root, path, index, delta)
	const fitted = width > 0 && height > 0 ? fitSizes(moved, width, height) : moved
	const root = fitted === moved || layoutFits(fitted, width, height) ? fitted : moved
	if (root !== state.root) update({ root }, persist)
	else if (persist) save()
}

/** The pane host reports its size; the layout shows only when every pane gets its minimum. */
export function setPaneRoom(width: number, height: number): void {
	ensureLoaded()
	// A pane squeezed under its minimum (a saved ratio, a narrower window) gets its room back when the
	// others can spare it; else only the focused pane shows, with the switcher.
	const fitted = fitSizes(state.root, width, height)
	const root = fitted !== state.root && layoutFits(fitted, width, height) ? fitted : state.root
	const room = layoutFits(root, width, height)
	if (root !== state.root) update({ root }, true)
	if (room !== state.room || !state.available || width !== state.size.width || height !== state.size.height) {
		update({ room, available: true, size: { width, height } }, false)
	}
}

/** The pane host went away (Classic layout). */
export function setPanesUnavailable(): void {
	if (state.available) update({ available: false }, false)
}

/**
 * Replaces a pane's history (a pane's own navigation while it isn't live: Back, or a page it
 * opened). The focused pane waiting on a switch (or after one failed) asks the host for the new
 * place instead, as a new switch.
 */
export function setPaneStack(id: string, stack: NavLocation[]): void {
	ensureLoaded()
	const record = state.panes[id]
	if (!record || !stack.length) return
	const panes = { ...state.panes, [id]: { ...record, stack } }
	if (id === state.focusedId && state.focusSwitch?.paneId === id && navigator) {
		navigator.swapStack(stack)
		update({ panes, focusSwitch: newSwitch(id, stack), landed: undefined })
		return
	}
	update({ panes })
}

/**
 * Panes showing a thread that's gone (deleted, or a failed start) drop it from their history and
 * show what's left (Home if nothing). The focused pane too while it isn't live (its switch is
 * landing or failed), or with `includeFocused` (a reload, before its place is restored): a live
 * focused pane is the host's, which leaves a deleted thread itself.
 */
export function dropGoneThreads(known: ReadonlySet<string>, options: { includeFocused?: boolean } = {}): void {
	ensureLoaded()
	const gone = (entry: NavLocation) => {
		const location = paneLocationOf(entry)
		return location?.kind === "thread" && !known.has(location.id)
	}
	let changed = false
	let focusedStack: NavLocation[] | undefined
	const panes = { ...state.panes }
	for (const record of Object.values(state.panes)) {
		const focused = record.id === state.focusedId
		if (focused && isPaneLive(state, record.id) && !options.includeFocused) continue
		if (!record.stack.some(gone)) continue
		const kept = record.stack.filter((entry) => !gone(entry))
		const stack = kept.length ? kept : [HOME]
		panes[record.id] = { ...record, stack }
		if (focused) focusedStack = stack
		changed = true
	}
	if (!changed) return
	if (focusedStack && state.focusSwitch && navigator) {
		// The switch was for a gone thread: the pane goes to what's left instead.
		navigator.swapStack(focusedStack)
		update({ panes, focusSwitch: newSwitch(state.focusedId, focusedStack), landed: undefined })
		return
	}
	update({ panes })
}

// ---- Persistence (per window: the webview's own state, else localStorage) ----

interface SavedPanes {
	root: PaneNode
	focusedId: string
	panes: Record<string, { stack: NavLocation[]; focusedAt?: number; note?: { taskGroupId: string; slug: string } }>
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
		const note = record.note && { taskGroupId: record.note.taskGroupId, slug: record.note.slug }
		panes[record.id] = { stack: savedStack(record.stack), focusedAt: record.focusedAt, ...(note ? { note } : {}) }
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
		const note =
			typeof raw?.note?.taskGroupId === "string" && typeof raw.note.slug === "string"
				? { taskGroupId: raw.note.taskGroupId, slug: raw.note.slug }
				: undefined
		panes[id] = {
			id,
			stack: stack.length ? (stack as NavLocation[]) : [HOME],
			focusedAt: Number(raw?.focusedAt) || 0,
			...(note ? { note } : {}),
		}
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

/** Tests only. */
export function resetPanesState(options: { clock?: () => number; restore?: boolean } = {}): void {
	state = initialState()
	loaded = !options.restore
	nextId = 2
	navigator = undefined
	lastHostKey = undefined
	notices.clear()
	clock = options.clock ?? (() => Date.now())
	emit()
}
