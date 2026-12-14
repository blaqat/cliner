import type { TurnFiles } from "@shared/turn-files"
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EditedFilesStrip, resetEditedFilesStrips } from "./EditedFilesStrip"
import { resetTurnFiles, responseEndedBy, useTurnFiles } from "./turnFilesStore"

const mocks = vi.hoisted(() => ({ getTurnFiles: vi.fn(), openTurnFileDiff: vi.fn() }))
vi.mock("@/services/grpc-client", () => ({ TaskServiceClient: mocks }))

const file = (path: string, added = 1, removed = 0) => ({ path, added, removed, status: "modified" as const })
const turn = (files: TurnFiles["files"], ts = 100): TurnFiles => ({ ts, files })

beforeEach(() => {
	mocks.getTurnFiles.mockReset()
	mocks.openTurnFileDiff.mockReset().mockResolvedValue({})
	resetEditedFilesStrips()
	resetTurnFiles()
})
afterEach(cleanup)

const sentRequest = () => JSON.parse(mocks.openTurnFileDiff.mock.lastCall?.[0].value)

describe("EditedFilesStrip", () => {
	it("lists a few files with their counts, and opens one file's diff for that response", () => {
		render(<EditedFilesStrip taskId="t1" turn={turn([file("src/app/a.ts", 12, 3), file("README.md", 2, 0)])} />)
		const strip = screen.getByTestId("edited-files-strip")
		expect(strip).toHaveTextContent("2 files changed+14−3")
		expect(screen.queryByRole("button", { expanded: false })).not.toBeInTheDocument()
		const a = screen.getByRole("button", { name: "Open the diff of src/app/a.ts, changed in this response" })
		expect(a).toHaveTextContent("a.tssrc/app+12−3")
		fireEvent.click(a)
		expect(sentRequest()).toEqual({ taskId: "t1", ts: 100, path: "src/app/a.ts" })
		fireEvent.click(screen.getByRole("button", { name: "Open all" }))
		expect(sentRequest()).toEqual({ taskId: "t1", ts: 100 })
	})

	it("folds many files into one line, and stays unfolded when the row remounts", () => {
		const many = turn(["a", "b", "c", "d", "e"].map((name) => file(`${name}.ts`)))
		const first = render(<EditedFilesStrip taskId="t1" turn={many} />)
		const toggle = screen.getByRole("button", { name: /5 files changed/ })
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		expect(screen.queryByRole("button", { name: /Open the diff of a.ts/ })).not.toBeInTheDocument()
		fireEvent.click(toggle)
		expect(screen.getAllByRole("button", { name: /^Open the diff of/ })).toHaveLength(5)
		first.unmount()
		render(<EditedFilesStrip taskId="t1" turn={many} />)
		expect(screen.getByRole("button", { name: /5 files changed/ })).toHaveAttribute("aria-expanded", "true")
	})

	it("says why a diff didn't open", async () => {
		mocks.openTurnFileDiff.mockRejectedValue(new Error("a.ts no longer has changes from that response."))
		render(<EditedFilesStrip taskId="t1" turn={turn([file("a.ts")])} />)
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: /Open the diff of a.ts/ }))
		})
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Couldn’t open the diff: a.ts no longer has changes from that response.",
		)
	})

	it("shows nothing for a response that changed no files", () => {
		const { container } = render(<EditedFilesStrip taskId="t1" turn={turn([])} />)
		expect(container).toBeEmptyDOMElement()
	})

	it("labels a large file without showing partial totals", () => {
		render(
			<EditedFilesStrip
				taskId="t1"
				turn={turn([file("small.ts"), { ...file("large.ts", 0), countsUnavailable: "large" }])}
			/>,
		)
		const strip = screen.getByTestId("edited-files-strip")
		expect(strip).toHaveTextContent("2 files changed")
		expect(strip).not.toHaveTextContent("2 files changed+")
		expect(screen.getByRole("button", { name: /Open the diff of large.ts/ })).toHaveTextContent("large file")
	})
})

describe("useTurnFiles", () => {
	it("retries the same settled key upon returning to a thread after a request fails", async () => {
		const turns = [turn([file("a.ts")])]
		mocks.getTurnFiles
			.mockRejectedValueOnce(new Error("Open the requested thread first"))
			.mockResolvedValueOnce({ value: JSON.stringify({ taskId: "t1", turns }) })

		const first = renderHook(() => useTurnFiles("t1", "settled"))
		await act(async () => {})
		expect(first.result.current).toBeUndefined()
		first.unmount()
		const revisit = renderHook(() => useTurnFiles("t1", "settled"))
		await act(async () => {})
		expect(revisit.result.current).toEqual(turns)
		expect(mocks.getTurnFiles).toHaveBeenCalledTimes(2)
	})
})

describe("responseEndedBy", () => {
	const turns = [turn([file("a.ts")], 100), turn([], 200), turn([file("b.ts")], 300)]
	it("finds the response a row ends", () => {
		// 150 is followed by the next response's prompt (200): it ends the first response.
		expect(responseEndedBy(turns, 150, 200)?.turn.ts).toBe(100)
		// A row followed by more of the same response doesn't.
		expect(responseEndedBy(turns, 120, 150)).toBeUndefined()
		// An answer to a question (210) stays inside the response it answers.
		expect(responseEndedBy(turns, 205, 210)).toBeUndefined()
		// The list's last row ends the last response.
		expect(responseEndedBy(turns, 350, undefined)).toEqual({ turn: turns[2], last: true })
		// Rows before the first response (none here) end nothing.
		expect(responseEndedBy(turns, 50, 60)).toBeUndefined()
	})
})
