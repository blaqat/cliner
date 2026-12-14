import type { ChangeWalkthrough, WalkthroughRoundup } from "@shared/Walkthrough"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { modelSettingsFixture } from "@/components/models/modelSelector.fixture"
import { loadReviewStore, reviewStorageKey } from "./reviewState"
import WalkthroughView from "./WalkthroughView"

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	update: vi.fn(),
	roundUp: vi.fn(),
	save: vi.fn(),
	post: vi.fn(),
	state: {} as Record<string, unknown>,
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/components/chat/task-header/Breadcrumb", () => ({ Breadcrumb: () => <nav /> }))
vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: {
		getChangeWalkthrough: mocks.get,
		requestWalkthroughUpdate: mocks.update,
		roundUpWalkthrough: mocks.roundUp,
		saveWalkthroughRoundup: mocks.save,
		postWalkthroughRoundup: mocks.post,
	},
	UiServiceClient: { openUrl: vi.fn() },
}))

const fixture: ChangeWalkthrough = {
	version: 1,
	taskId: "task",
	scope: "thread",
	fingerprint: "diff-1",
	source: "fallback",
	title: "Cap exports",
	focus: "",
	warnings: [],
	chapters: [
		{
			id: "c1",
			title: "Runtime",
			stops: [
				{ id: "s1", title: "Queue the export", prose: "Enqueue a job.", hunkIds: ["h1"] },
				{ id: "s2", title: "Cap rows", prose: "A shared cap.", hunkIds: ["h2"] },
			],
		},
	],
	support: [],
	hunks: [
		{
			id: "h1",
			fingerprint: "fp-h1",
			fileId: "f1",
			path: "api/export.ts",
			header: "@@ -1 +1 @@",
			patch: "@@ -1 +1 @@\n-old\n+new\n",
			oldStart: 1,
			newStart: 1,
		},
		{
			id: "h2",
			fingerprint: "fp-h2",
			fileId: "f2",
			path: "shared/limits.ts",
			header: "@@ -1 +1 @@",
			patch: "@@ -1 +1 @@\n-a\n+b\n",
			oldStart: 1,
			newStart: 1,
		},
	],
}

const updated: ChangeWalkthrough = {
	...fixture,
	chapters: [
		{
			id: "c1",
			title: "Runtime",
			stops: [
				{ id: "s1", title: "Queue the export", prose: "Enqueue a job, then return its id.", hunkIds: ["h1", "h2"] },
				{ id: "u1-1", title: "Why a queue", prose: "Exports took minutes.", hunkIds: [] },
			],
		},
	],
	retiredStops: [{ id: "s2", title: "Cap rows" }],
	revision: {
		number: 1,
		summary: "Merged the cap into the queue stop",
		changedStopIds: ["s1"],
		addedStopIds: ["u1-1"],
		removedStopTitles: ["Cap rows"],
		headerChanged: false,
		at: 1,
	},
}

const response = (walk: ChangeWalkthrough) => ({ value: JSON.stringify(walk) })
const sent = (fn: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(fn.mock.calls[call][0].value)

beforeEach(() => {
	vi.clearAllMocks()
	const storage = new Map<string, string>()
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key),
	})
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
	mocks.state = {
		modelSettings: modelSettingsFixture(),
		currentTaskItem: { id: "task", ts: 1, task: "t" },
		taskHistory: [],
		taskGroups: [],
		navigateToTaskGroup: vi.fn(),
		navigateToSettings: vi.fn(),
		windowFocused: true,
		clineMessages: [],
	}
	mocks.get.mockResolvedValue(response(fixture))
	mocks.update.mockResolvedValue({})
	mocks.save.mockResolvedValue({})
})

describe("Update from chat", () => {
	it("sends the request with the revision on screen and the optional instruction, then goes back", async () => {
		const onDone = vi.fn()
		render(<WalkthroughView onDone={onDone} taskId="task" />)
		await screen.findByText("Queue the export")
		fireEvent.click(screen.getByRole("button", { name: /Update from chat/ }))
		fireEvent.change(screen.getByLabelText("What should change"), { target: { value: "Explain the queue" } })
		fireEvent.click(screen.getByRole("button", { name: /Send to thread/ }))
		await waitFor(() => expect(onDone).toHaveBeenCalled())
		expect(sent(mocks.update)).toMatchObject({
			taskId: "task",
			scope: "thread",
			fingerprint: "diff-1",
			revision: 0,
			instruction: "Explain the queue",
		})
	})

	it("marks what changed, keeps notes on kept stops and offers notes on removed stops back", async () => {
		localStorage.setItem(
			reviewStorageKey("task", "thread"),
			JSON.stringify({ "diff-1": { fallback: { notes: { s1: "keep me", s2: "about the cap" }, reviewed: {} } } }),
		)
		mocks.get.mockResolvedValue(response(updated))
		render(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		const banner = await screen.findByTestId("walkthrough-updated")
		expect(banner).toHaveTextContent("Merged the cap into the queue stop")
		expect(within(banner).getByTestId("walkthrough-updated-counts")).toHaveTextContent(
			"1 stop changed · 1 new · 1 removed (Cap rows)",
		)
		const badges = screen.getAllByTestId("walkthrough-stop-change").map((badge) => badge.textContent)
		expect(badges).toEqual(["Updated", "New"])
		// The kept stop's note stays; the removed stop's note waits in the banner.
		expect(screen.getByText("keep me")).toBeInTheDocument()
		expect(screen.getByTestId("walkthrough-unplaced")).toHaveTextContent("1 note")
		expect(loadReviewStore("task", "thread")["diff-1"].fallback?.notes).toEqual({ s1: "keep me" })
		fireEvent.click(within(banner).getByRole("button", { name: "Dismiss what changed" }))
		expect(screen.queryByTestId("walkthrough-stop-change")).not.toBeInTheDocument()
		expect(screen.queryByTestId("walkthrough-updated")).not.toBeInTheDocument()
	})

	it("loads Cline's update in place while the page is open", async () => {
		const view = render(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		await screen.findByText("Cap rows")
		mocks.get.mockResolvedValue(response(updated))
		mocks.state = { ...mocks.state, clineMessages: [{ ts: 2, type: "say", say: "walkthrough_ready" }] }
		view.rerender(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		await waitFor(() => expect(screen.getByTestId("walkthrough-updated")).toBeInTheDocument(), { timeout: 3000 })
		expect(screen.queryByText("Cap rows")).not.toBeInTheDocument()
		expect(screen.queryByTestId("walkthrough-moved")).not.toBeInTheDocument()
	})

	it("opens a local scope from an updated card and can go back to the original layout", async () => {
		mocks.get.mockResolvedValue(response({ ...updated, scope: "git" }))
		render(<WalkthroughView authoredId="local:git" onDone={vi.fn()} taskId="task" />)
		await screen.findByTestId("walkthrough-updated")
		expect(sent(mocks.get)).toEqual({ taskId: "task", scope: "git" })
		mocks.get.mockResolvedValue(response({ ...fixture, scope: "git" }))
		fireEvent.click(screen.getByRole("button", { name: "More actions" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: /Back to the original layout/ }))
		await screen.findByText("Cap rows")
		expect(sent(mocks.get, 1)).toEqual({ taskId: "task", scope: "git", dropUpdates: true })
	})
})

describe("Round up comments", () => {
	const roundup: WalkthroughRoundup = {
		builtAt: 1,
		fingerprint: "diff-1",
		comments: [
			{
				id: "c1",
				body: "Could this return the job id?",
				path: "api/export.ts",
				startLine: 1,
				sources: [{ kind: "note", label: "Note on api/export.ts:1", text: "return id??" }],
			},
		],
	}

	it("builds the list from the notes on the button, then keeps edits and posts the exact texts", async () => {
		localStorage.setItem(
			reviewStorageKey("task", "thread"),
			JSON.stringify({ "diff-1": { lineNotes: { "fp-h1:1-1": { note: "return id??" } } } }),
		)
		mocks.roundUp.mockResolvedValue({ value: JSON.stringify(roundup) })
		mocks.post.mockResolvedValue({ value: JSON.stringify({ ...roundup, postedAt: 5 }) })
		const onDone = vi.fn()
		render(<WalkthroughView onDone={onDone} taskId="task" />)
		await screen.findByText("Queue the export")
		fireEvent.click(within(screen.getByTestId("walkthrough-actions")).getByRole("button", { name: /Round up comments/ }))
		const body = (await screen.findByLabelText("Comment 1")) as HTMLTextAreaElement
		expect(sent(mocks.roundUp)).toMatchObject({
			fingerprint: "diff-1",
			lineNotes: [{ hunkId: "h1", line: 1, note: "return id??" }],
		})
		expect(screen.getByTestId("roundup-anchor")).toHaveTextContent("api/export.ts:1")
		fireEvent.click(screen.getByRole("button", { name: "Original" }))
		expect(screen.getByText("return id??", { selector: "p" })).toBeInTheDocument()
		fireEvent.change(body, { target: { value: "Please return the job id." } })
		await waitFor(() => expect(mocks.save).toHaveBeenCalled(), { timeout: 2000 })
		expect(sent(mocks.save).comments[0]).toMatchObject({ body: "Please return the job id.", edited: true })
		fireEvent.click(screen.getByRole("button", { name: /Add comment/ }))
		fireEvent.change(screen.getByLabelText("Comment 2"), { target: { value: "Nice cleanup." } })
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Post 2 comments" }))
		})
		await waitFor(() => expect(onDone).toHaveBeenCalled())
		expect(sent(mocks.post).comments.map((comment: { body: string }) => comment.body)).toEqual([
			"Please return the job id.",
			"Nice cleanup.",
		])
	})

	it("reopens a saved round-up with its edits, and drop can be undone", async () => {
		mocks.get.mockResolvedValue(response({ ...fixture, roundup: { ...roundup, fingerprint: "older" } }))
		render(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		expect(await screen.findByLabelText("Comment 1")).toHaveValue("Could this return the job id?")
		expect(screen.getByText(/changes moved since these were built/)).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Drop this comment" }))
		expect(screen.getByTestId("roundup-comment-dropped")).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "Post" })).toBeDisabled()
		expect(screen.getAllByText("Keep at least one comment with text to post").length).toBeGreaterThan(0)
		fireEvent.click(screen.getByRole("button", { name: "Restore" }))
		expect(screen.getByRole("button", { name: "Post 1 comment" })).toBeEnabled()
	})

	it("asks before Round up again replaces edits", async () => {
		mocks.get.mockResolvedValue(response({ ...fixture, roundup }))
		mocks.roundUp.mockResolvedValue({ value: JSON.stringify({ ...roundup, builtAt: 2 }) })
		render(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		fireEvent.change(await screen.findByLabelText("Comment 1"), { target: { value: "edited" } })
		fireEvent.click(screen.getByRole("button", { name: /Round up again/ }))
		const confirm = screen.getByTestId("roundup-confirm")
		expect(mocks.roundUp).not.toHaveBeenCalled()
		fireEvent.click(within(confirm).getByRole("button", { name: "Round up again" }))
		await waitFor(() => expect(screen.getByLabelText("Comment 1")).toHaveValue("Could this return the job id?"))
		expect(mocks.roundUp).toHaveBeenCalledTimes(1)
	})
})
