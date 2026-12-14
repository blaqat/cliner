import type { ClineMessage } from "@shared/ExtensionMessage"
import { act, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ScrollBehavior } from "../types/chatTypes"
import { useTranscriptJump } from "./useTranscriptJump"

const loadEarlierMessages = vi.hoisted(() => vi.fn())
vi.mock("@/services/grpc-client", () => ({ TaskServiceClient: { loadEarlierMessages } }))
const extensionState = vi.hoisted(() => ({
	currentTaskItem: { id: "thread" },
	epoch: 2,
	transcriptWindow: { start: 3 },
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => extensionState }))

const head: ClineMessage = { ts: 1, type: "say", say: "task" }
const earlier: ClineMessage = { ts: 2, type: "say", say: "user_feedback" }
const tail: ClineMessage = { ts: 4, type: "say", say: "text" }

describe("transcript jumps", () => {
	it("requests a minimap's unloaded prompt, waits for its page, and jumps", async () => {
		loadEarlierMessages.mockResolvedValueOnce({ targetTs: earlier.ts })
		const scrollToMessage = vi.fn()
		const scroll = {
			scrollToMessage,
			scrollContainerRef: { current: null },
			disableAutoScrollRef: { current: false },
		} as unknown as ScrollBehavior
		const { result, rerender } = renderHook(({ messages }) => useTranscriptJump(messages, scroll), {
			initialProps: { messages: [head, tail] },
		})
		await act(async () => result.current(earlier.ts))
		expect(loadEarlierMessages).toHaveBeenCalledWith(
			expect.objectContaining({ threadId: "thread", epoch: 2, targetTs: earlier.ts }),
		)
		expect(scrollToMessage).not.toHaveBeenCalled()
		rerender({ messages: [head, earlier, tail] })
		expect(scrollToMessage).toHaveBeenCalledWith(1)
	})

	it("shows the top of the loaded window for the task row instead of loading the whole thread", async () => {
		loadEarlierMessages.mockClear()
		loadEarlierMessages.mockResolvedValueOnce({ targetTs: head.ts })
		const scrollToIndex = vi.fn()
		const scrollToMessage = vi.fn()
		const scroll = {
			scrollToMessage,
			scrollToIndex,
			scrollContainerRef: { current: null },
			disableAutoScrollRef: { current: false },
		} as unknown as ScrollBehavior
		const { result } = renderHook(() => useTranscriptJump([head, tail], scroll))
		let handled = false
		act(() => {
			handled = result.current(head.ts)
		})
		expect(handled).toBe(true)
		expect(loadEarlierMessages).not.toHaveBeenCalled()
		expect(scrollToIndex).toHaveBeenCalledWith(0)
		// A message link the host resolves to the task row lands there too.
		scrollToIndex.mockClear()
		await act(async () => result.current({ messageIndex: 0, text: "Question" }, true))
		expect(loadEarlierMessages).toHaveBeenCalledTimes(1)
		expect(scrollToIndex).toHaveBeenCalledWith(0)
		expect(scrollToMessage).not.toHaveBeenCalled()
	})

	it("reports a link whose row hasn't arrived yet, so it can be retried", () => {
		extensionState.transcriptWindow.start = 1
		try {
			loadEarlierMessages.mockClear()
			const scrollToMessage = vi.fn()
			const scroll = {
				scrollToMessage,
				scrollContainerRef: { current: null },
				disableAutoScrollRef: { current: false },
			} as unknown as ScrollBehavior
			const link = { messageIndex: 4, text: "Later" }
			const later: ClineMessage = { ts: 5, type: "say", say: "text", text: "Later", sdkMessageIndex: 4 }
			const { result, rerender } = renderHook(({ messages }) => useTranscriptJump(messages, scroll), {
				initialProps: { messages: [head] },
			})
			let handled = true
			act(() => {
				handled = result.current(link, true)
			})
			expect(handled).toBe(false)
			rerender({ messages: [head, later] })
			act(() => {
				handled = result.current(link, true)
			})
			expect(handled).toBe(true)
			expect(scrollToMessage).toHaveBeenCalledWith(1)
			expect(loadEarlierMessages).not.toHaveBeenCalled()
		} finally {
			extensionState.transcriptWindow.start = 3
		}
	})
})
