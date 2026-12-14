import { GetTaskGroupResponse } from "@shared/proto/cline/task_group"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { PaneScopeContext } from "@/components/panes/paneScopeContext"
import { getPanesState, openInNewPane, paneNote, resetPanesState, setPaneRoom, splitPaneAt } from "@/components/panes/paneStore"
import { focusedPaneLocation, setUpPanes } from "@/components/panes/paneTestUtils"
import { NotebookView, noteSlugFromPath } from "./NotebookView"
import { consumeOpenNoteRequest, requestNewNoteForm, requestOpenNote } from "./useTaskGroup"

const mocks = vi.hoisted(() => ({
	getTaskGroup: vi.fn(),
	createNote: vi.fn(),
	openNote: vi.fn(),
	notebookAction: vi.fn(),
	state: {} as Record<string, unknown>,
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/services/grpc-client", () => ({
	TaskGroupServiceClient: {
		notebookAction: (request: unknown) => mocks.notebookAction(request),
		getTaskGroup: (request: unknown) => mocks.getTaskGroup(request),
		createNote: (request: unknown) => mocks.createNote(request),
		openNote: (request: unknown) => mocks.openNote(request),
	},
}))

const NOW = 10 * 86_400_000
const HOUR = 3_600_000

const FIXTURE = GetTaskGroupResponse.fromPartial({
	group: { id: "g1", title: "Bulk invoice export", tags: [], noteCount: 3 },
	notes: [
		{
			slug: "ticket-brief",
			name: "Ticket brief",
			description: "Problem, scope and 7 ACs",
			size: 1229,
			updatedAt: NOW - 48 * HOUR,
			updatedBy: { kind: "thread", threadId: "t1", threadTitle: "Refine ticket" },
			readers: 4,
		},
		{
			slug: "decisions",
			name: "Decisions",
			description: "CSV only for v1, 10k row cap, async",
			size: 400,
			updatedAt: NOW - 3 * HOUR,
			updatedBy: { kind: "user" },
			readers: 2,
		},
		{
			slug: "review-checklist",
			name: "Review checklist",
			description: "What I check before opening the PR",
			size: 300,
			updatedAt: NOW - HOUR,
			updatedBy: { kind: "user" },
			readers: 0,
		},
	],
})

const renderView = async () => {
	render(<NotebookView now={NOW} taskGroupId="g1" />)
	await waitFor(() => expect(screen.getAllByTestId("notebook-note-row")).toHaveLength(3))
}

describe("NotebookView", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"ResizeObserver",
			class ResizeObserver {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		mocks.getTaskGroup.mockReset().mockResolvedValue(FIXTURE)
		mocks.createNote.mockReset().mockResolvedValue({ path: "/home/u/.cline/data/task-groups/g1/notebook/open-questions.md" })
		mocks.openNote.mockReset().mockResolvedValue({})
		mocks.notebookAction.mockReset().mockResolvedValue({
			json: JSON.stringify({
				versions: [{ id: "v1", ts: 1, content: "# Saved note", by: "you", diff: [] }],
				conversions: [],
			}),
		})
		mocks.state = { taskGroups: [], hideTaskGroupView: vi.fn(), navigateToTaskGroup: vi.fn() }
	})

	it("lists notes newest first with size, last writer, age and readers", async () => {
		await renderView()
		const rows = screen.getAllByTestId("notebook-note-row")
		expect(rows[0]).toHaveTextContent("Review checklist")
		expect(rows[0]).toHaveTextContent("300 B · by you · 1h")
		expect(rows[0]).not.toHaveTextContent("read by")
		expect(rows[1]).toHaveTextContent("400 B · by you · 3h · read by 2")
		expect(rows[2]).toHaveTextContent("Problem, scope and 7 ACs")
		expect(rows[2]).toHaveTextContent("1.2 KB · Refine ticket · 2d · read by 4")
	})

	it("has a ⌂ / Task / Notebook breadcrumb whose task crumb returns to the task page", async () => {
		await renderView()
		expect(screen.getByTestId("task-group-header")).toHaveTextContent("Bulk invoice export")
		expect(screen.getByTestId("task-group-header")).toHaveTextContent("Notebook")
		fireEvent.click(screen.getByTestId("crumb-task"))
		expect(mocks.state.navigateToTaskGroup).toHaveBeenCalledWith("g1", "home")
	})

	it("filters by name and description", async () => {
		await renderView()
		fireEvent.change(screen.getByLabelText("Filter notes"), { target: { value: "csv" } })
		expect(screen.getAllByTestId("notebook-note-row")).toHaveLength(1)
		expect(screen.getByTestId("notebook-note-row")).toHaveTextContent("Decisions")
		fireEvent.change(screen.getByLabelText("Filter notes"), { target: { value: "zzz" } })
		expect(screen.getByText("No notes match.")).toBeInTheDocument()
	})

	it("opens a note page with the doc editor, history and the file as a fallback", async () => {
		await renderView()
		fireEvent.click(screen.getAllByTestId("notebook-note-row")[2])
		await screen.findByText("Saved note")
		expect(screen.getByRole("button", { name: "History" })).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Open as file" }))
		expect(mocks.openNote).toHaveBeenCalledWith(expect.objectContaining({ taskGroupId: "g1", slug: "ticket-brief" }))
	})

	it("opens the note search asked for, and switches to another while open; another task's request waits", async () => {
		requestOpenNote("decisions", "g1")
		render(<NotebookView now={NOW} taskGroupId="g1" />)
		expect(await screen.findByRole("heading", { name: "Decisions" })).toBeInTheDocument()

		// Picked in search while this notebook is on screen.
		act(() => requestOpenNote("review-checklist", "g1"))
		expect(await screen.findByRole("heading", { name: "Review checklist" })).toBeInTheDocument()

		// A note in another task: this page leaves it for that task's notebook.
		act(() => requestOpenNote("other-note", "g2"))
		expect(screen.getByRole("heading", { name: "Review checklist" })).toBeInTheDocument()
		expect(consumeOpenNoteRequest("g2")).toBe("other-note")
	})

	it("edits a note in place: fields and body save together against the text it opened with", async () => {
		await renderView()
		fireEvent.click(screen.getAllByTestId("notebook-note-row")[2])
		await screen.findByText("Saved note")
		fireEvent.change(screen.getByDisplayValue("Problem, scope and 7 ACs"), { target: { value: "Scope" } })
		fireEvent.click(screen.getByRole("radio", { name: "Edit" }))
		fireEvent.change(screen.getByRole("textbox", { name: "Ticket brief body" }), { target: { value: "# New" } })
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		await waitFor(() =>
			expect(mocks.notebookAction).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "save",
					slug: "ticket-brief",
					content: "# New",
					baseContent: "# Saved note",
					description: "Scope",
				}),
			),
		)
	})

	it("pins About you at the top of a task's notebook", async () => {
		await renderView()
		fireEvent.click(screen.getByTestId("about-you-row"))
		expect(mocks.state.navigateToTaskGroup).toHaveBeenCalledWith("about-you", "notebook")
	})

	it("shows About you with its size and blocks new notes once it's full", async () => {
		mocks.getTaskGroup.mockResolvedValue(
			GetTaskGroupResponse.fromPartial({
				group: { id: "about-you", title: "About you", tags: [], noteCount: 1 },
				notes: [{ slug: "tools", name: "Tools", description: "", size: 4100, updatedAt: NOW, readers: 0, tokens: 1000 }],
			}),
		)
		render(<NotebookView now={NOW} taskGroupId="about-you" />)
		await screen.findByText("Tools")
		expect(screen.getByTestId("about-you-meter")).toHaveTextContent("1,000 / 1,000 tokens")
		expect(screen.getByText(/About you is full/)).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "＋ New note" })).toBeDisabled()
		expect(screen.queryByTestId("about-you-row")).not.toBeInTheDocument()
	})

	it("＋ New note creates the note inline, then opens it in Edit", async () => {
		await renderView()
		const created = GetTaskGroupResponse.fromPartial({
			...FIXTURE,
			notes: [...FIXTURE.notes, { slug: "open-questions", name: "Open questions", description: "Waiting on PM", size: 10 }],
		})
		mocks.getTaskGroup.mockResolvedValue(created)
		expect(screen.queryByTestId("notebook-new-note-form")).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "＋ New note" }))
		const create = screen.getByRole("button", { name: "Create & open" })
		expect(create).toBeDisabled()
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Open questions" } })
		fireEvent.change(screen.getByLabelText(/Description/), { target: { value: "Waiting on PM" } })
		fireEvent.click(create)
		await waitFor(() =>
			expect(mocks.createNote).toHaveBeenCalledWith(
				expect.objectContaining({ taskGroupId: "g1", name: "Open questions", description: "Waiting on PM" }),
			),
		)
		// The new note opens in the sidebar editor, not as a file.
		expect(await screen.findByRole("textbox", { name: "Open questions body" })).toBeInTheDocument()
		expect(mocks.openNote).not.toHaveBeenCalled()
	})

	it("Cancel closes the form without creating anything", async () => {
		await renderView()
		fireEvent.click(screen.getByRole("button", { name: "＋ New note" }))
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(screen.queryByTestId("notebook-new-note-form")).toBeNull()
		expect(mocks.createNote).not.toHaveBeenCalled()
	})

	it("opens with the form shown when the task page's ＋ New asked for it", async () => {
		requestNewNoteForm()
		await renderView()
		expect(screen.getByTestId("notebook-new-note-form")).toBeInTheDocument()
	})

	it("keeps the form open with an error when creating fails", async () => {
		mocks.createNote.mockRejectedValue(new Error("boom"))
		await renderView()
		fireEvent.click(screen.getByRole("button", { name: "＋ New note" }))
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "X" } })
		fireEvent.click(screen.getByRole("button", { name: "Create & open" }))
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't create the note")
		expect(mocks.openNote).not.toHaveBeenCalled()
	})
})

describe("noteSlugFromPath", () => {
	it("takes the file name without .md on any platform", () => {
		expect(noteSlugFromPath("/a/notebook/dev-plan.md")).toBe("dev-plan")
		expect(noteSlugFromPath("C:\\a\\notebook\\dev-plan-2.md")).toBe("dev-plan-2")
	})
})

describe("NotebookView › panes", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"ResizeObserver",
			class ResizeObserver {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		mocks.getTaskGroup.mockReset().mockResolvedValue(FIXTURE)
		mocks.notebookAction.mockReset().mockResolvedValue({ json: JSON.stringify({ versions: [], conversions: [] }) })
		mocks.state = { taskGroups: [], navigateToTaskGroup: vi.fn(), hideTaskGroupView: vi.fn() }
		setUpPanes()
	})

	it("right-clicking a note row opens the note in a new pane, at the note", async () => {
		await renderView()
		fireEvent.contextMenu(screen.getAllByTestId("notebook-note-row")[0])
		fireEvent.click(within(screen.getByTestId("row-context-menu")).getByTestId("open-in-new-pane"))
		expect(focusedPaneLocation()).toEqual({ kind: "task", id: "g1", page: "notebook" })
		// The new pane's notebook opens at the note; this one doesn't take it.
		expect(paneNote(getPanesState().focusedId, "g1")?.slug).toBe("review-checklist")
		expect(screen.queryByTestId("notebook-note-view")).toBeNull()
	})

	it("in an unfocused pane, it shows its full page and leaves the focused pane's note request alone", async () => {
		requestOpenNote("ticket-brief")
		render(
			<PaneScopeContext.Provider value={{ paneId: "p2", focused: false, live: false }}>
				<NotebookView initialNote="decisions" now={NOW} taskGroupId="g1" />
			</PaneScopeContext.Provider>,
		)
		await screen.findByTestId("notebook-note-view")
		expect(screen.getByRole("heading", { name: "Decisions" })).toBeInTheDocument()
		expect(screen.getByTestId("notebook-note-header").parentElement).not.toHaveClass("hidden")
		expect(consumeOpenNoteRequest()).toBe("ticket-brief")
	})

	it("a reused pane already showing this notebook moves to the note Open in new pane asked for (finding 12)", async () => {
		let now = 1
		resetPanesState({ clock: () => now++ })
		setPaneRoom(1400, 900)
		// Four panes; the oldest unfocused one shows this notebook at Decisions.
		const reused = openInNewPane({ kind: "note", taskGroupId: "g1", slug: "decisions" }, { focus: false })!
		splitPaneAt("right", { focus: false })
		splitPaneAt("right", { focus: false })
		render(
			<PaneScopeContext.Provider value={{ paneId: reused, focused: false, live: false }}>
				<NotebookView now={NOW} taskGroupId="g1" />
			</PaneScopeContext.Provider>,
		)
		expect(await screen.findByRole("heading", { name: "Decisions" })).toBeInTheDocument()
		// The same notebook's other note, at the limit: the stalest unfocused pane (this one) is reused.
		act(() => {
			expect(openInNewPane({ kind: "note", taskGroupId: "g1", slug: "ticket-brief" }, { focus: false })).toBe(reused)
		})
		expect(await screen.findByRole("heading", { name: "Ticket brief" })).toBeInTheDocument()
	})

	it("a pane's open note is saved and opens again after a reload", async () => {
		// The webview's own state, as VS Code keeps it across reloads.
		let saved: unknown
		;(window as unknown as { __clineVsCodeApi?: unknown }).__clineVsCodeApi = {
			getState: () => saved,
			setState: (value: unknown) => {
				saved = value
			},
		}
		resetPanesState()
		const id = openInNewPane({ kind: "note", taskGroupId: "g1", slug: "decisions" }, { focus: false })!
		resetPanesState({ restore: true })
		expect(paneNote(id, "g1")?.slug).toBe("decisions")
		render(
			<PaneScopeContext.Provider value={{ paneId: id, focused: false, live: false }}>
				<NotebookView now={NOW} taskGroupId="g1" />
			</PaneScopeContext.Provider>,
		)
		expect(await screen.findByRole("heading", { name: "Decisions" })).toBeInTheDocument()
		;(window as unknown as { __clineVsCodeApi?: unknown }).__clineVsCodeApi = undefined
	})
})
