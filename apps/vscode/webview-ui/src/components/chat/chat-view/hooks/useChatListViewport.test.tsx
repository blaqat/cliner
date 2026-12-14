import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useChatListViewport } from "./useChatListViewport"

describe("useChatListViewport", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.stubGlobal("requestIdleCallback", (callback: () => void) => setTimeout(callback))
		vi.stubGlobal("cancelIdleCallback", clearTimeout)
	})

	afterEach(() => {
		cleanup()
		vi.unstubAllGlobals()
		vi.useRealTimers()
	})

	function setup(isStreaming = false) {
		const disableAutoScrollRef = { current: false }
		const scrollToBottomAuto = vi.fn()
		const scrollContainerRef = { current: document.createElement("div") }
		const list = document.createElement("div")
		list.dataset.testid = "virtuoso-item-list"
		scrollContainerRef.current.append(list)
		const hook = renderHook(
			({ taskTs, streaming }) =>
				useChatListViewport(taskTs, 9, streaming, scrollContainerRef, disableAutoScrollRef, scrollToBottomAuto),
			{ initialProps: { taskTs: 1, streaming: isStreaming } },
		)
		return { ...hook, list, disableAutoScrollRef, scrollToBottomAuto }
	}

	it("waits for the tail and a paint before growing the viewport", () => {
		const { result, list, rerender } = setup()

		act(() => {
			result.current.rangeChanged({ startIndex: 0, endIndex: 2 })
			vi.runAllTimers()
		})
		expect(result.current.increaseViewportBy).toEqual({ top: 240, bottom: 0 })

		list.style.visibility = "hidden"
		act(() => result.current.rangeChanged({ startIndex: 7, endIndex: 9 }))
		act(() => vi.advanceTimersByTime(100))
		expect(result.current.increaseViewportBy).toEqual({ top: 240, bottom: 0 })
		list.style.visibility = ""
		act(() => vi.runAllTimers())
		expect(result.current.increaseViewportBy).toEqual({ top: 3_000, bottom: 5_000 })
		expect(result.current.minOverscanItemCount).toBe(24)
		act(() => vi.runAllTimers())
		expect(result.current.minOverscanItemCount).toBe(0)

		rerender({ taskTs: 2, streaming: false })
		expect(result.current.increaseViewportBy).toEqual({ top: 240, bottom: 0 })
	})

	it("pins measured layout changes only while following the bottom", () => {
		const { result, disableAutoScrollRef, scrollToBottomAuto } = setup()
		act(() => {
			result.current.rangeChanged({ startIndex: 7, endIndex: 9 })
			vi.runAllTimers()
		})
		expect(scrollToBottomAuto).toHaveBeenCalledTimes(1)

		act(() => {
			result.current.totalListHeightChanged()
			vi.advanceTimersToNextFrame()
		})
		expect(scrollToBottomAuto).toHaveBeenCalledTimes(2)

		act(() => {
			result.current.totalListHeightChanged()
			disableAutoScrollRef.current = true
			vi.advanceTimersToNextFrame()
		})
		expect(scrollToBottomAuto).toHaveBeenCalledTimes(2)
	})

	it("keeps the tail mounted for streaming once the first range reaches it", () => {
		const { result } = setup(true)
		expect(result.current.increaseViewportBy).toEqual({ top: 240, bottom: 0 })
		act(() => result.current.rangeChanged({ startIndex: 7, endIndex: 9 }))
		expect(result.current.increaseViewportBy).toEqual({ top: 3_000, bottom: Number.MAX_SAFE_INTEGER })
	})
})
