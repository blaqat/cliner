import {
	type CSSProperties,
	forwardRef,
	isValidElement,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react"
import type { ContextProp, ListProps } from "react-virtuoso"
import { paneDebug, usePaneDebugMount } from "@/components/panes/paneDebug"

export const ESTIMATED_CHAT_ROW_HEIGHT = 220
// Placement normally takes a few frames. If it still hasn't finished once the panel has had height this
// long, show the rows anyway rather than leave the thread blank.
export const PLACEMENT_FALLBACK_MS = 600
const HIDDEN_PANEL_POLL_MS = 100
// A hidden panel's timers are throttled. One that fires this long after it was due has probably waited out a
// hidden panel that has only just come back, before placement had a chance to run.
export const LATE_TIMER_MS = 250

export interface ChatListContext {
	rowCount: number
	disableAutoScrollRef: { current: boolean }
	preparing: boolean
}

type Tail = { children: ReactNode; style: CSSProperties | undefined; rowCount: number }

export const ChatList = forwardRef<HTMLDivElement, ListProps & ContextProp<ChatListContext>>(function ChatList(
	{ children, context, style, ...props },
	forwardedRef,
) {
	const listRef = useRef<HTMLDivElement | null>(null)
	const measurementOffset = useRef(0)
	const lastTail = useRef<Tail>()
	const needsPlacement = useRef(context.rowCount > 1).current
	const [placed, setPlaced] = useState(!needsPlacement)
	// Shown by the fallback before placement finished. Placement keeps going until the reader scrolls.
	const [revealed, setRevealed] = useState(false)
	// Diagnostics (off unless enabled): a list that mounts again or hides to place itself is a visible flash.
	usePaneDebugMount("ChatList", listRef)
	useEffect(() => {
		paneDebug(placed ? "ChatList.placed" : "ChatList.hidden", listRef.current)
		if (revealed) paneDebug("ChatList.revealed", listRef.current)
	}, [placed, revealed])
	const rows = Array.isArray(children) ? children : []
	const last = rows.at(-1)
	const hasTail = isValidElement<{ "data-index": number }>(last) && last.props["data-index"] === context.rowCount - 1
	// A size update can briefly produce an empty range. Keep the same rows mounted until it catches up.
	const heldTail =
		placed && !hasTail && !context.disableAutoScrollRef.current && lastTail.current?.rowCount === context.rowCount
			? lastTail.current
			: undefined
	const renderedStyle = heldTail ? heldTail.style : style
	const setListRef = useCallback(
		(list: HTMLDivElement | null) => {
			listRef.current = list
			if (typeof forwardedRef === "function") forwardedRef(list)
			else if (forwardedRef) forwardedRef.current = list
		},
		[forwardedRef],
	)

	useEffect(() => {
		if (placed || revealed) return
		let timer: ReturnType<typeof setTimeout>
		const wait = (ms: number, wasHidden: boolean) => {
			const due = performance.now() + ms
			timer = setTimeout(() => check(due, wasHidden), ms)
		}
		const check = (due: number, wasHidden: boolean) => {
			const scroller = listRef.current?.closest<HTMLElement>("[data-virtuoso-scroller]")
			// A hidden panel has no height, so nobody sees the list. Wait for height, then give placement its
			// full time before showing rows it couldn't place.
			if (!scroller?.clientHeight || document.visibilityState === "hidden") wait(HIDDEN_PANEL_POLL_MS, true)
			else if (wasHidden || performance.now() - due > LATE_TIMER_MS) wait(PLACEMENT_FALLBACK_MS, false)
			else setRevealed(true)
		}
		wait(PLACEMENT_FALLBACK_MS, false)
		return () => clearTimeout(timer)
	}, [placed, revealed])

	useLayoutEffect(() => {
		if (!needsPlacement) return
		if (hasTail) lastTail.current = context.preparing ? { children, style, rowCount: context.rowCount } : undefined
		if (placed && !context.preparing && !heldTail && measurementOffset.current === 0) return
		const list = listRef.current
		const scroller = list?.closest<HTMLElement>("[data-virtuoso-scroller]")
		if (!list || !scroller?.clientHeight) return
		const first = list.firstElementChild
		const marginTop = Number(renderedStyle?.marginTop ?? 0)
		if (first && context.disableAutoScrollRef.current) {
			if (measurementOffset.current !== 0) {
				const top = scroller.scrollTop - measurementOffset.current
				measurementOffset.current = 0
				list.style.marginTop = `${marginTop}px`
				scroller.scrollTop = top
			}
			setPlaced(true)
			return
		}
		if (placed && !hasTail && !heldTail) return
		let offset = 0
		if (heldTail || (hasTail && context.preparing)) {
			const height = list.getBoundingClientRect().height
			if (height > scroller.clientHeight || first?.getAttribute("data-index") !== "0") {
				// Keep the native scroll range in sync with Virtuoso until it measures these rows.
				const estimatedHeight = rows.reduce(
					(sum: number, row: unknown) => {
						return isValidElement<{ "data-known-size": number }>(row) ? sum + row.props["data-known-size"] : sum
					},
					Number(style?.paddingTop ?? 0) + Number(style?.paddingBottom ?? 0),
				)
				const footerHeight = list.nextElementSibling?.getBoundingClientRect().height ?? 0
				offset = Math.max(estimatedHeight, scroller.clientHeight - footerHeight) - height
			}
		}
		if (offset !== 0 || measurementOffset.current !== 0) {
			measurementOffset.current = offset
			list.style.marginTop = `${marginTop + offset}px`
		}
		// When measured heights replace estimates, pin before the new layout paints.
		scroller.scrollTop = scroller.scrollHeight
		if (
			!placed &&
			hasTail &&
			(first?.getAttribute("data-index") === "0" ||
				(first && first.getBoundingClientRect().top <= scroller.getBoundingClientRect().top + 1))
		) {
			setPlaced(true)
		}
	})

	return (
		<div
			{...props}
			ref={setListRef}
			style={
				placed || revealed
					? renderedStyle
					: {
							...style,
							visibility: "hidden",
							// Give the scroller a bottom position before Virtuoso computes its first range.
							minHeight: rows.length === 0 ? context.rowCount * ESTIMATED_CHAT_ROW_HEIGHT : undefined,
						}
			}>
			{heldTail ? heldTail.children : children}
		</div>
	)
})
