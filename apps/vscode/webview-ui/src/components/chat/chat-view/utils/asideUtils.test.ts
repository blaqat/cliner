import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { paneIds } from "@/components/panes/paneLayout"
import {
	getPanesState,
	paneLocation,
	resetPanesState,
	setPaneRoom,
	setSideInNewPane,
	splitPaneAt,
} from "@/components/panes/paneStore"
import { recentlyStoppedIds } from "@/components/toasts/threadToastRules"
import { closeSideThread, startSideThread } from "./asideUtils"

const mocks = vi.hoisted(() => ({
	startSideThread: vi.fn(),
	showTaskWithId: vi.fn(),
	askResponse: vi.fn(),
}))

vi.mock("@/services/grpc-client", () => ({
	SideThreadServiceClient: { updateSideThread: vi.fn().mockResolvedValue({}), startSideThread: mocks.startSideThread },
	TaskServiceClient: { showTaskWithId: mocks.showTaskWithId, askResponse: mocks.askResponse },
}))

describe("closeSideThread", () => {
	it("counts as a stop, so the side thread doesn't toast Finished", async () => {
		await closeSideThread("side-1")
		expect(recentlyStoppedIds().has("side-1")).toBe(true)
	})
})

describe("/side with Open /side in a new pane on", () => {
	let next = 0
	beforeEach(() => {
		vi.clearAllMocks()
		next = 0
		mocks.startSideThread.mockImplementation(async () => ({ value: `side-${++next}` }))
		mocks.showTaskWithId.mockResolvedValue({})
		mocks.askResponse.mockResolvedValue({})
		// A clock that ticks, so "focused longest ago" is never a tie.
		let now = 0
		resetPanesState({ clock: () => ++now })
		setPaneRoom(1400, 900)
		setSideInNewPane(true)
	})
	afterEach(() => setSideInNewPane(false))

	const shown = () => {
		const state = getPanesState()
		return paneIds(state.root).map((id) => paneLocation(state.panes[id]))
	}

	it("in a view too small for the layout (the switcher shows), still opens a new pane and keeps focus", async () => {
		splitPaneAt("right", { focus: false })
		splitPaneAt("bottom", { focus: false })
		// The 340 px sidebar: only the focused pane shows, with a switcher.
		setPaneRoom(340, 800)
		expect(getPanesState().room).toBe(false)
		const focused = getPanesState().focusedId

		await startSideThread({ taskId: "main", messageTs: 1, text: "R16 side test" })

		expect(paneIds(getPanesState().root)).toHaveLength(4)
		expect(shown()).toContainEqual({ kind: "thread", id: "side-1" })
		expect(getPanesState().focusedId).toBe(focused)
		// Not opened over Main in the focused pane.
		expect(mocks.showTaskWithId).not.toHaveBeenCalled()
		expect(mocks.startSideThread.mock.calls[0][0].background).toBe(true)
	})

	it("at 4 panes in that view, replaces the pane focused longest ago, not the focused one", async () => {
		splitPaneAt("right", { focus: false })
		splitPaneAt("bottom", { focus: false })
		splitPaneAt("bottom", { focus: false })
		setPaneRoom(340, 800)
		const focused = getPanesState().focusedId

		await startSideThread({ taskId: "main", messageTs: 1, text: "first" })
		await startSideThread({ taskId: "main", messageTs: 1, text: "second" })

		expect(paneIds(getPanesState().root)).toHaveLength(4)
		expect(shown()).toEqual(
			expect.arrayContaining([
				{ kind: "thread", id: "side-1" },
				{ kind: "thread", id: "side-2" },
			]),
		)
		expect(getPanesState().focusedId).toBe(focused)
		expect(mocks.showTaskWithId).not.toHaveBeenCalled()
	})
})
