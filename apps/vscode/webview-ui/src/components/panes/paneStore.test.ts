import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NavLocation } from "@/components/navigation/navHistory"
import { paneIds } from "./paneLayout"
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
	paneLocation,
	paneToReplace,
	registerPaneNavigator,
	resetPanesState,
	restoreFocusedPane,
	setPaneRoom,
	splitPaneAt,
	syncFocusedPane,
	takePaneNote,
	unfocusedThreadIds,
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
	registerPaneNavigator({ swapStack })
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

	it("a switch that never lands stops waiting and marks the pane, so held actions are dropped", () => {
		openInNewPane({ kind: "thread", id: "b" })
		const id = getPanesState().focusedId
		now += 5000
		expirePendingFocus()
		expect(getPanesState().pending).toBeUndefined()
		expect(getPanesState().failedPaneId).toBe(id)
		focusPane("p1")
		expect(getPanesState().failedPaneId).toBeUndefined()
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

	it("watches the threads in unfocused panes, plus the focused one while its switch lands", () => {
		openInNewPane({ kind: "thread", id: "a" })
		arrive()
		openInNewPane({ kind: "thread", id: "b" })
		expect(unfocusedThreadIds().sort()).toEqual(["a", "b"])
		arrive()
		expect(unfocusedThreadIds()).toEqual(["a"])
	})

	it("after a reload with nothing on screen, the focused pane's place opens again", () => {
		syncFocusedPane([HOME, thread("a")], thread("a"))
		navStack = [HOME]
		restoreFocusedPane()
		expect(swapStack).toHaveBeenLastCalledWith([HOME, thread("a")])
		expect(getPanesState().pending?.location).toEqual(thread("a"))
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

	it("Open /side in a new pane can open without taking focus", () => {
		const id = openInNewPane({ kind: "thread", id: "side" }, { focus: false })!
		expect(getPanesState().focusedId).toBe("p1")
		expect(paneLocation(getPanesState().panes[id])).toEqual({ kind: "thread", id: "side" })
		expect(swapStack).not.toHaveBeenCalled()
	})

	it("a note opens its task's notebook in the new pane, which opens at the note once", () => {
		const id = openInNewPane({ kind: "note", taskGroupId: "g1", slug: "plan" })!
		expect(paneLocation(getPanesState().panes[id])).toEqual({ kind: "task", id: "g1", page: "notebook" })
		expect(takePaneNote(id, "g2")).toBeUndefined()
		expect(takePaneNote(id, "g1")).toBe("plan")
		expect(takePaneNote(id, "g1")).toBeUndefined()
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
})

describe("narrow views", () => {
	it("without room for every pane's minimum, the layout reports no room; it comes back when there is", () => {
		splitPaneAt("right")
		setPaneRoom(340, 900)
		expect(getPanesState().room).toBe(false)
		// Hidden panes needn't be watched.
		openInNewPane({ kind: "thread", id: "x" }, { focus: false })
		expect(unfocusedThreadIds()).toEqual([])
		setPaneRoom(1400, 900)
		expect(getPanesState().room).toBe(true)
		expect(unfocusedThreadIds()).toEqual(["x"])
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
