import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NavLocation } from "@/components/navigation/navHistory"
import { fitSizes, layoutFits, paneIds } from "./paneLayout"
import {
	closePane,
	dropGoneThreads,
	expirePendingFocus,
	focusNextPane,
	focusPane,
	getPanesState,
	isPaneLive,
	moveBlockedReason,
	movePaneBy,
	openInNewPane,
	otherPaneTaskIds,
	otherPaneThreadIds,
	PANE_SWITCH_FAILED,
	PANE_THREAD_MISMATCH,
	paneActionBlocked,
	paneLocation,
	paneNote,
	paneToReplace,
	registerPaneNavigator,
	resetPanesState,
	resizePanes,
	restoreFocusedPane,
	retargetFocusedPane,
	retryPaneFocus,
	setPaneRoom,
	setPaneStack,
	splitPaneAt,
	syncFocusedPane,
	visiblePaneThreadIds,
} from "./paneStore"
import { focusedPaneLocation, paneLocations } from "./paneTestUtils"

const thread = (id: string): NavLocation => ({ kind: "thread", id })
const HOME: NavLocation = { kind: "home" }

let now = 1000
let navStack: NavLocation[]
const swapStack = vi.fn((stack: NavLocation[]) => {
	const previous = navStack
	navStack = stack
	return previous
})
const adoptStack = vi.fn((stack: NavLocation[]) => {
	navStack = stack
})

/** The navigation layer showing what the focused pane asked for (the host switched threads). */
function arrive(): void {
	syncFocusedPane(navStack, navStack[navStack.length - 1])
}

beforeEach(() => {
	const storage = new Map<string, string>()
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
	})
	// The webview's own state (per window), as VS Code keeps it across reloads.
	let webviewState: unknown
	;(window as unknown as { __clineVsCodeApi: unknown }).__clineVsCodeApi = {
		getState: () => webviewState,
		setState: (value: unknown) => {
			webviewState = value
		},
	}
	now = 1000
	resetPanesState({ clock: () => now++ })
	navStack = [HOME]
	swapStack.mockClear()
	adoptStack.mockClear()
	registerPaneNavigator({ swapStack, adoptStack })
	setPaneRoom(1400, 900)
})

describe("pane focus", () => {
	it("focusing a pane swaps its history into navigation and keeps the one it leaves", () => {
		syncFocusedPane([HOME, thread("a")], thread("a"))
		navStack = [HOME, thread("a")]
		const second = openInNewPane({ kind: "thread", id: "b" })!
		expect(swapStack).toHaveBeenLastCalledWith([thread("b")])
		// The pane that lost focus keeps its own Back history.
		expect(getPanesState().panes.p1.stack).toEqual([HOME, thread("a")])
		expect(getPanesState().focusedId).toBe(second)

		arrive()
		focusPane("p1")
		expect(swapStack).toHaveBeenLastCalledWith([HOME, thread("a")])
		expect(getPanesState().panes[second].stack).toEqual([thread("b")])
	})

	it("a focused pane isn't live until the host shows its place; until then the view doesn't overwrite it", () => {
		openInNewPane({ kind: "thread", id: "b" })
		const state = getPanesState()
		expect(isPaneLive(state, state.focusedId)).toBe(false)
		// The host still shows the old place: the new pane keeps its own.
		syncFocusedPane([HOME], HOME)
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: "b" })
		// It arrives: the pane is live and follows the view from now on.
		arrive()
		expect(isPaneLive(getPanesState(), getPanesState().focusedId)).toBe(true)
		syncFocusedPane([thread("b"), thread("c")], thread("c"))
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: "c" })
	})

	it("a switch to a task page lands only once the host has let go of the last pane's thread (round 17)", () => {
		const task: NavLocation = { kind: "task", id: "g", page: "home" }
		syncFocusedPane([thread("a")], thread("a"), "a")
		navStack = [thread("a")]
		const taskPane = openInNewPane({ kind: "task", id: "g" })!
		expect(swapStack).toHaveBeenLastCalledWith([task])
		// The task page is on screen, but the host still shows thread a: not live yet, so the page
		// never reads a as its own thread (which sent it Home).
		syncFocusedPane(navStack, task, "a")
		expect(isPaneLive(getPanesState(), taskPane)).toBe(false)
		expect(getPanesState().focusSwitch?.paneId).toBe(taskPane)
		// The host lets go of a: the switch lands and the pane stays on its task page.
		syncFocusedPane(navStack, task, undefined)
		expect(isPaneLive(getPanesState(), taskPane)).toBe(true)
		expect(focusedPaneLocation()).toEqual({ kind: "task", id: "g", page: "home" })
		// A thread switch still lands with its thread on screen.
		focusPane("p1")
		syncFocusedPane([thread("a")], thread("a"), "a")
		expect(isPaneLive(getPanesState(), "p1")).toBe(true)
	})

	it("a switch that never lands fails: the pane stays not live, never takes the host's thread, and Retry asks again (finding 4)", () => {
		syncFocusedPane([thread("a")], thread("a"))
		openInNewPane({ kind: "thread", id: "b" })
		const id = getPanesState().focusedId
		now += 5000
		expirePendingFocus()
		expect(getPanesState().focusSwitch).toMatchObject({ paneId: id, failed: true })
		expect(isPaneLive(getPanesState(), id)).toBe(false)
		expect(paneActionBlocked(id, "a")).toBe(PANE_SWITCH_FAILED)
		// The host still shows A: the pane's header and actions stay B's.
		syncFocusedPane([thread("a")], thread("a"))
		expect(focusedPaneLocation()).toEqual(thread("b"))
		swapStack.mockClear()
		retryPaneFocus(id)
		expect(swapStack).toHaveBeenLastCalledWith([thread("b")])
		expect(getPanesState().focusSwitch?.failed).toBeFalsy()
		arrive()
		expect(isPaneLive(getPanesState(), id)).toBe(true)
		expect(paneActionBlocked(id, "b")).toBeUndefined()
	})

	it("race: a sync after the deadline but before the timer fails the switch instead of taking what's on screen (finding 4)", () => {
		syncFocusedPane([thread("a")], thread("a"))
		openInNewPane({ kind: "thread", id: "b" })
		now += 5000
		// The view syncs (still A) before the expiry timer runs.
		syncFocusedPane([thread("a")], thread("a"))
		expect(getPanesState().focusSwitch?.failed).toBe(true)
		expect(focusedPaneLocation()).toEqual(thread("b"))
	})

	it("race: A → B → A before B lands; B landing late never becomes A's pane (finding 3)", () => {
		syncFocusedPane([thread("a")], thread("a"))
		navStack = [thread("a")]
		const b = openInNewPane({ kind: "thread", id: "b" })!
		// Straight back to A: its switch asks the host again, even though the view still shows A.
		focusPane("p1")
		expect(swapStack).toHaveBeenLastCalledWith([thread("a")])
		// B's request finishes late (the view shows B): A's pane doesn't take it.
		syncFocusedPane([thread("a"), thread("b")], thread("b"))
		expect(isPaneLive(getPanesState(), "p1")).toBe(false)
		expect(focusedPaneLocation()).toEqual(thread("a"))
		expect(paneActionBlocked("p1", "b")).toBeDefined()
		// A arrives: live, and B's pane still shows B.
		syncFocusedPane([thread("a")], thread("a"))
		expect(isPaneLive(getPanesState(), "p1")).toBe(true)
		expect(paneLocation(getPanesState().panes[b])).toEqual(thread("b"))
	})

	it("a live pane refuses an action naming another thread than its own", () => {
		syncFocusedPane([thread("a")], thread("a"))
		expect(paneActionBlocked("p1", "a")).toBeUndefined()
		expect(paneActionBlocked("p1", "z")).toBe(PANE_THREAD_MISMATCH)
		expect(paneActionBlocked(undefined, "z")).toBeUndefined()
	})

	it("Home from inside a failed pane asks the host for Home, as a new switch", () => {
		openInNewPane({ kind: "thread", id: "b" })
		const id = getPanesState().focusedId
		now += 5000
		expirePendingFocus()
		swapStack.mockClear()
		setPaneStack(id, [HOME])
		expect(swapStack).toHaveBeenLastCalledWith([HOME])
		expect(getPanesState().focusSwitch).toMatchObject({ location: HOME })
		expect(getPanesState().focusSwitch?.failed).toBeFalsy()
	})

	it("going somewhere in the focused pane while its switch lands waits for that place instead", () => {
		openInNewPane({ kind: "thread", id: "b" })
		const first = getPanesState().focusSwitch!.generation
		retargetFocusedPane(thread("c"))
		expect(getPanesState().focusSwitch).toMatchObject({ location: thread("c") })
		expect(getPanesState().focusSwitch!.generation).not.toBe(first)
		syncFocusedPane([thread("c")], thread("c"))
		expect(focusedPaneLocation()).toEqual(thread("c"))
	})

	it("focus next and previous go round the panes in layout order", () => {
		splitPaneAt("right")
		splitPaneAt("right")
		const ids = paneIds(getPanesState().root)
		focusPane(ids[0])
		focusNextPane(1)
		expect(getPanesState().focusedId).toBe(ids[1])
		focusNextPane(-1)
		focusNextPane(-1)
		expect(getPanesState().focusedId).toBe(ids[2])
	})

	it("keeps watching the visible threads after a focus switch lands", () => {
		openInNewPane({ kind: "thread", id: "a" })
		arrive()
		openInNewPane({ kind: "thread", id: "b" })
		expect(visiblePaneThreadIds().sort()).toEqual(["a", "b"])
		arrive()
		expect(visiblePaneThreadIds().sort()).toEqual(["a", "b"])
	})

	it("after a reload with nothing on screen, the focused pane's place opens again", () => {
		syncFocusedPane([HOME, thread("a")], thread("a"))
		navStack = [HOME]
		restoreFocusedPane()
		expect(swapStack).toHaveBeenLastCalledWith([HOME, thread("a")])
		expect(getPanesState().focusSwitch?.location).toEqual(thread("a"))
	})

	it("after a reload on Home, the focused pane's Back history comes back (finding 11)", () => {
		syncFocusedPane([thread("a"), thread("b"), HOME], HOME)
		restoreFocusedPane()
		expect(adoptStack).toHaveBeenLastCalledWith([thread("a"), thread("b"), HOME])
		expect(swapStack).not.toHaveBeenCalled()
	})

	it("after a reload with a thread already on screen, it goes on top of the saved Back history (finding 11)", () => {
		syncFocusedPane([thread("a"), HOME], HOME)
		restoreFocusedPane(thread("c"))
		expect(adoptStack).toHaveBeenLastCalledWith([thread("a"), HOME, thread("c")])
		expect(getPanesState().panes.p1.stack).toEqual([thread("a"), HOME, thread("c")])
	})
})

describe("splitting, closing and the limit", () => {
	it("a split opens Home in a new focused pane; closing it gives focus back to the last focused pane", () => {
		const id = splitPaneAt("bottom")!
		expect(paneLocations()).toEqual([{ kind: "home" }, { kind: "home" }])
		expect(getPanesState().focusedId).toBe(id)
		arrive()
		closePane(id)
		expect(paneIds(getPanesState().root)).toEqual(["p1"])
		expect(getPanesState().focusedId).toBe("p1")
		// The last pane can't close.
		closePane("p1")
		expect(paneIds(getPanesState().root)).toEqual(["p1"])
	})

	it("up to 4 panes: no fifth split, and Open in new pane replaces the pane focused longest ago", () => {
		openInNewPane({ kind: "thread", id: "a" })
		openInNewPane({ kind: "thread", id: "b" })
		openInNewPane({ kind: "thread", id: "c" })
		expect(paneIds(getPanesState().root)).toHaveLength(4)
		expect(splitPaneAt("right")).toBeUndefined()
		expect(paneToReplace()).toBe("p1")
		focusPane("p1")
		// p1 was just focused: the stalest unfocused pane is now the one showing "a".
		const replaced = paneToReplace()!
		expect(paneLocation(getPanesState().panes[replaced])).toEqual({ kind: "thread", id: "a" })
		openInNewPane({ kind: "thread", id: "d" })
		expect(paneIds(getPanesState().root)).toHaveLength(4)
		expect(paneLocation(getPanesState().panes[replaced])).toEqual({ kind: "thread", id: "d" })
	})

	it("opens a thread in a new pane without taking focus when requested", () => {
		const id = openInNewPane({ kind: "thread", id: "side" }, { focus: false })!
		expect(getPanesState().focusedId).toBe("p1")
		expect(paneLocation(getPanesState().panes[id])).toEqual({ kind: "thread", id: "side" })
		expect(swapStack).not.toHaveBeenCalled()
	})

	it("a note opens its task's notebook in the new pane, at the note", () => {
		const id = openInNewPane({ kind: "note", taskGroupId: "g1", slug: "plan" })!
		expect(paneLocation(getPanesState().panes[id])).toEqual({ kind: "task", id: "g1", page: "notebook" })
		expect(paneNote(id, "g2")).toBeUndefined()
		expect(paneNote(id, "g1")?.slug).toBe("plan")
	})

	it("moves by keyboard, and says why when it can't", () => {
		expect(moveBlockedReason("p1", "left")).toBe("Only one pane")
		const id = splitPaneAt("right")!
		expect(moveBlockedReason("p1", "left")).toBe("Already at the left edge")
		expect(moveBlockedReason("p1", "right")).toBeUndefined()
		movePaneBy("p1", "right")
		expect(paneIds(getPanesState().root)).toEqual([id, "p1"])
	})

	it("an unfocused pane whose thread left history goes Home", () => {
		openInNewPane({ kind: "thread", id: "gone" }, { focus: false })
		dropGoneThreads(new Set(["other"]))
		expect(paneLocations()).toEqual([{ kind: "home" }, { kind: "home" }])
	})

	it("the last thread deleted (empty history) still clears panes, and keeps what's left of their Back (finding 10)", () => {
		const id = openInNewPane({ kind: "thread", id: "b" }, { focus: false })!
		dropGoneThreads(new Set())
		expect(paneLocation(getPanesState().panes[id])).toEqual({ kind: "home" })
		const other = openInNewPane({ kind: "thread", id: "c" }, { focus: false })!
		setPaneStack(other, [{ kind: "task", id: "g", page: "home" }, thread("c")])
		dropGoneThreads(new Set())
		expect(paneLocation(getPanesState().panes[other])).toEqual({ kind: "task", id: "g", page: "home" })
	})

	it("a focused pane still opening a thread that's gone goes to what's left instead of waiting (finding 10)", () => {
		syncFocusedPane([HOME, thread("gone")], thread("gone"))
		restoreFocusedPane()
		expect(getPanesState().focusSwitch?.location).toEqual(thread("gone"))
		swapStack.mockClear()
		dropGoneThreads(new Set(["other"]))
		expect(swapStack).toHaveBeenLastCalledWith([HOME])
		expect(getPanesState().focusSwitch?.location).toEqual(HOME)
		// Before a reload's restore, the saved focused place is cleaned too.
		resetPanesState({ clock: () => now++ })
		registerPaneNavigator({ swapStack, adoptStack })
		syncFocusedPane([HOME, thread("gone")], thread("gone"))
		dropGoneThreads(new Set(), { includeFocused: true })
		expect(getPanesState().panes.p1.stack).toEqual([HOME])
	})
})

describe("narrow views", () => {
	it("without room for every pane's minimum, the layout reports no room; it comes back when there is", () => {
		splitPaneAt("right")
		setPaneRoom(340, 900)
		expect(getPanesState().room).toBe(false)
		// Hidden panes needn't be watched.
		openInNewPane({ kind: "thread", id: "x" }, { focus: false })
		expect(visiblePaneThreadIds()).toEqual([])
		setPaneRoom(1400, 900)
		expect(getPanesState().room).toBe(true)
		expect(visiblePaneThreadIds()).toEqual(["x"])
	})

	it("a divider can't squeeze a pane under its minimum, and a squeezed saved ratio gets its room back (finding 14)", () => {
		splitPaneAt("right")
		setPaneRoom(700, 900)
		expect(getPanesState().room).toBe(true)
		// Drag the divider to 10%: it stops where the left pane keeps 300 px.
		resizePanes([], 0, -0.4)
		const root = getPanesState().root
		expect(root.type === "split" && root.sizes[0] * 700).toBeGreaterThanOrEqual(298)
		expect(getPanesState().room).toBe(true)
		// A layout saved at 10% (another window size) is repaired when the view can fit both.
		const squeezed = {
			type: "split" as const,
			dir: "row" as const,
			children: root.type === "split" ? root.children : [],
			sizes: [0.1, 0.9],
		}
		expect(layoutFits(squeezed, 700, 900)).toBe(false)
		const fitted = fitSizes(squeezed, 700, 900)
		expect(layoutFits(fitted, 700, 900)).toBe(true)
	})

	it("one pane always has room", () => {
		setPaneRoom(200, 150)
		expect(getPanesState().room).toBe(true)
	})
})

describe("persistence", () => {
	it("the layout, each pane's place and the focused pane survive a reload", () => {
		openInNewPane({ kind: "thread", id: "a" }, { side: "bottom" })
		arrive()
		const before = getPanesState()
		resetPanesState({ restore: true })
		const after = getPanesState()
		expect(after.root).toEqual(before.root)
		expect(after.focusedId).toBe(before.focusedId)
		expect(paneLocations()).toEqual([{ kind: "home" }, { kind: "thread", id: "a" }])
	})

	it("saves to the webview's own state, keeping what else is there", () => {
		const api = (window as unknown as { __clineVsCodeApi: { getState: () => unknown; setState: (v: unknown) => void } })
			.__clineVsCodeApi
		api.setState({ other: 1 })
		splitPaneAt("right")
		expect(api.getState()).toMatchObject({ other: 1, "oneView.panes": { focusedId: "p2" } })
	})

	it("a damaged saved layout starts over with one pane", () => {
		;(window as unknown as { __clineVsCodeApi: { setState: (v: unknown) => void } }).__clineVsCodeApi.setState({
			"oneView.panes": { root: { type: "split", dir: "diagonal" } },
		})
		resetPanesState({ restore: true })
		expect(paneIds(getPanesState().root)).toEqual(["p1"])
	})

	it("keeps only places a pane shows (not Settings) in a saved history", () => {
		syncFocusedPane([HOME, thread("a"), { kind: "settings" }], { kind: "settings" })
		resetPanesState({ restore: true })
		expect(getPanesState().panes.p1.stack).toEqual([HOME, thread("a")])
	})
})

describe("threads open in other panes", () => {
	beforeEach(() => {
		resetPanesState()
		setPaneRoom(1400, 900)
	})

	it("lists the threads unfocused panes show, not the focused pane's", () => {
		expect(otherPaneThreadIds()).toEqual([])
		openInNewPane({ kind: "thread", id: "a" })
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: "a" })
		expect(otherPaneThreadIds()).toEqual([])
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		openInNewPane({ kind: "task", id: "t1" }, { focus: false })
		expect(otherPaneThreadIds()).toEqual(["b"])
	})

	it("lists the tasks unfocused panes show (page or notebook), not the focused pane's", () => {
		expect(otherPaneTaskIds()).toEqual([])
		openInNewPane({ kind: "task", id: "t1" })
		expect(otherPaneTaskIds()).toEqual([])
		openInNewPane({ kind: "task", id: "t2", page: "notebook" }, { focus: false })
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		expect(otherPaneTaskIds()).toEqual(["t2"])
	})
})
