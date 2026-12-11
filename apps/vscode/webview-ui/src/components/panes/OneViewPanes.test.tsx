import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { clearQuestion, resetSideThreadSlots, showQuestion } from "@/components/sideThreads/sideThreadStore"
import { availablePaneCommands, usePaneCommandAvailability } from "./OneViewPanes"
import { getPanesState, openInNewPane, splitPaneAt } from "./paneStore"
import { setUpPanes } from "./paneTestUtils"
import { usePaneThreadWatch } from "./usePaneThreadWatch"

const mocks = vi.hoisted(() => ({
	watchPaneThreads: vi.fn(async (_request: { value: string[] }) => ({})),
	setPaneCommandsAvailable: vi.fn(async (_request: { commands: string[] }) => ({})),
	state: { currentTaskItem: { id: "a" } } as Record<string, unknown>,
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/services/grpc-client", () => ({
	SideThreadServiceClient: { watchPaneThreads: mocks.watchPaneThreads },
	UiServiceClient: { setPaneCommandsAvailable: mocks.setPaneCommandsAvailable },
}))

beforeEach(() => {
	setUpPanes()
	resetSideThreadSlots()
	mocks.state.currentTaskItem = { id: "a" }
	mocks.watchPaneThreads.mockClear()
	mocks.setPaneCommandsAvailable.mockClear()
})

describe("One view panes and the host", () => {
	it("leaving the panes (Classic) stops the host watching their threads (finding 9)", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		const { unmount } = renderHook(() => usePaneThreadWatch(true))
		expect(mocks.watchPaneThreads).toHaveBeenLastCalledWith({ value: ["a", "b"] })
		unmount()
		expect(mocks.watchPaneThreads).toHaveBeenLastCalledWith({ value: [] })
	})

	it("watches just the side question in Classic and clears its watch on dismissal", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		showQuestion("a", "q")
		renderHook(() => usePaneThreadWatch(false))
		expect(mocks.watchPaneThreads).toHaveBeenLastCalledWith({ value: ["q"] })
		act(() => clearQuestion("a"))
		expect(mocks.watchPaneThreads).toHaveBeenLastCalledWith({ value: [] })
	})

	it("nothing watched, nothing to stop", () => {
		mocks.state.currentTaskItem = undefined
		const { unmount } = renderHook(() => usePaneThreadWatch(true))
		unmount()
		expect(mocks.watchPaneThreads).not.toHaveBeenCalled()
	})

	it("pane keybindings are available only when they'd do something (finding 13)", () => {
		expect(availablePaneCommands(getPanesState())).toEqual(["splitRight", "splitDown"])
		splitPaneAt("right")
		expect(availablePaneCommands(getPanesState())).toEqual([
			"splitRight",
			"splitDown",
			"closePane",
			"focusNextPane",
			"focusPreviousPane",
		])
		splitPaneAt("right")
		splitPaneAt("right")
		// At the limit: no split, so Cmd/Ctrl+\\ reaches VS Code's own Split Editor.
		expect(availablePaneCommands(getPanesState())).toEqual(["closePane", "focusNextPane", "focusPreviousPane"])
	})

	it("tells the host, and takes them all back when the panes go away (Classic)", () => {
		const { unmount } = renderHook(() => usePaneCommandAvailability())
		expect(mocks.setPaneCommandsAvailable).toHaveBeenLastCalledWith({ commands: ["splitRight", "splitDown"] })
		unmount()
		expect(mocks.setPaneCommandsAvailable).toHaveBeenLastCalledWith({ commands: [] })
	})
})
