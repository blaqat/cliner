import { act, renderHook } from "@testing-library/react"
import type { MutableRefObject } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { scrollIntentFromKey, scrollIntentFromWheel, shouldResumeFollowAtBottom, useScrollBehavior } from "./useScrollBehavior"

const commandMessage = {
	ts: 1,
	type: "ask",
	ask: "command",
	text: "echo hi",
}

describe("useScrollBehavior", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("follows growing output on the next frame, then settles once it has been quiet for 500ms", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [], {}, vi.fn()))
		const scrollTo = vi.fn()
		act(() => {
			vi.runOnlyPendingTimers()
		})
		;(result.current.virtuosoRef as MutableRefObject<{ scrollTo: typeof scrollTo } | null>).current = { scrollTo }

		act(() => {
			result.current.handleLastRowContentChange()
		})
		expect(scrollTo).not.toHaveBeenCalled()

		act(() => {
			vi.advanceTimersToNextFrame()
		})
		expect(scrollTo).toHaveBeenCalledTimes(1)
		expect(scrollTo).toHaveBeenLastCalledWith({ top: Number.MAX_SAFE_INTEGER, behavior: "auto" })

		act(() => {
			vi.advanceTimersByTime(499 - 16)
		})
		expect(scrollTo).toHaveBeenCalledTimes(1)

		act(() => {
			vi.advanceTimersByTime(20)
		})
		expect(scrollTo).toHaveBeenLastCalledWith({ top: Number.MAX_SAFE_INTEGER, behavior: "smooth" })
	})

	it("keeps following while output streams in faster than the settle wait", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [], {}, vi.fn()))
		const scrollTo = vi.fn()
		act(() => {
			vi.runOnlyPendingTimers()
		})
		;(result.current.virtuosoRef as MutableRefObject<{ scrollTo: typeof scrollTo } | null>).current = { scrollTo }

		// A chunk every 100ms for 2s: the 500ms settle never gets a quiet window.
		act(() => {
			for (let i = 0; i < 20; i++) {
				result.current.handleLastRowContentChange()
				result.current.handleRowHeightChange(true)
				vi.advanceTimersByTime(100)
			}
		})
		const follows = scrollTo.mock.calls.filter(([options]) => options.behavior === "auto")
		expect(follows).toHaveLength(20)
		expect(scrollTo.mock.calls.some(([options]) => options.behavior === "smooth")).toBe(false)
	})

	it("does not re-pin command output changes after auto-scroll is disabled", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [], {}, vi.fn()))
		const scrollTo = vi.fn()
		;(result.current.virtuosoRef as MutableRefObject<{ scrollTo: typeof scrollTo } | null>).current = { scrollTo }

		act(() => {
			result.current.disableAutoScrollRef.current = true
			result.current.handleLastRowContentChange()
			vi.runAllTimers()
		})

		expect(scrollTo).not.toHaveBeenCalled()
	})

	it("follows the bottom again when a different thread opens", () => {
		const { result, rerender } = renderHook(
			({ ts }) => useScrollBehavior([{ ts, type: "say", say: "task" }], [], [], {}, vi.fn()),
			{ initialProps: { ts: 1 } },
		)
		result.current.disableAutoScrollRef.current = true
		rerender({ ts: 1 })
		expect(result.current.disableAutoScrollRef.current).toBe(true)
		rerender({ ts: 2 })
		expect(result.current.disableAutoScrollRef.current).toBe(false)
	})

	it("disables auto-scroll when a user expands a row", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [commandMessage as any], {}, vi.fn()))

		act(() => {
			result.current.toggleRowExpansion(commandMessage.ts)
		})

		expect(result.current.disableAutoScrollRef.current).toBe(true)
	})

	it("keeps auto-scroll enabled when command output expands programmatically", () => {
		const { result } = renderHook(() => useScrollBehavior([], [], [commandMessage as any], {}, vi.fn()))

		act(() => {
			result.current.toggleRowExpansion(commandMessage.ts, { preserveAutoScroll: true })
		})

		expect(result.current.disableAutoScrollRef.current).toBe(false)
	})

	describe("minimap jumps", () => {
		const rows = [commandMessage, { ...commandMessage, ts: 2 }] as any[]

		const setup = () => {
			const hook = renderHook(() => useScrollBehavior([], [], rows, {}, vi.fn()))
			const scrollTo = vi.fn()
			const scrollToIndex = vi.fn()
			;(hook.result.current.virtuosoRef as MutableRefObject<unknown>).current = { scrollTo, scrollToIndex }
			const container = document.createElement("div")
			const scroller = document.createElement("div")
			scroller.dataset.virtuosoScroller = "true"
			container.appendChild(scroller)
			;(hook.result.current.scrollContainerRef as MutableRefObject<HTMLDivElement>).current = container
			act(() => {
				vi.runOnlyPendingTimers()
			})
			scrollTo.mockClear()
			return { ...hook, scrollTo, scrollToIndex, scroller }
		}

		it("keeps follow off after jumping to the last row when the jump leaves the bottom", () => {
			const { result, scrollTo, scrollToIndex } = setup()
			act(() => {
				result.current.setIsAtBottom(true)
			})

			act(() => {
				result.current.scrollToIndex(rows.length - 1)
				// The jump aligns the tall streaming reply's start, which leaves the bottom.
				result.current.setIsAtBottom(false)
				vi.advanceTimersByTime(1_000)
			})
			expect(scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: rows.length - 1, align: "start" }))
			expect(result.current.disableAutoScrollRef.current).toBe(true)

			// Streaming growth must not pull the reader back to the bottom.
			act(() => {
				result.current.handleLastRowContentChange()
				vi.runAllTimers()
			})
			expect(scrollTo).not.toHaveBeenCalled()
		})

		it("re-enables follow when the jump lands at the bottom", () => {
			const { result } = setup()
			act(() => {
				result.current.setIsAtBottom(true)
				result.current.scrollToIndex(rows.length - 1)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(true)

			act(() => {
				vi.advanceTimersByTime(1_000)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})

		it("waits for the list to settle before checking the bottom", () => {
			const { result, scroller } = setup()
			act(() => {
				result.current.scrollToIndex(0)
				vi.advanceTimersByTime(150)
				scroller.dispatchEvent(new Event("scroll"))
				result.current.setIsAtBottom(true)
				vi.advanceTimersByTime(150)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(true)

			act(() => {
				vi.advanceTimersByTime(100)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})

		it("publishes the new scroll position in the same frame as the jump", () => {
			const { result, scroller, scrollToIndex } = setup()
			const onScroll = vi.fn()
			scroller.addEventListener("scroll", onScroll)
			scrollToIndex.mockImplementation(() => {
				scroller.scrollTop = 100
			})

			act(() => {
				result.current.scrollToIndex(1)
				vi.advanceTimersToNextFrame()
			})
			expect(scrollToIndex).toHaveBeenCalledWith({ index: 1, align: "start", behavior: "auto", offset: -32 })
			expect(onScroll).toHaveBeenCalledTimes(1)
		})
	})

	it("keeps the earlier turn's sticky header off the Load earlier row", () => {
		const earlier = { ts: 5, type: "say", say: "user_feedback", text: "Earlier question" } as any
		const hook = renderHook(({ earlierUser }) => useScrollBehavior([], [], [], {}, vi.fn(), earlierUser), {
			initialProps: { earlierUser: earlier },
		})
		const container = document.createElement("div")
		const scroller = document.createElement("div")
		scroller.dataset.virtuosoScroller = "true"
		container.appendChild(scroller)
		document.body.appendChild(container)
		try {
			;(hook.result.current.scrollContainerRef as MutableRefObject<HTMLDivElement>).current = container
			// A few pixels short of the top: the header shows the last earlier turn.
			scroller.scrollTop = 4
			hook.rerender({ earlierUser: { ...earlier } })
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 5 })

			const loadRow = document.createElement("div")
			loadRow.dataset.loadEarlier = ""
			loadRow.getBoundingClientRect = () => ({ top: -4, bottom: 40 }) as DOMRect
			scroller.appendChild(loadRow)
			hook.rerender({ earlierUser: { ...earlier } })
			expect(hook.result.current.scrolledPastUserMessage).toBeNull()

			// Scrolled past the Load row, the header comes back.
			loadRow.getBoundingClientRect = () => ({ top: -60, bottom: -10 }) as DOMRect
			hook.rerender({ earlierUser: { ...earlier } })
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 5 })
		} finally {
			container.remove()
		}
	})

	describe("pinned prompt", () => {
		type Row = { ts: number; type: "say"; say: string; text: string } | any
		const prompt = (ts: number, text = `prompt ${ts}`): Row => ({ ts, type: "say", say: "user_feedback", text })
		const reply = (ts: number): Row => ({ ts, type: "say", say: "text", text: `reply ${ts}` })

		/** A chat container whose Virtuoso list renders `items`: [list index, bottom edge] pairs. */
		function mountList(items: [number, number][], firstItemIndex = 0) {
			const container = document.createElement("div")
			container.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect
			const scroller = document.createElement("div")
			scroller.dataset.virtuosoScroller = "true"
			container.appendChild(scroller)
			document.body.appendChild(container)
			const render = (next: [number, number][]) => {
				scroller.replaceChildren()
				for (const [index, bottom] of next) {
					const item = document.createElement("div")
					item.dataset.index = String(index)
					item.dataset.itemIndex = String(index + firstItemIndex)
					item.getBoundingClientRect = () => ({ top: bottom - 100, bottom }) as DOMRect
					scroller.appendChild(item)
				}
			}
			render(items)
			scroller.scrollTop = 500
			return { container, scroller, render }
		}

		function renderPinned(rows: Row[], earlierUser?: Row) {
			return renderHook(({ rows, earlierUser }) => useScrollBehavior([], rows, rows, {}, vi.fn(), earlierUser), {
				initialProps: { rows, earlierUser },
			})
		}

		function attach(hook: ReturnType<typeof renderPinned>, container: HTMLElement, rows: Row[], earlierUser?: Row) {
			;(hook.result.current.scrollContainerRef as MutableRefObject<HTMLDivElement>).current = container
			// A new earlierUser object re-runs the check with the container attached.
			hook.rerender({
				rows,
				earlierUser: earlierUser ? { ...earlierUser } : { ts: -1, type: "say", say: "user_feedback", text: "x" },
			})
			hook.rerender({ rows, earlierUser })
		}

		afterEach(() => {
			document.body.replaceChildren()
		})

		it("pins the reply's own prompt when it is no longer rendered, not the prompt before the loaded rows", () => {
			const rows = [prompt(1), reply(2), prompt(3), ...Array.from({ length: 40 }, (_, i) => reply(10 + i)), prompt(99)]
			const earlier = prompt(0, "before the loaded rows")
			// Deep in the long reply: only reply rows 30-32 are mounted.
			const { container } = mountList([
				[30, -40],
				[31, 200],
				[32, 500],
			])
			const hook = renderPinned(rows, earlier)
			attach(hook, container, rows, earlier)
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 3 })
		})

		it("switches to a prompt as soon as the header covers it", () => {
			const rows = [prompt(1), reply(2), prompt(3), reply(4)]
			const { container, scroller, render } = mountList([
				[2, 60],
				[3, 400],
			])
			const hook = renderPinned(rows)
			attach(hook, container, rows)
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 1 })

			// Prompt 3 ends 20px down, under the 32px header: the header shows it rather than hide it.
			render([
				[2, 20],
				[3, 360],
			])
			act(() => {
				scroller.dispatchEvent(new Event("scroll"))
				vi.advanceTimersToNextFrame()
			})
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 3 })
		})

		it("reads list indexes, not Virtuoso's item indexes, after earlier messages load", () => {
			const load = { ts: Number.MIN_SAFE_INTEGER, type: "say", say: "text", text: "" }
			const rows = [load, reply(5), prompt(6), reply(7), reply(8)]
			const { container } = mountList(
				[
					[3, -10],
					[4, 300],
				],
				1_000_000_000 - 5,
			)
			const hook = renderPinned(rows, prompt(1))
			attach(hook, container, rows, prompt(1))
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 6 })
		})

		it("follows rows that change under a still viewport, such as an edited prompt", () => {
			const rows = [prompt(1), reply(2), reply(3)]
			const { container } = mountList([
				[1, -10],
				[2, 300],
			])
			const hook = renderPinned(rows)
			attach(hook, container, rows)
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 1, text: "prompt 1" })

			const edited = [prompt(10, "edited"), reply(11), reply(12)]
			hook.rerender({ rows: edited, earlierUser: undefined })
			act(() => {
				vi.advanceTimersToNextFrame()
			})
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 10, text: "edited" })
		})

		it("keeps listening after the list's scroller is replaced", () => {
			const rows = [prompt(1), reply(2), prompt(3), reply(4)]
			const { container, scroller } = mountList([
				[0, 300],
				[1, 500],
			])
			const hook = renderPinned(rows)
			attach(hook, container, rows)
			expect(hook.result.current.scrolledPastUserMessage).toBeNull()

			// The list remounts with a new scroller, scrolled into prompt 3's reply.
			const next = document.createElement("div")
			next.dataset.virtuosoScroller = "true"
			const item = document.createElement("div")
			item.dataset.index = "3"
			item.dataset.itemIndex = "3"
			item.getBoundingClientRect = () => ({ top: -50, bottom: 400 }) as DOMRect
			next.appendChild(item)
			next.scrollTop = 300
			scroller.replaceWith(next)
			act(() => {
				next.dispatchEvent(new Event("scroll"))
				vi.advanceTimersToNextFrame()
			})
			expect(hook.result.current.scrolledPastUserMessage).toMatchObject({ ts: 3 })
		})
	})

	describe("user scroll intent", () => {
		const setup = () => {
			const hook = renderHook(() => useScrollBehavior([], [], [commandMessage as any], {}, vi.fn()))
			const scrollTo = vi.fn()
			const scrollToIndex = vi.fn()
			;(hook.result.current.virtuosoRef as MutableRefObject<unknown>).current = { scrollTo, scrollToIndex }
			const container = document.createElement("div")
			const scroller = document.createElement("div")
			scroller.dataset.virtuosoScroller = "true"
			const row = document.createElement("div")
			scroller.appendChild(row)
			container.appendChild(scroller)
			document.body.appendChild(container)
			;(hook.result.current.scrollContainerRef as MutableRefObject<HTMLDivElement>).current = container
			act(() => {
				vi.runOnlyPendingTimers()
				hook.result.current.handleAtBottomStateChange(true)
			})
			scrollTo.mockClear()
			const wheel = (deltaY: number) =>
				act(() => {
					row.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }))
				})
			const key = (k: string, target: HTMLElement = row) =>
				act(() => {
					target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }))
				})
			return { ...hook, scrollTo, scrollToIndex, row, container, wheel, key }
		}

		afterEach(() => {
			document.body.innerHTML = ""
		})

		it("stops following when the user scrolls up", () => {
			const { result, wheel } = setup()
			expect(result.current.disableAutoScrollRef.current).toBe(false)
			wheel(-40)
			expect(result.current.disableAutoScrollRef.current).toBe(true)
		})

		it("does not resume following when the bottom is reached right after the user scrolled up", () => {
			const { result, scrollTo, wheel } = setup()
			wheel(-40)
			act(() => {
				// A smooth scroll-to-bottom finishing, or rows shrinking, lands on the bottom anyway.
				result.current.handleAtBottomStateChange(false)
				result.current.handleAtBottomStateChange(true)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(true)

			// Rich rows finishing layout (highlighting, diagrams) must not pull the reader down.
			act(() => {
				result.current.handleRowHeightChange(true)
				result.current.handleLastRowContentChange()
				vi.runAllTimers()
			})
			expect(scrollTo).not.toHaveBeenCalled()
		})

		it("resumes following when the user scrolls down to the bottom", () => {
			const { result, scrollTo, wheel } = setup()
			wheel(-40)
			act(() => {
				result.current.handleAtBottomStateChange(false)
			})
			wheel(40)
			expect(result.current.disableAutoScrollRef.current).toBe(true)
			act(() => {
				result.current.handleAtBottomStateChange(true)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(false)

			act(() => {
				result.current.handleLastRowContentChange()
				vi.runAllTimers()
			})
			expect(scrollTo).toHaveBeenCalledWith({ top: Number.MAX_SAFE_INTEGER, behavior: "smooth" })
		})

		it("resumes following when the user scrolls down while already at the bottom", () => {
			const { result, wheel } = setup()
			wheel(-5)
			// A small nudge up leaves the viewport within the bottom threshold: no state change.
			expect(result.current.disableAutoScrollRef.current).toBe(true)
			wheel(5)
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})

		it("keeps the default resume when the bottom is reached without a scroll-up gesture", () => {
			const { result } = setup()
			act(() => {
				result.current.disableAutoScrollRef.current = true
				result.current.handleAtBottomStateChange(false)
				result.current.handleAtBottomStateChange(true)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})

		it("treats keyboard scrolling in the chat like the wheel", () => {
			const { result, key } = setup()
			key("PageUp")
			expect(result.current.disableAutoScrollRef.current).toBe(true)
			key("End")
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})

		it("ignores keys typed into an input", () => {
			const { result, key } = setup()
			const textarea = document.createElement("textarea")
			document.body.appendChild(textarea)
			key("ArrowUp", textarea)
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})

		it("ignores wheel events outside the chat", () => {
			const { result } = setup()
			const outside = document.createElement("div")
			document.body.appendChild(outside)
			act(() => {
				outside.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }))
			})
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})

		it("opens a row's content in place: using a control in a row stops following", () => {
			const { result, scrollTo, row } = setup()
			const chip = document.createElement("button")
			chip.setAttribute("aria-expanded", "false")
			const label = document.createElement("span")
			chip.appendChild(label)
			row.appendChild(chip)
			// The row's own handler opens the proposal after the capture listener has run.
			chip.addEventListener("click", () => {
				result.current.handleRowHeightChange(true)
				result.current.handleLastRowContentChange()
			})
			act(() => {
				label.click()
			})
			expect(result.current.disableAutoScrollRef.current).toBe(true)
			act(() => {
				vi.runAllTimers()
			})
			// Following would have pulled the list down by the opened height, taking the proposal off screen.
			expect(scrollTo).not.toHaveBeenCalled()
		})

		it("keeps following for clicks that aren't on a row's control", () => {
			const { result, row, container } = setup()
			const text = document.createElement("p")
			row.appendChild(text)
			const loadEarlier = document.createElement("div")
			loadEarlier.dataset.loadEarlier = ""
			const loadButton = document.createElement("button")
			loadEarlier.appendChild(loadButton)
			row.appendChild(loadEarlier)
			// The minimap sits beside the list, outside the scroller.
			const minimapButton = document.createElement("button")
			container.appendChild(minimapButton)
			const composerButton = document.createElement("button")
			document.body.appendChild(composerButton)
			for (const target of [text, loadButton, minimapButton, composerButton]) {
				act(() => {
					target.click()
				})
				expect(result.current.disableAutoScrollRef.current).toBe(false)
			}
		})

		it("lets a minimap jump that lands at the bottom resume following after a scroll-up", () => {
			const { result, wheel } = setup()
			wheel(-40)
			act(() => {
				result.current.scrollToIndex(0)
				vi.advanceTimersByTime(1_000)
			})
			expect(result.current.disableAutoScrollRef.current).toBe(false)
		})
	})

	describe("intent helpers", () => {
		it("maps wheel deltas and keys to a direction", () => {
			expect(scrollIntentFromWheel(-1)).toBe("up")
			expect(scrollIntentFromWheel(1)).toBe("down")
			expect(scrollIntentFromWheel(0)).toBeNull()
			expect(scrollIntentFromKey("PageUp")).toBe("up")
			expect(scrollIntentFromKey("Home")).toBe("up")
			expect(scrollIntentFromKey(" ", true)).toBe("up")
			expect(scrollIntentFromKey(" ")).toBe("down")
			expect(scrollIntentFromKey("ArrowDown")).toBe("down")
			expect(scrollIntentFromKey("a")).toBeNull()
		})

		it("only resumes at the bottom when the last gesture was not a scroll up", () => {
			expect(shouldResumeFollowAtBottom(null)).toBe(true)
			expect(shouldResumeFollowAtBottom("down")).toBe(true)
			expect(shouldResumeFollowAtBottom("up")).toBe(false)
		})
	})
})
