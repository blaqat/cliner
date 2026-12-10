import type { ClineMessage, TurnState } from "@shared/ExtensionMessage"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import type { ChatState, MessageHandlers } from "../../types/chatTypes"
import { ActionButtons } from "./ActionButtons"

// Render VSCodeButton as a native button so `disabled` is observable in the DOM.
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeButton: ({ children, disabled, onClick }: { children?: ReactNode; disabled?: boolean; onClick?: () => void }) => (
		<button disabled={disabled} onClick={onClick} type="button">
			{children}
		</button>
	),
}))

const mockTurnState = vi.fn<() => TurnState | undefined>(() => undefined)
const mockOneView = vi.fn(() => false)
const setOutsideEditsApproval = vi.fn().mockResolvedValue({})
vi.mock("../../../../../context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ turnState: mockTurnState(), oneViewEnabled: mockOneView(), currentTaskItem: { id: "thread" } }),
}))
vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: { setOutsideEditsApproval: (...args: unknown[]) => setOutsideEditsApproval(...args) },
}))

function fileApprovalAsk(ts: number, path: string): ClineMessage {
	return {
		ts,
		type: "ask",
		ask: "tool",
		text: JSON.stringify({ tool: "newFileCreated", path }),
		partial: false,
	}
}

function makeChatState(): ChatState {
	const draft = { revision: 3, text: "", quotes: [], images: [] as string[], files: [] as string[] }
	return {
		inputValue: draft.text,
		quotes: draft.quotes,
		selectedImages: draft.images,
		selectedFiles: draft.files,
		setInputValue: vi.fn(),
		setQuotes: vi.fn(),
		addQuote: vi.fn(),
		setSelectedImages: vi.fn(),
		setSelectedFiles: vi.fn(),
		getDraftSnapshot: vi.fn(() => draft),
		consumeDraftSnapshot: vi.fn(),
		setSendingDisabled: vi.fn(),
	} as unknown as ChatState
}

describe("ActionButtons", () => {
	it("offers session approval only for the active outside edit and sends its decision id", async () => {
		const task = fileApprovalAsk(1, "/notes.txt")
		const outsideEdit = { ...task, decisionId: "external", canApproveOutsideEditsForSession: true }
		const props = {
			task,
			chatState: makeChatState(),
			messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
			mode: "act" as const,
		}
		const label = "Approve all outside this folder for this session"
		mockTurnState.mockReturnValue({ phase: "awaiting_approval", seq: 1, anchorTs: 1 })
		const { rerender } = render(<ActionButtons {...props} messages={[outsideEdit]} />)
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
		expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled()
		fireEvent.click(screen.getByRole("button", { name: label }))
		await waitFor(() => expect(setOutsideEditsApproval).toHaveBeenCalledWith({ taskId: "thread", decisionId: "external" }))
		expect(props.messageHandlers.executeButtonAction).not.toHaveBeenCalled()
		expect(props.chatState.getDraftSnapshot).not.toHaveBeenCalled()

		mockTurnState.mockReturnValue({ phase: "awaiting_approval", seq: 2, anchorTs: 2 })
		rerender(<ActionButtons {...props} messages={[outsideEdit, fileApprovalAsk(2, "inside.txt")]} />)
		expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument()
	})

	it("does not cancel or reject a pending approval on Escape", () => {
		mockTurnState.mockReturnValue({ phase: "awaiting_approval", seq: 1, anchorTs: 10 })
		const executeButtonAction = vi.fn()
		const task = fileApprovalAsk(10, "app.js")
		render(
			<ActionButtons
				chatState={makeChatState()}
				messageHandlers={{ executeButtonAction } as unknown as MessageHandlers}
				messages={[task]}
				mode="act"
				task={task}
			/>,
		)
		fireEvent.keyDown(window, { key: "Escape" })
		expect(executeButtonAction).not.toHaveBeenCalled()
	})

	it("does not render a scroll button when there are no action buttons", () => {
		mockTurnState.mockReturnValue(undefined)
		const task: ClineMessage = {
			ts: 1,
			type: "ask",
			ask: "followup",
			text: "Anything else?",
			partial: false,
		}

		render(
			<ActionButtons
				chatState={makeChatState()}
				messageHandlers={{ executeButtonAction: vi.fn() } as unknown as MessageHandlers}
				messages={[task]}
				mode="act"
				task={task}
			/>,
		)

		expect(screen.queryByRole("button")).not.toBeInTheDocument()
		expect(screen.queryByLabelText("Scroll to bottom")).not.toBeInTheDocument()
		expect(screen.queryByLabelText("Scroll to top")).not.toBeInTheDocument()
	})

	it("re-enables the buttons when a second identical approval ask arrives", async () => {
		// Regression: the button configs are shared singletons, so two consecutive
		// "create file" asks return the same object. Clicking the first latches a
		// local processing flag; the latch must clear when the next ask arrives so
		// the user can act on it.
		mockTurnState.mockReturnValue({ phase: "awaiting_approval", anchorTs: 1 })
		const executeButtonAction = vi.fn().mockResolvedValue(true)
		const messageHandlers = {
			executeButtonAction,
		} as unknown as MessageHandlers

		const task = fileApprovalAsk(1, "/notes.txt")
		const props = {
			task,
			chatState: makeChatState(),
			messageHandlers,
			mode: "act" as const,
		}

		const { rerender } = render(<ActionButtons {...props} messages={[task]} />)

		const save = screen.getByRole("button", { name: "Save" })
		expect(save).not.toBeDisabled()

		// Approving latches the processing flag, disabling the buttons.
		fireEvent.click(save)
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

		// A second create-file ask arrives. Its config is the same object as the
		// first, but the anchored timestamp changes — buttons must re-enable.
		const secondAsk = fileApprovalAsk(2, "/notes2.txt")
		mockTurnState.mockReturnValue({ phase: "awaiting_approval", anchorTs: 2 })
		rerender(<ActionButtons {...props} messages={[task, secondAsk]} />)

		expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled()
		expect(screen.getByRole("button", { name: "Reject" })).not.toBeDisabled()
	})

	it("passes Retry its preserving action without reading the draft", () => {
		mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2 })
		const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "task" }
		const failed: ClineMessage = { ts: 2, type: "ask", ask: "api_req_failed", text: "server error" }
		const executeButtonAction = vi.fn().mockResolvedValue(true)
		const chatState = {
			...makeChatState(),
			inputValue: "unsent draft",
			quotes: [{ text: "selected context", note: "" }],
			selectedImages: ["image.png"],
			selectedFiles: ["notes.md"],
			getDraftSnapshot: vi.fn(() => ({
				revision: 9,
				text: "unsent draft",
				quotes: [{ text: "selected context", note: "" }],
				images: ["image.png"],
				files: ["notes.md"],
			})),
		} as ChatState

		render(
			<ActionButtons
				chatState={chatState}
				messageHandlers={{ executeButtonAction } as unknown as MessageHandlers}
				messages={[task, failed]}
				mode="act"
				task={task}
			/>,
		)

		fireEvent.click(screen.getByRole("button", { name: "Retry" }))

		expect(executeButtonAction).toHaveBeenCalledWith({ type: "retry" })
		expect(chatState.getDraftSnapshot).not.toHaveBeenCalled()
	})

	it("disables recovery buttons while a composer response is in flight", () => {
		mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 3 })
		const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "task" }
		const failed: ClineMessage = { ts: 2, type: "ask", ask: "api_req_failed", text: "server error" }

		render(
			<ActionButtons
				chatState={makeChatState()}
				messageHandlers={
					{
						executeButtonAction: vi.fn(),
						recoveryActionInFlight: true,
					} as unknown as MessageHandlers
				}
				messages={[task, failed]}
				mode="act"
				task={task}
			/>,
		)

		expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()
		expect(screen.getByRole("button", { name: "Start New Task" })).toBeDisabled()
	})

	it("re-enables recovery buttons when the turn sequence advances", () => {
		mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 3 })
		const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "task" }
		const failed: ClineMessage = { ts: 2, type: "ask", ask: "api_req_failed", text: "server error" }
		const props = {
			task,
			chatState: makeChatState(),
			messageHandlers: { executeButtonAction: vi.fn().mockResolvedValue(true) } as unknown as MessageHandlers,
			messages: [task, failed],
			mode: "act" as const,
		}
		const { rerender } = render(<ActionButtons {...props} />)

		fireEvent.click(screen.getByRole("button", { name: "Retry" }))
		expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled()

		mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 4 })
		rerender(<ActionButtons {...props} />)

		expect(screen.getByRole("button", { name: "Retry" })).not.toBeDisabled()
		expect(screen.getByRole("button", { name: "Start New Task" })).not.toBeDisabled()
	})

	it("releases the send lock when a turn ends before its streaming state ever rendered", () => {
		mockTurnState.mockReturnValue({ phase: "completed", seq: 3 })
		const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "task" }
		const setSendingDisabled = vi.fn()
		const props = {
			task,
			chatState: { ...makeChatState(), setSendingDisabled },
			messageHandlers: { executeButtonAction: vi.fn() } as unknown as MessageHandlers,
			messages: [task],
			mode: "act" as const,
		}
		const { rerender } = render(<ActionButtons {...props} />)
		setSendingDisabled.mockClear()

		// The send locked it; completed → streaming → completed all landed in one render.
		mockTurnState.mockReturnValue({ phase: "completed", seq: 5 })
		rerender(<ActionButtons {...props} />)

		expect(setSendingDisabled).toHaveBeenCalledExactlyOnceWith(false)
	})

	it("releases its local latch when another recovery control owns the turn", async () => {
		mockTurnState.mockReturnValue({ phase: "error", anchorTs: 2, seq: 3 })
		const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "task" }
		const failed: ClineMessage = { ts: 2, type: "ask", ask: "api_req_failed", text: "server error" }

		render(
			<ActionButtons
				chatState={makeChatState()}
				messageHandlers={
					{
						executeButtonAction: vi.fn().mockResolvedValue(false),
					} as unknown as MessageHandlers
				}
				messages={[task, failed]}
				mode="act"
				task={task}
			/>,
		)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Retry" }))
			await Promise.resolve()
		})
		expect(screen.getByRole("button", { name: "Retry" })).not.toBeDisabled()
	})

	it("passes a submitting action the complete draft snapshot", () => {
		mockTurnState.mockReturnValue({ phase: "awaiting_approval", anchorTs: 1 })
		const task = fileApprovalAsk(1, "/notes.txt")
		const draft = {
			revision: 12,
			text: "approval feedback",
			quotes: [{ text: "selected context", note: "" }],
			images: ["image.png"],
			files: ["notes.md"],
		}
		const executeButtonAction = vi.fn().mockResolvedValue(true)
		const chatState = { ...makeChatState(), getDraftSnapshot: vi.fn(() => draft) } as ChatState

		render(
			<ActionButtons
				chatState={chatState}
				messageHandlers={{ executeButtonAction } as unknown as MessageHandlers}
				messages={[task]}
				mode="act"
				task={task}
			/>,
		)

		fireEvent.click(screen.getByRole("button", { name: "Save" }))

		expect(executeButtonAction).toHaveBeenCalledWith({ type: "approve", draft })
	})

	it("does not clear a draft when command output advances to the next request", () => {
		mockTurnState.mockReturnValue({ phase: "streaming" })
		const commandOutput: ClineMessage = { ts: 1, type: "ask", ask: "command_output", text: "partial output" }
		const requestStarted: ClineMessage = { ts: 2, type: "say", say: "api_req_started", text: "{}" }
		const chatState = makeChatState()

		render(
			<ActionButtons
				chatState={chatState}
				messageHandlers={{ executeButtonAction: vi.fn() } as unknown as MessageHandlers}
				messages={[commandOutput, requestStarted]}
				mode="act"
				task={commandOutput}
			/>,
		)

		expect(chatState.setInputValue).not.toHaveBeenCalled()
		expect(chatState.setSelectedImages).not.toHaveBeenCalled()
		expect(chatState.setSelectedFiles).not.toHaveBeenCalled()
	})
})

describe("ActionButtons in one view", () => {
	const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "do it" }
	const done: ClineMessage = { ts: 2, type: "ask", ask: "completion_result", text: "", partial: false }
	const props = () => ({
		task,
		chatState: makeChatState(),
		messageHandlers: { executeButtonAction: vi.fn().mockResolvedValue(true) } as unknown as MessageHandlers,
		messages: [task, done],
		mode: "act" as const,
	})

	it("hides the lone Start New Task after a finished thread (the list has ✎ New)", () => {
		mockTurnState.mockReturnValue(undefined)
		mockOneView.mockReturnValue(true)
		render(<ActionButtons {...props()} />)
		expect(screen.queryByRole("button", { name: "Start New Task" })).not.toBeInTheDocument()
		mockOneView.mockReturnValue(false)
	})

	it("keeps it in the classic view", () => {
		mockTurnState.mockReturnValue(undefined)
		mockOneView.mockReturnValue(false)
		render(<ActionButtons {...props()} />)
		expect(screen.getByRole("button", { name: "Start New Task" })).toBeInTheDocument()
	})

	it("shows no footer buttons in an automation thread, which never talks to a model", () => {
		mockTurnState.mockReturnValue(undefined)
		mockOneView.mockReturnValue(false)
		const chatState = makeChatState()
		render(<ActionButtons {...props()} chatState={chatState} hideButtons />)
		expect(screen.queryByRole("button", { name: "Start New Task" })).not.toBeInTheDocument()
		// The send lock still follows the turn.
		expect(chatState.setSendingDisabled).toHaveBeenCalled()
	})
})
