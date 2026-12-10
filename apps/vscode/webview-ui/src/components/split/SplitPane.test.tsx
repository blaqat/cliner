import type { HistoryItem } from "@shared/HistoryItem"
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { startSideThread } from "@/components/chat/chat-view/utils/asideUtils"
import { getSideThreadSlots, resetSideThreadSlots, setPanelRoom } from "@/components/sideThreads/sideThreadStore"
import { useWatchedSideThreads } from "@/components/sideThreads/useSideThread"
import { useInSplit } from "./InSplitContext"
import { SplitHost } from "./SplitPane"
import { getSplitState, openInSplit, resetSplitState, setSideInSplit, setSplitRoom } from "./splitStore"

const mocks = vi.hoisted(() => ({
	state: {} as Record<string, unknown>,
	width: 1000,
	group: { details: undefined as unknown, missing: false },
	rpc: {
		showTaskWithId: vi.fn(async (_request: unknown) => ({})),
		watchSideThreads: vi.fn(async (_request: unknown) => ({})),
		startSideThread: vi.fn(async (_request: unknown) => ({ value: "side-2" })),
		sendToSideThread: vi.fn(async (_request: unknown) => ({})),
	},
}))

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/services/grpc-client", () => ({
	SideThreadServiceClient: {
		watchSideThreads: (request: unknown) => mocks.rpc.watchSideThreads(request),
		startSideThread: (request: unknown) => mocks.rpc.startSideThread(request),
		sendToSideThread: (request: unknown) => mocks.rpc.sendToSideThread(request),
	},
	TaskServiceClient: { showTaskWithId: (request: unknown) => mocks.rpc.showTaskWithId(request) },
}))
vi.mock("@/components/common/MarkdownBlock", () => ({ default: ({ markdown }: { markdown?: string }) => <p>{markdown}</p> }))
// The pages themselves have their own tests; here they only report that they know they're in the split.
vi.mock("@/components/taskGroup/TaskGroupView", () => ({
	TaskGroupView: ({ taskGroupId }: { taskGroupId: string }) => {
		const inSplit = useInSplit()
		return <div data-testid="task-page">{`${taskGroupId}:${inSplit ? "in split" : "main"}`}</div>
	},
}))
vi.mock("@/components/taskGroup/NotebookView", () => ({
	NotebookView: ({ taskGroupId, initialNote }: { taskGroupId: string; initialNote?: string }) => (
		<div data-testid="notebook-page">{`${taskGroupId}/${initialNote}`}</div>
	),
}))
vi.mock("@/components/taskGroup/useTaskGroup", () => ({
	useTaskGroup: () => mocks.group,
	requestOpenNote: vi.fn(),
}))

const item = (id: string, fields: Partial<HistoryItem> = {}): HistoryItem => ({
	id,
	ts: Date.now() - 60_000,
	task: id,
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
	...fields,
})

const main = item("main", { task: "Fix flaky dispatcher test" })
const other = item("other", { task: "Release notes" })
const side = item("side", { parentTaskId: "main", task: "Is 500ms too short?", sideKind: "side" })

const renderHost = () =>
	render(
		<SplitHost>
			<div data-testid="main-view">main view</div>
		</SplitHost>,
	)

describe("split view", () => {
	beforeEach(() => {
		const store = new Map<string, string>()
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
		})
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(private callback: ResizeObserverCallback) {}
				observe() {
					this.callback(
						[{ contentRect: { width: mocks.width } } as ResizeObserverEntry],
						this as unknown as ResizeObserver,
					)
				}
				unobserve() {}
				disconnect() {}
			},
		)
		resetSplitState()
		resetSideThreadSlots()
		for (const fn of Object.values(mocks.rpc)) fn.mockClear()
		mocks.width = 1000
		mocks.group = { details: undefined, missing: false }
		mocks.state = {
			taskHistory: [main, other, side],
			sessionStatuses: {},
			sideThreadViews: [
				{
					id: "other",
					phase: "completed",
					messages: [
						{ ts: 1, type: "say", say: "task", text: "Write the release notes" },
						{ ts: 2, type: "say", say: "completion_result", text: "Done: notes drafted." },
					],
					earlier: 12,
				},
				{ id: "side", phase: "completed", messages: [{ ts: 3, type: "say", say: "text", text: "Probably fine." }] },
			],
			navigateToTaskGroup: vi.fn(),
		}
	})

	it("shows a thread to the right of the main view: header, collapsed This thread, its rows, view-only", () => {
		renderHost()
		expect(screen.queryByTestId("split-pane")).toBeNull()
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		const pane = screen.getByTestId("split-pane")
		expect(screen.getByTestId("main-view")).toBeInTheDocument()
		expect(within(pane).getByTestId("split-title")).toHaveTextContent("Release notes")
		expect(within(pane).getByText("Done: notes drafted.")).toBeInTheDocument()
		expect(within(pane).getByTestId("split-earlier")).toHaveTextContent("12 earlier messages")
		// This thread is collapsed in the split.
		expect(within(pane).getByTestId("split-thread-panel")).toHaveAttribute("aria-expanded", "false")
		expect(within(pane).queryByTestId("thread-panel-sections")).toBeNull()
		// Not a side thread: no composer here, and the way to reply is named.
		expect(within(pane).queryByRole("textbox")).toBeNull()
		expect(within(pane).getByTestId("split-view-only")).toHaveTextContent("Open it here to reply")
	})

	it("a side thread in the split keeps its composer and sends without focusing it", async () => {
		renderHost()
		act(() => void openInSplit({ kind: "thread", id: "side" }))
		const input = within(screen.getByTestId("split-pane")).getByRole("textbox", { name: "Message the side thread" })
		fireEvent.change(input, { target: { value: "And with jitter?" } })
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter" })
		})
		expect(mocks.rpc.sendToSideThread).toHaveBeenCalledWith(
			expect.objectContaining({ threadId: "side", text: "And with jitter?" }),
		)
		expect(mocks.rpc.showTaskWithId).not.toHaveBeenCalled()
	})

	it("opening another item replaces the one in the split", () => {
		renderHost()
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		act(() => void openInSplit({ kind: "thread", id: "side" }))
		expect(screen.getAllByTestId("split-pane")).toHaveLength(1)
		expect(screen.getByTestId("split-title")).toHaveTextContent("Is 500ms too short?")
		expect(getSplitState().item).toEqual({ kind: "thread", id: "side" })
	})

	it("Open here moves the item into the main view and closes the split", () => {
		renderHost()
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		fireEvent.click(screen.getByTestId("split-open-here"))
		expect(mocks.rpc.showTaskWithId).toHaveBeenCalledWith(expect.objectContaining({ value: "other" }))
		expect(screen.queryByTestId("split-pane")).toBeNull()
	})

	it("Open here on a task page opens it in the main view", () => {
		renderHost()
		act(() => void openInSplit({ kind: "task", id: "g1" }))
		fireEvent.click(screen.getByTestId("split-open-here"))
		expect(mocks.state.navigateToTaskGroup).toHaveBeenCalledWith("g1")
		expect(getSplitState().item).toBeUndefined()
	})

	it("Close closes the split", () => {
		renderHost()
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		fireEvent.click(screen.getByTestId("split-close"))
		expect(screen.queryByTestId("split-pane")).toBeNull()
		expect(getSplitState().item).toBeUndefined()
	})

	it("too narrow for two panes: Open in split opens the item full width instead", () => {
		mocks.width = 500
		renderHost()
		expect(getSplitState().room).toBe(false)
		let where = ""
		act(() => {
			where = openInSplit({ kind: "thread", id: "other" })
		})
		expect(where).toBe("full")
		expect(screen.queryByTestId("split-pane")).toBeNull()
		expect(mocks.rpc.showTaskWithId).toHaveBeenCalledWith(expect.objectContaining({ value: "other" }))
	})

	it("at 340 px the main view renders alone", () => {
		mocks.width = 340
		renderHost()
		expect(screen.getByTestId("main-view")).toBeInTheDocument()
		expect(screen.queryByTestId("split-pane")).toBeNull()
	})

	it("survives switching threads in the main view", () => {
		const { rerender } = renderHost()
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		mocks.state = { ...mocks.state, currentTaskItem: main }
		rerender(
			<SplitHost>
				<div data-testid="main-view">another thread</div>
			</SplitHost>,
		)
		expect(screen.getByTestId("split-title")).toHaveTextContent("Release notes")
	})

	it("closes with a note when its thread is stashed or deleted", () => {
		const { rerender } = renderHost()
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		mocks.state = { ...mocks.state, taskHistory: [main, { ...other, isStashed: true }, side] }
		rerender(
			<SplitHost>
				<div />
			</SplitHost>,
		)
		expect(screen.queryByTestId("split-pane")).toBeNull()
		expect(screen.getByTestId("split-notice")).toHaveTextContent("“Release notes” was stashed")

		act(() => void openInSplit({ kind: "thread", id: "side" }))
		expect(screen.queryByTestId("split-notice")).toBeNull()
		mocks.state = { ...mocks.state, taskHistory: [main] }
		rerender(
			<SplitHost>
				<div />
			</SplitHost>,
		)
		expect(screen.queryByTestId("split-pane")).toBeNull()
		expect(screen.getByTestId("split-notice")).toHaveTextContent("its thread was deleted")
		fireEvent.click(within(screen.getByTestId("split-notice")).getByRole("button", { name: "Dismiss" }))
		expect(screen.queryByTestId("split-notice")).toBeNull()
	})

	it("shows a task page and a note page, and closes when the task is deleted", () => {
		mocks.group = {
			details: { group: { id: "g1", title: "Release 3" }, notes: [{ slug: "plan", name: "Plan" }], threads: [] },
			missing: false,
		}
		const { rerender } = renderHost()
		act(() => void openInSplit({ kind: "task", id: "g1" }))
		expect(screen.getByTestId("split-title")).toHaveTextContent("Release 3")
		expect(screen.getByTestId("task-page")).toHaveTextContent("g1:in split")

		act(() => void openInSplit({ kind: "note", taskGroupId: "g1", slug: "plan" }))
		expect(screen.getByTestId("split-title")).toHaveTextContent("Plan")
		expect(screen.getByTestId("notebook-page")).toHaveTextContent("g1/plan")

		act(() => void openInSplit({ kind: "task", id: "g1" }))
		mocks.group = { details: undefined, missing: true }
		rerender(
			<SplitHost>
				<div />
			</SplitHost>,
		)
		expect(screen.queryByTestId("split-pane")).toBeNull()
		expect(screen.getByTestId("split-notice")).toHaveTextContent("its task was deleted")
	})

	it("the divider resizes the split and the width is remembered", () => {
		renderHost()
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		const divider = screen.getByTestId("split-resize")
		expect(divider).toHaveAttribute("aria-valuenow", "360")
		fireEvent.keyDown(divider, { key: "ArrowLeft" })
		expect(divider).toHaveAttribute("aria-valuenow", "376")
		expect(localStorage.getItem("oneView.splitWidth")).toBe("376")
	})

	it("the host keeps posting the split thread's rows", () => {
		setSplitRoom(true)
		renderHook(() => useWatchedSideThreads("main"))
		act(() => void openInSplit({ kind: "thread", id: "other" }))
		expect(mocks.rpc.watchSideThreads).toHaveBeenLastCalledWith(expect.objectContaining({ value: ["other"] }))
	})
})

describe("Settings › Layout › Open /side in a split", () => {
	beforeEach(() => {
		resetSplitState()
		resetSideThreadSlots()
		mocks.rpc.startSideThread.mockClear()
	})

	it("on: /side opens its side thread in the split", async () => {
		setSideInSplit(true)
		setSplitRoom(true)
		await startSideThread({ taskId: "main", messageTs: 1, text: "Is 500ms too short?" })
		expect(mocks.rpc.startSideThread).toHaveBeenCalledWith(expect.objectContaining({ background: true }))
		expect(getSplitState().item).toEqual({ kind: "thread", id: "side-2" })
		expect(getSideThreadSlots().beside).toEqual({})
	})

	it("off (the default): /side opens beside Main as before", async () => {
		setSplitRoom(true)
		setPanelRoom(true)
		await startSideThread({ taskId: "main", messageTs: 1, text: "Is 500ms too short?" })
		expect(getSplitState().item).toBeUndefined()
		expect(getSideThreadSlots().beside).toEqual({ main: "side-2" })
	})
})
