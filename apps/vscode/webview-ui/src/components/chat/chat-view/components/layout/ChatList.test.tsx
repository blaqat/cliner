import { act, cleanup, render, screen } from "@testing-library/react"
import { createRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ChatList, ESTIMATED_CHAT_ROW_HEIGHT, LATE_TIMER_MS, PLACEMENT_FALLBACK_MS } from "./ChatList"

afterEach(() => {
	vi.useRealTimers()
	cleanup()
	document.body.replaceChildren()
	vi.restoreAllMocks()
})

function setup(rowCount = 20, initialHeight = 500) {
	const scroller = document.createElement("div")
	scroller.dataset.virtuosoScroller = "true"
	let height = initialHeight
	Object.defineProperties(scroller, {
		clientHeight: { get: () => height },
		scrollHeight: { value: 5_000 },
	})
	document.body.append(scroller)
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		return new DOMRect(0, Number(this.dataset.top ?? 0), 327, 500)
	})
	const context = { rowCount, disableAutoScrollRef: { current: false }, preparing: true }
	const measureRef = createRef<HTMLDivElement>()
	const list = (indexes: number[], firstTop = 0) => (
		<ChatList context={context} data-testid="virtuoso-item-list" ref={measureRef} style={{ paddingTop: 1 }}>
			{indexes.map((index, offset) => (
				<div
					data-index={index}
					data-known-size={220}
					data-testid={`row-${index}`}
					data-top={firstTop + offset * 220}
					key={index}
				/>
			))}
		</ChatList>
	)
	const view = render(list([]), { container: scroller })
	const setHeight = (next: number) => {
		height = next
	}
	return { ...view, list, scroller, measureRef, context, setHeight }
}

describe("ChatList", () => {
	it("seeds the scroll position and reveals a full tail range before paint", () => {
		const { rerender, list, scroller, measureRef, context } = setup()
		const element = screen.getByTestId("virtuoso-item-list")
		expect(measureRef.current).toBe(element)
		expect(element).toHaveStyle({ visibility: "hidden", minHeight: `${20 * ESTIMATED_CHAT_ROW_HEIGHT}px` })
		expect(scroller.scrollTop).toBe(scroller.scrollHeight)

		rerender(list([15, 16], -10))
		expect(element).toHaveStyle({ visibility: "hidden" })
		rerender(list([18, 19], 220))
		expect(element).toHaveStyle({ visibility: "hidden" })
		const tail = screen.getByTestId("row-19")

		rerender(list([17, 18, 19], -10))
		expect(element.style.visibility).toBe("")
		expect(element.style.marginTop).toBe("161px")
		expect(screen.getByTestId("row-19")).toBe(tail)

		rerender(list([]))
		expect(screen.getByTestId("row-19")).toBe(tail)
		expect(element.style.visibility).toBe("")

		scroller.scrollTop = 1_000
		rerender(list([16, 17, 18, 19], -100))
		expect(scroller.scrollTop).toBe(scroller.scrollHeight)

		context.preparing = false
		rerender(list([17, 18, 19], -10))
		expect(element.style.marginTop).toBe("0px")
		scroller.scrollTop = 1_000
		rerender(list([17, 18, 19], -10))
		expect(scroller.scrollTop).toBe(1_000)
		expect(element.style.visibility).toBe("")
	})

	it("lets a user scroll take over while the initial range is forming", () => {
		const { rerender, list, scroller, context } = setup()
		context.disableAutoScrollRef.current = true
		scroller.scrollTop = 1_000
		rerender(list([6, 7, 8], -10))
		expect(scroller.scrollTop).toBe(1_000)
		expect(screen.getByTestId("virtuoso-item-list").style.visibility).toBe("")
	})

	it("never leaves a thread hidden when its tail can't be placed", () => {
		vi.useFakeTimers()
		const { rerender, list } = setup()
		// The tail never arrives in range, as with a panel that has no height yet.
		rerender(list([3, 4, 5], 220))
		const element = screen.getByTestId("virtuoso-item-list")
		expect(element.style.visibility).toBe("hidden")
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS))
		expect(element.style.visibility).toBe("")
	})

	it("waits for a hidden panel, then places the thread at the bottom when it shows", () => {
		vi.useFakeTimers()
		const { rerender, list, scroller, setHeight } = setup(20, 0)
		rerender(list([3, 4, 5], 220))
		const element = screen.getByTestId("virtuoso-item-list")
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS * 5))
		// Revealing it unplaced now would leave the thread at the top once the panel is back.
		expect(element.style.visibility).toBe("hidden")
		setHeight(500)
		rerender(list([17, 18, 19], -10))
		expect(element.style.visibility).toBe("")
		expect(scroller.scrollTop).toBe(scroller.scrollHeight)
	})

	it("after a hidden panel shows, waits the full time before revealing rows it couldn't place", () => {
		vi.useFakeTimers()
		const { rerender, list, setHeight } = setup(20, 0)
		rerender(list([3, 4, 5], 220))
		const element = screen.getByTestId("virtuoso-item-list")
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS))
		setHeight(500)
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS / 2))
		expect(element.style.visibility).toBe("hidden")
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS))
		expect(element.style.visibility).toBe("")
	})

	it("keeps placing a thread the fallback showed early, until the reader scrolls", () => {
		vi.useFakeTimers()
		const { rerender, list, scroller, context } = setup()
		rerender(list([3, 4, 5], 220))
		const element = screen.getByTestId("virtuoso-item-list")
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS))
		expect(element.style.visibility).toBe("")
		// Once shown, the viewport finishes measuring rows, which ends its preparing phase.
		context.preparing = false
		scroller.scrollTop = 0
		rerender(list([17, 18, 19], -10))
		expect(scroller.scrollTop).toBe(scroller.scrollHeight)
		context.disableAutoScrollRef.current = true
		scroller.scrollTop = 1_000
		rerender(list([16, 17, 18, 19], -100))
		rerender(list([16, 17, 18, 19], -100))
		expect(scroller.scrollTop).toBe(1_000)
	})

	it("treats a fallback timer that fires late as a panel that was hidden", () => {
		vi.useFakeTimers()
		const { rerender, list } = setup()
		rerender(list([3, 4, 5], 220))
		const element = screen.getByTestId("virtuoso-item-list")
		const start = performance.now()
		// Throttled while hidden: the timer fires well after it was due, just as the panel comes back.
		const now = vi.spyOn(performance, "now").mockReturnValue(start + PLACEMENT_FALLBACK_MS + LATE_TIMER_MS + 400)
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS))
		expect(element.style.visibility).toBe("hidden")
		now.mockReturnValue(start + 2 * PLACEMENT_FALLBACK_MS + LATE_TIMER_MS + 400)
		act(() => vi.advanceTimersByTime(PLACEMENT_FALLBACK_MS))
		expect(element.style.visibility).toBe("")
	})

	it("leaves the one-row chat in the normal flow", () => {
		const { rerender, list, scroller } = setup(1)
		rerender(list([0]))
		expect(screen.getByTestId("virtuoso-item-list").style.visibility).toBe("")
		expect(scroller.scrollTop).toBe(0)
	})
})
