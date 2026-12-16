import type { HistoryItem } from "@shared/HistoryItem"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { automationItem, runningRun, stepItems } from "@/components/automations/automationRunFixtures"
import { expectCenteredSpine } from "@/components/inbox/treeGeometry.testUtils"
import { openInNewPane, resetPanesState } from "@/components/panes/paneStore"
import { focusedPaneLocation, paneLocations, setUpPanes } from "@/components/panes/paneTestUtils"
import { consumeOpenNoteRequest } from "@/components/taskGroup/useTaskGroup"
import { setAutomationRunsForTest } from "@/hooks/useAutomationRuns"
import { ThreadList } from "./ThreadList"

const mocks = vi.hoisted(() => ({
	toggleTaskSettled: vi.fn(),
	toggleTaskStashed: vi.fn(),
	searchHistory: vi.fn(),
	openNote: vi.fn(),
	state: {} as Record<string, unknown>,
}))

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/services/grpc-client", () => ({
	AutomationServiceClient: {
		subscribeToAutomationRuns: () => () => {},
		listAutomations: async () => ({ automations: [] }),
	},
	TaskServiceClient: {
		toggleTaskSettled: (request: unknown) => mocks.toggleTaskSettled(request),
		toggleTaskStashed: (request: unknown) => mocks.toggleTaskStashed(request),
	},
	TaskGroupServiceClient: {
		searchHistory: (request: unknown) => mocks.searchHistory(request),
		openNote: (request: unknown) => mocks.openNote(request),
	},
}))

const NOW = Date.UTC(2026, 9, 29, 12)
const item = (id: string, extra: Partial<HistoryItem> = {}): HistoryItem => ({
	id,
	ts: NOW - 60_000,
	task: `task ${id}`,
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
	...extra,
})

const renderList = (props: Partial<Parameters<typeof ThreadList>[0]> = {}) => {
	const handlers = { onOpenThread: vi.fn(), onOpenTaskGroup: vi.fn() }
	render(<ThreadList now={NOW} {...handlers} {...props} />)
	return handlers
}

const rowFor = (id: string) => screen.getAllByTestId("one-view-row").find((row) => row.dataset.threadId === id) as HTMLElement

describe("ThreadList", () => {
	beforeEach(() => {
		const store = new Map<string, string>()
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
		})
		mocks.toggleTaskSettled.mockReset().mockResolvedValue({})
		mocks.toggleTaskStashed.mockReset().mockResolvedValue({})
		mocks.searchHistory.mockReset().mockResolvedValue({ results: [] })
		mocks.state = {
			taskHistory: [
				item("wait", {
					title: "Worktree menu rewrite",
					taskGroupId: "g1",
					lastLine: { author: "ask", text: "approve edit to a.ts" },
				}),
				item("run", {
					title: "Home ordering",
					lastLine: { author: "user", text: "order by my message" },
					ts: NOW - 30_000,
				}),
				item("done", {
					title: "Fix CRLF diffs",
					lastLine: { author: "agent", text: "All 81 tests pass." },
					ts: NOW - 120_000,
				}),
				item("you", { title: "Release notes", lastLine: { author: "user", text: "keep it short" }, ts: NOW - 180_000 }),
				item("stashed", { title: "Try Bun 1.5", isStashed: true }),
				item("old", { title: "Old thread", isSettled: true }),
			],
			sessionStatuses: { wait: "waiting", run: "running", stashed: "waiting" },
			taskGroups: [{ id: "g1", title: "Release 3", tags: [], createdAt: NOW, updatedAt: NOW }],
		}
	})

	it("shows each thread's status and last line with who said it", () => {
		renderList({ currentThreadId: "done" })
		expect(within(rowFor("wait")).getByTestId("one-view-row-line")).toHaveTextContent("Needs you: approve edit to a.ts")
		expect(within(rowFor("run")).getByTestId("one-view-row-line")).toHaveTextContent("Working…")
		expect(within(rowFor("done")).getByTestId("one-view-row-line")).toHaveTextContent("Agent: All 81 tests pass.")
		expect(within(rowFor("you")).getByTestId("one-view-row-line")).toHaveTextContent("You: keep it short")
		expect(within(rowFor("run")).getByRole("img", { name: "Running" })).toBeInTheDocument()
		expect(within(rowFor("wait")).getByRole("img", { name: "Waiting for you" })).toBeInTheDocument()
		expect(within(rowFor("done")).getByRole("img", { name: "Done" })).toBeInTheDocument()
		expect(rowFor("done")).toHaveAttribute("aria-current", "true")
		// The task row leads its thread.
		const task = screen.getByTestId("one-view-task")
		expect(within(task).getByTestId("one-view-task-row")).toHaveTextContent("Release 3")
		expect(within(task).getByText("Worktree menu rewrite")).toBeInTheDocument()
	})

	it("keeps Stashed and Settled collapsed, with the stashed thread that needs you counted", () => {
		renderList()
		expect(screen.queryByText("Try Bun 1.5")).toBeNull()
		expect(screen.queryByText("Old thread")).toBeNull()
		expect(screen.getByTestId("one-view-stashed-attention")).toHaveTextContent("1")
		fireEvent.click(screen.getByRole("button", { name: "Expand stashed" }))
		expect(screen.getByText("Try Bun 1.5")).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Expand settled" }))
		expect(screen.getByText("Old thread")).toBeInTheDocument()
	})

	it("opens threads and tasks, and stashes or settles from a row without opening it", () => {
		const handlers = renderList()
		fireEvent.click(rowFor("done"))
		expect(handlers.onOpenThread).toHaveBeenCalledWith("done")
		fireEvent.click(screen.getByTestId("one-view-task-row"))
		expect(handlers.onOpenTaskGroup).toHaveBeenCalledWith("g1")
		handlers.onOpenThread.mockClear()
		fireEvent.click(within(rowFor("done")).getByRole("button", { name: "Stash Fix CRLF diffs" }))
		expect(mocks.toggleTaskStashed).toHaveBeenCalledWith(expect.objectContaining({ taskId: "done" }))
		fireEvent.click(within(rowFor("done")).getByRole("button", { name: "Settle Fix CRLF diffs" }))
		expect(mocks.toggleTaskSettled).toHaveBeenCalledWith(expect.objectContaining({ taskId: "done" }))
		expect(handlers.onOpenThread).not.toHaveBeenCalled()
		fireEvent.click(screen.getByRole("button", { name: "Expand stashed" }))
		expect(within(rowFor("stashed")).getByRole("button", { name: "Unstash Try Bun 1.5" })).toBeInTheDocument()
		expect(screen.queryByTestId("one-view-new")).toBeNull()
	})

	it("moves between rows with ↑/↓ and opens with Enter", () => {
		const handlers = renderList()
		const search = screen.getByTestId("one-view-search")
		search.focus()
		fireEvent.keyDown(search, { key: "ArrowDown" })
		const rows = screen.getAllByRole("button").filter((element) => element.hasAttribute("data-list-row"))
		expect(document.activeElement).toBe(rows[0])
		fireEvent.keyDown(rows[0], { key: "ArrowDown" })
		expect(document.activeElement).toBe(rows[1])
		// Newest first: the running thread, then the task (its thread asked earlier).
		expect(rows[0]).toHaveAttribute("data-thread-id", "run")
		fireEvent.keyDown(rows[1], { key: "Enter" })
		expect(handlers.onOpenTaskGroup).toHaveBeenCalledWith("g1")
		fireEvent.keyDown(rows[0], { key: " " })
		expect(handlers.onOpenThread).toHaveBeenCalledWith("run")
		fireEvent.keyDown(rows[1], { key: "ArrowUp" })
		fireEvent.keyDown(rows[0], { key: "ArrowUp" })
		expect(document.activeElement).toBe(search)
	})

	it("filters in place, shows the message hit, narrows with chips, and Esc clears", async () => {
		vi.useFakeTimers()
		mocks.searchHistory.mockImplementation(async (request: { kind: string }) =>
			request.kind === "messages"
				? {
						results: [
							{
								kind: "message",
								id: "m",
								title: "Release notes",
								threadId: "you",
								snippet: "local drift or CRLF line endings",
								author: "you",
								ts: 1,
							},
						],
					}
				: { results: [{ kind: "note", id: "crlf", title: "CRLF handling", taskGroupId: "g1", snippet: "", ts: 1 }] },
		)
		renderList()
		const search = screen.getByTestId("one-view-search")
		fireEvent.change(search, { target: { value: "crlf" } })
		// Title matches show right away.
		expect(rowFor("done")).toBeInTheDocument()
		expect(screen.queryByText("Home ordering")).toBeNull()
		await act(async () => {
			vi.advanceTimersByTime(250)
		})
		vi.useRealTimers()
		const line = within(rowFor("you")).getByTestId("one-view-row-line")
		expect(line).toHaveTextContent("You: local drift or CRLF line endings")
		expect(within(line).getByTestId("one-view-hit")).toHaveTextContent("CRLF")
		expect(screen.getByTestId("one-view-note-row")).toHaveTextContent("CRLF handling")

		fireEvent.click(screen.getByTestId("one-view-filter"))
		fireEvent.click(screen.getByRole("button", { name: "Notes" }))
		expect(screen.queryByTestId("one-view-row")).toBeNull()
		expect(screen.getByTestId("one-view-note-row")).toBeInTheDocument()

		fireEvent.keyDown(search, { key: "Escape" })
		expect(search).toHaveValue("")
		expect(screen.queryByTestId("one-view-filter-chips")).toBeNull()
		expect(screen.getByText("Home ordering")).toBeInTheDocument()
	})

	it("a note opens its notebook page at that note; Open as file opens the markdown file", async () => {
		mocks.openNote.mockReset().mockResolvedValue({})
		mocks.searchHistory.mockImplementation(async (request: { kind: string }) => ({
			results:
				request.kind === "notes"
					? [{ kind: "note", id: "crlf", title: "CRLF handling", taskGroupId: "g1", snippet: "", ts: 1 }]
					: [],
		}))
		const onOpenNote = vi.fn()
		renderList({ onOpenNote })
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "crlf" } })
		const note = await screen.findByTestId("one-view-note-row")

		fireEvent.click(note)
		expect(onOpenNote).toHaveBeenCalledWith("g1", "crlf")
		expect(mocks.openNote).not.toHaveBeenCalled()

		fireEvent.keyDown(note, { key: "Enter" })
		expect(onOpenNote).toHaveBeenCalledTimes(2)

		fireEvent.click(within(note).getByRole("button", { name: "Open as file" }))
		expect(mocks.openNote).toHaveBeenCalledWith(expect.objectContaining({ taskGroupId: "g1", slug: "crlf" }))
		expect(onOpenNote).toHaveBeenCalledTimes(2)
	})

	it("without onOpenNote, a note goes straight to the task's notebook page", async () => {
		const navigateToTaskGroup = vi.fn()
		mocks.state = { ...mocks.state, navigateToTaskGroup }
		mocks.searchHistory.mockImplementation(async (request: { kind: string }) => ({
			results:
				request.kind === "notes"
					? [{ kind: "note", id: "crlf", title: "CRLF handling", taskGroupId: "g1", snippet: "", ts: 1 }]
					: [],
		}))
		renderList()
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "crlf" } })
		fireEvent.click(await screen.findByTestId("one-view-note-row"))
		expect(navigateToTaskGroup).toHaveBeenCalledWith("g1", "notebook")
		expect(consumeOpenNoteRequest("g1")).toBe("crlf")
	})

	it("says when nothing matches and offers to clear", async () => {
		renderList()
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "zzzz" } })
		expect(await screen.findByTestId("one-view-no-matches", undefined, { timeout: 2000 })).toHaveTextContent(
			"No matches for “zzzz”",
		)
		fireEvent.click(screen.getByText("Clear search"))
		expect(screen.getByTestId("one-view-search")).toHaveValue("")
	})

	it("says how to start when there are no threads yet", () => {
		mocks.state = { taskHistory: [], sessionStatuses: {}, taskGroups: [] }
		renderList()
		expect(screen.getByTestId("one-view-empty")).toHaveTextContent("No threads yet — start one in the composer")
	})

	it("renders a task like the home inbox: chevron, task icon, thread count, threads on a centered connector", () => {
		renderList()
		const task = screen.getByTestId("one-view-task")
		const row = within(task).getByTestId("one-view-task-row")
		expect(row).toHaveTextContent("1 thread")
		expect(row).toHaveAttribute("data-list-row")
		expect(within(task).getByTestId("inbox-task-group-waiting")).toHaveTextContent("1 needs you")
		expectCenteredSpine(task, "one-view-task-row", "one-view-row")
		fireEvent.click(within(row).getByRole("button", { name: "Collapse Release 3" }))
		expect(within(task).queryByTestId("task-spine")).toBeNull()
		expect(within(task).queryByTestId("one-view-row")).toBeNull()
	})

	it("collapses the open thread's task, keeps it collapsed across threads, and marks the task row current", () => {
		mocks.state = {
			...mocks.state,
			taskHistory: [...(mocks.state.taskHistory as HistoryItem[]), item("second", { title: "Second", taskGroupId: "g1" })],
		}
		const handlers = { onOpenThread: vi.fn(), onOpenTaskGroup: vi.fn() }
		const view = render(<ThreadList currentThreadId="wait" now={NOW} {...handlers} />)
		const taskRow = () => within(screen.getByTestId("one-view-task")).getByTestId("one-view-task-row")
		expect(rowFor("wait")).toHaveAttribute("aria-current", "true")
		expect(taskRow()).not.toHaveAttribute("data-current")

		fireEvent.click(within(taskRow()).getByRole("button", { name: "Collapse Release 3" }))
		expect(screen.queryByText("Worktree menu rewrite")).toBeNull()
		// Folded away, the open thread's task row shows it's where you are.
		expect(taskRow()).toHaveAttribute("data-current", "true")

		// Opening another thread in the task, then coming back, leaves it collapsed.
		view.rerender(<ThreadList currentThreadId="second" now={NOW} {...handlers} />)
		expect(screen.queryByText("Second")).toBeNull()
		expect(taskRow()).toHaveAttribute("data-current", "true")
		view.rerender(<ThreadList currentThreadId="run" now={NOW} {...handlers} />)
		expect(taskRow()).not.toHaveAttribute("data-current")
		view.rerender(<ThreadList currentThreadId="wait" now={NOW} {...handlers} />)
		expect(screen.queryByText("Worktree menu rewrite")).toBeNull()

		// A fresh list (the panel reopened) remembers the fold.
		view.unmount()
		render(<ThreadList currentThreadId="wait" now={NOW} {...handlers} />)
		expect(screen.queryByText("Worktree menu rewrite")).toBeNull()
		expect(taskRow()).toHaveAttribute("data-current", "true")

		// Expanding it again moves the mark back to the thread.
		fireEvent.click(within(taskRow()).getByRole("button", { name: "Expand Release 3" }))
		expect(rowFor("wait")).toHaveAttribute("aria-current", "true")
		expect(taskRow()).not.toHaveAttribute("data-current")
	})

	it("still expands a collapsed task while filtering", () => {
		renderList({ currentThreadId: "wait" })
		fireEvent.click(screen.getByRole("button", { name: "Collapse Release 3" }))
		expect(screen.queryByText("Worktree menu rewrite")).toBeNull()
		// Title matches show right away.
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "worktree" } })
		expect(rowFor("wait")).toBeInTheDocument()
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "" } })
		expect(screen.queryByText("Worktree menu rewrite")).toBeNull()
	})

	it("stashes and settles a whole task from its row", async () => {
		mocks.state.taskHistory = [
			...(mocks.state.taskHistory as HistoryItem[]),
			item("second", { title: "Second", taskGroupId: "g1" }),
		]
		const handlers = renderList()
		const row = screen.getByTestId("one-view-task-row")
		fireEvent.click(within(row).getByRole("button", { name: "Stash Release 3" }))
		await waitFor(() => expect(mocks.toggleTaskStashed).toHaveBeenCalledTimes(1))
		expect(mocks.toggleTaskStashed.mock.calls.flatMap(([request]) => request.taskIds)).toEqual(["wait", "second"])
		fireEvent.click(within(row).getByRole("button", { name: "Settle Release 3" }))
		// The waiting thread is live: settle leaves it open and says so.
		await waitFor(() =>
			expect(screen.getByTestId("inbox-task-group-settle-notice")).toHaveTextContent("Settled 1 · 1 still running"),
		)
		expect(handlers.onOpenTaskGroup).not.toHaveBeenCalled()
	})

	it("lists a fully stashed task under Stashed with Unstash", () => {
		mocks.state.taskHistory = (mocks.state.taskHistory as HistoryItem[]).map((entry) =>
			entry.taskGroupId === "g1" ? { ...entry, isStashed: true } : entry,
		)
		renderList()
		expect(screen.queryByTestId("one-view-task-row")).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Expand stashed" }))
		const stashed = screen.getByTestId("one-view-task-row").closest("[data-section]")
		expect(stashed).toHaveAttribute("data-section", "stashed")
		expect(screen.getByRole("button", { name: "Unstash Release 3" })).toBeInTheDocument()
	})

	it("swaps the time for the row actions on hover instead of covering the title", () => {
		renderList()
		const row = rowFor("done")
		expect(within(row).getByTestId("one-view-row-time")).toHaveClass("group-hover:hidden", "group-focus-within:hidden")
		const actions = within(row).getByTestId("row-actions")
		expect(actions).toHaveClass("hidden", "group-hover:flex", "group-focus-within:flex")
		expect(actions).not.toHaveClass("absolute")
		// In the title's line, after the title, so the title truncates before them.
		expect(actions.parentElement).toBe(within(row).getByText("Fix CRLF diffs").parentElement)
		expect(within(actions).getByRole("button", { name: "Stash Fix CRLF diffs" })).toHaveAttribute("title", "Stash")
	})
	it("opens filters without text, keeps what has a tag, and clears an empty result", () => {
		mocks.state.taskGroups = [
			{ id: "g1", title: "Release 3", tags: [{ kind: "label", value: "release" }], createdAt: NOW, updatedAt: NOW },
		]
		renderList()
		expect(screen.queryByText("Active")).toBeNull()
		fireEvent.click(screen.getByTestId("one-view-filter"))
		fireEvent.click(screen.getByRole("button", { name: "Tags" }))
		expect(rowFor("wait")).toBeInTheDocument()
		expect(screen.queryByText("Home ordering")).toBeNull()
		expect(screen.getByTestId("one-view-filter-count")).toHaveTextContent("1")
		fireEvent.click(screen.getByRole("button", { name: "Custom" }))
		fireEvent.change(screen.getByLabelText("From"), { target: { value: "2027-01-01" } })
		expect(screen.getByTestId("one-view-no-matches")).toHaveTextContent("with these filters")
		fireEvent.click(screen.getByTestId("one-view-no-matches-clear"))
		expect(screen.getByText("Home ordering")).toBeInTheDocument()
	})
	it("shows a thread's tags under its title, and in a task only the thread's own", () => {
		mocks.state.taskGroups = [
			{ id: "g1", title: "Release 3", tags: [{ kind: "label", value: "release" }], createdAt: NOW, updatedAt: NOW },
		]
		mocks.state.taskHistory = [
			item("solo", { title: "Solo thread", tags: [{ kind: "ticket", value: "ENG-42" }] }),
			item("member", { title: "Member thread", taskGroupId: "g1", tags: [{ kind: "label", value: "ui" }] }),
		]
		renderList()
		const solo = within(rowFor("solo")).getByTestId("one-view-row-detail")
		expect(solo).toHaveTextContent("ENG-42")
		const member = within(rowFor("member")).getByTestId("one-view-row-detail")
		expect(member).toHaveTextContent("ui")
		expect(member).not.toHaveTextContent("release")
		// The last line keeps its own element, so the tags don't run into it.
		expect(within(rowFor("solo")).getByTestId("one-view-row-line")).not.toHaveTextContent("ENG-42")
	})
	it("filters typed tags without a text search request", () => {
		mocks.state.taskHistory = [item("tagged", { tags: [{ kind: "label", value: "release" }] }), item("other")]
		renderList()
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "#release" } })
		expect(rowFor("tagged")).toBeInTheDocument()
		expect(screen.queryByText("task other")).toBeNull()
		expect(mocks.searchHistory).not.toHaveBeenCalled()
	})
	it("keeps filtered settled results collapsible without an Active header", () => {
		renderList()
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "Old thread" } })
		expect(screen.queryByText("Old thread")).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Expand settled" }))
		expect(screen.getByText("Old thread")).toBeInTheDocument()
		expect(screen.queryByText("Active")).toBeNull()
	})
	it("offers what to search as chips, with no list of tags", () => {
		mocks.state.taskHistory = Array.from({ length: 10 }, (_, i) =>
			item(`t${i}`, { tags: [{ kind: "label", value: `label${i}` }] }),
		)
		renderList()
		fireEvent.click(screen.getByTestId("one-view-filter"))
		const panel = within(screen.getByTestId("one-view-filter-chips"))
		for (const name of ["Threads", "Messages", "Notes", "Tags"]) {
			expect(panel.getByRole("button", { name })).toBeInTheDocument()
		}
		expect(panel.queryByRole("button", { name: "Tasks" })).toBeNull()
		expect(panel.queryByRole("button", { name: "label0" })).toBeNull()
		expect(screen.queryByRole("group", { name: "Tags" })).toBeNull()
	})
	it("the Tags chip searches tags only", () => {
		mocks.state.taskHistory = [
			item("tagged", { tags: [{ kind: "label", value: "release" }] }),
			item("named", { task: "release notes" }),
			item("other"),
		]
		renderList()
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "release" } })
		expect(rowFor("tagged")).toBeInTheDocument()
		expect(rowFor("named")).toBeInTheDocument()
		fireEvent.click(screen.getByTestId("one-view-filter"))
		fireEvent.click(screen.getByRole("button", { name: "Tags" }))
		expect(rowFor("tagged")).toBeInTheDocument()
		expect(rowFor("named")).toBeUndefined()
	})
	it("a row outside the open folder names it", () => {
		mocks.state.taskHistory = [
			item("other", { cwdOnTaskInitialization: "/somewhere/else" }),
			item("here", { cwdOnTaskInitialization: "/work/here" }),
		]
		mocks.state.workspaceRoots = [{ path: "/work/here" }]
		mocks.state.platform = "darwin"
		renderList()
		expect(rowFor("other")).toHaveTextContent("else")
		expect(rowFor("other").querySelector("[data-testid=thread-cwd-tag]")).not.toBeNull()
		expect(rowFor("here").querySelector("[data-testid=thread-cwd-tag]")).toBeNull()
	})
	it("Messages and Notes with no text say to type", () => {
		renderList()
		fireEvent.click(screen.getByTestId("one-view-filter"))
		fireEvent.click(screen.getByRole("button", { name: "Messages" }))
		expect(screen.getByTestId("one-view-no-matches")).toHaveTextContent("Type to search messages.")
		fireEvent.click(screen.getByRole("button", { name: "Notes" }))
		expect(screen.getByTestId("one-view-no-matches")).toHaveTextContent("Type to search messages and notes.")
		fireEvent.click(screen.getByTestId("one-view-no-matches-clear"))
		expect(screen.queryByTestId("one-view-no-matches")).toBeNull()
	})
	it("an automation thread is one row with its run's pills; its step threads aren't listed again", async () => {
		const run = runningRun()
		mocks.state.taskHistory = [
			automationItem(run, { ts: NOW - 60_000, taskGroupId: undefined }),
			...stepItems(run).map((step) => ({ ...step, ts: NOW - 30_000, taskGroupId: undefined })),
		]
		setAutomationRunsForTest([run])
		const { onOpenThread } = renderList()
		const row = rowFor("auto-run-a")
		expect(within(row).getByTestId("automation-run-pills")).toBeInTheDocument()
		expect(rowFor("t-build")).toBeUndefined()
		expect(screen.getAllByTestId("one-view-row")).toHaveLength(1)
		fireEvent.click(row)
		expect(onOpenThread).toHaveBeenCalledWith("auto-run-a")

		// A message hit in a step thread rolls up to the automation's row.
		mocks.searchHistory.mockResolvedValue({
			results: [
				{
					kind: "message",
					id: "m",
					title: "Build",
					threadId: "t-build",
					snippet: "retry the gateway",
					author: "agent",
					ts: 1,
				},
			],
		})
		fireEvent.change(screen.getByTestId("one-view-search"), { target: { value: "gateway" } })
		await waitFor(() => expect(within(rowFor("auto-run-a")).getByTestId("one-view-row-line")).toHaveTextContent("gateway"))
		expect(rowFor("t-build")).toBeUndefined()
		setAutomationRunsForTest([])
	})
})

describe("ThreadList › Open in new pane", () => {
	beforeEach(() => {
		const store = new Map<string, string>()
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
		})
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		resetPanesState()
		mocks.searchHistory.mockReset().mockResolvedValue({ results: [] })
		mocks.state = {
			taskHistory: [
				item("wait", { title: "Worktree menu rewrite", taskGroupId: "g1" }),
				item("done", { title: "Fix CRLF diffs" }),
			],
			sessionStatuses: {},
			taskGroups: [{ id: "g1", title: "Release 3", tags: [], createdAt: NOW, updatedAt: NOW }],
		}
	})

	it("right-clicking a thread row offers Open in new pane, which opens it in a new focused pane, not here", () => {
		setUpPanes()
		const { onOpenThread } = renderList()
		fireEvent.contextMenu(rowFor("done"))
		const menu = screen.getByTestId("row-context-menu")
		expect(within(menu).getByRole("menuitem", { name: /Stash/ })).toBeInTheDocument()
		fireEvent.click(within(menu).getByTestId("open-in-new-pane"))
		expect(paneLocations()).toEqual([{ kind: "home" }, { kind: "thread", id: "done" }])
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: "done" })
		expect(onOpenThread).not.toHaveBeenCalled()
		expect(screen.queryByTestId("row-context-menu")).toBeNull()
	})

	it("marks a thread an unfocused pane shows, with a tooltip saying so", () => {
		setUpPanes()
		openInNewPane({ kind: "thread", id: "done" }, { focus: false })
		renderList()
		expect(rowFor("done")).toHaveAttribute("data-in-other-pane", "true")
		expect(rowFor("done")).toHaveAttribute("title", "Fix CRLF diffs · Open in another pane")
		expect(rowFor("wait")).not.toHaveAttribute("data-in-other-pane")
		expect(rowFor("wait")).not.toHaveAttribute("title")
	})

	it("the active row has the left bar and selection; a row open elsewhere only a light tint", () => {
		setUpPanes()
		openInNewPane({ kind: "thread", id: "done" }, { focus: false })
		renderList({ currentThreadId: "wait" })
		expect(rowFor("wait").className).toContain("bg-selection/40")
		expect(rowFor("wait").className).toContain("shadow-[inset_2px_0_0_var(--vscode-focusBorder)]")
		expect(rowFor("done").className).toContain("bg-selection/15")
		expect(rowFor("done").className).not.toContain("inset_2px")
	})

	it("marks a task row whose page an unfocused pane shows", () => {
		setUpPanes()
		openInNewPane({ kind: "task", id: "g1" }, { focus: false })
		renderList()
		const taskRow = screen.getByTestId("one-view-task-row")
		expect(taskRow).toHaveAttribute("data-in-other-pane", "true")
		expect(taskRow).toHaveAttribute("title", "Release 3 · Open in another pane")
		expect(taskRow.className).toContain("bg-selection/15")
		expect(taskRow.className).not.toContain("inset_2px")
	})

	it("marks a task row whose notebook an unfocused pane shows", () => {
		setUpPanes()
		openInNewPane({ kind: "task", id: "g1", page: "notebook" }, { focus: false })
		renderList()
		expect(screen.getByTestId("one-view-task-row")).toHaveAttribute("data-in-other-pane", "true")
	})

	it("the task the focused pane shows has the active mark, not the open one", () => {
		setUpPanes()
		renderList({ currentTaskGroupId: "g1" })
		const taskRow = screen.getByTestId("one-view-task-row")
		expect(taskRow).toHaveAttribute("aria-current", "page")
		expect(taskRow).not.toHaveAttribute("data-in-other-pane")
		expect(taskRow).not.toHaveAttribute("title")
		expect(taskRow.className).toContain("bg-selection/40")
		expect(taskRow.className).toContain("shadow-[inset_2px_0_0_var(--vscode-focusBorder)]")
	})

	it("right-clicking a task row opens the task page in a new pane", () => {
		setUpPanes()
		const { onOpenTaskGroup } = renderList()
		fireEvent.contextMenu(screen.getByTestId("one-view-task-row"))
		fireEvent.click(within(screen.getByTestId("row-context-menu")).getByTestId("open-in-new-pane"))
		expect(focusedPaneLocation()).toEqual({ kind: "task", id: "g1", page: "home" })
		expect(onOpenTaskGroup).not.toHaveBeenCalled()
	})

	it("at 4 panes the entry says it replaces the pane used longest ago, and does", () => {
		setUpPanes()
		openInNewPane({ kind: "thread", id: "wait" })
		openInNewPane({ kind: "task", id: "g1" })
		openInNewPane({ kind: "thread", id: "wait" })
		renderList()
		fireEvent.contextMenu(rowFor("done"))
		const entry = within(screen.getByTestId("row-context-menu")).getByTestId("open-in-new-pane")
		expect(entry).toHaveTextContent("replaces a pane")
		// The first pane (Home) was focused longest ago.
		expect(entry).toHaveAttribute("title", expect.stringContaining("“New thread”"))
		fireEvent.click(entry)
		expect(paneLocations()).toHaveLength(4)
		expect(paneLocations()[0]).toEqual({ kind: "thread", id: "done" })
	})

	it("the Classic layout has no panes: the row's menu has no Open in new pane", () => {
		renderList()
		fireEvent.contextMenu(rowFor("done"))
		const menu = screen.getByTestId("row-context-menu")
		expect(within(menu).queryByTestId("open-in-new-pane")).toBeNull()
		expect(within(menu).getByRole("menuitem", { name: /Stash/ })).toBeInTheDocument()
	})

	it("an automation row's right-click opens its ⋯ menu, which has Open in new pane", () => {
		setUpPanes()
		const run = runningRun()
		const auto = automationItem(run)
		mocks.state.taskHistory = [auto]
		setAutomationRunsForTest([run])
		renderList()
		fireEvent.contextMenu(rowFor(auto.id))
		const menu = screen.getByTestId("automation-run-menu")
		fireEvent.click(within(menu).getByTestId("open-in-new-pane"))
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: auto.id })
		setAutomationRunsForTest([])
	})
})
