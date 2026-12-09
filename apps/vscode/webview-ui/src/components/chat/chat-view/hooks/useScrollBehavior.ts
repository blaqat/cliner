import { ClineMessage } from "@shared/ExtensionMessage"
import debounce from "debounce"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useEvent } from "react-use"
import { VirtuosoHandle } from "react-virtuoso"
import { ScrollBehavior } from "../types/chatTypes"
import { isUserBubbleMessage } from "../utils/messageUtils"
import { firstRowNotPassed, pinnedPrompt, type RenderedRow } from "../utils/pinnedPrompt"

// Height of the sticky user message header (padding + content)
const STICKY_HEADER_HEIGHT = 32

// A minimap jump counts as finished once the list has not scrolled for this long.
const JUMP_SETTLE_MS = 200

// Controls in a chat row that act on the row itself.
const ROW_CONTROL_SELECTOR =
	"button, a, summary, input, select, textarea, [role='button'], [role='tab'], [role='radio'], [role='checkbox'], [role='switch'], [aria-expanded]"

// The Virtuoso scroller inside the chat container, or the closest scrollable fallback.
function findScrollableElement(scrollContainer: HTMLElement): HTMLElement {
	const virtuosoScroller = scrollContainer.querySelector('[data-virtuoso-scroller="true"]') as HTMLElement
	if (virtuosoScroller) {
		return virtuosoScroller
	}
	const scrollable = scrollContainer.querySelector(".scrollable") as HTMLElement
	return scrollable || scrollContainer
}

/** Which way the user is moving the chat: "up" reads history, "down" heads back to the live end. */
export type ScrollIntent = "up" | "down"

export function scrollIntentFromWheel(deltaY: number): ScrollIntent | null {
	if (deltaY < 0) {
		return "up"
	}
	return deltaY > 0 ? "down" : null
}

const KEY_INTENTS: Record<string, ScrollIntent> = {
	ArrowUp: "up",
	PageUp: "up",
	Home: "up",
	ArrowDown: "down",
	PageDown: "down",
	End: "down",
}

export function scrollIntentFromKey(key: string, shiftKey = false): ScrollIntent | null {
	if (key === " ") {
		return shiftKey ? "up" : "down"
	}
	return KEY_INTENTS[key] ?? null
}

/**
 * Whether reaching the bottom resumes auto-follow. Not after the user's last gesture scrolled up:
 * the bottom can still be reached without them going there (a smooth scroll-to-bottom finishing,
 * or rows shrinking under the viewport), and resuming then pulls them back as output streams.
 */
export function shouldResumeFollowAtBottom(lastIntent: ScrollIntent | null): boolean {
	return lastIntent !== "up"
}

function isEditableTarget(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		(target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
	)
}

/**
 * Custom hook for managing scroll behavior
 * Handles auto-scrolling, manual scrolling, and scroll-to-message functionality
 */
export function useScrollBehavior(
	messages: ClineMessage[],
	visibleMessages: ClineMessage[],
	groupedMessages: (ClineMessage | ClineMessage[])[],
	expandedRows: Record<number, boolean>,
	setExpandedRows: React.Dispatch<React.SetStateAction<Record<number, boolean>>>,
	earlierUser?: ClineMessage,
): ScrollBehavior & {
	isAtBottom: boolean
	setIsAtBottom: React.Dispatch<React.SetStateAction<boolean>>
	pendingScrollToMessage: number | null
	setPendingScrollToMessage: React.Dispatch<React.SetStateAction<number | null>>
	scrolledPastUserMessage: ClineMessage | null
	handleAtBottomStateChange: (atBottom: boolean) => void
} {
	// Refs
	const virtuosoRef = useRef<VirtuosoHandle>(null)
	const scrollContainerRef = useRef<HTMLDivElement>(null)
	const disableAutoScrollRef = useRef(false)
	const layoutSettleScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	const followFrameRef = useRef<number | null>(null)
	const jumpSettleCleanupRef = useRef<(() => void) | null>(null)
	// The direction of the user's latest scroll gesture (wheel, keys, touch) in the chat.
	const lastScrollIntentRef = useRef<ScrollIntent | null>(null)

	// State
	const [isAtBottom, setIsAtBottomState] = useState(false)
	// Mirrors Virtuoso's at-bottom state for callbacks that run outside render.
	const isAtBottomRef = useRef(isAtBottom)
	isAtBottomRef.current = isAtBottom
	const setIsAtBottom = useCallback<React.Dispatch<React.SetStateAction<boolean>>>((value) => {
		if (typeof value === "boolean") {
			isAtBottomRef.current = value
		}
		setIsAtBottomState(value)
	}, [])
	const [pendingScrollToMessage, setPendingScrollToMessage] = useState<number | null>(null)
	const [scrolledPastUserMessage, setScrolledPastUserMessage] = useState<ClineMessage | null>(null)

	// Read by the scroll handler, which shouldn't be re-attached every time a row streams in.
	const rowsRef = useRef(groupedMessages)
	rowsRef.current = groupedMessages

	// The prompt pinned above the list: the latest prompt the reader has scrolled past. Which rows
	// are past comes from the rendered rows' list indexes, so a prompt that's no longer mounted
	// (a long reply, or a prompt far above) still counts.
	const checkScrolledPastUserMessage = useCallback(() => {
		const scrollContainer = scrollContainerRef.current
		if (!scrollContainer) {
			setScrolledPastUserMessage(null)
			return
		}
		const containerRect = scrollContainer.getBoundingClientRect()
		// The header lies over the list's top. Keep it off the Load earlier row so that row stays clickable.
		const loadRow = scrollContainer.querySelector<HTMLElement>("[data-load-earlier]")
		if (loadRow && loadRow.getBoundingClientRect().bottom > containerRect.top) {
			setScrolledPastUserMessage(null)
			return
		}
		const scroller = findScrollableElement(scrollContainer)
		const rendered: RenderedRow[] = []
		for (const item of scroller.querySelectorAll<HTMLElement>("[data-item-index][data-index]")) {
			const index = Number(item.dataset.index)
			if (Number.isInteger(index)) rendered.push({ index, bottom: item.getBoundingClientRect().bottom })
		}
		// A prompt still under the header counts as passed: the header covers it.
		const firstNotPassed = firstRowNotPassed(rendered, containerRect.top + STICKY_HEADER_HEIGHT)
		const atTop = scroller.scrollTop <= 1
		if (firstNotPassed === undefined) {
			setScrolledPastUserMessage(atTop ? null : (earlierUser ?? null))
			return
		}
		const next = pinnedPrompt(rowsRef.current, firstNotPassed, atTop ? undefined : earlierUser)
		setScrolledPastUserMessage((current) => (current?.ts === next?.ts && current?.text === next?.text ? current : next))
	}, [earlierUser])

	// Rows can change under a still viewport (a page loaded above, a reply streaming, an edit):
	// check again once the list has rendered them.
	useEffect(() => {
		const frame = requestAnimationFrame(() => checkScrolledPastUserMessage())
		return () => cancelAnimationFrame(frame)
	}, [groupedMessages, checkScrolledPastUserMessage])

	// Listen on the container in the capture phase: scroll events don't bubble, and Virtuoso's
	// scroller is replaced when the list remounts (another thread, rows that can't be lined up).
	const hasRows = groupedMessages.length > 0
	const listTaskTs = messages[0]?.ts
	useEffect(() => {
		const scrollContainer = scrollContainerRef.current
		if (!scrollContainer) {
			return
		}

		// Measure at most once per frame: reading layout on every scroll event forces a reflow per
		// event, which makes scrolling past large rows stutter.
		let frame = 0
		const handleScroll = (event: Event) => {
			if (event.target !== findScrollableElement(scrollContainer)) {
				return
			}
			if (!frame) {
				frame = requestAnimationFrame(() => {
					frame = 0
					checkScrolledPastUserMessage()
				})
			}
		}

		scrollContainer.addEventListener("scroll", handleScroll, { passive: true, capture: true })

		// Also check on mount and when dependencies change
		checkScrolledPastUserMessage()

		return () => {
			scrollContainer.removeEventListener("scroll", handleScroll, { capture: true })
			if (frame) {
				cancelAnimationFrame(frame)
			}
		}
	}, [checkScrolledPastUserMessage, hasRows, listTaskTs])

	const scrollToBottomSmooth = useMemo(
		() =>
			debounce(
				() => {
					virtuosoRef.current?.scrollTo({
						top: Number.MAX_SAFE_INTEGER,
						behavior: "smooth",
					})
				},
				10,
				{ immediate: true },
			),
		[],
	)

	// Smooth scroll to bottom with debounce
	const scrollToBottomAuto = useCallback(() => {
		virtuosoRef.current?.scrollTo({
			top: Number.MAX_SAFE_INTEGER,
			behavior: "auto", // instant causes crash
		})
	}, [])

	const jumpToIndex = useCallback((index: number, offset: number) => {
		const list = virtuosoRef.current
		requestAnimationFrame(() => {
			if (!list || list !== virtuosoRef.current) return
			const container = scrollContainerRef.current
			const scroller = container && findScrollableElement(container)
			const previousTop = scroller?.scrollTop
			list.scrollToIndex({ index, align: "start", behavior: "auto", offset })
			// Mount the destination before paint when an instant jump crosses unmounted rows.
			if (scroller && scroller.scrollTop !== previousTop) scroller.dispatchEvent(new Event("scroll"))
		})
	}, [])

	const scrollToMessage = useCallback(
		(messageIndex: number) => {
			setPendingScrollToMessage(messageIndex)

			let targetMessage = messages[messageIndex]
			if (!targetMessage) {
				setPendingScrollToMessage(null)
				return
			}

			let visibleIndex = visibleMessages.findIndex((msg) => msg.ts === targetMessage.ts)
			if (visibleIndex === -1) {
				// A followup option is represented by the question row. Other hidden
				// messages, such as bookkeeping, land on the next visible row.
				const previous = messages[messageIndex - 1]
				if (targetMessage.say === "user_feedback" && previous?.type === "ask") {
					visibleIndex = visibleMessages.findIndex((msg) => msg.ts === previous.ts)
				}
				if (visibleIndex === -1) {
					const next = new Set(messages.slice(messageIndex + 1).map((msg) => msg.ts))
					visibleIndex = visibleMessages.findIndex((msg) => next.has(msg.ts))
				}
				if (visibleIndex === -1) {
					setPendingScrollToMessage(null)
					return
				}
				targetMessage = visibleMessages[visibleIndex]
			}

			let groupIndex = -1

			for (let i = 0; i < groupedMessages.length; i++) {
				const group = groupedMessages[i]
				if (Array.isArray(group)) {
					const messageInGroup = group.some((msg) => msg.ts === targetMessage.ts)
					if (messageInGroup) {
						groupIndex = i
						break
					}
				} else {
					if (group.ts === targetMessage.ts) {
						groupIndex = i
						break
					}
				}
			}

			if (groupIndex !== -1) {
				setPendingScrollToMessage(null)
				disableAutoScrollRef.current = true

				// Check if this is the first user feedback message (no sticky header would show when scrolling to it)
				const isFirstUserMessage =
					groupIndex === 0 || (!earlierUser && !visibleMessages.slice(0, visibleIndex).some(isUserBubbleMessage))

				const stickyHeaderOffset = isFirstUserMessage ? 0 : STICKY_HEADER_HEIGHT

				jumpToIndex(groupIndex, -stickyHeaderOffset)
			}
		},
		[messages, visibleMessages, groupedMessages, jumpToIndex, earlierUser],
	)

	// Jump to a row of the rendered list (minimap). Leaves room for the sticky user header
	// except at the very top, and stops auto-scroll so the jump isn't undone by streaming.
	// Follow resumes only once the viewport is at the bottom: atBottomStateChange covers
	// reaching it later, and the settle check covers a jump that lands there (or never leaves
	// it), where Virtuoso reports no state change.
	const scrollToIndex = useCallback(
		(groupIndex: number) => {
			disableAutoScrollRef.current = true
			lastScrollIntentRef.current = null
			jumpSettleCleanupRef.current?.()
			jumpToIndex(groupIndex, groupIndex === 0 ? 0 : -STICKY_HEADER_HEIGHT)

			const scrollContainer = scrollContainerRef.current
			const scroller = scrollContainer ? findScrollableElement(scrollContainer) : undefined
			let timer: ReturnType<typeof setTimeout> | undefined
			const cleanup = () => {
				clearTimeout(timer)
				scroller?.removeEventListener("scroll", restartTimer)
				jumpSettleCleanupRef.current = null
			}
			function restartTimer() {
				clearTimeout(timer)
				timer = setTimeout(() => {
					cleanup()
					if (isAtBottomRef.current) {
						disableAutoScrollRef.current = false
					}
				}, JUMP_SETTLE_MS)
			}
			scroller?.addEventListener("scroll", restartTimer, { passive: true })
			restartTimer()
			jumpSettleCleanupRef.current = cleanup
		},
		[jumpToIndex],
	)

	// scroll when user toggles certain rows
	const toggleRowExpansion = useCallback(
		(ts: number, options?: { preserveAutoScroll?: boolean }) => {
			const isCollapsing = expandedRows[ts] ?? false
			const lastGroup = groupedMessages.at(-1)
			const isLast = Array.isArray(lastGroup) ? lastGroup[0].ts === ts : lastGroup?.ts === ts
			const secondToLastGroup = groupedMessages.at(-2)
			const isSecondToLast = Array.isArray(secondToLastGroup)
				? secondToLastGroup[0].ts === ts
				: secondToLastGroup?.ts === ts

			const isLastCollapsedApiReq =
				isLast &&
				!Array.isArray(lastGroup) && // Make sure it's not a browser session group
				lastGroup?.say === "api_req_started" &&
				!expandedRows[lastGroup.ts]

			setExpandedRows((prev) => ({
				...prev,
				[ts]: !prev[ts],
			}))

			// Disable auto-scroll when the user expands a row. Programmatic expansions
			// for active command output should keep bottom pinning engaged.
			if (!isCollapsing && !options?.preserveAutoScroll) {
				disableAutoScrollRef.current = true
			}
			// Only scroll on collapse, never on expand - expanding should stay in place
			if (isCollapsing && isAtBottom) {
				const timer = setTimeout(() => {
					scrollToBottomAuto()
				}, 0)
				return () => clearTimeout(timer)
			}
			if (isCollapsing && (isLast || isSecondToLast)) {
				if (isSecondToLast && !isLastCollapsedApiReq) {
					return
				}
				const timer = setTimeout(() => {
					scrollToBottomAuto()
				}, 0)
				return () => clearTimeout(timer)
			}
			// When expanding, don't scroll - let the element expand in place
		},
		[groupedMessages, expandedRows, scrollToBottomAuto, isAtBottom],
	)

	const clearLayoutSettleScrollTimers = useCallback(() => {
		if (layoutSettleScrollTimerRef.current !== null) {
			clearTimeout(layoutSettleScrollTimerRef.current)
			layoutSettleScrollTimerRef.current = null
		}
		if (followFrameRef.current !== null) {
			cancelAnimationFrame(followFrameRef.current)
			followFrameRef.current = null
		}
	}, [])

	const taskTs = messages[0]?.ts
	useLayoutEffect(() => {
		// Scroll intent and pending layout work belong to the previous thread.
		disableAutoScrollRef.current = false
		lastScrollIntentRef.current = null
		clearLayoutSettleScrollTimers()
		jumpSettleCleanupRef.current?.()
	}, [taskTs, clearLayoutSettleScrollTimers])

	const keepPinnedToBottomAfterLayout = useCallback(() => {
		if (disableAutoScrollRef.current) {
			return
		}

		// Follow growth right away, at most once a frame and without smooth scrolling, so a streaming
		// reply stays in view. The settle below alone never fired while text kept arriving: every
		// change restarted its wait, so the chat only caught up once the reply finished.
		if (followFrameRef.current === null) {
			followFrameRef.current = requestAnimationFrame(() => {
				followFrameRef.current = null
				if (!disableAutoScrollRef.current) {
					scrollToBottomAuto()
				}
			})
		}
		if (layoutSettleScrollTimerRef.current !== null) {
			clearTimeout(layoutSettleScrollTimerRef.current)
		}
		layoutSettleScrollTimerRef.current = setTimeout(() => {
			if (!disableAutoScrollRef.current) {
				scrollToBottomSmooth()
			}
			layoutSettleScrollTimerRef.current = null
		}, 500)
	}, [scrollToBottomSmooth, scrollToBottomAuto])

	const handleRowHeightChange = useCallback(
		(_isTaller: boolean) => {
			keepPinnedToBottomAfterLayout()
		},
		[keepPinnedToBottomAfterLayout],
	)

	const handleLastRowContentChange = useCallback(() => {
		keepPinnedToBottomAfterLayout()
	}, [keepPinnedToBottomAfterLayout])

	useEffect(() => clearLayoutSettleScrollTimers, [clearLayoutSettleScrollTimers])
	useEffect(() => () => jumpSettleCleanupRef.current?.(), [])

	useEffect(() => {
		if (!disableAutoScrollRef.current) {
			scrollToBottomSmooth()
			setTimeout(() => {
				if (!disableAutoScrollRef.current) {
					scrollToBottomAuto()
				}
			}, 40)
			setTimeout(() => {
				if (!disableAutoScrollRef.current) {
					scrollToBottomAuto()
				}
			}, 70)
			// return () => clearTimeout(timer) // dont cleanup since if visibleMessages.length changes it cancels.
		}
	}, [groupedMessages.length, scrollToBottomSmooth, scrollToBottomAuto])

	useEffect(() => {
		if (pendingScrollToMessage !== null) {
			scrollToMessage(pendingScrollToMessage)
		}
	}, [pendingScrollToMessage, groupedMessages, scrollToMessage])

	// Virtuoso reports the viewport reaching or leaving the bottom.
	const handleAtBottomStateChange = useCallback(
		(atBottom: boolean) => {
			setIsAtBottom(atBottom)
			if (atBottom && shouldResumeFollowAtBottom(lastScrollIntentRef.current)) {
				disableAutoScrollRef.current = false
			}
		},
		[setIsAtBottom],
	)

	// Scrolling up stops auto-follow (and cancels a pending minimap-jump resume). Scrolling down
	// while already at the bottom resumes it, since Virtuoso reports no at-bottom change there.
	const handleUserScrollIntent = useCallback((intent: ScrollIntent | null) => {
		if (!intent) {
			return
		}
		lastScrollIntentRef.current = intent
		if (intent === "up") {
			disableAutoScrollRef.current = true
			jumpSettleCleanupRef.current?.()
		} else if (isAtBottomRef.current) {
			disableAutoScrollRef.current = false
		}
	}, [])

	const isInChat = useCallback((target: EventTarget | null) => {
		return target instanceof Node && !!scrollContainerRef.current?.contains(target)
	}, [])

	const handleWheel = useCallback(
		(event: Event) => {
			const wheelEvent = event as WheelEvent
			if (isInChat(wheelEvent.target)) {
				handleUserScrollIntent(scrollIntentFromWheel(wheelEvent.deltaY))
			}
		},
		[isInChat, handleUserScrollIntent],
	)
	useEvent("wheel", handleWheel, window, { passive: true }) // passive improves scrolling performance

	// Using a control in a row (opening a proposal, a note change or a tool's output) is the reader
	// taking over, like scrolling up. While the chat followed the bottom, the row's growth pulled the
	// list down by as much, so what just opened left the screen (and, far enough, unmounted and closed).
	// Sending, approving and a new turn turn following back on.
	const handleRowControlClick = useCallback(
		(event: Event) => {
			const target = event.target
			if (!(target instanceof Element) || !isInChat(target)) {
				return
			}
			const control = target.closest(ROW_CONTROL_SELECTOR)
			if (!control?.closest("[data-virtuoso-scroller]") || control.closest("[data-load-earlier]")) {
				return
			}
			disableAutoScrollRef.current = true
			jumpSettleCleanupRef.current?.()
		},
		[isInChat],
	)
	// Capture: runs before the row's own handler opens anything.
	useEvent("click", handleRowControlClick, window, { capture: true })

	// Keyboard scrolling goes to the chat when focus is in it or on the page itself (after
	// clicking message text), never while typing in an input.
	const handleKeyDown = useCallback(
		(event: Event) => {
			const keyEvent = event as KeyboardEvent
			const target = keyEvent.target
			if (
				keyEvent.defaultPrevented ||
				keyEvent.altKey ||
				keyEvent.ctrlKey ||
				keyEvent.metaKey ||
				isEditableTarget(target)
			) {
				return
			}
			// Space on a focused button activates it rather than scrolling.
			if (keyEvent.key === " " && target instanceof Element && target.closest("button, a, [role='button']")) {
				return
			}
			if (isInChat(target) || target === document.body || target === document.documentElement) {
				handleUserScrollIntent(scrollIntentFromKey(keyEvent.key, keyEvent.shiftKey))
			}
		},
		[isInChat, handleUserScrollIntent],
	)
	useEvent("keydown", handleKeyDown, window)

	// A finger moving down the screen scrolls the content up.
	const touchYRef = useRef<number | null>(null)
	const handleTouchStart = useCallback(
		(event: Event) => {
			const touchEvent = event as TouchEvent
			touchYRef.current = isInChat(touchEvent.target) ? (touchEvent.touches[0]?.clientY ?? null) : null
		},
		[isInChat],
	)
	const handleTouchMove = useCallback(
		(event: Event) => {
			const y = (event as TouchEvent).touches[0]?.clientY
			if (touchYRef.current === null || y === undefined) {
				return
			}
			handleUserScrollIntent(scrollIntentFromWheel(touchYRef.current - y))
			touchYRef.current = y
		},
		[handleUserScrollIntent],
	)
	useEvent("touchstart", handleTouchStart, window, { passive: true })
	useEvent("touchmove", handleTouchMove, window, { passive: true })

	return {
		virtuosoRef,
		scrollContainerRef,
		disableAutoScrollRef,
		scrollToBottomSmooth,
		scrollToBottomAuto,
		scrollToMessage,
		scrollToIndex,
		toggleRowExpansion,
		handleRowHeightChange,
		handleLastRowContentChange,
		isAtBottom,
		setIsAtBottom,
		pendingScrollToMessage,
		setPendingScrollToMessage,
		scrolledPastUserMessage,
		handleAtBottomStateChange,
	}
}
