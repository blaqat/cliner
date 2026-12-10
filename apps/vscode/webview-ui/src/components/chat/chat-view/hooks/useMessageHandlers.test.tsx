import { CLOUD_CREATION_UNCONFIRMED_ERROR_CODE } from "@shared/cloud/cloud-sessions"
import type { ClineMessage, TurnState } from "@shared/ExtensionMessage"
import { act, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ClineError } from "../../../../../../src/services/error/ClineError"

// --- Mocks -------------------------------------------------------------------
// gRPC clients: record which RPC the send path chose.
const newTask = vi.fn().mockResolvedValue(undefined)
const askResponse = vi.fn().mockResolvedValue(undefined)
const cancelBackgroundCommand = vi.fn().mockResolvedValue(undefined)
const cancelTask = vi.fn().mockResolvedValue(undefined)
const clearTask = vi.fn().mockResolvedValue(undefined)
const condense = vi.fn().mockResolvedValue(undefined)
const trackIntent = vi.fn().mockResolvedValue(undefined)
const togglePlanActModeProto = vi.fn().mockResolvedValue({ value: false })
const interjectPrompt = vi.fn().mockResolvedValue(undefined)
const forkTaskAt = vi.fn().mockResolvedValue({ value: "aside-1" })
const updateSideThread = vi.fn().mockResolvedValue({})
const startSideThread = vi.fn().mockResolvedValue({ value: "aside-1" })
const sendToSideThread = vi.fn().mockResolvedValue({})
const showTaskWithId = vi.fn().mockResolvedValue(undefined)

vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: {
		newTask: (req: unknown) => newTask(req),
		askResponse: (req: unknown) => askResponse(req),
		cancelBackgroundCommand: (req: unknown) => cancelBackgroundCommand(req),
		cancelTask: (req: unknown) => cancelTask(req),
		clearTask: (req: unknown) => clearTask(req),
		interjectPrompt: (req: unknown) => interjectPrompt(req),
		forkTaskAt: (req: unknown) => forkTaskAt(req),
		showTaskWithId: (req: unknown) => showTaskWithId(req),
	},
	SideThreadServiceClient: {
		startSideThread: (req: unknown) => startSideThread(req),
		sendToSideThread: (req: unknown) => sendToSideThread(req),
		updateSideThread: (req: unknown) => updateSideThread(req),
	},
	SlashServiceClient: {
		condense: (req: unknown) => condense(req),
		reportBug: vi.fn().mockResolvedValue(undefined),
	},
	StateServiceClient: {
		togglePlanActModeProto: (req: unknown) => togglePlanActModeProto(req),
	},
	UiServiceClient: {
		trackIntent: (req: unknown) => trackIntent(req),
	},
}))

// Proto request factories just echo their input so we can assert on it.
vi.mock("@shared/proto/cline/task", () => ({
	AskResponseRequest: { create: (x: unknown) => x },
	NewTaskRequest: { create: (x: unknown) => x },
	InterjectPromptRequest: { create: (x: unknown) => x },
	ForkTaskAtRequest: { create: (x: unknown) => x },
	CancelTaskRequest: { create: (x: unknown) => x },
}))
vi.mock("@shared/proto/cline/side_thread", () => ({
	StartSideThreadRequest: { create: (x: unknown) => x },
	SendToSideThreadRequest: { create: (x: unknown) => x },
	SendSideThreadNoteRequest: { create: (x: unknown) => x },
	UpdateSideThreadRequest: { create: (x: unknown) => x },
}))
vi.mock("@shared/proto/cline/state", () => ({
	PlanActMode: { PLAN: 0, ACT: 1 },
	TogglePlanActModeRequest: { create: (x: unknown) => x },
}))
vi.mock("@shared/proto/cline/ui", () => ({
	IntentEvent: { create: (x: unknown) => x },
}))
vi.mock("@shared/proto/cline/common", () => ({
	EmptyRequest: { create: (x: unknown) => x },
	StringRequest: { create: (x: unknown) => x },
	ComposerProvenance: { create: (x: unknown) => x },
	ScriptInvocation: { create: (x: unknown) => x },
	MessageLinkRef: { create: (x: unknown) => x },
}))

// useExtensionState supplies turnState (+ backgroundCommandRunning, mode) to the hook.
let mockTurnState: TurnState | undefined
let mockCurrentTaskItem:
	| { id: string; parentTaskId?: string; isSubagent?: boolean; automation?: { runId: string; name: string } }
	| undefined
let mockCheckpointRestoreInput: { sessionId: string } | undefined
let mockMode: "plan" | "act" = "act"
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		backgroundCommandRunning: false,
		currentTaskItem: mockCurrentTaskItem,
		checkpointRestoreInput: mockCheckpointRestoreInput,
		turnState: mockTurnState,
		mode: mockMode,
	}),
}))

import { PaneScopeContext } from "@/components/panes/paneScopeContext"
import { getPaneNotice, openInNewPane, PANE_THREAD_MISMATCH, syncFocusedPane } from "@/components/panes/paneStore"
import { setUpPanes } from "@/components/panes/paneTestUtils"
import { getSideThreadSlots, resetSideThreadSlots, setPanelRoom, showQuestion } from "@/components/sideThreads/sideThreadStore"
import { getComposerTaskGroup, setComposerPageTaskGroup, setComposerTaskGroup } from "@/components/taskGroup/composerTaskGroup"
import type { ChatState } from "../types/chatTypes"
import { useChatState } from "./useChatState"
import { useMessageHandlers } from "./useMessageHandlers"

// Minimal ChatState stub. clineAsk/lastMessage are the only derived values the send path reads.
function makeChatState(messages: ClineMessage[], overrides: Partial<ChatState> = {}): ChatState {
	const last = messages.at(-1)
	const state = {
		inputValue: "",
		setInputValue: vi.fn(),
		quotes: [],
		setQuotes: vi.fn(),
		messageTags: [],
		setMessageTags: vi.fn(),
		addQuote: vi.fn(),
		isTextAreaFocused: false,
		setIsTextAreaFocused: vi.fn(),
		selectedImages: [],
		setSelectedImages: vi.fn(),
		selectedFiles: [],
		setSelectedFiles: vi.fn(),
		getDraftSnapshot: vi.fn(() => ({ revision: 0, text: "", quotes: [], images: [], files: [], authorizedThreadIds: [] })),
		authorizeThread: vi.fn(),
		setScriptRun: vi.fn(),
		restoreAuthorization: vi.fn(),
		consumeDraftSnapshot: vi.fn(),
		settleModeSwitchDraft: vi.fn(),
		sendingDisabled: false,
		setSendingDisabled: vi.fn(),
		enableButtons: false,
		setEnableButtons: vi.fn(),
		primaryButtonText: undefined,
		setPrimaryButtonText: vi.fn(),
		secondaryButtonText: undefined,
		setSecondaryButtonText: vi.fn(),
		expandedRows: {},
		setExpandedRows: vi.fn(),
		pendingUserMessage: undefined,
		setPendingUserMessage: vi.fn(),
		pendingResponse: undefined,
		setPendingResponse: vi.fn(),
		textAreaRef: { current: null },
		lastMessage: last,
		secondLastMessage: messages.at(-2),
		clineAsk: last?.type === "ask" ? last.ask : undefined,
		task: messages.at(0),
		handleFocusChange: vi.fn(),
		clearExpandedRows: vi.fn(),
		resetState: vi.fn(),
	} as unknown as ChatState
	return { ...state, ...overrides } as ChatState
}

const completedConversation: ClineMessage[] = [
	{ ts: 1, type: "say", say: "text", text: "task" },
	{ ts: 2, type: "say", say: "completion_result", text: "all done" },
]

describe("useMessageHandlers — send routing", () => {
	beforeEach(() => {
		newTask.mockReset()
		newTask.mockResolvedValue(undefined)
		askResponse.mockReset()
		askResponse.mockResolvedValue(undefined)
		cancelBackgroundCommand.mockReset()
		cancelBackgroundCommand.mockResolvedValue(undefined)
		cancelTask.mockReset()
		cancelTask.mockResolvedValue(undefined)
		clearTask.mockReset()
		clearTask.mockResolvedValue(undefined)
		condense.mockReset()
		condense.mockResolvedValue(undefined)
		trackIntent.mockReset()
		trackIntent.mockResolvedValue(undefined)
		togglePlanActModeProto.mockReset()
		togglePlanActModeProto.mockResolvedValue({ value: false })
		mockTurnState = undefined
		mockMode = "act"
	})

	it("routes /compact to the condense RPC instead of sending it as a message", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/compact", [], [])
		})

		expect(condense).toHaveBeenCalledTimes(1)
		expect(condense).toHaveBeenCalledWith(expect.objectContaining({ value: "compact" }))
		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(trackIntent).not.toHaveBeenCalled()
	})

	it("routes the /smol alias to the condense RPC as well", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/smol", [], [])
		})

		expect(condense).toHaveBeenCalledTimes(1)
		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(trackIntent).not.toHaveBeenCalled()
	})

	it("routes the /newtask alias to the condense RPC as well", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/newtask", [], [])
		})

		expect(condense).toHaveBeenCalledTimes(1)
		expect(condense).toHaveBeenCalledWith(expect.objectContaining({ value: "compact" }))
		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(trackIntent).not.toHaveBeenCalled()
	})

	it("takes the draft back when a new task fails to start, and Retry takes it out again once it succeeds", async () => {
		mockTurnState = { phase: "idle", seq: 1 }
		newTask.mockRejectedValue(new Error("Storage is busy in another window. Try again shortly."))
		const state = makeChatState([], {
			getDraftSnapshot: vi.fn(() => ({
				revision: 0,
				text: "hello",
				quotes: [],
				images: [],
				files: [],
				authorizedThreadIds: [],
			})),
		})
		const { result, rerender } = renderHook(({ messages }) => useMessageHandlers(messages, state), {
			initialProps: { messages: [] as ClineMessage[] },
		})

		await act(async () => {
			await expect(result.current.handleSendMessage("hello", ["img"], [])).rejects.toThrow("Storage is busy")
		})
		expect(state.setInputValue).toHaveBeenLastCalledWith("hello")
		expect(state.setSelectedImages).toHaveBeenLastCalledWith(["img"])
		expect(state.setSendingDisabled).toHaveBeenLastCalledWith(false)
		expect(state.setPendingResponse).toHaveBeenCalledTimes(2)

		mockTurnState = { phase: "error", seq: 2 }
		rerender({ messages: [{ ts: 1, type: "say", say: "task", text: "hello" }] })
		vi.mocked(state.setInputValue).mockClear()
		await act(async () => {
			await result.current.executeButtonAction({ type: "retry" })
		})
		expect(askResponse).toHaveBeenCalledOnce()
		expect(state.setInputValue).toHaveBeenCalledExactlyOnceWith("")
	})

	it("Retry leaves a draft the user has edited since", async () => {
		mockTurnState = { phase: "idle", seq: 1 }
		newTask.mockRejectedValue(new Error("busy"))
		const state = makeChatState([], {
			getDraftSnapshot: vi.fn(() => ({
				revision: 0,
				text: "edited",
				quotes: [],
				images: [],
				files: [],
				authorizedThreadIds: [],
			})),
		})
		const { result, rerender } = renderHook(({ messages }) => useMessageHandlers(messages, state), {
			initialProps: { messages: [] as ClineMessage[] },
		})
		await act(async () => {
			await expect(result.current.handleSendMessage("hello", [], [])).rejects.toThrow("busy")
		})
		mockTurnState = { phase: "error", seq: 2 }
		rerender({ messages: [{ ts: 1, type: "say", say: "task", text: "hello" }] })
		vi.mocked(state.setInputValue).mockClear()
		await act(async () => {
			await result.current.executeButtonAction({ type: "retry" })
		})
		expect(state.setInputValue).not.toHaveBeenCalled()
	})

	it("does not intercept /compact when there is no active task (starts a new task instead)", async () => {
		mockTurnState = { phase: "idle", seq: 1 }
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendMessage("/compact", [], [])
		})

		expect(condense).not.toHaveBeenCalled()
		expect(newTask).toHaveBeenCalledTimes(1)
		expect(trackIntent).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "prompt_submitted",
				source: "chat_submit",
				hasText: true,
				hasImages: false,
				hasFiles: false,
				hasActiveTask: false,
				textLength: "/compact".length,
			}),
		)
	})

	it("routes a bare /act to the mode toggle RPC without sending a message", async () => {
		mockMode = "plan"
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/act", [], [])
		})

		expect(togglePlanActModeProto).toHaveBeenCalledTimes(1)
		expect(togglePlanActModeProto).toHaveBeenCalledWith(
			expect.objectContaining({ mode: 1, chatContent: expect.objectContaining({ message: undefined }) }),
		)
		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(condense).not.toHaveBeenCalled()
	})

	it("routes a bare /ask to the mode toggle RPC with PLAN mode", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/ask", [], [])
		})

		expect(togglePlanActModeProto).toHaveBeenCalledWith(expect.objectContaining({ mode: 0 }))
		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
	})

	it("sends text after /act via the toggle's chatContent so the host can consume it", async () => {
		mockMode = "plan"
		mockTurnState = { phase: "awaiting_followup", seq: 7 }
		togglePlanActModeProto.mockResolvedValue({ value: true })
		const { result } = renderHook(() => {
			const chatState = useChatState(completedConversation)
			return { chatState, handlers: useMessageHandlers(completedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("/act build it"))

		await act(async () => {
			await result.current.handlers.handleSendMessage("/act build it", [], [])
		})

		expect(togglePlanActModeProto).toHaveBeenCalledWith(
			expect.objectContaining({ mode: 1, chatContent: expect.objectContaining({ message: "build it" }) }),
		)
		// Host consumed the message as the mode-switch continuation — nothing is sent again.
		expect(askResponse).not.toHaveBeenCalled()
		expect(newTask).not.toHaveBeenCalled()
		expect(result.current.chatState.inputValue).toBe("")
	})

	it("keeps what the user typed while a consuming /act switch was rebuilding the session", async () => {
		mockMode = "plan"
		mockTurnState = { phase: "awaiting_followup", seq: 7 }
		let finishSwitch: (value: { value: boolean }) => void = () => {}
		togglePlanActModeProto.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishSwitch = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(completedConversation)
			return { chatState, handlers: useMessageHandlers(completedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("/act build it"))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("/act build it", [], [])
			await Promise.resolve()
		})
		act(() => result.current.chatState.setInputValue("and add tests"))
		await act(async () => {
			finishSwitch({ value: true })
			await sendPromise
		})

		expect(result.current.chatState.inputValue).toBe("and add tests")
	})

	it("a bare /act clears only its own command once the switch is done", async () => {
		mockMode = "plan"
		mockTurnState = { phase: "completed", seq: 7 }
		let finishSwitch: (value: { value: boolean }) => void = () => {}
		togglePlanActModeProto.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishSwitch = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(completedConversation)
			return { chatState, handlers: useMessageHandlers(completedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("/act"))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("/act", [], [])
			await Promise.resolve()
		})
		act(() => result.current.chatState.setInputValue("next idea"))
		await act(async () => {
			finishSwitch({ value: false })
			await sendPromise
		})

		expect(result.current.chatState.inputValue).toBe("next idea")
	})

	it("sends the text as a normal follow-up when the mode switch does not consume it", async () => {
		mockMode = "plan"
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/act build it", [], [])
		})

		expect(togglePlanActModeProto).toHaveBeenCalledWith(
			expect.objectContaining({ mode: 1, chatContent: expect.objectContaining({ message: "build it" }) }),
		)
		expect(askResponse).toHaveBeenCalledWith(expect.objectContaining({ responseType: "messageResponse", text: "build it" }))
		expect(askResponse).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("/act") }))
	})

	it("starts a new task in Ask mode from the welcome screen with /ask <text>", async () => {
		mockMode = "act"
		mockTurnState = { phase: "idle", seq: 1 }
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendMessage("/ask think about caching", [], [])
		})

		expect(togglePlanActModeProto).toHaveBeenCalledWith(expect.objectContaining({ mode: 0 }))
		expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ text: "think about caching" }))
	})

	it("sends text after /act normally when already in act mode", async () => {
		mockMode = "act"
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/act ship it", [], [])
		})

		expect(togglePlanActModeProto).not.toHaveBeenCalled()
		expect(askResponse).toHaveBeenCalledWith(expect.objectContaining({ responseType: "messageResponse", text: "ship it" }))
	})

	it("is a no-op for a bare /act when already in act mode", async () => {
		mockMode = "act"
		mockTurnState = { phase: "completed", seq: 7 }
		const setInputValue = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(completedConversation, makeChatState(completedConversation, { setInputValue })),
		)

		await act(async () => {
			await result.current.handleSendMessage("/act", [], [])
		})

		expect(togglePlanActModeProto).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(newTask).not.toHaveBeenCalled()
		expect(setInputValue).toHaveBeenCalledWith("")
	})

	it("does not treat /activity as a mode command", async () => {
		mockMode = "act"
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("/activity is fine", [], [])
		})

		expect(togglePlanActModeProto).not.toHaveBeenCalled()
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ responseType: "messageResponse", text: "/activity is fine" }),
		)
	})

	it("after a completed turn (no clineAsk), Enter continues the conversation via askResponse — NOT newTask", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.handleSendMessage("another question", [], [])
		})

		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ responseType: "messageResponse", text: "another question" }),
		)
		expect(trackIntent).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "prompt_submitted",
				source: "chat_submit",
				hasText: true,
				hasImages: false,
				hasFiles: false,
				hasActiveTask: true,
				textLength: "another question".length,
			}),
		)
	})

	it("doesn't lock Send or clear the box again when the send returns after the turn is over", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		let finish: (value: unknown) => void = () => {}
		askResponse.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
		const setInputValue = vi.fn()
		const setSendingDisabled = vi.fn()
		const chatState = makeChatState(completedConversation, { setInputValue, setSendingDisabled })
		const { result } = renderHook(() => useMessageHandlers(completedConversation, chatState))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handleSendMessage("quick question", [], [])
			await Promise.resolve()
		})
		expect(setSendingDisabled).toHaveBeenCalledExactlyOnceWith(true)
		expect(setInputValue).toHaveBeenCalledExactlyOnceWith("")

		await act(async () => {
			finish({})
			await sendPromise
		})
		expect(setSendingDisabled).toHaveBeenCalledOnce()
		expect(setInputValue).toHaveBeenCalledOnce()
	})

	it("shows pending composer state before a follow-up askResponse resolves", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		let resolveAskResponse: () => void = () => {}
		askResponse.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAskResponse = resolve
				}),
		)
		const setInputValue = vi.fn()
		const setQuotes = vi.fn()
		const setSendingDisabled = vi.fn()
		const setSelectedImages = vi.fn()
		const setSelectedFiles = vi.fn()
		const setEnableButtons = vi.fn()
		const setPendingUserMessage = vi.fn()
		const setPendingResponse = vi.fn()
		const chatState = makeChatState(completedConversation, {
			quotes: [{ text: "selected context", note: "" }],
			sendingDisabled: false,
			enableButtons: true,
			setInputValue,
			setQuotes,
			setSendingDisabled,
			setSelectedImages,
			setSelectedFiles,
			setEnableButtons,
			setPendingUserMessage,
			setPendingResponse,
		})
		const { result } = renderHook(() => useMessageHandlers(completedConversation, chatState))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handleSendMessage("another question", ["image.png"], ["a.ts"])
			await Promise.resolve()
		})

		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				responseType: "messageResponse",
				text: expect.stringContaining("another question"),
				images: ["image.png"],
				files: ["a.ts"],
			}),
		)
		expect(setInputValue).toHaveBeenCalledWith("")
		expect(setQuotes).toHaveBeenCalledWith([])
		expect(setSendingDisabled).toHaveBeenCalledWith(true)
		expect(setSelectedImages).toHaveBeenCalledWith([])
		expect(setSelectedFiles).toHaveBeenCalledWith([])
		expect(setEnableButtons).toHaveBeenCalledWith(false)
		expect(setPendingUserMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				afterTs: 2,
				message: expect.objectContaining({
					type: "say",
					say: "user_feedback",
					text: expect.stringContaining("another question"),
					images: ["image.png"],
					files: ["a.ts"],
					partial: false,
				}),
			}),
		)
		expect(setPendingResponse).toHaveBeenCalledWith({
			id: 1,
			turnStateSeq: 7,
			messageCount: completedConversation.length,
		})

		await act(async () => {
			resolveAskResponse()
			await sendPromise
		})
	})

	it("restores pending follow-up UI state when askResponse fails", async () => {
		mockTurnState = { phase: "completed", seq: 7 }
		const error = new Error("transport down")
		const setInputValue = vi.fn()
		const setQuotes = vi.fn()
		const setSendingDisabled = vi.fn()
		const setSelectedImages = vi.fn()
		const setSelectedFiles = vi.fn()
		const setEnableButtons = vi.fn()
		const setPendingUserMessage = vi.fn()
		const setPendingResponse = vi.fn()
		const chatState = makeChatState(completedConversation, {
			quotes: [{ text: "selected context", note: "" }],
			sendingDisabled: false,
			enableButtons: true,
			setInputValue,
			setQuotes,
			setSendingDisabled,
			setSelectedImages,
			setSelectedFiles,
			setEnableButtons,
			setPendingUserMessage,
			setPendingResponse,
		})
		const { result } = renderHook(() => useMessageHandlers(completedConversation, chatState))
		askResponse.mockRejectedValueOnce(error)

		let caught: unknown
		await act(async () => {
			try {
				await result.current.handleSendMessage("another question", ["image.png"], ["a.ts"])
			} catch (err) {
				caught = err
			}
		})

		expect(caught).toBe(error)
		expect(setInputValue).toHaveBeenNthCalledWith(1, "")
		expect(setInputValue).toHaveBeenLastCalledWith("another question")
		expect(setQuotes).toHaveBeenNthCalledWith(1, [])
		expect(setQuotes).toHaveBeenLastCalledWith([{ text: "selected context", note: "" }])
		expect(setSendingDisabled).toHaveBeenNthCalledWith(1, true)
		expect(setSendingDisabled).toHaveBeenLastCalledWith(false)
		expect(setSelectedImages).toHaveBeenNthCalledWith(1, [])
		expect(setSelectedImages).toHaveBeenLastCalledWith(["image.png"])
		expect(setSelectedFiles).toHaveBeenNthCalledWith(1, [])
		expect(setSelectedFiles).toHaveBeenLastCalledWith(["a.ts"])
		expect(setEnableButtons).toHaveBeenNthCalledWith(1, false)
		expect(setEnableButtons).toHaveBeenLastCalledWith(true)
		expect(setPendingUserMessage).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				afterTs: 2,
				message: expect.objectContaining({
					type: "say",
					say: "user_feedback",
					text: expect.stringContaining("another question"),
				}),
			}),
		)
		const optimisticMessage = setPendingUserMessage.mock.calls[0][0]
		const rollbackMessage = setPendingUserMessage.mock.calls.at(-1)?.[0]
		expect(rollbackMessage(optimisticMessage)).toBeUndefined()
		const newerMessage = { afterTs: 3, message: { ...optimisticMessage.message, ts: 4 } }
		expect(rollbackMessage(newerMessage)).toBe(newerMessage)
		const pendingResponse = setPendingResponse.mock.calls[0][0]
		const rollbackResponse = setPendingResponse.mock.calls.at(-1)?.[0]
		expect(rollbackResponse(pendingResponse)).toBeUndefined()
		const newerResponse = { ...pendingResponse, id: 2 }
		expect(rollbackResponse(newerResponse)).toBe(newerResponse)
	})

	it("shows a pending chat bubble immediately when sending a message to a task resumed from history", async () => {
		mockTurnState = { phase: "resumable", seq: 5 }
		const historyConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "say", say: "text", text: "partial work" },
			{ ts: 3, type: "ask", ask: "resume_task" },
		]
		const setPendingUserMessage = vi.fn()
		const setPendingResponse = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(
				historyConversation,
				makeChatState(historyConversation, { setPendingUserMessage, setPendingResponse }),
			),
		)

		await act(async () => {
			await result.current.handleSendMessage("keep going", ["image.png"], ["a.ts"])
		})

		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				responseType: "yesButtonClicked",
				text: "keep going",
				images: ["image.png"],
				files: ["a.ts"],
			}),
		)
		expect(setPendingUserMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				afterTs: 3,
				message: expect.objectContaining({
					type: "say",
					say: "user_feedback",
					text: "keep going",
					images: ["image.png"],
					files: ["a.ts"],
					partial: false,
				}),
			}),
		)
		expect(setPendingResponse).toHaveBeenCalledWith({
			id: 1,
			turnStateSeq: 5,
			messageCount: historyConversation.length,
		})
	})

	it("shows a pending chat bubble when resuming a completed task from history", async () => {
		mockTurnState = { phase: "completed", seq: 4 }
		const historyConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "say", say: "completion_result", text: "all done" },
			{ ts: 3, type: "ask", ask: "resume_completed_task" },
		]
		const setPendingUserMessage = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(historyConversation, makeChatState(historyConversation, { setPendingUserMessage })),
		)

		await act(async () => {
			await result.current.handleSendMessage("one more thing", [], [])
		})

		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ responseType: "yesButtonClicked", text: "one more thing" }),
		)
		expect(setPendingUserMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				afterTs: 3,
				message: expect.objectContaining({ say: "user_feedback", text: "one more thing" }),
			}),
		)
	})

	it("does not show a pending chat bubble for a streaming follow-up that will be queued", async () => {
		mockTurnState = { phase: "streaming", seq: 9 }
		const streamingConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "say", say: "text", text: "working", partial: true },
		]
		const setPendingUserMessage = vi.fn()
		const setPendingResponse = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(
				streamingConversation,
				makeChatState(streamingConversation, { setPendingUserMessage, setPendingResponse }),
			),
		)

		await act(async () => {
			await result.current.handleSendMessage("steer this way", [], [])
		})

		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(setPendingUserMessage).not.toHaveBeenCalled()
		expect(setPendingResponse).not.toHaveBeenCalled()
	})

	it("rejects a pending approval when the composer is submitted with typed feedback", async () => {
		mockTurnState = { phase: "awaiting_approval", anchorTs: 2, seq: 9 }
		const approvalConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "tool", text: JSON.stringify({ tool: "newFileCreated", path: "notes.txt" }) },
		]
		const setPendingUserMessage = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(approvalConversation, makeChatState(approvalConversation, { setPendingUserMessage })),
		)

		await act(async () => {
			await result.current.handleSendMessage("use a different filename", ["image.png"], ["notes.txt"])
		})

		expect(newTask).not.toHaveBeenCalled()
		expect(condense).not.toHaveBeenCalled()
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				responseType: "noButtonClicked",
				text: "use a different filename",
				images: ["image.png"],
				files: ["notes.txt"],
			}),
		)
		expect(askResponse).not.toHaveBeenCalledWith(expect.objectContaining({ responseType: "messageResponse" }))
		expect(setPendingUserMessage).not.toHaveBeenCalled()
	})

	it("phase awaiting_followup also routes a follow-up to askResponse", async () => {
		mockTurnState = { phase: "awaiting_followup", seq: 3 }
		const setPendingResponse = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(completedConversation, makeChatState(completedConversation, { setPendingResponse })),
		)

		await act(async () => {
			await result.current.handleSendMessage("more info", [], [])
		})

		expect(newTask).not.toHaveBeenCalled()
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(setPendingResponse).toHaveBeenCalledWith({
			id: 1,
			turnStateSeq: 3,
			messageCount: completedConversation.length,
		})
	})

	it("disables recovery for an unconfirmed cloud creation but still clears it for New Task", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const conversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{
				ts: 2,
				type: "ask",
				ask: "api_req_failed",
				text: new ClineError({
					message: "Check History before starting another cloud task.",
					code: CLOUD_CREATION_UNCONFIRMED_ERROR_CODE,
				}).serialize(),
			},
		]
		const { result } = renderHook(() => useMessageHandlers(conversation, makeChatState(conversation)))
		expect(result.current.errorRecoveryAvailable).toBe(false)
		await act(async () => {
			await result.current.startNewTask()
		})
		expect(clearTask).toHaveBeenCalledOnce()
		expect(askResponse).not.toHaveBeenCalled()
		expect(newTask).not.toHaveBeenCalled()
	})

	it("submits a new prompt instead of retrying the failed prompt from the error state", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		const setPendingUserMessage = vi.fn()
		const consumeDraftSnapshot = vi.fn()
		const draft = {
			revision: 4,
			text: "try a different approach",
			quotes: [],
			images: ["image.png"],
			files: ["notes.txt"],
			authorizedThreadIds: [],
		}
		const { result } = renderHook(() =>
			useMessageHandlers(
				failedConversation,
				makeChatState(failedConversation, {
					consumeDraftSnapshot,
					getDraftSnapshot: () => draft,
					setPendingUserMessage,
				}),
			),
		)

		await act(async () => {
			await result.current.handleSendMessage("try a different approach", ["image.png"], ["notes.txt"])
		})

		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				responseType: "messageResponse",
				text: "try a different approach",
				provenance: undefined,
				images: ["image.png"],
				files: ["notes.txt"],
			}),
		)
		expect(askResponse).not.toHaveBeenCalledWith(expect.objectContaining({ responseType: "yesButtonClicked" }))
		expect(setPendingUserMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				afterTs: 2,
				message: expect.objectContaining({ say: "user_feedback", text: "try a different approach" }),
			}),
		)
		expect(consumeDraftSnapshot).toHaveBeenCalledWith(draft)
	})

	it("lets the first recovery action claim the failed turn", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		let resolveAskResponse: () => void = () => {}
		askResponse.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAskResponse = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("try a different approach"))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("try a different approach", [], [])
			await Promise.resolve()
		})
		expect(result.current.handlers.recoveryActionInFlight).toBe(true)

		await act(async () => {
			await result.current.handlers.executeButtonAction({ type: "retry" })
		})
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ responseType: "messageResponse", text: "try a different approach" }),
		)

		await act(async () => {
			resolveAskResponse()
			await sendPromise
		})
	})

	it("uses the anchored API error when a status message trails it", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
			{ ts: 3, type: "say", say: "subagent_usage", text: "bookkeeping" },
		]
		let resolveAskResponse: () => void = () => {}
		askResponse.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAskResponse = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("try a different approach"))
		expect(result.current.handlers.errorRecoveryAvailable).toBe(true)

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("try a different approach", [], [])
			await Promise.resolve()
		})
		await act(async () => {
			await result.current.handlers.executeButtonAction({ type: "retry" })
		})

		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ responseType: "messageResponse", text: "try a different approach" }),
		)
		await act(async () => {
			resolveAskResponse()
			await sendPromise
		})
	})

	it("blocks composer submission after Retry claims the failed turn", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		let resolveAskResponse: () => void = () => {}
		askResponse.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAskResponse = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("try a different approach"))

		let retryPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			retryPromise = result.current.handlers.executeButtonAction({ type: "retry" })
			await Promise.resolve()
		})
		expect(result.current.handlers.recoveryActionInFlight).toBe(true)

		await act(async () => {
			await result.current.handlers.handleSendMessage("try a different approach", [], [])
		})
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(expect.objectContaining({ responseType: "yesButtonClicked" }))

		await act(async () => {
			resolveAskResponse()
			await retryPromise
		})
	})

	it("blocks composer submission after Start New Task claims the failed turn", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		let resolveClearTask: () => void = () => {}
		clearTask.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveClearTask = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("try a different approach"))

		let newTaskPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			newTaskPromise = result.current.handlers.executeButtonAction({ type: "new_task" })
			await Promise.resolve()
		})

		await act(async () => {
			await result.current.handlers.handleSendMessage("try a different approach", [], [])
		})
		expect(clearTask).toHaveBeenCalledTimes(1)
		expect(askResponse).not.toHaveBeenCalled()

		await act(async () => {
			resolveClearTask()
			await newTaskPromise
		})
	})

	it("rejects task compaction while API error recovery is available", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		const { result } = renderHook(() => useMessageHandlers(failedConversation, makeChatState(failedConversation)))

		await expect(result.current.compactTask()).resolves.toBe(false)

		expect(condense).not.toHaveBeenCalled()
	})

	it("keeps a typed /compact in the composer during API error recovery instead of sending it as text", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("/compact"))

		await act(async () => {
			await result.current.handlers.handleSendMessage("/compact", [], [])
		})

		expect(condense).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(result.current.chatState.inputValue).toBe("/compact")
		expect(result.current.handlers.recoveryActionInFlight).toBe(false)
	})

	it("offers recovery for a provider failure that reaches the error phase without an anchor", async () => {
		mockTurnState = { phase: "error", seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "say", say: "error", text: "Agent error: provider unavailable" },
		]
		let resolveAskResponse: () => void = () => {}
		askResponse.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAskResponse = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		expect(result.current.handlers.errorRecoveryAvailable).toBe(true)
		act(() => result.current.chatState.setInputValue("try a different approach"))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("try a different approach", [], [])
			await Promise.resolve()
		})
		expect(result.current.handlers.recoveryActionInFlight).toBe(true)

		await act(async () => {
			await expect(result.current.handlers.executeButtonAction({ type: "retry" })).resolves.toBe(false)
		})
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ responseType: "messageResponse", text: "try a different approach" }),
		)

		await act(async () => {
			resolveAskResponse()
			await sendPromise
		})
	})

	it("does not treat the mistake limit as API error recovery", () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const conversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "mistake_limit_reached", text: "" },
		]
		const { result } = renderHook(() => useMessageHandlers(conversation, makeChatState(conversation)))

		expect(result.current.errorRecoveryAvailable).toBe(false)
	})

	it("reports that a duplicate cancellation did not start", async () => {
		mockTurnState = { phase: "streaming", seq: 4 }
		let resolveCancelTask: () => void = () => {}
		cancelTask.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveCancelTask = resolve
				}),
		)
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		let firstCancel: Promise<boolean> = Promise.resolve(false)
		await act(async () => {
			firstCancel = result.current.executeButtonAction({ type: "cancel" })
			await Promise.resolve()
		})

		await expect(result.current.executeButtonAction({ type: "cancel" })).resolves.toBe(false)
		expect(cancelTask).toHaveBeenCalledTimes(1)

		await act(async () => {
			resolveCancelTask()
			await expect(firstCancel).resolves.toBe(true)
		})
	})

	it("attributes a navbar new-task transition to the navbar", async () => {
		mockTurnState = { phase: "completed", seq: 4 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))

		await act(async () => {
			await result.current.startNewTask("navbar")
		})

		expect(clearTask).toHaveBeenCalledTimes(1)
		expect(trackIntent).toHaveBeenCalledWith(expect.objectContaining({ action: "new_task_clicked", source: "navbar" }))
	})

	it("keeps a draft typed while a new task's RPC is still pending", async () => {
		mockTurnState = { phase: "idle", seq: 1 }
		let resolveNewTask: () => void = () => {}
		newTask.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveNewTask = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState([])
			return { chatState, handlers: useMessageHandlers([], chatState) }
		})
		act(() => result.current.chatState.setInputValue("start a task"))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("start a task", [], [])
			await Promise.resolve()
		})
		expect(result.current.chatState.inputValue).toBe("")
		// The composer disables submit while the task provisions, so the draft stays in the input.
		act(() => result.current.chatState.setInputValue("follow up"))

		await act(async () => {
			resolveNewTask()
			await sendPromise
		})
		expect(result.current.chatState.inputValue).toBe("follow up")
	})

	it("preserves edits made while a recovery response succeeds", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		let resolveAskResponse: () => void = () => {}
		askResponse.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAskResponse = resolve
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("submitted draft"))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("submitted draft", [], [])
			await Promise.resolve()
		})
		act(() => {
			result.current.chatState.setInputValue("newer draft")
			result.current.chatState.setSelectedFiles(["newer.md"])
		})

		await act(async () => {
			resolveAskResponse()
			await sendPromise
		})
		expect(result.current.chatState.inputValue).toBe("newer draft")
		expect(result.current.chatState.selectedFiles).toEqual(["newer.md"])
	})

	it("preserves edits and releases the claim when a recovery response fails", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 4 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "provider unavailable" },
		]
		let rejectAskResponse: (error: Error) => void = () => {}
		askResponse.mockImplementationOnce(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectAskResponse = reject
				}),
		)
		const { result } = renderHook(() => {
			const chatState = useChatState(failedConversation)
			return { chatState, handlers: useMessageHandlers(failedConversation, chatState) }
		})
		act(() => result.current.chatState.setInputValue("submitted draft"))

		let sendPromise: Promise<void> = Promise.resolve()
		await act(async () => {
			sendPromise = result.current.handlers.handleSendMessage("submitted draft", [], [])
			await Promise.resolve()
		})
		act(() => result.current.chatState.setInputValue("newer draft"))

		await act(async () => {
			rejectAskResponse(new Error("transport down"))
			await expect(sendPromise).rejects.toThrow("transport down")
		})
		expect(result.current.chatState.inputValue).toBe("newer draft")
		expect(result.current.handlers.recoveryActionInFlight).toBe(false)
	})

	it("does not show a pending chat bubble when answering an active follow-up question with freeform text", async () => {
		mockTurnState = { phase: "awaiting_followup", anchorTs: 2, seq: 3 }
		const questionConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{
				ts: 2,
				type: "ask",
				ask: "followup",
				text: JSON.stringify({ question: "Which approach?", options: ["A", "B"] }),
			},
		]
		const setPendingUserMessage = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(questionConversation, makeChatState(questionConversation, { setPendingUserMessage })),
		)

		await act(async () => {
			await result.current.handleSendMessage("something else", [], [])
		})

		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ responseType: "messageResponse", text: "something else" }),
		)
		expect(setPendingUserMessage).not.toHaveBeenCalled()
	})

	it("an empty transcript still starts a NEW task (unchanged behavior)", async () => {
		mockTurnState = { phase: "idle", seq: 1 }
		const setPendingUserMessage = vi.fn()
		const setPendingResponse = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers([], makeChatState([], { setPendingUserMessage, setPendingResponse })),
		)

		await act(async () => {
			await result.current.handleSendMessage("brand new task", [], [])
		})

		expect(newTask).toHaveBeenCalledTimes(1)
		expect(askResponse).not.toHaveBeenCalled()
		expect(setPendingResponse).toHaveBeenCalledWith({ id: 1, turnStateSeq: 1, messageCount: 0 })
		expect(setPendingUserMessage).toHaveBeenCalledWith({
			afterTs: 0,
			message: expect.objectContaining({
				type: "say",
				say: "task",
				text: "brand new task",
				partial: false,
			}),
		})
		expect(trackIntent).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "prompt_submitted",
				source: "chat_submit",
				hasText: true,
				hasImages: false,
				hasFiles: false,
				hasActiveTask: false,
				textLength: "brand new task".length,
			}),
		)
	})

	it("restores pending new-task UI state when the RPC fails", async () => {
		mockTurnState = { phase: "idle", seq: 1 }
		const error = new Error("transport down")
		const setInputValue = vi.fn()
		const setQuotes = vi.fn()
		const setSendingDisabled = vi.fn()
		const setSelectedImages = vi.fn()
		const setSelectedFiles = vi.fn()
		const setEnableButtons = vi.fn()
		const setPendingUserMessage = vi.fn()
		const setPendingResponse = vi.fn()
		const chatState = makeChatState([], {
			quotes: [{ text: "selected context", note: "" }],
			sendingDisabled: false,
			enableButtons: true,
			setInputValue,
			setQuotes,
			setSendingDisabled,
			setSelectedImages,
			setSelectedFiles,
			setEnableButtons,
			setPendingUserMessage,
			setPendingResponse,
		})
		const { result } = renderHook(() => useMessageHandlers([], chatState))
		newTask.mockRejectedValueOnce(error)

		let caught: unknown
		await act(async () => {
			try {
				await result.current.handleSendMessage("brand new task", ["image.png"], ["a.ts"])
			} catch (err) {
				caught = err
			}
		})

		expect(caught).toBe(error)
		expect(newTask).toHaveBeenCalledWith(
			expect.objectContaining({
				text: expect.stringContaining("selected context"),
				images: ["image.png"],
				files: ["a.ts"],
			}),
		)
		expect(setInputValue).toHaveBeenNthCalledWith(1, "")
		expect(setInputValue).toHaveBeenLastCalledWith("brand new task")
		expect(setQuotes).toHaveBeenNthCalledWith(1, [])
		expect(setQuotes).toHaveBeenLastCalledWith([{ text: "selected context", note: "" }])
		expect(setSendingDisabled).toHaveBeenNthCalledWith(1, true)
		expect(setSendingDisabled).toHaveBeenLastCalledWith(false)
		expect(setSelectedImages).toHaveBeenNthCalledWith(1, [])
		expect(setSelectedImages).toHaveBeenLastCalledWith(["image.png"])
		expect(setSelectedFiles).toHaveBeenNthCalledWith(1, [])
		expect(setSelectedFiles).toHaveBeenLastCalledWith(["a.ts"])
		expect(setEnableButtons).toHaveBeenNthCalledWith(1, false)
		expect(setEnableButtons).toHaveBeenLastCalledWith(true)
		const optimisticMessage = setPendingUserMessage.mock.calls[0][0]
		const rollbackMessage = setPendingUserMessage.mock.calls.at(-1)?.[0]
		expect(rollbackMessage(optimisticMessage)).toBeUndefined()
		const pendingResponse = setPendingResponse.mock.calls[0][0]
		const rollbackResponse = setPendingResponse.mock.calls.at(-1)?.[0]
		expect(rollbackResponse(pendingResponse)).toBeUndefined()
	})

	it("drops a pending startup view immediately when the title-bar plus opens home", () => {
		const { result } = renderHook(() => {
			const chatState = useChatState([])
			useMessageHandlers([], chatState)
			return chatState
		})
		act(() => {
			result.current.setPendingUserMessage({ afterTs: 0, message: { ts: 1, type: "say", say: "task", text: "starting" } })
			result.current.setPendingResponse({ id: 1, messageCount: 0 })
			result.current.setSendingDisabled(true)
		})
		act(() => document.dispatchEvent(new Event("cline:home")))
		expect(result.current.pendingUserMessage).toBeUndefined()
		expect(result.current.pendingResponse).toBeUndefined()
		expect(result.current.sendingDisabled).toBe(false)
	})

	it("startNewTask drops any unconfirmed optimistic message so it cannot be re-injected after clearTask", async () => {
		mockTurnState = { phase: "streaming", seq: 2 }
		const streamingConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task with attachment" },
			{ ts: 2, type: "say", say: "text", text: "working", partial: true },
		]
		const setPendingUserMessage = vi.fn()
		const setPendingResponse = vi.fn()
		const setQuotes = vi.fn()
		const { result } = renderHook(() =>
			useMessageHandlers(
				streamingConversation,
				makeChatState(streamingConversation, { setQuotes, setPendingUserMessage, setPendingResponse }),
			),
		)

		await act(async () => {
			await result.current.startNewTask()
		})

		expect(clearTask).toHaveBeenCalledTimes(1)
		expect(setPendingUserMessage).toHaveBeenCalledWith(undefined)
		expect(setPendingResponse).toHaveBeenCalledWith(undefined)
		expect(setQuotes).toHaveBeenCalledWith([])
	})

	it("does not clear a quote selected while New Task is pending", async () => {
		mockTurnState = { phase: "awaiting_followup", anchorTs: 2, seq: 3 }
		const newTaskConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "new_task", text: "new task context" },
		]
		let resolveNewTask: (() => void) | undefined
		newTask.mockImplementationOnce(() => new Promise<void>((resolve) => (resolveNewTask = resolve)))
		const { result } = renderHook(() => {
			const chatState = useChatState(newTaskConversation)
			return { chatState, handlers: useMessageHandlers(newTaskConversation, chatState) }
		})
		act(() => result.current.chatState.setQuotes([{ text: "old task quote", note: "" }]))

		let action: Promise<void> | undefined
		act(() => {
			action = result.current.handlers.executeButtonAction({ type: "new_task" })
		})
		act(() => result.current.chatState.setQuotes([{ text: "new draft quote", note: "" }]))
		await act(async () => {
			resolveNewTask?.()
			await action
		})

		expect(result.current.chatState.quotes).toEqual([{ text: "new draft quote", note: "" }])
	})

	it("retries a failed request without changing the unsent draft", async () => {
		mockTurnState = { phase: "error", anchorTs: 2, seq: 3 }
		const failedConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "api_req_failed", text: "server error" },
		]
		const setInputValue = vi.fn()
		const setQuotes = vi.fn()
		const setSelectedImages = vi.fn()
		const setSelectedFiles = vi.fn()
		const draft = {
			revision: 7,
			text: "First paragraph.\n\nSecond paragraph.",
			quotes: [],
			images: ["image.png"],
			files: ["notes.md"],
		}
		const { result } = renderHook(() =>
			useMessageHandlers(
				failedConversation,
				makeChatState(failedConversation, {
					inputValue: draft.text,
					selectedImages: draft.images,
					selectedFiles: draft.files,
					setInputValue,
					setQuotes,
					setSelectedImages,
					setSelectedFiles,
				}),
			),
		)

		await act(async () => {
			await result.current.executeButtonAction({ type: "retry" })
		})

		expect(askResponse).toHaveBeenCalledWith(expect.objectContaining({ responseType: "yesButtonClicked" }))
		expect(setInputValue).not.toHaveBeenCalled()
		expect(setQuotes).not.toHaveBeenCalled()
		expect(setSelectedImages).not.toHaveBeenCalled()
		expect(setSelectedFiles).not.toHaveBeenCalled()
	})

	it("clears only the draft snapshot submitted with an approval", async () => {
		mockTurnState = { phase: "awaiting_approval", anchorTs: 2, seq: 3 }
		const approvalConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "tool", text: JSON.stringify({ tool: "newFileCreated", path: "notes.md" }) },
		]
		const consumeDraftSnapshot = vi.fn()
		const draft = {
			revision: 11,
			text: "submitted feedback",
			quotes: [{ text: "selected context", note: "" }],
			images: ["old.png"],
			files: ["old.md"],
			authorizedThreadIds: [],
		}
		const { result } = renderHook(() =>
			useMessageHandlers(approvalConversation, makeChatState(approvalConversation, { consumeDraftSnapshot })),
		)

		await act(async () => {
			await result.current.executeButtonAction({ type: "approve", draft })
		})

		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				responseType: "yesButtonClicked",
				text: `> selected context\n\n${draft.text}`,
				provenance: undefined,
				images: draft.images,
				files: draft.files,
			}),
		)
		expect(consumeDraftSnapshot).toHaveBeenCalledWith(draft)
	})

	it("submits quotes as feedback even without typed text", async () => {
		mockTurnState = { phase: "awaiting_approval", anchorTs: 2, seq: 3 }
		const approvalConversation: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "task" },
			{ ts: 2, type: "ask", ask: "tool", text: JSON.stringify({ tool: "newFileCreated", path: "notes.md" }) },
		]
		const consumeDraftSnapshot = vi.fn()
		const draft = {
			revision: 12,
			text: "  ",
			quotes: [{ text: "selected context", note: "" }],
			images: [],
			files: [],
			authorizedThreadIds: [],
		}
		const { result } = renderHook(() =>
			useMessageHandlers(approvalConversation, makeChatState(approvalConversation, { consumeDraftSnapshot })),
		)

		await act(async () => {
			await result.current.executeButtonAction({ type: "approve", draft })
		})

		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				responseType: "yesButtonClicked",
				text: "> selected context",
				provenance: undefined,
				images: [],
				files: [],
			}),
		)
		expect(consumeDraftSnapshot).toHaveBeenCalledWith(draft)
	})

	// The webview does not gate sends on provider usability: submission always
	// reaches the extension, which surfaces auth/config problems as chat errors
	// (emitClineAuthError for the Cline provider, say:"error" otherwise).
	it("always forwards a new task to the extension (no webview-side provider gate)", async () => {
		mockTurnState = { phase: "idle", seq: 1 }
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendMessage("should be sent", [], [])
		})

		expect(newTask).toHaveBeenCalledTimes(1)
		expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ text: "should be sent", images: [], files: [] }))
		expect(askResponse).not.toHaveBeenCalled()
	})
})

it("submits the displayed approval id even when another ask appears later in the transcript", async () => {
	askResponse.mockClear()
	mockTurnState = { phase: "awaiting_approval", seq: 20, anchorTs: 10 }
	const messages: ClineMessage[] = [
		{ ts: 10, decisionId: "approval-a", type: "ask", ask: "tool", text: "{}" },
		{ ts: 11, decisionId: "question-b", type: "ask", ask: "followup", text: "{}" },
	]
	const { result } = renderHook(() => useMessageHandlers(messages, makeChatState(messages)))
	await act(async () => {
		await result.current.executeButtonAction({
			type: "approve",
			draft: { revision: 0, text: "", quotes: [], images: [], files: [] },
		})
	})
	expect(askResponse).toHaveBeenCalledWith(
		expect.objectContaining({ decisionId: "approval-a", responseType: "yesButtonClicked" }),
	)
	mockTurnState = undefined
})

describe("useMessageHandlers — task pill", () => {
	beforeEach(() => {
		newTask.mockReset()
		newTask.mockResolvedValue(undefined)
		mockTurnState = { phase: "idle", seq: 1 }
		setComposerTaskGroup(undefined)
		setComposerPageTaskGroup(undefined)
	})

	it.each([undefined, { id: "restored" }])("continues a restored conversation when its history item is %j", async (item) => {
		mockCurrentTaskItem = item
		mockCheckpointRestoreInput = { sessionId: "restored" }
		askResponse.mockClear()
		try {
			const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))
			await act(async () => {
				await result.current.handleSendMessage("continue after restore", [], [])
			})
			expect(newTask).not.toHaveBeenCalled()
			expect(askResponse).toHaveBeenCalledWith(
				expect.objectContaining({ taskId: "restored", text: "continue after restore", responseType: "messageResponse" }),
			)
		} finally {
			mockCurrentTaskItem = undefined
			mockCheckpointRestoreInput = undefined
		}
	})

	it("on a task page, every background send is filed into the page's task", async () => {
		setComposerPageTaskGroup("group-page")
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendInBackground("first", [], [])
		})
		await act(async () => {
			await result.current.handleSendInBackground("second", [], [])
		})

		expect(newTask).toHaveBeenCalledTimes(2)
		expect(newTask).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: "first", taskGroupId: "group-page" }))
		expect(newTask).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: "second", taskGroupId: "group-page" }))
	})

	it("on a task page, a foreground send is filed into the page's task", async () => {
		setComposerPageTaskGroup("group-page")
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendMessage("hello", [], [])
		})

		expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ taskGroupId: "group-page" }))
	})

	it("files a new thread into the task picked with the pill, then clears the pick", async () => {
		setComposerTaskGroup("group-1")
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendMessage("Look into PROJ-1", [], [])
		})

		expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ text: "Look into PROJ-1", taskGroupId: "group-1" }))
		expect(getComposerTaskGroup()).toBeUndefined()
	})

	it("keeps the pick when starting the thread fails", async () => {
		setComposerTaskGroup("group-1")
		newTask.mockRejectedValueOnce(new Error("boom"))
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendMessage("hello", [], []).catch(() => {})
		})

		expect(getComposerTaskGroup()).toBe("group-1")
	})

	it("starts unfiled when no task is picked", async () => {
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))

		await act(async () => {
			await result.current.handleSendMessage("hello", [], [])
		})

		expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ taskGroupId: undefined }))
	})
})

describe("useMessageHandlers — explicit composer provenance", () => {
	beforeEach(() => {
		newTask.mockReset().mockResolvedValue(undefined)
		askResponse.mockReset().mockResolvedValue(undefined)
		interjectPrompt.mockReset().mockResolvedValue(undefined)
		forkTaskAt.mockReset().mockResolvedValue({ value: "aside-1" })
		showTaskWithId.mockReset().mockResolvedValue(undefined)
		togglePlanActModeProto.mockReset().mockResolvedValue({ value: false })
		mockTurnState = { phase: "completed", seq: 1 } as TurnState
	})

	const PICKED = { authorizedThreadIds: ["1_picked"] }

	// The real chat state, so picks are tracked and pruned the way the composer does it.
	function composer(messages: ClineMessage[]) {
		return renderHook(() => {
			const chatState = useChatState(messages)
			return { chatState, handlers: useMessageHandlers(messages, chatState) }
		})
	}
	function typeAndPick(view: ReturnType<typeof composer>, text: string, ...picked: string[]) {
		act(() => view.result.current.chatState.setInputValue(text))
		for (const id of picked) act(() => view.result.current.chatState.authorizeThread(id))
	}
	const send = (view: ReturnType<typeof composer>, text = view.result.current.chatState.inputValue) =>
		act(async () => {
			await view.result.current.handlers.handleSendMessage(text, [], [])
		})

	it("sends only the picked thread id with a new task, never ids found in quote chips", async () => {
		const view = composer([])
		typeAndPick(view, "compare with thread:1_picked and thread:2_typed", "1_picked")
		act(() => view.result.current.chatState.setQuotes([{ text: "see thread:9_secret", note: "" }]))
		await send(view)

		const request = newTask.mock.calls[0][0]
		expect(request.text).toContain("thread:9_secret")
		expect(request.provenance).toMatchObject(PICKED)
		expect(request.provenance?.messageLinks ?? []).toEqual([])
		expect(request.provenance?.scriptInvocation).toBeUndefined()
	})

	it("sends no provenance for thread text that was typed or inserted without picking it", async () => {
		const view = composer([])
		// Add to Cline / a restored draft writes text straight into the draft.
		typeAndPick(view, "from the editor: thread:9_secret")
		await send(view)
		expect(newTask.mock.calls[0][0].provenance).toBeUndefined()
	})

	it("drops a pick when its token is deleted from the text", async () => {
		const view = composer([])
		typeAndPick(view, "compare with thread:1_picked", "1_picked")
		act(() => view.result.current.chatState.setInputValue("compare with nothing"))
		act(() => view.result.current.chatState.setInputValue("compare with thread:1_picked"))
		await send(view)
		expect(newTask.mock.calls[0][0].provenance).toBeUndefined()
	})

	it("drops a pick when its token is edited into a different id", async () => {
		const view = composer([])
		typeAndPick(view, "compare with thread:1_picked", "1_picked")
		act(() => view.result.current.chatState.setInputValue("compare with thread:1_pickedX"))
		await send(view)
		expect(newTask.mock.calls[0][0].provenance).toBeUndefined()
	})

	it("ignores a pick whose token is not in the text", async () => {
		const view = composer([])
		typeAndPick(view, "nothing mentioned", "1_picked")
		await send(view)
		expect(newTask.mock.calls[0][0].provenance).toBeUndefined()
	})

	it("forwards the pick on a normal follow-up in a conversation", async () => {
		const view = composer(completedConversation)
		typeAndPick(view, "what about thread:1_picked?", "1_picked")
		await send(view)
		expect(askResponse.mock.calls[0][0]).toMatchObject({ responseType: "messageResponse", provenance: PICKED })
	})

	it("forwards the pick when answering an ask", async () => {
		mockTurnState = { phase: "awaiting_followup", seq: 1 } as TurnState
		const asking: ClineMessage[] = [
			{ ts: 1, type: "say", say: "text", text: "task" },
			{ ts: 2, type: "ask", ask: "followup", text: "which one?" },
		]
		const view = composer(asking)
		typeAndPick(view, "use thread:1_picked", "1_picked")
		await send(view)
		expect(askResponse.mock.calls[0][0]).toMatchObject({ responseType: "messageResponse", provenance: PICKED })
	})

	it("forwards the pick when rejecting with feedback", async () => {
		mockTurnState = { phase: "awaiting_approval", seq: 1 } as TurnState
		const approval: ClineMessage[] = [
			{ ts: 1, type: "say", say: "text", text: "task" },
			{ ts: 2, type: "ask", ask: "tool", text: JSON.stringify({ tool: "newFileCreated", path: "a.md" }) },
		]
		const view = composer(approval)
		typeAndPick(view, "no, see thread:1_picked", "1_picked")
		const draft = view.result.current.chatState.getDraftSnapshot()
		await act(async () => {
			await view.result.current.handlers.executeButtonAction({ type: "reject", draft })
		})
		expect(askResponse.mock.calls[0][0]).toMatchObject({ responseType: "noButtonClicked", provenance: PICKED })
	})

	it("forwards the pick when interjecting", async () => {
		const view = composer(completedConversation)
		typeAndPick(view, "stop, see thread:1_picked", "1_picked")
		await act(async () => {
			await view.result.current.handlers.handleInterject(view.result.current.chatState.inputValue, [], [])
		})
		expect(interjectPrompt.mock.calls[0][0]).toMatchObject({ provenance: PICKED })
	})

	it("forwards the pick when sending in the background", async () => {
		const view = composer([])
		typeAndPick(view, "go look at thread:1_picked", "1_picked")
		await act(async () => {
			await view.result.current.handlers.handleSendInBackground(view.result.current.chatState.inputValue, [], [])
		})
		expect(newTask.mock.calls[0][0]).toMatchObject({ runInBackground: true, provenance: PICKED })
	})

	it("forwards the pick when starting an aside", async () => {
		const view = composer(completedConversation)
		typeAndPick(view, "side question about thread:1_picked", "1_picked")
		await act(async () => {
			await view.result.current.handlers.handleAside(view.result.current.chatState.inputValue, [], [], 2)
		})
		expect(askResponse.mock.calls[0][0]).toMatchObject({ provenance: PICKED })
	})

	it("forwards the pick through a /ask or /act mode switch", async () => {
		mockMode = "act"
		const view = composer(completedConversation)
		typeAndPick(view, "/ask look at thread:1_picked", "1_picked")
		await send(view)
		expect(togglePlanActModeProto.mock.calls[0][0].chatContent.provenance).toMatchObject(PICKED)
		mockMode = "act"
	})

	it("sends a chat row's text without the composer's picks", async () => {
		const view = composer(completedConversation)
		typeAndPick(view, "draft with thread:1_picked", "1_picked")
		await send(view, "an option button's text")
		expect(askResponse.mock.calls[0][0].provenance).toBeUndefined()
	})

	it("keeps the pick when a failed send restores the draft", async () => {
		const view = composer(completedConversation)
		typeAndPick(view, "what about thread:1_picked?", "1_picked")
		askResponse.mockRejectedValueOnce(new Error("boom"))
		await act(async () => {
			await view.result.current.handlers.handleSendMessage(view.result.current.chatState.inputValue, [], []).catch(() => {})
		})
		expect(view.result.current.chatState.inputValue).toBe("what about thread:1_picked?")
		await send(view)
		expect(askResponse.mock.calls[1][0].provenance).toMatchObject(PICKED)
	})

	it("sends the script marker only when the composer recorded a script run for the draft", async () => {
		const view = composer([])
		act(() => view.result.current.chatState.setInputValue("/deploy env:prod"))
		act(() => view.result.current.chatState.setScriptRun({ name: "deploy", values: { env: "prod", dry: true } }))
		await send(view)
		expect(newTask.mock.calls[0][0].provenance).toMatchObject({
			authorizedThreadIds: [],
			scriptInvocation: { name: "deploy", values: { env: "prod" }, flags: { dry: true } },
		})
	})

	it("sends no script marker for script text that arrived without the composer recording a run", async () => {
		const view = composer([])
		act(() => view.result.current.chatState.setInputValue("/deploy env:prod"))
		await send(view)
		expect(newTask.mock.calls[0][0].provenance).toBeUndefined()
	})

	it("drops the script marker once the draft no longer starts with the script", async () => {
		const view = composer([])
		act(() => view.result.current.chatState.setInputValue("/deploy env:prod"))
		act(() => view.result.current.chatState.setScriptRun({ name: "deploy", values: { env: "prod" } }))
		act(() => view.result.current.chatState.setInputValue("please /deploy env:prod"))
		await send(view)
		expect(newTask.mock.calls[0][0].provenance).toBeUndefined()
	})

	describe("message tags", () => {
		const TAG = {
			threadId: "7_src",
			messageIndex: 3,
			toolCallId: "call_done",
			text: "All fixed.",
			source: "Cline · Dev plan",
		}
		const LINK = { threadId: "7_src", messageIndex: 3, toolCallId: "call_done", block: undefined }

		it("sends the tag's link (not its text or a quote) and authorizes no thread", async () => {
			const view = composer([])
			act(() => view.result.current.chatState.setInputValue("use this"))
			act(() => view.result.current.chatState.setMessageTags([TAG]))
			await send(view)

			const request = newTask.mock.calls[0][0]
			expect(request.text).toBe("use this")
			expect(request.provenance.messageLinks).toEqual([LINK])
			expect(request.provenance.authorizedThreadIds).toEqual([])
		})

		it("forwards the tag on a follow-up, an interject and a background start", async () => {
			const follow = composer(completedConversation)
			act(() => follow.result.current.chatState.setInputValue("again"))
			act(() => follow.result.current.chatState.setMessageTags([TAG]))
			await send(follow)
			expect(askResponse.mock.calls[0][0].provenance.messageLinks).toEqual([LINK])

			const interject = composer(completedConversation)
			act(() => interject.result.current.chatState.setInputValue("now"))
			act(() => interject.result.current.chatState.setMessageTags([TAG]))
			await act(async () => {
				await interject.result.current.handlers.handleInterject("now", [], [])
			})
			expect(interjectPrompt.mock.calls[0][0].provenance.messageLinks).toEqual([LINK])

			const background = composer([])
			act(() => background.result.current.chatState.setInputValue("go"))
			act(() => background.result.current.chatState.setMessageTags([TAG]))
			await act(async () => {
				await background.result.current.handlers.handleSendInBackground("go", [], [])
			})
			expect(newTask.mock.calls.at(-1)?.[0]).toMatchObject({ runInBackground: true })
			expect(newTask.mock.calls.at(-1)?.[0].provenance.messageLinks).toEqual([LINK])
		})

		it("clears the tags once the message is sent", async () => {
			const view = composer([])
			act(() => view.result.current.chatState.setInputValue("use this"))
			act(() => view.result.current.chatState.setMessageTags([TAG]))
			await send(view)
			expect(view.result.current.chatState.messageTags).toEqual([])
		})

		it("puts the tags back when the send fails", async () => {
			newTask.mockRejectedValueOnce(new Error("offline"))
			const view = composer([])
			act(() => view.result.current.chatState.setInputValue("use this"))
			act(() => view.result.current.chatState.setMessageTags([TAG]))
			await act(async () => {
				await view.result.current.handlers.handleSendMessage("use this", [], []).catch(() => {})
			})
			expect(view.result.current.chatState.messageTags).toEqual([TAG])
		})

		it("sends no message links for a send of text other than the draft", async () => {
			const view = composer(completedConversation)
			act(() => view.result.current.chatState.setInputValue("draft"))
			act(() => view.result.current.chatState.setMessageTags([TAG]))
			await send(view, "an option button's text")
			expect(askResponse.mock.calls[0][0].provenance).toBeUndefined()
		})
	})
})

describe("side composer commands", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		resetSideThreadSlots()
		mockCurrentTaskItem = { id: "main" }
		mockTurnState = { phase: "completed", seq: 1 }
	})
	afterEach(() => {
		mockCurrentTaskItem = undefined
		resetSideThreadSlots()
	})
	it("opens /side as its own view when there's no room beside Main", async () => {
		const state = makeChatState(completedConversation)
		const { result } = renderHook(() => useMessageHandlers(completedConversation, state))
		await act(async () => {
			await result.current.handleSendMessage("/side explain this", ["image"], ["file"])
		})
		expect(startSideThread).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "main",
				messageTs: completedConversation.at(-1)!.ts,
				kind: "side",
				background: false,
			}),
		)
		expect(showTaskWithId).toHaveBeenCalledWith({ value: "aside-1" })
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({ text: "explain this", images: ["image"], files: ["file"] }),
		)
		expect(togglePlanActModeProto).not.toHaveBeenCalled()
		expect(newTask).not.toHaveBeenCalled()
	})
	it("opens /side beside Main when there's room, without leaving Main", async () => {
		setPanelRoom(true)
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleSendMessage("/side explain this", [], [])
		})
		expect(startSideThread).toHaveBeenCalledWith(
			expect.objectContaining({ kind: "side", text: "explain this", background: true }),
		)
		expect(showTaskWithId).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(getSideThreadSlots().beside).toEqual({ main: "aside-1" })
	})

	it("keeps Home visible when a slow side thread starts and delivers its prompt to the side thread", async () => {
		let finish!: (result: { value: string }) => void
		startSideThread.mockReturnValueOnce(
			new Promise<{ value: string }>((resolve) => {
				finish = resolve
			}),
		)
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		let send!: Promise<void>
		act(() => {
			send = result.current.handleSendMessage("/side explain this", ["image"], ["file"])
		})
		await act(async () => {
			document.dispatchEvent(new Event("cline:home"))
			finish({ value: "slow-side" })
			await send
		})
		expect(showTaskWithId).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(sendToSideThread).toHaveBeenCalledWith(
			expect.objectContaining({ threadId: "slow-side", text: "explain this", images: ["image"], files: ["file"] }),
		)
	})
	it("asks /btw as a side question card: no new view, no send to Main", async () => {
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleSendMessage("/btw why?", [], [])
		})
		expect(startSideThread).toHaveBeenCalledWith(expect.objectContaining({ kind: "btw", text: "why?", background: true }))
		expect(showTaskWithId).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(getSideThreadSlots().question).toEqual({ main: "aside-1" })
	})
	it("asks /btw as a side question even when the send key interjects (while Main is busy)", async () => {
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleInterject("/btw why?", [], [])
		})
		expect(startSideThread).toHaveBeenCalledWith(expect.objectContaining({ kind: "btw", text: "why?", background: true }))
		expect(interjectPrompt).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(getSideThreadSlots().question).toEqual({ main: "aside-1" })
	})

	it("starts /side as a side thread from the interject and Alt+Enter keys too", async () => {
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleInterject("/side dig into this", [], [])
		})
		expect(startSideThread).toHaveBeenCalledWith(expect.objectContaining({ kind: "side" }))
		expect(interjectPrompt).not.toHaveBeenCalled()
		startSideThread.mockClear()
		await act(async () => {
			await result.current.handleAside("/btw quick one?", [], [])
		})
		expect(startSideThread).toHaveBeenCalledWith(expect.objectContaining({ kind: "btw", text: "quick one?" }))
	})

	it("closes the previous card before starting another /btw", async () => {
		showQuestion("main", "old-question")
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleSendMessage("/btw another?", [], [])
		})
		expect(updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "old-question", closed: true }))
		expect(updateSideThread.mock.invocationCallOrder.at(-1)).toBeLessThan(startSideThread.mock.invocationCallOrder.at(-1)!)
		expect(getSideThreadSlots().question).toEqual({ main: "aside-1" })
	})

	it("keeps the newer /btw card when starts resolve out of order", async () => {
		let finishFirst!: (result: { value: string }) => void
		const earlier = new Promise<{ value: string }>((resolve) => {
			finishFirst = resolve
		})
		startSideThread.mockReturnValueOnce(earlier).mockResolvedValueOnce({ value: "new-question" })
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		let first: Promise<void>
		act(() => {
			first = result.current.handleSendMessage("/btw first?", [], [])
		})
		await act(async () => {
			await result.current.handleSendMessage("/btw second?", [], [])
		})
		await act(async () => {
			finishFirst({ value: "old-question" })
			await first
		})
		expect(getSideThreadSlots().question).toEqual({ main: "new-question" })
		expect(updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "old-question", closed: true }))
	})

	it("keeps the quick card open when the user runs /compact", async () => {
		showQuestion("main", "old-question")
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleSendMessage("/compact", [], [])
		})
		expect(condense).toHaveBeenCalled()
		expect(getSideThreadSlots().question).toEqual({ main: "old-question" })
	})

	it("closes the quick card as soon as the user sends the next message", async () => {
		showQuestion("main", "old-question")
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleSendMessage("Continue", [], [])
		})
		expect(updateSideThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "old-question", closed: true }))
		expect(getSideThreadSlots().question).toEqual({})
	})

	it("forks while Main is running without canceling or interjecting", async () => {
		mockTurnState = { phase: "streaming", seq: 1 } as TurnState
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleSendMessage("/btw why?", [], [])
		})
		expect(startSideThread).toHaveBeenCalledTimes(1)
		expect(cancelTask).not.toHaveBeenCalled()
		expect(interjectPrompt).not.toHaveBeenCalled()
	})
	it("works from a side thread too (it nests under it)", async () => {
		mockCurrentTaskItem = { id: "side", parentTaskId: "main" }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await result.current.handleSendMessage("/btw why?", [], [])
		})
		expect(startSideThread).toHaveBeenCalledWith(expect.objectContaining({ taskId: "side", kind: "btw" }))
	})
	it("keeps the draft in a read-only subagent thread", async () => {
		mockCurrentTaskItem = { id: "agent", isSubagent: true }
		const state = makeChatState(completedConversation)
		const { result } = renderHook(() => useMessageHandlers(completedConversation, state))
		await act(async () => {
			await result.current.handleSendMessage("/side hello", [], [])
		})
		expect(startSideThread).not.toHaveBeenCalled()
		expect(askResponse).not.toHaveBeenCalled()
		expect(state.setInputValue).not.toHaveBeenCalled()
	})
	it("starts a new chat with the text when no thread is open", async () => {
		mockCurrentTaskItem = undefined
		const { result } = renderHook(() => useMessageHandlers([], makeChatState([])))
		await act(async () => {
			await result.current.handleSendMessage("/btw hello", [], [])
		})
		expect(startSideThread).not.toHaveBeenCalled()
		expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ text: "hello" }))
	})
	it("keeps an empty command or a failed fork in the composer", async () => {
		const state = makeChatState(completedConversation)
		const { result } = renderHook(() => useMessageHandlers(completedConversation, state))
		await act(async () => {
			await result.current.handleSendMessage("/side", [], [])
		})
		expect(startSideThread).not.toHaveBeenCalled()
		startSideThread.mockRejectedValueOnce(new Error("unavailable"))
		await act(async () => {
			await result.current.handleSendMessage("/side hello", [], [])
		})
		expect(state.setInputValue).toHaveBeenLastCalledWith("/side hello")
	})
})

describe("useMessageHandlers — automation threads", () => {
	beforeEach(() => {
		askResponse.mockReset()
		askResponse.mockResolvedValue(undefined)
		interjectPrompt.mockReset()
		interjectPrompt.mockResolvedValue(undefined)
		mockTurnState = undefined
	})
	afterEach(() => {
		mockCurrentTaskItem = undefined
	})

	const draft = {
		revision: 3,
		text: "only staging",
		quotes: [],
		messageTags: [],
		images: ["shot.png"],
		files: ["/notes.md"],
		authorizedThreadIds: [],
	}

	it("sends a picked option with the composer's text and attachments, each apart", async () => {
		mockCurrentTaskItem = { id: "auto-root", automation: { runId: "run-1", name: "ship" } }
		const state = makeChatState(completedConversation, { getDraftSnapshot: vi.fn(() => draft) })
		const { result } = renderHook(() => useMessageHandlers(completedConversation, state))
		await act(async () => {
			await result.current.handlePickOption?.("Ship", "round-1")
		})
		expect(askResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "auto-root",
				decisionId: "round-1",
				selectedOption: "Ship",
				text: "only staging",
				images: ["shot.png"],
				files: ["/notes.md"],
			}),
		)
		expect(state.setSelectedImages).toHaveBeenCalledWith([])
	})

	it("puts the draft back when the run turns the pick away", async () => {
		mockCurrentTaskItem = { id: "auto-root", automation: { runId: "run-1", name: "ship" } }
		askResponse.mockRejectedValue(new Error("This automation is paused. Resume it, then answer its question."))
		const state = makeChatState(completedConversation, { getDraftSnapshot: vi.fn(() => draft) })
		const { result } = renderHook(() => useMessageHandlers(completedConversation, state))
		await act(async () => {
			await expect(result.current.handlePickOption?.("Ship", "round-1")).rejects.toThrow("paused")
		})
		expect(state.setInputValue).toHaveBeenLastCalledWith("only staging")
		expect(state.setSelectedImages).toHaveBeenLastCalledWith(["shot.png"])
		expect(state.setSelectedFiles).toHaveBeenLastCalledWith(["/notes.md"])
	})

	it("says why a refused Send didn't go, instead of only logging it", async () => {
		mockCurrentTaskItem = { id: "auto-root", automation: { runId: "run-1", name: "ship" } }
		askResponse.mockRejectedValueOnce(new Error("That run isn't waiting for this answer anymore."))
		const reported: { taskId: string; message: string }[] = []
		const listen = (event: Event) => reported.push((event as CustomEvent).detail)
		document.addEventListener("cline:automation-send-error", listen)
		const state = makeChatState(completedConversation)
		const { result } = renderHook(() => useMessageHandlers(completedConversation, state))
		await act(async () => {
			await result.current.handleSendMessage("more context", [], [])
		})
		expect(state.setInputValue).toHaveBeenLastCalledWith("more context")
		await act(async () => {
			await result.current.handleSendMessage("more context", [], [])
		})
		document.removeEventListener("cline:automation-send-error", listen)
		expect(reported).toEqual([
			{ taskId: "auto-root", message: "That run isn't waiting for this answer anymore." },
			{ taskId: "auto-root", message: "" },
		])
	})

	it("sends Interject in an automation thread to its run, and names the thread Interject came from elsewhere", async () => {
		mockCurrentTaskItem = { id: "auto-root", automation: { runId: "run-1", name: "ship" } }
		const automation = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await automation.result.current.handleInterject("More context", [], [])
		})
		expect(interjectPrompt).not.toHaveBeenCalled()
		expect(askResponse).toHaveBeenCalledWith(expect.objectContaining({ taskId: "auto-root", text: "More context" }))

		mockCurrentTaskItem = { id: "plain" }
		const plain = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)))
		await act(async () => {
			await plain.result.current.handleInterject("Now", [], [])
		})
		expect(interjectPrompt).toHaveBeenCalledWith(expect.objectContaining({ taskId: "plain", text: "Now" }))
	})
})

describe("useMessageHandlers — in a pane, actions reach only the pane's own thread", () => {
	const paneWrapper =
		(paneId: string) =>
		({ children }: { children: ReactNode }) => (
			<PaneScopeContext.Provider value={{ paneId, focused: true, live: true }}>{children}</PaneScopeContext.Provider>
		)

	beforeEach(() => {
		setUpPanes()
		askResponse.mockReset()
		askResponse.mockResolvedValue(undefined)
		cancelTask.mockReset()
		cancelTask.mockResolvedValue(undefined)
		mockTurnState = { phase: "completed", seq: 3 }
		mockCurrentTaskItem = { id: "a" }
		syncFocusedPane([{ kind: "thread", id: "a" }], { kind: "thread", id: "a" })
	})

	afterEach(() => {
		mockCurrentTaskItem = undefined
	})

	it("Stop names its thread, so the host stops that one only (finding 1)", async () => {
		mockTurnState = { phase: "streaming", seq: 4 }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)), {
			wrapper: paneWrapper("p1"),
		})
		await act(async () => {
			await result.current.executeButtonAction({ type: "cancel" })
		})
		expect(cancelTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: "a" }))
	})

	it("race: a send from a pane whose switch is still landing sends nothing and says why", async () => {
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)), {
			wrapper: paneWrapper("p2"),
		})
		// p2 takes focus; the host still shows A.
		openInNewPane({ kind: "thread", id: "b" })
		await act(async () => {
			await result.current.handleSendMessage("for b", [], [])
			await result.current.executeButtonAction({ type: "cancel" })
		})
		expect(askResponse).not.toHaveBeenCalled()
		expect(cancelTask).not.toHaveBeenCalled()
		expect(getPaneNotice("p2")?.text).toBeTruthy()
	})

	it("race: the host showing another thread than the pane's refuses the action (no send to it)", async () => {
		// The pane is live but the host moved on to Z before the pane caught up.
		mockCurrentTaskItem = { id: "z" }
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)), {
			wrapper: paneWrapper("p1"),
		})
		await act(async () => {
			await result.current.executeButtonAction({ type: "approve", draft: emptyDraft() })
		})
		expect(askResponse).not.toHaveBeenCalled()
		expect(getPaneNotice("p1")?.text).toBe(PANE_THREAD_MISMATCH)
	})

	it("a live pane on its own thread acts as usual, naming the thread", async () => {
		const { result } = renderHook(() => useMessageHandlers(completedConversation, makeChatState(completedConversation)), {
			wrapper: paneWrapper("p1"),
		})
		await act(async () => {
			await result.current.handleSendMessage("go on", [], [])
		})
		expect(askResponse).toHaveBeenCalledWith(expect.objectContaining({ taskId: "a", text: "go on" }))
	})
})

function emptyDraft() {
	return { text: "", quotes: [], images: [], files: [], messageTags: [] } as unknown as Parameters<
		ReturnType<typeof useMessageHandlers>["executeButtonAction"]
	>[0] extends { draft: infer D }
		? D
		: never
}
