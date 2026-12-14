import { type RefObject, useCallback, useEffect, useRef, useState } from "react"
import type { ListRange } from "react-virtuoso"

const INITIAL_VIEWPORT = { top: 240, bottom: 0 }
// Keep the tail mounted while the first measurements change the estimated scroll position.
const INITIAL_OVERSCAN_ITEMS = { top: 10, bottom: 20 }
const HISTORY_VIEWPORT = { top: 3_000, bottom: 5_000 }
// Keep the tail mounted while live updates can change its height.
const STREAMING_VIEWPORT = { top: 3_000, bottom: Number.MAX_SAFE_INTEGER }
const MEASURE_BATCH_SIZE = 24
const MAX_ROWS_TO_MEASURE = 96

type Measurement = { taskTs: number | string } & ({ phase: "first-paint" | "ready" } | { phase: "measuring"; rows: number })

export function useChatListViewport(
	/** The list instance: a remounted list is placed again. */
	taskTs: number | string,
	lastIndex: number,
	isStreaming: boolean,
	scrollContainerRef: RefObject<HTMLDivElement>,
	disableAutoScrollRef: { current: boolean },
	scrollToBottomAuto: () => void,
	firstItemIndex = 0,
) {
	const [measurement, setMeasurement] = useState<Measurement>()
	const current = measurement?.taskTs === taskTs ? measurement : undefined
	const rows = current?.phase === "measuring" ? current.rows : 0
	const pinFrame = useRef<number>()

	useEffect(
		() => () => {
			if (pinFrame.current !== undefined) cancelAnimationFrame(pinFrame.current)
			pinFrame.current = undefined
		},
		[taskTs],
	)

	const pinAfterMeasurement = useCallback(() => {
		if (disableAutoScrollRef.current || pinFrame.current !== undefined) return
		pinFrame.current = requestAnimationFrame(() => {
			pinFrame.current = undefined
			if (!disableAutoScrollRef.current) scrollToBottomAuto()
		})
	}, [disableAutoScrollRef, scrollToBottomAuto])

	const rangeChanged = useCallback(
		({ endIndex }: ListRange) => {
			if (current || endIndex !== firstItemIndex + lastIndex) return
			pinAfterMeasurement()
			setMeasurement({ taskTs, phase: "first-paint" })
		},
		[current, firstItemIndex, lastIndex, taskTs, pinAfterMeasurement],
	)

	useEffect(() => {
		if (!current || current.phase === "ready") return
		let frame: number
		let cancelIdle: (() => void) | undefined
		const afterPaint = () => {
			const list = scrollContainerRef.current?.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]')
			// Keep the render window small until the tail is ready to show.
			if (current.phase === "first-paint" && list?.style.visibility === "hidden") {
				frame = requestAnimationFrame(afterPaint)
				return
			}
			const advance = () => {
				// Measure earlier rows in batches so the first paint can use the small window.
				const done = isStreaming || disableAutoScrollRef.current || rows >= Math.min(MAX_ROWS_TO_MEASURE, lastIndex)
				setMeasurement(
					done ? { taskTs, phase: "ready" } : { taskTs, phase: "measuring", rows: rows + MEASURE_BATCH_SIZE },
				)
			}
			if (typeof requestIdleCallback === "function") {
				const idle = requestIdleCallback(advance, { timeout: 150 })
				cancelIdle = () => cancelIdleCallback(idle)
			} else {
				const timer = setTimeout(advance)
				cancelIdle = () => clearTimeout(timer)
			}
		}
		// Give the ResizeObserver time to publish this batch before moving the window again.
		frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(afterPaint)
		})
		return () => {
			cancelAnimationFrame(frame)
			cancelIdle?.()
		}
	}, [current, taskTs, rows, lastIndex, isStreaming, scrollContainerRef, disableAutoScrollRef])

	const totalListHeightChanged = useCallback(() => {
		if (current) pinAfterMeasurement()
	}, [current, pinAfterMeasurement])

	const opening = !current || current.phase === "first-paint"
	return {
		preparing: current?.phase !== "ready",
		increaseViewportBy:
			isStreaming && current
				? STREAMING_VIEWPORT
				: rows > 0 || current?.phase === "ready"
					? HISTORY_VIEWPORT
					: INITIAL_VIEWPORT,
		minOverscanItemCount: opening ? INITIAL_OVERSCAN_ITEMS : isStreaming ? 0 : rows,
		rangeChanged,
		totalListHeightChanged,
	}
}
