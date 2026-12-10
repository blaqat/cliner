import { useSyncExternalStore } from "react"

/** What the split pane beside the main view shows: a thread (any kind), a task page, or a note. */
export type SplitItem =
	| { kind: "thread"; id: string }
	| { kind: "task"; id: string }
	| { kind: "note"; taskGroupId: string; slug: string }

export interface SplitState {
	/** The one item in the split; opening another replaces it. Session-only. */
	item?: SplitItem
	/** The split exists in this layout (one view); Classic has no split, so no Open in split. */
	available: boolean
	/** The main region is wide enough for two panes (see {@link SPLIT_MIN_ROOM}). */
	room: boolean
	/** Why the split just closed on its own (its item was deleted or stashed). */
	notice?: string
	/** Settings › Layout › Open /side in a split. */
	sideInSplit: boolean
}

/** Below this width of the main region, Open in split opens the item full width instead. */
export const SPLIT_MIN_ROOM = 640
export const SPLIT_MIN_WIDTH = 280
export const SPLIT_DEFAULT_WIDTH = 360
/** The main view keeps at least this much room beside the split. */
export const SPLIT_MAIN_MIN_WIDTH = 320
export const SPLIT_RESIZE_STEP = 16

export const NARROW_SPLIT_HINT = "Opens full width: the panel is too narrow to split"
export const SPLIT_HINT = "Open beside the main view"

const WIDTH_KEY = "oneView.splitWidth"

let state: SplitState = { available: false, room: false, sideInSplit: false }
const listeners = new Set<() => void>()

function update(next: Partial<SplitState>): void {
	state = { ...state, ...next }
	for (const listener of listeners) listener()
}

export function getSplitState(): SplitState {
	return state
}

export function useSplitState(): SplitState {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		() => state,
	)
}

export function sameSplitItem(a: SplitItem | undefined, b: SplitItem | undefined): boolean {
	if (!a || !b || a.kind !== b.kind) return false
	if (a.kind === "note" && b.kind === "note") return a.taskGroupId === b.taskGroupId && a.slug === b.slug
	return (a as { id: string }).id === (b as { id: string }).id
}

/** How the split opens items in the main view; ChatView registers it (it owns the navigation). */
export interface SplitNavigator {
	openThread: (id: string) => void
	openTaskGroup: (id: string) => void
	openNote: (taskGroupId: string, slug: string) => void
}

let navigator: SplitNavigator | undefined

export function registerSplitNavigator(next: SplitNavigator | undefined): void {
	navigator = next
}

function openInMain(item: SplitItem): void {
	if (!navigator) return
	if (item.kind === "thread") navigator.openThread(item.id)
	else if (item.kind === "task") navigator.openTaskGroup(item.id)
	else navigator.openNote(item.taskGroupId, item.slug)
}

/**
 * Opens `item` in the split, replacing what's there. Without room for two panes it opens the
 * item full width instead (Back returns). Returns where it went.
 */
export function openInSplit(item: SplitItem): "split" | "full" {
	if (!state.room) {
		openInMain(item)
		return "full"
	}
	update({ item, notice: undefined })
	return "split"
}

export function closeSplit(notice?: string): void {
	if (state.item || notice !== state.notice) update({ item: undefined, notice })
}

/** Open here: the split's item moves into the main view and the split closes. */
export function openSplitHere(): void {
	const item = state.item
	if (!item) return
	update({ item: undefined, notice: undefined })
	openInMain(item)
}

export function dismissSplitNotice(): void {
	if (state.notice) update({ notice: undefined })
}

/** The split host reports its room; that also makes the split available. */
export function setSplitRoom(room: boolean): void {
	if (state.room !== room || !state.available) update({ room, available: true })
}

/** The split host went away (Classic layout): no split, and nothing left in it. */
export function setSplitUnavailable(): void {
	if (state.available || state.item) update({ available: false, room: false, item: undefined })
}

export function setSideInSplit(sideInSplit: boolean): void {
	if (state.sideInSplit !== sideInSplit) update({ sideInSplit })
}

/**
 * The split's thread, for the host's watch list (its rows reach the webview through state). Only while
 * the split is showing: with no room it's hidden, and its rows would be sent for nothing.
 */
export function splitThreadId(current: SplitState = state): string | undefined {
	return current.room && current.item?.kind === "thread" ? current.item.id : undefined
}

function read(key: string): string | null {
	try {
		return localStorage.getItem(key)
	} catch {
		return null
	}
}

export function readSplitWidth(): number {
	const value = Number(read(WIDTH_KEY))
	return Number.isFinite(value) && value > 0 ? value : SPLIT_DEFAULT_WIDTH
}

export function writeSplitWidth(width: number): void {
	try {
		localStorage.setItem(WIDTH_KEY, String(Math.round(width)))
	} catch {
		// Best effort: the width still holds for this session.
	}
}

/** A split width that leaves the main view its minimum room. */
export function clampSplitWidth(width: number, containerWidth: number): number {
	const max = Math.max(SPLIT_MIN_WIDTH, containerWidth - SPLIT_MAIN_MIN_WIDTH)
	return Math.round(Math.min(max, Math.max(SPLIT_MIN_WIDTH, width)))
}

/** Tests only. */
export function resetSplitState(): void {
	state = { available: false, room: false, sideInSplit: false }
	navigator = undefined
	for (const listener of listeners) listener()
}
