import type { ChangeWalkthrough } from "@shared/Walkthrough"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { modelSettingsFixture } from "@/components/models/modelSelector.fixture"
import { OneViewContext } from "@/components/oneView/OneViewContext"
import { reviewStorageKey } from "./reviewState"
import WalkthroughView from "./WalkthroughView"

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	generate: vi.fn(),
	ask: vi.fn(),
	revert: vi.fn(),
	send: vi.fn(),
	open: vi.fn(),
	openUrl: vi.fn(),
	state: {} as Record<string, unknown>,
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/components/chat/task-header/Breadcrumb", () => ({
	Breadcrumb: ({ crumbs }: { crumbs: { label: string }[] }) => <nav>{crumbs.map((c) => c.label).join(" › ")}</nav>,
}))
vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: {
		getChangeWalkthrough: mocks.get,
		generateChangeWalkthrough: mocks.generate,
		askWalkthrough: mocks.ask,
		revertWalkthroughChange: mocks.revert,
		sendWalkthroughNotes: mocks.send,
		openWalkthroughDiff: mocks.open,
	},
	UiServiceClient: { openUrl: (...args: unknown[]) => mocks.openUrl(...args) },
}))

const hunk = (id: string, path: string, patch: string, extra: Partial<ChangeWalkthrough["hunks"][number]> = {}) => ({
	id,
	fingerprint: `fp-${id}`,
	fileId: `file-${path}`,
	path,
	header: patch.split("\n")[0],
	patch,
	oldStart: 1,
	newStart: 1,
	...extra,
})

const fixture: ChangeWalkthrough = {
	version: 1,
	taskId: "task",
	scope: "thread",
	fingerprint: "diff-1",
	source: "fallback",
	title: "Cap bulk exports at 10k rows",
	focus: "Async worker plus a `MAX_EXPORT_ROWS` cap.",
	warnings: ["web: changes outside the primary root need Whole git diff."],
	chapters: [
		{
			id: "c1",
			title: "Runtime",
			stops: [
				{
					id: "s1",
					title: "Stop the request waiting",
					prose: "The export enqueues a job; `ExportWorker` picks it up.",
					hunkIds: ["h1", "h2"],
				},
				{ id: "s2", title: "Cap at 10k rows", prose: "Lives in `shared`.", hunkIds: ["h3"] },
			],
		},
		{ id: "c2", title: "UI", stops: [{ id: "s3", title: "Banner past the cap", prose: "", hunkIds: ["h4"] }] },
	],
	support: [{ id: "support", title: "Supporting changes", prose: "", hunkIds: ["h5"] }],
	hunks: [
		hunk(
			"h1",
			"api/export/controller.ts",
			"@@ -1,2 +1,2 @@\n context\n-  const csv = await buildCsv(rows)\n+  const job = await jobs.enqueue({ rows })\n",
		),
		hunk("h2", "api/export/controller.ts", "@@ -20,1 +20,2 @@\n+  return { jobId: job.id }\n"),
		hunk("h3", "shared/limits.ts", "@@ -0,0 +1,1 @@\n+export const MAX_EXPORT_ROWS = 10_000\n"),
		hunk("h4", "web/logo.png", "Binary file changed", { synthetic: true }),
		hunk("h5", "bun.lock", "@@ -1,1 +1,1 @@\n-lock-old\n+lock-new\n"),
	],
}

const response = (walk: ChangeWalkthrough) => ({ value: JSON.stringify(walk) })
const sent = (fn: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(fn.mock.calls[call][0].value)
const stop = (title: string) => screen.getByRole("article", { name: title })
// Syntax tokens split a code line across spans; match the complete line text.
const codeLine = (pattern: RegExp) => (_text: string, element: Element | null) =>
	!!element?.classList.contains("whitespace-pre") && pattern.test(element.textContent ?? "")

const baseState = () => ({
	modelSettings: modelSettingsFixture(),
	currentTaskItem: { id: "task", ts: 1, task: "Implement steps", title: "Implement steps 1–2", taskGroupId: "group" },
	taskHistory: [],
	taskGroups: [{ id: "group", title: "Bulk invoice export" }],
	navigateToTaskGroup: vi.fn(),
	navigateToSettings: vi.fn(),
	windowFocused: true,
	clineMessages: [],
})

async function renderPage(onDone = vi.fn()) {
	const view = render(<WalkthroughView onDone={onDone} taskId="task" />)
	await screen.findByText("Stop the request waiting")
	return { ...view, onDone }
}

beforeEach(() => {
	vi.clearAllMocks()
	const storage = new Map<string, string>()
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key),
	})
	// The Generate ▾ popover measures itself.
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
	mocks.state = baseState()
	mocks.get.mockResolvedValue(response(fixture))
	mocks.generate.mockResolvedValue(
		response({ ...fixture, source: "generated", profileId: "fast", chapters: [fixture.chapters[0]] }),
	)
	mocks.revert.mockResolvedValue(
		response({
			...fixture,
			fingerprint: "diff-2",
			chapters: [{ id: "c1", title: "Runtime", stops: [{ ...fixture.chapters[0].stops[0], id: "s1", hunkIds: ["h1"] }] }],
		}),
	)
	mocks.send.mockResolvedValue({})
	mocks.open.mockResolvedValue({})
	mocks.openUrl.mockResolvedValue({})
})
afterEach(() => vi.unstubAllGlobals())

describe("WalkthroughView", () => {
	it("fills the main region in one view, with the list toggle and no Home crumb", async () => {
		render(
			<OneViewContext.Provider value={{ enabled: true, listToggle: <button type="button">Hide the list</button> }}>
				<WalkthroughView onDone={vi.fn()} taskId="task" />
			</OneViewContext.Provider>,
		)
		await screen.findByText("Stop the request waiting")
		expect(screen.getByTestId("walkthrough-page")).not.toHaveClass("fixed")
		expect(screen.getByRole("navigation")).toHaveTextContent("Bulk invoice export › Implement steps 1–2 › Walkthrough")
		expect(screen.getByRole("navigation")).not.toHaveTextContent("Home")
		expect(screen.getByTestId("walkthrough-header").firstElementChild).toBe(
			screen.getByRole("button", { name: "Hide the list" }),
		)
	})

	it("renders chapters, stops and hunks from the document, with support collapsed", async () => {
		await renderPage()
		expect(screen.getByRole("navigation")).toHaveTextContent("Home › Bulk invoice export › Implement steps 1–2 › Walkthrough")
		expect(screen.getByRole("heading", { name: "Cap bulk exports at 10k rows" })).toBeVisible()
		expect(screen.getByText("MAX_EXPORT_ROWS", { selector: "code" }).tagName).toBe("CODE")
		expect(screen.getByRole("region", { name: "Runtime" })).toBeVisible()
		expect(screen.getByRole("region", { name: "UI" })).toBeVisible()
		expect(screen.getByTestId("walkthrough-source")).toHaveTextContent("From turns")
		expect(screen.getByTestId("walkthrough-progress")).toHaveTextContent("0 / 3 reviewed")
		expect(screen.getByText(/changes outside the primary root/)).toBeVisible()

		// Two hunks of one file sit under one file header.
		const first = stop("Stop the request waiting")
		expect(within(first).getAllByTestId("walkthrough-file")).toHaveLength(1)
		expect(within(first).getByText(codeLine(/const job = await jobs.enqueue/))).toBeVisible()
		// The sign sits beside the code (outside the selectable text), shown as − for removals.
		expect(
			within(first)
				.getByText(codeLine(/const csv = await buildCsv/))
				.closest("[data-line-index]")?.textContent,
		).toMatch(/^2−/)

		// A binary file says why it can't be reverted.
		const banner = stop("Banner past the cap")
		expect(within(banner).getByText(/Binary file: .*can't be reverted here/)).toBeVisible()
		expect(within(banner).queryByRole("button", { name: "Revert file" })).toBeNull()

		// Support is collapsed until opened.
		expect(screen.getByTestId("walkthrough-support")).toHaveTextContent("bun.lock")
		expect(screen.queryByText(/lock-new/)).toBeNull()
		fireEvent.click(within(screen.getByTestId("walkthrough-support")).getByRole("button", { expanded: false }))
		expect(screen.getByText(/lock-new/)).toBeVisible()
	})

	it("collapses a hunk and opens a file diff by host file id", async () => {
		await renderPage()
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getByRole("button", { name: /Collapse hunk @@ -1,2/ }))
		expect(within(first).queryByText(codeLine(/const job = await jobs.enqueue/))).toBeNull()
		expect(within(first).getByText(codeLine(/jobId: job.id/))).toBeVisible()
		fireEvent.click(within(first).getByRole("button", { name: "Open diff" }))
		await waitFor(() => expect(mocks.open).toHaveBeenCalledTimes(1))
		expect(sent(mocks.open)).toEqual({
			taskId: "task",
			scope: "thread",
			fingerprint: "diff-1",
			revision: 0,
			fileId: "file-api/export/controller.ts",
		})
	})

	it("adds and edits notes with quick chips, keeps them on reviewed stops, then sends one message and returns", async () => {
		const { onDone } = await renderPage()
		const sendButton = screen.getByRole("button", { name: "Send" })
		expect(sendButton).toBeDisabled()

		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getByRole("button", { name: "Add note" }))
		// A quiet box like the composer's quote note: no focus highlight drawing attention to itself.
		expect(within(first).getByTestId("note-editor").className).not.toContain("focus")
		fireEvent.click(within(first).getByRole("button", { name: "Add a test for this" }))
		expect(within(first).getByLabelText("Note on Stop the request waiting")).toHaveValue("Add a test for this.")
		fireEvent.click(within(first).getByRole("button", { name: "Done" }))
		expect(within(first).getByText("Add a test for this.")).toBeVisible()

		fireEvent.click(within(first).getByRole("button", { name: "Edit note" }))
		fireEvent.change(within(first).getByLabelText("Note on Stop the request waiting"), {
			target: { value: "Should the job id be a UUID?" },
		})
		fireEvent.click(within(first).getByRole("button", { name: "Done" }))

		fireEvent.click(within(first).getByRole("button", { name: "Mark reviewed" }))
		// A reviewed stop folds to its title, still counting its note; the title opens it again.
		expect(first).toHaveAttribute("data-folded", "true")
		expect(within(first).getByTestId("walkthrough-stop-note-count")).toHaveTextContent("1 note")
		expect(within(first).queryByText("Should the job id be a UUID?")).toBeNull()
		fireEvent.click(within(first).getByRole("button", { name: /Stop the request waiting/, expanded: false }))
		expect(within(first).getByRole("button", { name: "Reviewed" })).toBeVisible()
		expect(within(first).getByText("Should the job id be a UUID?")).toBeVisible()
		expect(screen.getByTestId("walkthrough-progress")).toHaveTextContent("1 / 3 reviewed")

		fireEvent.click(screen.getByRole("button", { name: "Add a note on the whole change" }))
		fireEvent.change(screen.getByLabelText("Note on the whole change"), { target: { value: "Check the error path." } })
		expect(screen.getByTestId("walkthrough-send-bar")).toHaveTextContent("Send 2 notes")

		fireEvent.click(screen.getByRole("button", { name: "Send 2 notes" }))
		await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
		expect(mocks.send).toHaveBeenCalledTimes(1)
		expect(sent(mocks.send)).toEqual({
			taskId: "task",
			scope: "thread",
			fingerprint: "diff-1",
			revision: 0,
			stopNotes: { s1: "Should the job id be a UUID?" },
			lineNotes: [],
			overallNote: "Check the error path.",
		})
		expect(mocks.send.mock.invocationCallOrder[0]).toBeLessThan(onDone.mock.invocationCallOrder[0])
	})

	it("shows the agent's words and Generate's notes inside the diff, above the lines they explain", async () => {
		mocks.get.mockResolvedValue(
			response({
				...fixture,
				annotations: [
					{ hunkId: "h1", line: 2, text: "Queue it instead of `buildCsv`.", kind: "turn", turnId: "turn3" },
					{ hunkId: "h2", line: 0, text: "Callers poll with this id.", kind: "why" },
				],
			}),
		)
		await renderPage()
		const first = stop("Stop the request waiting")
		const [turn, why] = within(first).getAllByTestId("walkthrough-annotation")
		expect(turn).toHaveTextContent("Turn 3“Queue it instead of buildCsv.”")
		expect(why).toHaveTextContent("WhyCallers poll with this id.")
		// Above the added line it explains, after the context and the removed line.
		const lines = within(first).getAllByTestId("walkthrough-diff-line")
		expect(lines[1].nextElementSibling).toBe(turn)
		expect(turn.nextElementSibling).toBe(lines[2])
		expect(lines[2]).toHaveTextContent("+ const job = await jobs.enqueue({ rows })")
	})

	it("notes one line from its number, which is sent with its hunk and line", async () => {
		const { onDone } = await renderPage()
		const first = stop("Stop the request waiting")
		expect(within(first).getAllByTestId("walkthrough-diff-line")[0]).toHaveTextContent(/^1/)
		// The removed line 2 is the old file's: its number says so.
		expect(within(first).getByRole("button", { name: "Note on old line 2" })).toBeInTheDocument()
		fireEvent.click(within(first).getByRole("button", { name: "Note on line 2" }))
		fireEvent.change(within(first).getByRole("textbox", { name: "Note on line 2" }), { target: { value: "UUID?" } })
		fireEvent.click(within(first).getByRole("button", { name: "Done" }))
		expect(within(first).getByTestId("walkthrough-line-note")).toHaveTextContent("You · line 2UUID?")
		expect(screen.getByRole("button", { name: "Send 1 note" })).toBeEnabled()

		// Folded once reviewed, the stop still counts it.
		fireEvent.click(within(first).getByRole("button", { name: "Mark reviewed" }))
		expect(within(first).getByTestId("walkthrough-stop-note-count")).toHaveTextContent("1 note")

		fireEvent.click(screen.getByRole("button", { name: "Send 1 note" }))
		await waitFor(() => expect(onDone).toHaveBeenCalled())
		expect(sent(mocks.send).lineNotes).toEqual([{ hunkId: "h1", line: 2, note: "UUID?" }])
	})

	it("notes a selection like quoting a message: every selected line, plus the exact text when partial", async () => {
		const { onDone } = await renderPage()
		const first = stop("Stop the request waiting")
		const lines = within(first).getAllByTestId("walkthrough-diff-line")
		// jsdom has no layout; the button only needs some rectangle to sit under.
		Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10)
		// Select from inside the removed line to inside the added one.
		const range = document.createRange()
		const pointAt = (row: HTMLElement, offset: number): [Node, number] => {
			// The code is the row's whitespace-pre span (its hover Ask button comes after it).
			const walker = document.createTreeWalker(row.querySelector(".whitespace-pre")!, NodeFilter.SHOW_TEXT)
			let node = walker.nextNode()
			while (node) {
				const length = node.textContent?.length ?? 0
				if (offset <= length) return [node, offset]
				offset -= length
				node = walker.nextNode()
			}
			throw new Error("Selection offset exceeds code line")
		}
		range.setStart(...pointAt(lines[1], 8))
		range.setEnd(...pointAt(lines[2], 13))
		window.getSelection()?.removeAllRanges()
		window.getSelection()?.addRange(range)
		fireEvent.mouseUp(within(first).getAllByTestId("walkthrough-diff")[0])
		fireEvent.click(await within(first).findByTestId("walkthrough-note-selection"))
		// Old line 2 to new line 2: one number, so it reads as one line.
		const box = within(first).getByRole("textbox", { name: "Note on line 2" })
		fireEvent.change(box, { target: { value: "Is enqueue awaited?" } })
		fireEvent.click(within(first).getByRole("button", { name: "Done" }))
		expect(within(first).getByTestId("walkthrough-line-note")).toHaveTextContent("Is enqueue awaited?")
		fireEvent.click(screen.getByRole("button", { name: "Send 1 note" }))
		await waitFor(() => expect(onDone).toHaveBeenCalled())
		const [note] = sent(mocks.send).lineNotes
		expect(note).toMatchObject({ hunkId: "h1", line: 1, endLine: 2, note: "Is enqueue awaited?" })
		expect(note.quote).toContain("const job")
	})

	it("marks a stop reviewed from its number and brings the next unreviewed stop into view", async () => {
		const scrolled: string[] = []
		vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
			callback()
			return 0
		})
		Element.prototype.scrollIntoView = function () {
			scrolled.push((this as HTMLElement).getAttribute("aria-label") ?? "")
		}
		await renderPage()
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getByRole("button", { name: "Mark Stop the request waiting reviewed" }))
		expect(first).toHaveAttribute("data-folded", "true")
		expect(screen.getByTestId("walkthrough-progress")).toHaveTextContent("1 / 3 reviewed")
		expect(scrolled).toEqual(["Cap at 10k rows"])
		// The check undoes it, and the stop opens again.
		fireEvent.click(within(first).getByRole("button", { name: "Mark Stop the request waiting not reviewed" }))
		expect(first).not.toHaveAttribute("data-folded")
		// The bar's ↓ goes to the next stop still to review after the one in view.
		fireEvent.click(screen.getByRole("button", { name: "Next stop to review" }))
		expect(scrolled.at(-1)).toBe("Banner past the cap")
	})

	it("reviews from the keyboard: J/K move, R marks, N notes, Esc goes back, but not while typing", async () => {
		vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
			callback()
			return 0
		})
		Element.prototype.scrollIntoView = () => {}
		const { onDone } = await renderPage()
		fireEvent.keyDown(window, { key: "j" })
		fireEvent.keyDown(window, { key: "r" })
		expect(stop("Cap at 10k rows")).toHaveAttribute("data-folded", "true")
		expect(stop("Stop the request waiting")).not.toHaveAttribute("data-folded")
		// R moved on to the next stop to review, so N notes that one.
		fireEvent.keyDown(window, { key: "n" })
		const box = within(stop("Banner past the cap")).getByLabelText("Note on Banner past the cap")
		// Typing an R in the note doesn't mark anything.
		fireEvent.keyDown(box, { key: "r" })
		expect(stop("Banner past the cap")).not.toHaveAttribute("data-folded")
		// K goes back up.
		fireEvent.keyDown(window, { key: "k" })
		fireEvent.keyDown(window, { key: "k" })
		fireEvent.keyDown(window, { key: "r" })
		expect(stop("Stop the request waiting")).toHaveAttribute("data-folded", "true")
		fireEvent.keyDown(box, { key: "Escape" })
		expect(onDone).not.toHaveBeenCalled()
		fireEvent.keyDown(window, { key: "Escape" })
		expect(onDone).toHaveBeenCalledTimes(1)
	})

	it("goes back to the thread from the bottom bar", async () => {
		const { onDone } = await renderPage()
		fireEvent.click(within(screen.getByTestId("walkthrough-send-bar")).getByRole("button", { name: "Thread" }))
		expect(onDone).toHaveBeenCalledTimes(1)
	})

	it("persists reviewed marks and notes per task, scope and fingerprint", async () => {
		const { unmount } = await renderPage()
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getByRole("button", { name: "Add note" }))
		fireEvent.change(within(first).getByLabelText("Note on Stop the request waiting"), { target: { value: "Keep me" } })
		fireEvent.click(within(first).getByRole("button", { name: "Done" }))
		fireEvent.click(within(first).getByRole("button", { name: "Mark reviewed" }))
		unmount()
		expect(Object.keys(JSON.parse(localStorage.getItem(reviewStorageKey("task", "thread")) ?? "{}"))).toEqual(["diff-1"])

		await renderPage()
		expect(screen.getByTestId("walkthrough-progress")).toHaveTextContent("1 / 3 reviewed")
		expect(within(stop("Stop the request waiting")).getByTestId("walkthrough-stop-note-count")).toHaveTextContent("1 note")
		fireEvent.click(
			within(stop("Stop the request waiting")).getByRole("button", { name: /Stop the request waiting/, expanded: false }),
		)
		expect(within(stop("Stop the request waiting")).getByText("Keep me")).toBeVisible()
		expect(screen.queryByTestId("walkthrough-moved")).toBeNull()
	})

	it("flags a changed fingerprint and drops the old review state only after Refresh", async () => {
		localStorage.setItem(
			reviewStorageKey("task", "thread"),
			JSON.stringify({ "diff-0": { fallback: { notes: { s1: "Old note" }, reviewed: { s2: true } } } }),
		)
		await renderPage()
		expect(screen.getByTestId("walkthrough-moved")).toHaveTextContent("Changes moved; refresh.")
		expect(screen.getByTestId("walkthrough-moved")).toHaveTextContent("1 note and 1 reviewed")
		expect(screen.queryByText("Old note")).toBeNull()
		expect(JSON.parse(localStorage.getItem(reviewStorageKey("task", "thread")) ?? "{}")).toHaveProperty("diff-0")

		fireEvent.click(within(screen.getByTestId("walkthrough-moved")).getByRole("button", { name: "Refresh" }))
		await waitFor(() => expect(screen.queryByTestId("walkthrough-moved")).toBeNull())
		expect(localStorage.getItem(reviewStorageKey("task", "thread"))).toBeNull()
	})

	it("notices the diff moving while open, keeps the page as it was, and refreshes on request", async () => {
		const { rerender } = await renderPage()
		fireEvent.click(within(stop("Cap at 10k rows")).getByRole("button", { name: "Mark reviewed" }))
		mocks.get.mockResolvedValue(response({ ...fixture, fingerprint: "diff-2" }))
		mocks.state = { ...mocks.state, clineMessages: [{ ts: 2 }] }
		rerender(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		await waitFor(() => expect(screen.getByTestId("walkthrough-moved")).toBeVisible(), { timeout: 3000 })
		// Still showing the reviewed diff, and nothing can be sent against it.
		expect(screen.getByTestId("walkthrough-progress")).toHaveTextContent("1 / 3 reviewed")
		expect(screen.getByRole("button", { name: "Send" })).toBeDisabled()

		fireEvent.click(within(screen.getByTestId("walkthrough-moved")).getByRole("button", { name: "Refresh" }))
		await waitFor(() => expect(screen.queryByTestId("walkthrough-moved")).toBeNull())
		expect(screen.getByTestId("walkthrough-progress")).toHaveTextContent("0 / 3 reviewed")
		expect(localStorage.getItem(reviewStorageKey("task", "thread"))).toBeNull()
	})

	it("asks inline before reverting a hunk or a file", async () => {
		await renderPage()
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getAllByRole("button", { name: "Revert hunk" })[0])
		expect(mocks.revert).not.toHaveBeenCalled()
		expect(within(first).getByRole("alert")).toHaveTextContent("Revert this hunk?")
		fireEvent.click(within(within(first).getByRole("alert")).getByRole("button", { name: "Cancel" }))
		expect(within(first).queryByRole("alert")).toBeNull()

		fireEvent.click(within(first).getByRole("button", { name: "Revert file" }))
		expect(within(first).getByRole("alert")).toHaveTextContent("Revert every change to controller.ts?")
		fireEvent.click(within(first).getAllByRole("button", { name: "Revert hunk" })[1])
		const alert = within(first).getByRole("alert")
		expect(alert).toHaveTextContent("Revert this hunk?")
		fireEvent.click(within(alert).getByRole("button", { name: "Revert hunk" }))
		await waitFor(() => expect(mocks.revert).toHaveBeenCalledTimes(1))
		expect(sent(mocks.revert)).toEqual({
			taskId: "task",
			scope: "thread",
			fingerprint: "diff-1",
			revision: 0,
			fileId: "file-api/export/controller.ts",
			hunkId: "h2",
			confirmed: true,
		})
		await waitFor(() => expect(screen.queryByText("Cap at 10k rows")).toBeNull())
	})

	it("carries notes to the same stop after the user's own revert", async () => {
		await renderPage()
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getByRole("button", { name: "Add note" }))
		fireEvent.change(within(first).getByLabelText("Note on Stop the request waiting"), { target: { value: "Survives" } })
		fireEvent.click(within(first).getByRole("button", { name: "Done" }))
		fireEvent.click(within(stop("Cap at 10k rows")).getByRole("button", { name: "Revert file" }))
		fireEvent.click(within(within(stop("Cap at 10k rows")).getByRole("alert")).getByRole("button", { name: "Revert file" }))
		await waitFor(() => expect(screen.queryByText("Cap at 10k rows")).toBeNull())
		expect(within(stop("Stop the request waiting")).getByText("Survives")).toBeVisible()
		expect(screen.queryByTestId("walkthrough-moved")).toBeNull()
	})

	it("never generates on mount; Generate uses the Background text model, then Regenerate", async () => {
		await renderPage()
		expect(mocks.generate).not.toHaveBeenCalled()
		expect(screen.getByRole("button", { name: /Generate$/ })).toHaveAttribute("title", "Generate with selected model")

		fireEvent.click(screen.getByRole("button", { name: /Generate$/ }))
		await waitFor(() => expect(screen.getByTestId("walkthrough-source")).toHaveTextContent("Generated"))
		expect(mocks.generate).toHaveBeenCalledTimes(1)
		const pick = { modelId: "qwen", levelId: "default" }
		expect(sent(mocks.generate)).toMatchObject({ taskId: "task", scope: "thread", pick, regenerate: false })

		fireEvent.click(screen.getByRole("button", { name: /Regenerate$/ }))
		await waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(2))
		expect(sent(mocks.generate, 1)).toMatchObject({ pick, regenerate: true })
	})

	it("says why Generate isn't there before the setup has moved, and links to Settings", async () => {
		mocks.state = { ...mocks.state, modelSettings: undefined }
		await renderPage()
		fireEvent.click(screen.getByRole("button", { name: /Generate isn't available/ }))
		expect(mocks.state.navigateToSettings).toHaveBeenCalledWith("models")
	})

	it("moves through the Generate ▾ menu with the arrow keys, Home and End", async () => {
		await renderPage()
		fireEvent.click(screen.getByRole("button", { name: "Generate options" }))
		const notes = await screen.findByRole("menuitemcheckbox", { name: /Add review notes/ })
		const manage = screen.getByRole("menuitem", { name: "Manage models…" })
		const menu = screen.getByRole("menu")
		notes.focus()
		fireEvent.keyDown(notes, { key: "ArrowDown" })
		expect(manage).toHaveFocus()
		fireEvent.keyDown(manage, { key: "ArrowDown" })
		expect(notes).toHaveFocus()
		fireEvent.keyDown(notes, { key: "ArrowUp" })
		expect(manage).toHaveFocus()
		fireEvent.keyDown(manage, { key: "Home" })
		expect(notes).toHaveFocus()
		fireEvent.keyDown(notes, { key: "End" })
		expect(manage).toHaveFocus()
		expect(within(menu).getAllByRole("separator")).toHaveLength(1)
	})

	it("shows a turn's short prose and reveals its full narration with Show more", async () => {
		const walk: ChangeWalkthrough = {
			...fixture,
			chapters: [
				{
					id: "c1",
					title: "Runtime",
					stops: [
						{
							id: "s1",
							title: "Stop the request waiting",
							prose: "Export now runs in a worker.",
							detail: "Plan: add a worker.\n\nRetrying the build.\n\nExport now runs in a worker.",
							hunkIds: ["h1", "h2"],
						},
						{ id: "s2", title: "Cap at 10k rows", prose: "Lives in `shared`.", hunkIds: ["h3"] },
					],
				},
			],
		}
		mocks.get.mockResolvedValue(response(walk))
		await renderPage()
		const card = stop("Stop the request waiting")
		expect(within(card).queryByText(/Retrying the build/)).toBeNull()
		fireEvent.click(within(card).getByRole("button", { name: "Show more" }))
		expect(within(card).getByText(/Retrying the build/)).toBeVisible()
		fireEvent.click(within(card).getByRole("button", { name: "Show less" }))
		expect(within(card).queryByText(/Retrying the build/)).toBeNull()
		expect(within(stop("Cap at 10k rows")).queryByRole("button", { name: "Show more" })).toBeNull()
	})

	it("opens Models from Manage models… in the Generate ▾ menu", async () => {
		await renderPage()
		fireEvent.click(screen.getByRole("button", { name: "Generate options" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Manage models…" }))
		expect(mocks.state.navigateToSettings).toHaveBeenCalledWith("models")
		await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Manage models…" })).toBeNull())
		expect(mocks.generate).not.toHaveBeenCalled()
	})

	describe("Regenerate with unsent notes", () => {
		const layoutB: ChangeWalkthrough = {
			...fixture,
			source: "generated",
			profileId: "fast",
			chapters: [
				{
					id: "g1",
					title: "Pipeline",
					stops: [
						{ id: "n1", title: "Export pipeline", prose: "", hunkIds: ["h1", "h2"] },
						{ id: "n2", title: "Banner", prose: "", hunkIds: ["h4"] },
					],
				},
			],
		}
		async function regenerateWithNotes() {
			await renderPage()
			fireEvent.click(screen.getByRole("button", { name: /Generate$/ }))
			await waitFor(() => expect(screen.getByTestId("walkthrough-source")).toHaveTextContent("Generated"))
			for (const [title, note] of [
				["Stop the request waiting", "Keep this note"],
				["Cap at 10k rows", "Where did this go"],
			]) {
				const card = stop(title)
				fireEvent.click(within(card).getByRole("button", { name: "Add note" }))
				fireEvent.change(within(card).getByLabelText(`Note on ${title}`), { target: { value: note } })
				fireEvent.click(within(card).getByRole("button", { name: "Done" }))
			}
			mocks.generate.mockResolvedValueOnce(response(layoutB))
			fireEvent.click(screen.getByRole("button", { name: /Regenerate$/ }))
			await screen.findByText("Export pipeline")
		}
		const stored = () => JSON.parse(localStorage.getItem(reviewStorageKey("task", "thread")) ?? "{}")

		it("moves notes to the stop over the same hunks and offers the ones that fit nowhere", async () => {
			await regenerateWithNotes()
			expect(within(stop("Export pipeline")).getByText("Keep this note")).toBeVisible()
			expect(screen.getByTestId("walkthrough-unplaced")).toHaveTextContent("1 note from the previous layout")
			expect(JSON.stringify(stored())).toContain("Cap at 10k rows: Where did this go")
		})

		it("recovers unplaced notes into the overall note", async () => {
			await regenerateWithNotes()
			fireEvent.click(
				within(screen.getByTestId("walkthrough-unplaced")).getByRole("button", { name: "Add to overall note" }),
			)
			expect(screen.queryByTestId("walkthrough-unplaced")).toBeNull()
			expect(stored()["diff-1"].overallNote).toBe("Cap at 10k rows: Where did this go")
		})

		it("drops unplaced notes only when discarded", async () => {
			await regenerateWithNotes()
			fireEvent.click(screen.getByRole("button", { name: /Regenerate$/ }))
			expect(screen.getByTestId("walkthrough-unplaced")).toBeVisible()
			fireEvent.click(within(screen.getByTestId("walkthrough-unplaced")).getByRole("button", { name: "Discard" }))
			expect(screen.queryByTestId("walkthrough-unplaced")).toBeNull()
			expect(JSON.stringify(stored())).not.toContain("Where did this go")
		})
	})

	it("shows Generate failures inline and keeps the free walkthrough", async () => {
		mocks.generate.mockRejectedValue(new Error("Choose a model for Generate"))
		await renderPage()
		fireEvent.click(screen.getByRole("button", { name: /Generate$/ }))
		expect(await screen.findByRole("alert")).toHaveTextContent("Choose a model for Generate")
		expect(sent(mocks.generate).pick).toEqual({ modelId: "qwen", levelId: "default" })
		expect(screen.getByTestId("walkthrough-source")).toHaveTextContent("From turns")
	})

	it("renders Generate as one split button: both halves the same height, no cost caption", async () => {
		await renderPage()
		const split = screen.getByTestId("walkthrough-generate")
		const main = within(split).getByRole("button", { name: /Generate$/ })
		const menu = within(split).getByRole("button", { name: "Generate options" })
		for (const half of [main, menu]) expect(half.className).toMatch(/\bh-6\b/)
		expect(main.className).toMatch(/\brounded-none\b/)
		expect(menu.className).toMatch(/\brounded-none\b/)
		expect(menu.className).toContain("border-l")
		expect(main.querySelector(".codicon-sparkle")).not.toBeNull()
		expect(screen.queryByTestId("walkthrough-generate-cost")).toBeNull()
		expect(screen.queryByText(/only when you click/i)).toBeNull()
		expect(screen.queryByText(/One call to/i)).toBeNull()
	})

	describe("collapsing", () => {
		const chapterToggle = (title: string) =>
			within(screen.getByRole("region", { name: title })).getByRole("button", { name: new RegExp(`^${title}`) })

		it("toggles a chapter's stops from its header", async () => {
			await renderPage()
			const toggle = chapterToggle("Runtime")
			expect(toggle).toHaveAttribute("aria-expanded", "true")
			fireEvent.click(toggle)
			expect(toggle).toHaveAttribute("aria-expanded", "false")
			expect(screen.queryByText("Stop the request waiting")).toBeNull()
			expect(screen.queryByText("Cap at 10k rows")).toBeNull()
			// Other chapters and the numbering stay put.
			expect(stop("Banner past the cap")).toBeVisible()
			expect(within(stop("Banner past the cap")).getByText("3")).toBeTruthy()
			fireEvent.click(toggle)
			expect(stop("Stop the request waiting")).toBeVisible()
		})

		it("toggles each hunk on its own", async () => {
			await renderPage()
			const first = stop("Stop the request waiting")
			const hunk = within(first).getByRole("button", { name: /Collapse hunk @@ -1,2/ })
			expect(hunk).toHaveAttribute("aria-expanded", "true")
			fireEvent.click(hunk)
			expect(within(first).queryByText(codeLine(/const job = await jobs.enqueue/))).toBeNull()
			expect(within(first).getByText(codeLine(/jobId: job.id/))).toBeVisible()
			fireEvent.click(within(first).getByRole("button", { name: /Expand hunk @@ -1,2/ }))
			expect(within(first).getByText(codeLine(/const job = await jobs.enqueue/))).toBeVisible()
		})

		it("collapses and expands everything from the ⋯ menu and the header toggle", async () => {
			await renderPage()
			fireEvent.click(screen.getByRole("button", { name: "More actions" }))
			fireEvent.click(await screen.findByRole("menuitem", { name: "Collapse all" }))
			expect(screen.queryAllByTestId("walkthrough-stop")).toHaveLength(0)
			for (const title of ["Runtime", "UI"]) expect(chapterToggle(title)).toHaveAttribute("aria-expanded", "false")

			// Reopening one chapter shows its stops with their hunks folded.
			fireEvent.click(chapterToggle("Runtime"))
			expect(stop("Stop the request waiting")).toBeVisible()
			expect(screen.queryByText(codeLine(/const job = await jobs.enqueue/))).toBeNull()

			fireEvent.click(screen.getByRole("button", { name: "More actions" }))
			fireEvent.click(await screen.findByRole("menuitem", { name: "Expand all" }))
			expect(screen.getAllByTestId("walkthrough-stop")).toHaveLength(3)
			expect(screen.getByText(codeLine(/const job = await jobs.enqueue/))).toBeVisible()

			// The header toggle flips between the two.
			fireEvent.click(screen.getByRole("button", { name: "Collapse all" }))
			expect(screen.queryAllByTestId("walkthrough-stop")).toHaveLength(0)
			fireEvent.click(screen.getByRole("button", { name: "Expand all" }))
			expect(screen.getAllByTestId("walkthrough-stop")).toHaveLength(3)
		})

		it("remembers collapse state per walkthrough while the page is open", async () => {
			await renderPage()
			fireEvent.click(chapterToggle("UI"))
			fireEvent.click(screen.getByRole("button", { name: "Whole git diff" }))
			await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
			// Another scope is its own walkthrough: nothing folded there.
			await waitFor(() => expect(chapterToggle("UI")).toHaveAttribute("aria-expanded", "true"))
			fireEvent.click(screen.getByRole("button", { name: "This thread" }))
			await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(3))
			await waitFor(() => expect(chapterToggle("UI")).toHaveAttribute("aria-expanded", "false"))
			expect(chapterToggle("Runtime")).toHaveAttribute("aria-expanded", "true")
		})
	})

	it("shows a quiet empty state that offers the whole git diff", async () => {
		mocks.get.mockResolvedValue(response({ ...fixture, chapters: [], support: [], hunks: [], warnings: [] }))
		render(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		const empty = await screen.findByTestId("walkthrough-empty")
		expect(empty).toHaveTextContent("No changes")
		expect(screen.queryByRole("heading", { name: fixture.title })).toBeNull()
		fireEvent.click(within(empty).getByRole("button", { name: "Show the whole git diff" }))
		await waitFor(() => expect(sent(mocks.get, 1)).toEqual({ taskId: "task", scope: "git" }))
	})

	it("shows a loading state while collecting changes", async () => {
		mocks.get.mockReturnValue(new Promise(() => {}))
		render(<WalkthroughView onDone={vi.fn()} taskId="task" />)
		expect(screen.getByTestId("walkthrough-loading")).toHaveTextContent("Collecting changes…")
	})

	it("switches scope with a free reload only", async () => {
		await renderPage()
		fireEvent.click(screen.getByRole("button", { name: "Whole git diff" }))
		await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
		expect(sent(mocks.get, 1)).toEqual({ taskId: "task", scope: "git" })
		await act(async () => {})
		expect(mocks.generate).not.toHaveBeenCalled()
	})

	describe("authored", () => {
		const authoredWalk: ChangeWalkthrough = {
			...fixture,
			scope: "authored",
			source: "authored",
			fingerprint: "auth-1",
			authoredId: "walk-1",
			origin: { label: "GitLab MR !128", url: "https://gitlab.example.com/team/app/-/merge_requests/128" },
			title: "Retry on checkout timeouts",
			hunks: fixture.hunks.map((h) => ({ ...h, external: true })),
		}

		async function renderAuthored() {
			mocks.get.mockResolvedValue(response(authoredWalk))
			render(<WalkthroughView authoredId="walk-1" onDone={vi.fn()} taskId="task" />)
			await screen.findByText("Stop the request waiting")
		}

		it("fetches the stored doc by authoredId and hides the scope switch and Generate", async () => {
			await renderAuthored()
			expect(sent(mocks.get)).toEqual({ taskId: "task", scope: "authored", authoredId: "walk-1" })
			expect(screen.queryByTestId("walkthrough-toolbar")).toBeNull()
			expect(screen.queryByRole("group", { name: "Scope" })).toBeNull()
			expect(screen.queryByRole("button", { name: /Generate$/ })).toBeNull()
			expect(screen.getByRole("heading", { name: "Retry on checkout timeouts" })).toBeVisible()
			expect(screen.getByTestId("walkthrough-progress")).toHaveTextContent("0 / 3 reviewed")
			expect(screen.getByTestId("walkthrough-source")).toHaveTextContent("Authored")
		})

		it("shows repair warnings with paths and headers as code", async () => {
			mocks.get.mockResolvedValue(
				response({
					...authoredWalk,
					warnings: ["Fixed the line counts in a hunk header in `app.js`: `@@ -1 +1 @@` → `@@ -1 +1,2 @@`"],
				}),
			)
			render(<WalkthroughView authoredId="walk-1" onDone={vi.fn()} taskId="task" />)
			expect((await screen.findByText("app.js")).tagName).toBe("CODE")
			expect(screen.getByText("@@ -1 +1,2 @@").tagName).toBe("CODE")
		})

		it("shows the origin as a link that opens externally", async () => {
			await renderAuthored()
			const origin = screen.getByTestId("walkthrough-origin")
			expect(origin).toHaveTextContent("GitLab MR !128")
			fireEvent.click(origin)
			expect(mocks.openUrl).toHaveBeenCalledTimes(1)
			expect(mocks.openUrl.mock.calls[0][0]).toEqual({ value: authoredWalk.origin?.url })
		})

		it("shows a label-only chip when the origin has no URL", async () => {
			mocks.get.mockResolvedValue(response({ ...authoredWalk, origin: { label: "A pasted diff" } }))
			render(<WalkthroughView authoredId="walk-1" onDone={vi.fn()} taskId="task" />)
			await screen.findByText("Stop the request waiting")
			const origin = screen.getByTestId("walkthrough-origin")
			expect(origin).toHaveTextContent("A pasted diff")
			expect(origin.tagName).not.toBe("BUTTON")
		})

		it("offers no Open diff or Revert anywhere, but keeps notes and marks", async () => {
			const { onDone } = await (async () => {
				const onDone = vi.fn()
				mocks.get.mockResolvedValue(response(authoredWalk))
				render(<WalkthroughView authoredId="walk-1" onDone={onDone} taskId="task" />)
				await screen.findByText("Stop the request waiting")
				return { onDone }
			})()
			expect(screen.queryByRole("button", { name: "Open diff" })).toBeNull()
			expect(screen.queryByRole("button", { name: "Revert file" })).toBeNull()
			expect(screen.queryByRole("button", { name: "Revert hunk" })).toBeNull()

			const first = stop("Stop the request waiting")
			fireEvent.click(within(first).getByRole("button", { name: "Add note" }))
			fireEvent.change(within(first).getByLabelText("Note on Stop the request waiting"), {
				target: { value: "Back off on 429s too?" },
			})
			fireEvent.click(within(first).getByRole("button", { name: "Done" }))
			fireEvent.click(within(first).getByRole("button", { name: "Mark reviewed" }))
			fireEvent.click(screen.getByRole("button", { name: "Send 1 note" }))
			await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
			expect(sent(mocks.send)).toEqual({
				taskId: "task",
				scope: "authored",
				authoredId: "walk-1",
				fingerprint: "auth-1",
				revision: 0,
				stopNotes: { s1: "Back off on 429s too?" },
				lineNotes: [],
				overallNote: undefined,
			})
		})

		it("keys review state by authoredId as well as fingerprint", async () => {
			await renderAuthored()
			fireEvent.click(within(stop("Cap at 10k rows")).getByRole("button", { name: "Mark reviewed" }))
			const stored = () => JSON.parse(localStorage.getItem(reviewStorageKey("task", "authored", "walk-1")) ?? "{}")
			expect(stored()["auth-1"].authored.reviewed).toEqual({ s2: true })
			expect(localStorage.getItem(reviewStorageKey("task", "thread"))).toBeNull()
		})
	})
})

it("Generate sends the shared model pick when modelSettings is present", async () => {
	const settings = modelSettingsFixture()
	settings.settings.roles.background.overrides.generate = { modelId: "sol", levelId: "medium" }
	mocks.state = { ...baseState(), modelSettings: settings }
	await renderPage()
	fireEvent.click(screen.getByRole("button", { name: /^Generate model:/ }))
	fireEvent.click(within(await screen.findByTestId("model-list")).getByRole("option", { name: "GPT-5.4" }))
	fireEvent.click(within(screen.getByTestId("effort-list")).getByRole("option", { name: "High" }))
	fireEvent.keyDown(screen.getByTestId("model-list"), { key: "Enter" })
	fireEvent.click(screen.getByRole("button", { name: "Generate" }))
	await waitFor(() => expect(mocks.generate).toHaveBeenCalled())
	const body = JSON.parse(mocks.generate.mock.calls[0][0].value)
	expect(body.pick).toEqual({ modelId: "g54", levelId: "high" })
	expect(body).not.toHaveProperty("profileId")
})

describe("walkthrough Ask selection", () => {
	it("opens Ask beside Note, sends host anchors, keeps answers inline and explicitly adds Q&A to Send", async () => {
		const askConfig = { pick: { modelId: "model", levelId: "high" }, label: "Model · High", context: "thread" as const }
		const thread = {
			id: "ask-1",
			hunkId: "h1",
			line: 1,
			endLine: 2,
			turns: [
				{ question: "Why enqueue?", answer: "To avoid blocking the request.", pick: askConfig.pick, context: "thread" },
			],
		}
		mocks.get.mockResolvedValue(response({ ...fixture, askConfig, askThreads: [] }))
		mocks.ask.mockResolvedValue({ value: JSON.stringify(thread) })
		await renderPage()
		const first = stop("Stop the request waiting")
		const lines = within(first).getAllByTestId("walkthrough-diff-line")
		Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10)
		const range = document.createRange()
		range.setStart(lines[1].querySelector(".whitespace-pre")!, 0)
		range.setEndAfter(lines[2].querySelector(".whitespace-pre")!)
		window.getSelection()?.removeAllRanges()
		window.getSelection()?.addRange(range)
		fireEvent.mouseUp(within(first).getAllByTestId("walkthrough-diff")[0])
		expect(await within(first).findByTestId("walkthrough-note-selection")).toHaveTextContent("Note")
		fireEvent.click(within(first).getByRole("button", { name: "Ask" }))
		expect(mocks.ask).not.toHaveBeenCalled()
		expect(mocks.send).not.toHaveBeenCalled()
		fireEvent.change(screen.getByRole("textbox", { name: "Question about selected lines" }), {
			target: { value: "Why enqueue?" },
		})
		fireEvent.click(screen.getByRole("button", { name: "Ask" }))
		await screen.findByText("To avoid blocking the request.")
		expect(sent(mocks.ask)).toMatchObject({
			taskId: "task",
			scope: "thread",
			fingerprint: "diff-1",
			hunkId: "h1",
			line: 1,
			endLine: 2,
			question: "Why enqueue?",
		})
		expect(mocks.send).not.toHaveBeenCalled()
		fireEvent.click(screen.getByRole("button", { name: "Add to Send" }))
		expect(mocks.send).not.toHaveBeenCalled()
		fireEvent.click(screen.getByRole("button", { name: "Send 1 note" }))
		await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce())
		expect(sent(mocks.send).lineNotes[0]).toMatchObject({ hunkId: "h1", line: 1, endLine: 2 })
		expect(sent(mocks.send).lineNotes[0].note).toContain("Question: Why enqueue?\nAnswer: To avoid blocking the request.")
	})
	it("restores saved answers and allows keyboard access to asking about a line", async () => {
		const askConfig = { pick: { modelId: "model", levelId: "high" }, label: "Model · High", context: "thread" as const }
		mocks.get.mockResolvedValue(
			response({
				...fixture,
				askConfig,
				askThreads: [
					{
						id: "saved",
						hunkId: "h1",
						line: 1,
						endLine: 2,
						turns: [{ question: "Why?", answer: "Saved explanation.", pick: askConfig.pick, context: "thread" }],
					},
				],
			}),
		)
		await renderPage()
		expect(screen.getByText("Saved explanation.")).toBeInTheDocument()
		expect(screen.getByRole("textbox", { name: "Follow-up question" })).toBeInTheDocument()
		expect(mocks.ask).not.toHaveBeenCalled()
		const line = within(stop("Stop the request waiting")).getAllByTestId("walkthrough-diff-line")[0]
		fireEvent.keyDown(line.querySelector("button")!, { key: "a" })
		expect(screen.getByRole("textbox", { name: "Question about selected lines" })).toBeInTheDocument()
	})
	it("asks from a line's Ask button, which the keyboard reaches from the line number", async () => {
		const askConfig = { pick: { modelId: "model", levelId: "high" }, label: "Model · High", context: "thread" as const }
		mocks.get.mockResolvedValue(response({ ...fixture, askConfig, askThreads: [] }))
		await renderPage()
		const line = within(stop("Stop the request waiting")).getAllByTestId("walkthrough-diff-line")[2]
		const button = within(line).getByTestId("walkthrough-line-ask")
		expect(button).toHaveAccessibleName("Ask why about line 2")
		expect(button).toHaveAttribute("tabindex", "-1")
		fireEvent.focus(within(line).getByRole("button", { name: /^Note on/ }))
		expect(button).toHaveAttribute("tabindex", "0")
		fireEvent.click(button)
		expect(screen.getByRole("textbox", { name: "Question about selected lines" })).toBeInTheDocument()
		expect(mocks.ask).not.toHaveBeenCalled()
	})
	it("turns a line note into a question with Ask instead, and removes the note once it's answered", async () => {
		const askConfig = { pick: { modelId: "model", levelId: "high" }, label: "Model · High", context: "thread" as const }
		const thread = {
			id: "ask-n",
			hunkId: "h1",
			line: 2,
			endLine: 2,
			turns: [
				{ question: "Is enqueue awaited?", answer: "Yes, before the reply.", pick: askConfig.pick, context: "thread" },
			],
		}
		mocks.get.mockResolvedValue(response({ ...fixture, askConfig, askThreads: [] }))
		mocks.ask.mockResolvedValue({ value: JSON.stringify(thread) })
		await renderPage()
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getAllByRole("button", { name: "Note on line 2" })[0])
		const box = within(first).getByRole("textbox", { name: "Note on line 2" })
		fireEvent.change(box, { target: { value: "Is enqueue awaited?" } })
		// Cmd/Ctrl+Enter still only saves the note.
		fireEvent.keyDown(box, { key: "Enter", metaKey: true, ctrlKey: true })
		expect(mocks.ask).not.toHaveBeenCalled()
		expect(within(first).getByTestId("walkthrough-line-note")).toHaveTextContent("Is enqueue awaited?")
		fireEvent.click(within(first).getByTestId("walkthrough-line-note"))
		fireEvent.keyDown(within(first).getByRole("textbox", { name: "Note on line 2" }), {
			key: "Enter",
			metaKey: true,
			ctrlKey: true,
			shiftKey: true,
		})
		await screen.findByText("Yes, before the reply.")
		expect(sent(mocks.ask)).toMatchObject({ hunkId: "h1", line: 2, endLine: 2, question: "Is enqueue awaited?" })
		expect(sent(mocks.ask).reviewNoteId).toBeUndefined()
		expect(within(first).queryByTestId("walkthrough-line-note")).toBeNull()
		expect(screen.queryByRole("button", { name: /^Send \d/ })).toBeNull()
	})
	it("keeps the note and says why when Ask instead can't ask", async () => {
		mocks.get.mockResolvedValue(
			response({ ...fixture, askConfig: { pick: null, label: "", context: "thread" as const }, askThreads: [] }),
		)
		await renderPage()
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getAllByRole("button", { name: "Note on line 2" })[0])
		fireEvent.change(within(first).getByRole("textbox", { name: "Note on line 2" }), { target: { value: "Why?" } })
		fireEvent.click(within(first).getByTestId("note-ask-instead"))
		expect(screen.getByRole("alert")).toHaveTextContent("Ask why has no model yet")
		expect(screen.getByRole("textbox", { name: "Question about selected lines" })).toHaveValue("Why?")
		expect(mocks.ask).not.toHaveBeenCalled()
		expect(within(first).getByTestId("walkthrough-line-note")).toHaveTextContent("Why?")
	})
})

describe("walkthrough Ask instead and the open Ask box", () => {
	const askConfig = { pick: { modelId: "model", levelId: "high" }, label: "Model · High", context: "thread" as const }
	const answered = (question: string, extra: Record<string, unknown> = {}) => ({
		value: JSON.stringify({
			id: "ask-n",
			hunkId: "h1",
			line: 2,
			endLine: 2,
			turns: [{ question, answer: "Yes, before the reply.", pick: askConfig.pick, context: "thread" }],
			...extra,
		}),
	})
	const deferred = <T,>() => {
		let resolve!: (value: T) => void
		const promise = new Promise<T>((done) => {
			resolve = done
		})
		return { promise, resolve }
	}
	const threadKey = reviewStorageKey("task", "thread")
	const saved = { "diff-1": { lineNotes: { "fp-h1:2-2": { note: "Is enqueue awaited?" } } } }
	const storedNote = () => JSON.parse(localStorage.getItem(threadKey) ?? "{}")["diff-1"]?.lineNotes?.["fp-h1:2-2"]?.note
	const askInstead = () => {
		const first = stop("Stop the request waiting")
		fireEvent.click(within(first).getByTestId("walkthrough-line-note"))
		fireEvent.click(within(first).getByTestId("note-ask-instead"))
		return first
	}
	const question = () => screen.getByRole("textbox", { name: "Question about selected lines" })

	beforeEach(() => {
		mocks.get.mockResolvedValue(response({ ...fixture, askConfig, askThreads: [] }))
	})

	it("drops an answer that lands after a scope switch, without touching either scope's notes", async () => {
		const threadStore = {
			"diff-1": {
				lineNotes: { "fp-h1:2-2": { note: "Is enqueue awaited?" }, "fp-h3:0-0": { note: "Unrelated thread note" } },
			},
		}
		const gitKey = reviewStorageKey("task", "git")
		const gitStore = { "diff-git": { lineNotes: { "fp-h5:0-0": { note: "Git note" } } } }
		localStorage.setItem(threadKey, JSON.stringify(threadStore))
		localStorage.setItem(gitKey, JSON.stringify(gitStore))
		const answer = deferred<{ value: string }>()
		mocks.ask.mockReturnValue(answer.promise)
		mocks.get
			.mockResolvedValueOnce(response({ ...fixture, askConfig, askThreads: [] }))
			.mockResolvedValueOnce(response({ ...fixture, scope: "git", fingerprint: "diff-git", askConfig, askThreads: [] }))
		await renderPage()
		askInstead()
		expect(mocks.ask).toHaveBeenCalledOnce()
		fireEvent.click(screen.getByRole("button", { name: "Whole git diff" }))
		await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
		await screen.findByText("Stop the request waiting")
		await act(async () => answer.resolve(answered("Is enqueue awaited?")))
		expect(JSON.parse(localStorage.getItem(threadKey)!)).toEqual(threadStore)
		expect(JSON.parse(localStorage.getItem(gitKey)!)).toEqual(gitStore)
	})

	it("keeps a note edited while its question was being answered", async () => {
		localStorage.setItem(threadKey, JSON.stringify(saved))
		const answer = deferred<{ value: string }>()
		mocks.ask.mockReturnValue(answer.promise)
		await renderPage()
		const first = askInstead()
		fireEvent.click(within(first).getByTestId("walkthrough-line-note"))
		fireEvent.change(within(first).getByRole("textbox", { name: "Note on line 2" }), {
			target: { value: "Check the retry path too." },
		})
		await act(async () => answer.resolve(answered("Is enqueue awaited?")))
		await screen.findByText("Yes, before the reply.")
		expect(storedNote()).toBe("Check the retry path too.")
	})

	it("keeps the note when Ask instead failed and a different question was asked after", async () => {
		localStorage.setItem(threadKey, JSON.stringify(saved))
		mocks.ask.mockRejectedValueOnce(new Error("Rate limited")).mockResolvedValueOnce(answered("Something else?"))
		await renderPage()
		const first = askInstead()
		await screen.findByText(/Couldn't get an answer: Rate limited/)
		expect(question()).toHaveValue("Is enqueue awaited?")
		fireEvent.change(question(), { target: { value: "Something else?" } })
		fireEvent.click(screen.getByRole("button", { name: "Ask" }))
		await screen.findByText("Yes, before the reply.")
		expect(sent(mocks.ask, 1).question).toBe("Something else?")
		expect(within(first).getByTestId("walkthrough-line-note")).toHaveTextContent("Is enqueue awaited?")
		expect(storedNote()).toBe("Is enqueue awaited?")
	})

	it("removes the note when the same question is asked again after a failure", async () => {
		localStorage.setItem(threadKey, JSON.stringify(saved))
		mocks.ask.mockRejectedValueOnce(new Error("Rate limited")).mockResolvedValueOnce(answered("Is enqueue awaited?"))
		await renderPage()
		const first = askInstead()
		await screen.findByText(/Couldn't get an answer: Rate limited/)
		fireEvent.click(screen.getByRole("button", { name: "Ask" }))
		await screen.findByText("Yes, before the reply.")
		expect(within(first).queryByTestId("walkthrough-line-note")).toBeNull()
		expect(storedNote()).toBeUndefined()
	})

	it("doesn't ask again when a hunk with a failed Ask instead is folded and opened, and keeps the edited question", async () => {
		localStorage.setItem(threadKey, JSON.stringify(saved))
		mocks.ask.mockRejectedValueOnce(new Error("Rate limited"))
		await renderPage()
		const first = askInstead()
		await screen.findByText(/Couldn't get an answer: Rate limited/)
		fireEvent.change(question(), { target: { value: "Is enqueue awaited before replying?" } })
		fireEvent.click(within(first).getByRole("button", { name: /Collapse hunk @@ -1,2/ }))
		expect(screen.queryByRole("textbox", { name: "Question about selected lines" })).toBeNull()
		fireEvent.click(within(first).getByRole("button", { name: /Expand hunk @@ -1,2/ }))
		await act(async () => {})
		expect(mocks.ask).toHaveBeenCalledOnce()
		expect(question()).toHaveValue("Is enqueue awaited before replying?")
		expect(storedNote()).toBe("Is enqueue awaited?")
	})

	it("an earlier answer doesn't close a draft question on another line", async () => {
		const answer = deferred<{ value: string }>()
		mocks.ask.mockReturnValue(answer.promise)
		await renderPage()
		const lines = within(stop("Stop the request waiting")).getAllByTestId("walkthrough-diff-line")
		fireEvent.click(within(lines[1]).getByTestId("walkthrough-line-ask"))
		fireEvent.change(question(), { target: { value: "Why drop buildCsv?" } })
		fireEvent.click(screen.getByRole("button", { name: "Ask" }))
		expect(mocks.ask).toHaveBeenCalledOnce()
		// Another line, in the next hunk, while the first answer is on its way.
		fireEvent.click(within(lines[3]).getByTestId("walkthrough-line-ask"))
		fireEvent.change(question(), { target: { value: "Draft about the job id" } })
		await act(async () => answer.resolve(answered("Why drop buildCsv?", { line: 1, endLine: 1 })))
		await screen.findByText("Yes, before the reply.")
		expect(question()).toHaveValue("Draft about the job id")
	})

	it("opens Ask on one copy of a hunk an authored walkthrough shows twice", async () => {
		const patch = fixture.hunks[0].patch
		mocks.get.mockResolvedValue(
			response({
				...fixture,
				scope: "authored",
				source: "authored",
				fingerprint: "auth-1",
				authoredId: "walk-1",
				askConfig,
				askThreads: [],
				chapters: [
					{
						id: "c1",
						title: "Runtime",
						stops: [
							{ id: "s1", title: "Stop the request waiting", prose: "", hunkIds: ["h1"] },
							{ id: "s2", title: "Again, for the worker", prose: "", hunkIds: ["h2"] },
						],
					},
				],
				support: [],
				hunks: [
					hunk("h1", "api/export/controller.ts", patch, { fingerprint: "fp-same", external: true }),
					hunk("h2", "api/export/controller.ts", patch, { fingerprint: "fp-same", external: true }),
				],
			}),
		)
		render(<WalkthroughView authoredId="walk-1" onDone={vi.fn()} taskId="task" />)
		await screen.findByText("Stop the request waiting")
		fireEvent.click(within(stop("Again, for the worker")).getAllByTestId("walkthrough-line-ask")[2])
		expect(screen.getAllByRole("textbox", { name: "Question about selected lines" })).toHaveLength(1)
		fireEvent.change(question(), { target: { value: "Why?" } })
		fireEvent.click(screen.getByRole("button", { name: "Ask" }))
		expect(sent(mocks.ask)).toMatchObject({ hunkId: "h2", line: 2 })
		expect(within(stop("Again, for the worker")).getByTestId("walkthrough-ask")).toBeInTheDocument()
	})

	it("keeps the hover Ask out of the code's way: no width, and only its small chip takes the pointer", async () => {
		await renderPage()
		const line = within(stop("Stop the request waiting")).getAllByTestId("walkthrough-diff-line")[2]
		const chip = within(line).getByTestId("walkthrough-line-ask")
		expect(chip).toHaveAccessibleName(/^Ask why about/)
		const slot = chip.parentElement!
		expect(slot).toHaveAttribute("data-ask-slot")
		// Pinned to the visible right edge, zero-width so the code keeps its room at sidebar width.
		expect(slot).toHaveClass("sticky", "w-0")
		// A drag starting on the code beside the chip selects text rather than hitting the slot.
		expect(slot).toHaveClass("pointer-events-none")
		expect(chip).toHaveClass("pointer-events-auto")
		const code = line.querySelector(".whitespace-pre")!
		expect(code.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})
})
