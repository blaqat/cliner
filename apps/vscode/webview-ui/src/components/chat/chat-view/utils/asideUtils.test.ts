import { beforeEach, describe, expect, it, vi } from "vitest"
import { paneIds } from "@/components/panes/paneLayout"
import { getPanesState, paneLocation, resetPanesState, setPaneRoom, splitPaneAt } from "@/components/panes/paneStore"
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

describe("/side", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.startSideThread.mockResolvedValue({ value: "side-1" })
		mocks.showTaskWithId.mockResolvedValue({})
		let now = 0
		resetPanesState({ clock: () => ++now })
		setPaneRoom(1400, 900)
	})

	it("opens and focuses a normal pane, sending the prompt only once", async () => {
		const mainPane = getPanesState().focusedId
		await startSideThread({ taskId: "main", messageTs: 1, text: "Investigate this", images: ["image"], files: ["file"] })

		const state = getPanesState()
		expect(paneIds(state.root)).toHaveLength(2)
		expect(state.focusedId).not.toBe(mainPane)
		expect(paneLocation(state.panes[state.focusedId])).toEqual({ kind: "thread", id: "side-1" })
		expect(mocks.startSideThread).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ background: true, text: "Investigate this", images: ["image"], files: ["file"] }),
		)
		expect(mocks.showTaskWithId).not.toHaveBeenCalled()
		expect(mocks.askResponse).not.toHaveBeenCalled()
	})

	it.each([
		false,
		true,
	])("opens in the focused view when a new pane won't fit (already compact: %s)", async (alreadyCompact) => {
		if (alreadyCompact) splitPaneAt("right", { focus: false })
		setPaneRoom(340, 800)
		const before = getPanesState()
		expect(before.room).toBe(!alreadyCompact)

		await startSideThread({ taskId: "main", messageTs: 1, text: "Investigate this" })

		expect(getPanesState().root).toBe(before.root)
		expect(getPanesState().focusedId).toBe(before.focusedId)
		expect(mocks.showTaskWithId).toHaveBeenCalledWith({ value: "side-1" })
		expect(mocks.askResponse).not.toHaveBeenCalled()
	})

	it("opens a third pane beside two when the refitted layout fits, even if halving the focused pane wouldn't", async () => {
		// 1167 px (the smoke test's view): halving one of two 50% panes gives ~291 px, under the 300 px
		// minimum, but the store refits three columns to ~389 px each.
		setPaneRoom(1167, 797)
		splitPaneAt("right")
		const before = getPanesState()
		expect(paneIds(before.root)).toHaveLength(2)

		await startSideThread({ taskId: "main", messageTs: 1, text: "Investigate this" })

		const state = getPanesState()
		expect(paneIds(state.root)).toHaveLength(3)
		expect(state.room).toBe(true)
		expect(paneLocation(state.panes[state.focusedId])).toEqual({ kind: "thread", id: "side-1" })
		expect(mocks.showTaskWithId).not.toHaveBeenCalled()
	})

	it("uses the ordinary least-recently-focused replacement at the four-pane limit", async () => {
		const oldest = splitPaneAt("right", { focus: false })!
		splitPaneAt("bottom", { focus: false })
		splitPaneAt("bottom", { focus: false })
		expect(getPanesState().room).toBe(true)

		await startSideThread({ taskId: "main", messageTs: 1, text: "Investigate this" })

		const state = getPanesState()
		expect(paneIds(state.root)).toHaveLength(4)
		expect(state.focusedId).toBe(oldest)
		expect(paneLocation(state.panes[oldest])).toEqual({ kind: "thread", id: "side-1" })
		expect(mocks.showTaskWithId).not.toHaveBeenCalled()
	})
})
