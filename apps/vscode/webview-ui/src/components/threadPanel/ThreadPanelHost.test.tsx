import type { ClineMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { WRAP_UP_PROMPT } from "@shared/sideThreads"
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { focusedPaneLocation, setUpPanes } from "@/components/panes/paneTestUtils"
import { SideQuestionCard } from "@/components/sideThreads/SideThreadCards"
import { getSideThreadSlots, resetSideThreadSlots, showBeside, showQuestion } from "@/components/sideThreads/sideThreadStore"
import { useSideQuestionDismissal } from "@/components/sideThreads/useSideQuestionDismissal"
import { type ThreadPanelData, ThreadPanelFrame, ThreadPanelHost, ThreadPanelToggle } from "./ThreadPanelHost"
import { reloadThreadPanelPrefs, resetThreadPanelUi } from "./threadPanelPrefs"

const mocks = vi.hoisted(() => ({
	state: {} as Record<string, unknown>,
	width: 900,
	rpc: {
		sendToSideThread: vi.fn(async (_request: unknown) => ({})),
		sendSideThreadNote: vi.fn(async (_request: unknown) => ({})),
		updateSideThread: vi.fn(async (_request: unknown) => ({})),
		showTaskWithId: vi.fn(async (_request: unknown) => ({})),
		stopSubagent: vi.fn(async (_request: unknown) => ({})),
		getTaskGroup: vi.fn(async (_request: unknown) => ({}) as unknown),
	},
}))

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/services/grpc-client", () => ({
	SideThreadServiceClient: {
		sendToSideThread: (request: unknown) => mocks.rpc.sendToSideThread(request),
		sendSideThreadNote: (request: unknown) => mocks.rpc.sendSideThreadNote(request),
		updateSideThread: (request: unknown) => mocks.rpc.updateSideThread(request),
	},
	TaskServiceClient: {
		showTaskWithId: (request: unknown) => mocks.rpc.showTaskWithId(request),
		stopSubagent: (request: unknown) => mocks.rpc.stopSubagent(request),
	},
	TaskGroupServiceClient: { getTaskGroup: (request: unknown) => mocks.rpc.getTaskGroup(request) },
}))
vi.mock("@/components/chat/composer/ContextUsageIndicator", () => ({
	AUTO_COMPACT_PERCENT: 90,
	useComposerContextUsage: () => ({ contextWindow: 1_000_000 }),
}))
vi.mock("@/components/worktrees/useWorktree", () => ({
	useWorktree: () => ({ state: undefined }),
	threadWorktreeAction: vi.fn(async () => ({})),
}))
vi.mock("@/components/chat/composer/BranchTaskSuggestion", () => ({ useBranchTaskSuggestion: () => undefined }))
vi.mock("@/components/common/MarkdownBlock", () => ({ default: ({ markdown }: { markdown?: string }) => <p>{markdown}</p> }))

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
const side = item("side", { parentTaskId: "main", task: "Is 500ms too short?", sideKind: "side" })
const closed = item("closed", { parentTaskId: "main", task: "Compare with the Go client", sideClosedAt: 5 })
const edit: ClineMessage = {
	ts: 2,
	type: "say",
	say: "tool",
	text: JSON.stringify({ tool: "editedExistingFile", path: "WebhookDispatcher.java" }),
}

const data: ThreadPanelData = {
	item: main,
	messages: [edit],
	usage: { totalCost: 1.84, lastApiReqTotalTokens: 412_000 },
	onNewSideThread: vi.fn(),
}

const Chat = ({ panel = data }: { panel?: ThreadPanelData }) => (
	<ThreadPanelHost data={panel}>
		<header>
			<ThreadPanelToggle />
		</header>
		<ThreadPanelFrame data={panel}>
			<div>chat</div>
		</ThreadPanelFrame>
	</ThreadPanelHost>
)

function renderPanel() {
	return render(<Chat />)
}

describe("thread panel", () => {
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
		reloadThreadPanelPrefs()
		resetThreadPanelUi()
		resetSideThreadSlots()
		for (const fn of Object.values(mocks.rpc)) fn.mockClear()
		mocks.width = 900
		mocks.state = {
			currentTaskItem: main,
			taskHistory: [main, side, closed],
			sessionStatuses: { side: "running" },
			clineMessages: [edit],
			mode: "act",
			currentBranch: "main",
			taskGroups: [],
			sideThreadViews: [],
			navigateToWalkthrough: vi.fn(),
			navigateToTaskGroup: vi.fn(),
		}
	})

	it("sits beside the messages when there's room; the header toggle hides it and remembers", () => {
		const { unmount } = renderPanel()
		const column = screen.getByTestId("thread-panel-column")
		expect(within(column).getByText("This thread")).toBeInTheDocument()
		expect(
			within(column)
				.getAllByTestId("thread-panel-section")
				.map((section) => section.dataset.section),
		).toEqual(["where", "side", "agents", "notes", "context"])
		expect(within(column).getByText("412k / 1m")).toBeInTheDocument()
		expect(within(column).getByText("$1.84")).toBeInTheDocument()
		expect(getSideThreadSlots().room).toBe(true)

		const toggle = screen.getByTestId("thread-panel-toggle")
		expect(toggle).toHaveAttribute("aria-expanded", "true")
		fireEvent.click(toggle)
		expect(screen.queryByTestId("thread-panel-column")).toBeNull()
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		unmount()

		reloadThreadPanelPrefs()
		renderPanel()
		expect(screen.queryByTestId("thread-panel-column")).toBeNull()
		fireEvent.click(screen.getByTestId("thread-panel-toggle"))
		expect(screen.getByTestId("thread-panel-column")).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Hide the thread panel" }))
		expect(screen.queryByTestId("thread-panel-column")).toBeNull()
	})

	it("opens over the messages when narrow, from the toggle; Esc closes it and the choice isn't remembered", async () => {
		mocks.width = 400
		const { unmount } = renderPanel()
		expect(screen.queryByTestId("thread-panel-column")).toBeNull()
		expect(getSideThreadSlots().room).toBe(false)
		const toggle = screen.getByTestId("thread-panel-toggle")
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		fireEvent.click(toggle)
		const overlay = await screen.findByTestId("thread-panel-overlay")
		expect(toggle).toHaveAttribute("aria-expanded", "true")
		expect(within(overlay).getAllByTestId("thread-panel-section")).toHaveLength(5)
		fireEvent.keyDown(overlay, { key: "Escape" })
		expect(screen.queryByTestId("thread-panel-overlay")).toBeNull()
		expect(toggle).toHaveAttribute("aria-expanded", "false")

		// A click elsewhere in VS Code only blurs the webview: that closes it too.
		fireEvent.click(toggle)
		expect(await screen.findByTestId("thread-panel-overlay")).toBeInTheDocument()
		act(() => {
			window.dispatchEvent(new Event("blur"))
		})
		expect(screen.queryByTestId("thread-panel-overlay")).toBeNull()

		// Clicking the toggle again closes it, too.
		fireEvent.click(toggle)
		expect(await screen.findByTestId("thread-panel-overlay")).toBeInTheDocument()
		fireEvent.click(toggle)
		expect(screen.queryByTestId("thread-panel-overlay")).toBeNull()

		// Open when the thread goes away: it doesn't open by itself next time.
		fireEvent.click(toggle)
		expect(await screen.findByTestId("thread-panel-overlay")).toBeInTheDocument()
		unmount()
		renderPanel()
		expect(screen.queryByTestId("thread-panel-overlay")).toBeNull()
	})

	it("with panes (overlay only), it floats over the chat even with room, and the open column choice stays (round 17)", async () => {
		mocks.width = 1400
		render(
			<ThreadPanelHost data={data}>
				<header>
					<ThreadPanelToggle />
				</header>
				<ThreadPanelFrame data={data} overlayOnly>
					<div>chat</div>
				</ThreadPanelFrame>
			</ThreadPanelHost>,
		)
		// Open beside the chat is the saved choice, but with panes it never takes a column.
		expect(screen.queryByTestId("thread-panel-column")).toBeNull()
		const toggle = screen.getByTestId("thread-panel-toggle")
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		fireEvent.click(toggle)
		const overlay = await screen.findByTestId("thread-panel-overlay")
		expect(within(overlay).getAllByTestId("thread-panel-section")).toHaveLength(5)
		// Clicking elsewhere closes it, as the overlay does without room.
		act(() => {
			window.dispatchEvent(new Event("blur"))
		})
		expect(screen.queryByTestId("thread-panel-overlay")).toBeNull()
	})

	it("has no toggle without a thread", () => {
		render(
			<ThreadPanelHost>
				<ThreadPanelToggle />
				<ThreadPanelFrame>
					<div>chat</div>
				</ThreadPanelFrame>
			</ThreadPanelHost>,
		)
		expect(screen.queryByTestId("thread-panel-toggle")).toBeNull()
	})

	it("lets the user choose which sections show, remembered, and never leaves it empty without a way back", () => {
		const { unmount } = renderPanel()
		// The menu stays open while you pick, like a checklist.
		fireEvent.click(screen.getByTestId("thread-panel-sections-menu"))
		for (const label of ["Branch & changes", "Side threads", "Agents", "Notes", "Context & cost"]) {
			fireEvent.click(screen.getByRole("menuitemcheckbox", { name: label }))
		}
		expect(screen.getByText("Every section is turned off.")).toBeInTheDocument()
		unmount()
		reloadThreadPanelPrefs()
		renderPanel()
		expect(screen.getByText("Every section is turned off.")).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Show all sections" }))
		expect(screen.getAllByTestId("thread-panel-section")).toHaveLength(5)
	})

	it("lists side threads with live status; closed ones wait behind Show more", () => {
		renderPanel()
		const rows = screen.getAllByTestId("agent-row")
		expect(rows).toHaveLength(1)
		expect(rows[0]).toHaveTextContent("Is 500ms too short?")
		expect(rows[0]).toHaveTextContent("running")
		fireEvent.click(screen.getByRole("button", { name: "Show 1 more" }))
		expect(screen.getAllByTestId("agent-row")[1]).toHaveTextContent("closed")
		fireEvent.click(screen.getByRole("button", { name: /New side thread/ }))
		expect(data.onNewSideThread).toHaveBeenCalled()
	})

	it("keeps side threads apart from subagents, with each subagent's usage, and badges live subagents on the toggle", () => {
		const agent = item("main__a", {
			isSubagent: true,
			parentTaskId: "main",
			task: "Find callers",
			subagentToolCalls: 3,
			tokensIn: 1000,
			tokensOut: 200,
			totalCost: 0.0123,
		})
		mocks.state = {
			...mocks.state,
			taskHistory: [main, side, closed, agent],
			sessionStatuses: { side: "running", main__a: "running" },
		}
		renderPanel()
		const sections = screen.getAllByTestId("thread-panel-section")
		const sideSection = sections.find((section) => section.dataset.section === "side") as HTMLElement
		const agentsSection = sections.find((section) => section.dataset.section === "agents") as HTMLElement
		expect(
			within(sideSection)
				.getAllByTestId("agent-row")
				.map((row) => row.dataset.kind),
		).toEqual(["side"])
		expect(within(sideSection).getByRole("button", { name: /New side thread/ })).toBeInTheDocument()
		expect(
			within(agentsSection)
				.getAllByTestId("agent-row")
				.map((row) => row.dataset.kind),
		).toEqual(["subagent"])
		expect(within(agentsSection).getByTestId("agent-usage")).toHaveTextContent("3 tools · 1,200 tokens · $0.0123")
		expect(screen.getByTestId("subagents-badge")).toHaveTextContent("1")
	})

	it("stops every live subagent at once and says when one couldn't be stopped", async () => {
		const agents = ["a", "b"].map((id) =>
			item(`main__${id}`, { isSubagent: true, parentTaskId: "main", task: `Agent ${id}` }),
		)
		mocks.state = {
			...mocks.state,
			taskHistory: [main, ...agents],
			sessionStatuses: { main__a: "running", main__b: "running" },
		}
		mocks.rpc.stopSubagent.mockRejectedValueOnce(new Error("gone"))
		vi.spyOn(console, "error").mockImplementation(() => undefined)
		renderPanel()
		await act(async () => {
			fireEvent.click(screen.getByTestId("stop-all-subagents"))
		})
		expect(mocks.rpc.stopSubagent).toHaveBeenCalledTimes(2)
		expect(screen.getByTestId("stop-all-subagents")).toHaveTextContent("Couldn't stop 1. Try again")
	})

	it("shows the thread's working folder above Branch & changes when it's outside the workspace, and a dot on the toggle while closed", () => {
		const away = { ...main, cwdOnTaskInitialization: "/work/other/api" }
		mocks.state = { ...mocks.state, currentTaskItem: away, workspaceRoots: [{ path: "/work/app" }], platform: "darwin" }
		render(<Chat panel={{ ...data, item: away }} />)
		const sections = screen.getByTestId("thread-panel-sections")
		expect(sections.firstElementChild).toBe(screen.getByTestId("thread-panel-cwd"))
		expect(screen.getByTestId("thread-panel-cwd")).toHaveTextContent("api")
		expect(screen.getByTestId("thread-panel-cwd")).toHaveTextContent("/work/other/api")
		expect(screen.queryByTestId("thread-panel-cwd-dot")).toBeNull()
		fireEvent.click(screen.getByTestId("thread-panel-toggle"))
		expect(screen.getByTestId("thread-panel-cwd-dot")).toBeInTheDocument()
	})

	it("opens a side thread beside Main in the column, sends to it, and wraps up with a note you approve", async () => {
		renderPanel()
		fireEvent.click(screen.getByRole("button", { name: "Open side thread Is 500ms too short?" }))
		expect(getSideThreadSlots().beside).toEqual({ main: "side" })
		expect(mocks.rpc.showTaskWithId).not.toHaveBeenCalled()
		const column = screen.getByTestId("side-thread-column")
		const input = within(column).getByRole("textbox", { name: "Message the side thread" })
		fireEvent.change(input, { target: { value: "And with jitter?" } })
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter" })
		})
		expect(mocks.rpc.sendToSideThread).toHaveBeenCalledWith(
			expect.objectContaining({ threadId: "side", text: "And with jitter?" }),
		)

		await act(async () => {
			fireEvent.click(within(column).getByTestId("wrap-up-button"))
		})
		expect(mocks.rpc.sendToSideThread).toHaveBeenLastCalledWith(expect.objectContaining({ text: WRAP_UP_PROMPT }))
		expect(screen.getByText("Drafting a note for main…")).toBeInTheDocument()
	})

	it("shows the wrap-up draft once the side thread answers; Send to main sends the note and closes it", async () => {
		showBeside("main", "side")
		mocks.state.sideThreadViews = [
			{
				id: "side",
				phase: "completed",
				messages: [
					{ ts: 1, type: "say", say: "user_feedback", text: WRAP_UP_PROMPT },
					{ ts: 2, type: "say", say: "text", text: "Keep 500ms. The flake is the fake clock." },
				],
			},
		]
		const { rerender } = renderPanel()
		await act(async () => {
			fireEvent.click(screen.getByTestId("wrap-up-button"))
		})
		rerender(<Chat panel={{ ...data }} />)
		expect(screen.getByText("Send this to main?")).toBeInTheDocument()
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Send to main" }))
		})
		expect(mocks.rpc.sendSideThreadNote).toHaveBeenCalledWith({
			threadId: "side",
			text: "Keep 500ms. The flake is the fake clock.",
		})
		expect(mocks.rpc.updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "side", closed: true }))
		expect(getSideThreadSlots().beside).toEqual({})
	})
})

describe("thread panel › Open in new pane", () => {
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
					this.callback([{ contentRect: { width: 900 } } as ResizeObserverEntry], this as unknown as ResizeObserver)
				}
				unobserve() {}
				disconnect() {}
			},
		)
		reloadThreadPanelPrefs()
		resetThreadPanelUi()
		resetSideThreadSlots()
		setUpPanes()
		for (const fn of Object.values(mocks.rpc)) fn.mockClear()
		mocks.state = {
			currentTaskItem: main,
			taskHistory: [main, side, closed],
			sessionStatuses: { side: "running" },
			clineMessages: [edit],
			mode: "act",
			currentBranch: "main",
			taskGroups: [],
			sideThreadViews: [],
			navigateToWalkthrough: vi.fn(),
			navigateToTaskGroup: vi.fn(),
		}
	})

	it("right-clicking a row under Agents opens that thread in a new pane", () => {
		renderPanel()
		fireEvent.contextMenu(screen.getByRole("button", { name: "Open side thread Is 500ms too short?" }))
		fireEvent.click(within(screen.getByTestId("row-context-menu")).getByTestId("open-in-new-pane"))
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: "side" })
		expect(getSideThreadSlots().beside).toEqual({})
		expect(mocks.rpc.showTaskWithId).not.toHaveBeenCalled()
	})

	it("right-clicking a note this thread wrote opens the note in a new pane", async () => {
		const filed = { ...main, taskGroupId: "g1" }
		mocks.state.currentTaskItem = filed
		mocks.state.taskHistory = [filed, side, closed]
		mocks.rpc.getTaskGroup.mockResolvedValue({
			group: { id: "g1", title: "Release 3", tags: [] },
			notes: [{ slug: "plan", name: "Plan" }],
			threads: [{ threadId: "main", task: "x", read: [], wrote: ["plan"] }],
		})
		render(<Chat panel={{ ...data, item: filed }} />)
		const link = await screen.findByTestId("thread-panel-note-link")
		expect(link).toHaveTextContent("Plan")
		fireEvent.contextMenu(link)
		fireEvent.click(within(screen.getByTestId("row-context-menu")).getByTestId("open-in-new-pane"))
		expect(focusedPaneLocation()).toEqual({ kind: "task", id: "g1", page: "notebook" })
	})
})

describe("side question card", () => {
	beforeEach(() => {
		resetSideThreadSlots()
		for (const fn of Object.values(mocks.rpc)) fn.mockClear()
		mocks.state = {
			currentTaskItem: main,
			taskHistory: [main, item("q", { parentTaskId: "main", task: "Is 500ms too short?", sideKind: "btw" })],
			sideThreadViews: [
				{
					id: "q",
					phase: "completed",
					messages: [
						{ ts: 1, type: "say", say: "user_feedback", text: "Is 500ms too short?" },
						{ ts: 2, type: "say", say: "text", text: "No, it fits." },
					],
				},
			],
		}
		showQuestion("main", "q")
	})

	it("answers above the composer and sends the answer to Main on request", async () => {
		render(<SideQuestionCard />)
		expect(screen.getByText("No, it fits.")).toBeInTheDocument()
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: /Send to main/ }))
		})
		expect(mocks.rpc.sendSideThreadNote).toHaveBeenCalledWith({ threadId: "q", text: "No, it fits." })
		expect(mocks.rpc.updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "q", closed: true }))
		expect(getSideThreadSlots().question).toEqual({})
	})

	it("keeps a completed answer readable until the next user message, then closes it", async () => {
		const initial: ClineMessage[] = [{ ts: 1, type: "say", say: "task", text: "Main question" }]
		const { rerender } = renderHook(({ messages }) => useSideQuestionDismissal("main", messages), {
			initialProps: { messages: initial },
		})
		render(<SideQuestionCard />)
		expect(screen.getByText("No, it fits.")).toBeInTheDocument()
		expect(screen.getByRole("button", { name: /Keep as side thread/ })).toBeEnabled()
		await act(async () => rerender({ messages: [...initial, { ts: 2, type: "say", say: "text", text: "Main reply" }] }))
		expect(mocks.rpc.updateSideThread).not.toHaveBeenCalled()
		await act(async () => rerender({ messages: [...initial, { ts: 3, type: "say", say: "user_feedback", text: "Next" }] }))
		expect(getSideThreadSlots().question).toEqual({})
		expect(screen.queryByTestId("side-question-card")).not.toBeInTheDocument()
		expect(mocks.rpc.updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "q", closed: true }))
	})

	it.each(["other", undefined])("closes a side question when switching to %s and does not restore it on return", async (id) => {
		const { rerender } = renderHook(
			({ threadId }: { threadId: string | undefined }) => useSideQuestionDismissal(threadId, []),
			{
				initialProps: { threadId: "main" as string | undefined },
			},
		)
		expect(getSideThreadSlots().question).toEqual({ main: "q" })
		await act(async () => rerender({ threadId: id }))
		await act(async () => rerender({ threadId: "main" }))
		expect(getSideThreadSlots().question).toEqual({})
		expect(mocks.rpc.updateSideThread).toHaveBeenCalledTimes(1)
	})

	it("closes the card with its close button", async () => {
		render(<SideQuestionCard />)
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Close the side question" }))
		})
		expect(screen.queryByTestId("side-question-card")).not.toBeInTheDocument()
		expect(mocks.rpc.updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "q", closed: true }))
	})

	it("keeps it as a side thread, or closes with Esc", async () => {
		const { unmount } = render(<SideQuestionCard />)
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: /Keep as side thread/ }))
		})
		expect(mocks.rpc.updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "q", kind: "side" }))
		// No room beside Main in this test: it opens as its own view.
		expect(mocks.rpc.showTaskWithId).toHaveBeenCalledWith(expect.objectContaining({ value: "q" }))
		unmount()

		showQuestion("main", "q")
		render(<SideQuestionCard />)
		await act(async () => {
			fireEvent.keyDown(screen.getByTestId("side-question-card"), { key: "Escape" })
		})
		expect(mocks.rpc.updateSideThread).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "q", closed: true }))
	})
})
