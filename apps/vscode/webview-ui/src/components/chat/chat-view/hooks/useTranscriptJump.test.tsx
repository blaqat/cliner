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
})
