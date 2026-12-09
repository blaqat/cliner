import type { ClineMessage } from "@shared/ExtensionMessage"
import type { TurnFilesResult } from "@shared/turn-files"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetTurnFiles } from "@/components/chat/editedFiles/turnFilesStore"
import { createMessageRenderer } from "./MessageRenderer"

const mocks = vi.hoisted(() => ({
	state: {} as Record<string, unknown>,
	getTurnFiles: vi.fn(),
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/services/grpc-client", () => ({ TaskServiceClient: { getTurnFiles: mocks.getTurnFiles } }))
vi.mock("@/components/chat/ChatRow", () => ({
	default: ({ message }: { message: ClineMessage }) => <div data-testid={`row-${message.ts}`}>{message.text}</div>,
}))
vi.mock("@/components/chat/BrowserSessionRow", () => ({ default: () => null }))
vi.mock("./ToolGroupRenderer", () => ({ ToolGroupRenderer: () => null }))

const say = (ts: number, kind: ClineMessage["say"], text = `${kind} ${ts}`): ClineMessage => ({
	ts,
	type: "say",
	say: kind,
	text,
})
const rows = [
	say(100, "task"),
	say(101, "text"),
	say(102, "completion_result"),
	say(200, "user_feedback"),
	say(201, "text"),
	say(202, "completion_result"),
]
const result: TurnFilesResult = {
	taskId: "t1",
	turns: [
		{ ts: 100, files: [{ path: "src/a.ts", added: 3, removed: 1, status: "modified" }] },
		{ ts: 200, files: [{ path: "b.ts", added: 1, removed: 0, status: "added" }] },
	],
}

function renderList() {
	const renderRow = createMessageRenderer(rows, rows, {}, vi.fn(), vi.fn(), vi.fn(), vi.fn(), "", {} as never, false)
	return render(
		<div>
			{rows.map((row, index) => (
				<div data-testid={`item-${row.ts}`} key={row.ts}>
					{renderRow(index, row)}
				</div>
			))}
		</div>,
	)
}

beforeEach(() => {
	resetTurnFiles()
	mocks.getTurnFiles.mockReset().mockResolvedValue({ value: JSON.stringify(result) })
	mocks.state = { mode: "act", currentTaskItem: { id: "t1" }, turnState: { phase: "completed" } }
})
afterEach(cleanup)

describe("edited files at the end of a response", () => {
	it("shows each response's files under its last row only", async () => {
		renderList()
		await waitFor(() => expect(screen.getAllByTestId("edited-files-strip")).toHaveLength(2))
		expect(JSON.parse(mocks.getTurnFiles.mock.calls[0][0].value)).toEqual({ taskId: "t1" })
		expect(mocks.getTurnFiles).toHaveBeenCalledTimes(1)
		expect(within(screen.getByTestId("item-102")).getByTestId("edited-files-strip")).toHaveTextContent("1 file changed+3−1")
		expect(within(screen.getByTestId("item-202")).getByTestId("edited-files-strip")).toHaveTextContent("b.ts")
		for (const ts of [100, 101, 200, 201]) {
			expect(within(screen.getByTestId(`item-${ts}`)).queryByTestId("edited-files-strip")).not.toBeInTheDocument()
		}
	})

	it("waits for a running turn to finish before showing its strip", async () => {
		renderList()
		await waitFor(() => expect(screen.getAllByTestId("edited-files-strip")).toHaveLength(2))
		mocks.state = { ...mocks.state, turnState: { phase: "streaming" } }
		cleanup()
		renderList()
		// The earlier response keeps its strip; the one still running shows none yet.
		expect(within(screen.getByTestId("item-102")).getByTestId("edited-files-strip")).toBeInTheDocument()
		expect(within(screen.getByTestId("item-202")).queryByTestId("edited-files-strip")).not.toBeInTheDocument()
		expect(mocks.getTurnFiles).toHaveBeenCalledTimes(1)
	})
})
