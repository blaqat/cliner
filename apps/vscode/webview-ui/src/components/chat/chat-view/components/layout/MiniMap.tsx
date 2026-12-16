// The strip rail, hover preview, fisheye, wheel forwarding and turn navigation follow T3 Code's
// timeline minimap (apps/web/src/components/chat/MessagesTimeline.tsx, MIT, T3 Tools Inc.),
// rebuilt for the sidebar: it sits in the chat's left gutter and uses VS Code's colors.
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { EarlierTurn } from "@shared/transcript-window"
import type React from "react"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import {
	createMinimapTurnCache,
	getMinimapTurns,
	getVisibleMinimapTurns,
	MINIMAP_MIN_TURNS,
	type MinimapAttention,
	type MinimapKind,
	type MinimapTurn,
	minimapIndexFromPointer,
	minimapTopPercent,
	minimapTurnKey,
	minimapTurnStatus,
} from "../../utils/minimapUtils"

import { withEarlierMinimapTurns } from "../../utils/transcriptWindow"

// Below this chat width the column takes too much room from the messages.
const MIN_CHAT_WIDTH = 280
// From this width the strips always show at full strength; narrower, they're dimmer until
// hovered (T3 Code hides its minimap until hover when there's no side gutter for it).
const WIDE_CHAT_WIDTH = 560
// Rows hidden under the sticky user message header don't count as visible.
const TOP_INSET = 32
// Natural spacing between strips; a long thread packs them closer to fit the column.
const STRIP_SPACING = 8
// How far the preview starts from the chat's left edge: the 12px column plus a 6px gap.
const PREVIEW_OFFSET = 18

// Each strip is two-tone, colored like the chat blocks it stands for: your prompt in the user
// bubble's color, then the reply in its block's color (Answer yellow, Completed green, a question
// in the foreground, plain agent output gray). A turn waiting on you or ended on an error takes
// that color instead. Each fill is also --minimap-fill, so the streaming fade dims the same color.
const USER_FILL = "bg-badge-background"
const REPLY_FILL: Record<MinimapKind, string> = {
	agent: "bg-description [--minimap-fill:var(--color-description)]",
	completion: "bg-success [--minimap-fill:var(--color-success)]",
	answer: "bg-warning [--minimap-fill:var(--color-warning)]",
	question: "bg-foreground [--minimap-fill:var(--color-foreground)]",
}
const ATTENTION_FILL: Record<MinimapAttention, string> = {
	approval: "bg-warning [--minimap-fill:var(--color-warning)]",
	question: "bg-warning [--minimap-fill:var(--color-warning)]",
	error: "bg-error [--minimap-fill:var(--color-error)]",
}
// The preview's "Agent:" label takes the reply's color too.
const REPLY_LABEL: Record<MinimapKind, string> = {
	agent: "text-description",
	completion: "text-success",
	answer: "text-warning",
	question: "text-foreground",
}

/** The turn has agent output (or it's on its way), so its strip has a reply part. */
function hasReply(turn: MinimapTurn): boolean {
	return !!turn.reply || turn.tools > 0 || turn.endIndex > turn.startIndex || turn.streaming || !!turn.attention
}

interface MiniMapProps {
	/** The unfiltered transcript (after the task prompt): turn boundaries come from here. */
	messages: ClineMessage[]
	/** The rendered (grouped) list: jump targets index into it. */
	rows: (ClineMessage | ClineMessage[])[]
	/** The task prompt: the first rendered row, shown as the first turn. */
	task?: ClineMessage
	/** Changes when the list remounts (task switch), so the scroll listener re-attaches. */
	listKey: number
	scrollContainerRef: React.RefObject<HTMLDivElement>
	/** Set while the user has scrolled away from the live end (auto-follow is off). */
	autoScrollDisabledRef: React.RefObject<boolean>
	/** The backend reports a streaming turn: the last strip shows it's in progress. */
	turnActive: boolean
	onJump: (index: number) => void
	earlierTurns?: EarlierTurn[]
	onJumpEarlier?: (ts: number) => void
}

/** The visible rows of the list: the first and last [data-index] row overlapping the viewport. */
function visibleRows(scroller: HTMLElement): { first: number; last: number } | undefined {
	const rect = scroller.getBoundingClientRect()
	const top = rect.top + TOP_INSET
	const rows = scroller.querySelectorAll<HTMLElement>("[data-index]")
	if (!rows.length) {
		return undefined
	}
	// Rows are in order: binary search the first one ending below the top edge.
	let lo = 0
	let hi = rows.length - 1
	while (lo < hi) {
		const mid = (lo + hi) >> 1
		if (rows[mid].getBoundingClientRect().bottom > top) {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	let last = lo
	while (last + 1 < rows.length && rows[last + 1].getBoundingClientRect().top < rect.bottom) {
		last++
	}
	return { first: Number(rows[lo].dataset.index), last: Number(rows[last].dataset.index) }
}

/**
 * The chat's minimap, after T3 Code's: a thin rail on the left with one strip per turn (your
 * prompt and the agent's reply). Strips for the turns on screen are bright; hovering magnifies
 * the strips near the pointer and previews that turn (prompt, reply, tools, what it's waiting
 * for); click jumps to the prompt. The wheel over the rail scrolls the chat, the chevrons step
 * between turns, and the arrow keys move through it from the keyboard. Each strip is two-tone in
 * its chat blocks' colors: your prompt, then the reply (Answer yellow, Completed green); turns
 * waiting for an approval or an answer, or that ended on an error, take that color. The rail
 * never scrolls itself: a long thread packs its strips closer.
 */
export const MiniMap = memo(
	({
		messages,
		rows,
		task,
		listKey,
		scrollContainerRef,
		autoScrollDisabledRef,
		turnActive,
		onJump,
		earlierTurns,
		onJumpEarlier,
	}: MiniMapProps) => {
		// Turns before the last one don't change while its reply streams in: each update picks up from
		// the last prompt instead of scanning the whole thread again.
		const turnCache = useRef<ReturnType<typeof createMinimapTurnCache>>()
		const turns = useMemo(() => {
			turnCache.current ??= createMinimapTurnCache()
			const loaded = getMinimapTurns(messages, rows, task, turnActive, turnCache.current)
			return earlierTurns ? withEarlierMinimapTurns(earlierTurns, loaded, messages) : loaded
		}, [earlierTurns, messages, rows, task, turnActive])
		const [width, setWidth] = useState(WIDE_CHAT_WIDTH)
		const [visible, setVisible] = useState<{ first: number; last: number }>({
			first: Number.MAX_SAFE_INTEGER,
			last: Number.MAX_SAFE_INTEGER,
		})
		// The strip under the pointer or keyboard focus, which the preview shows.
		const [active, setActive] = useState<number | null>(null)
		const columnRef = useRef<HTMLDivElement | null>(null)
		const scrollerRef = useRef<HTMLElement | null>(null)

		useEffect(() => {
			const container = scrollContainerRef.current
			if (!container || typeof ResizeObserver === "undefined") {
				return
			}
			const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
			observer.observe(container)
			return () => observer.disconnect()
		}, [scrollContainerRef])

		// Track which rows are on screen. While the list follows new output the reader is at the
		// live end: the last turn is in view however the rows above shift as it grows.
		useEffect(() => {
			const scroller = scrollContainerRef.current?.querySelector<HTMLElement>('[data-virtuoso-scroller="true"]')
			scrollerRef.current = scroller ?? null
			if (!scroller) {
				return
			}
			let frame = 0
			const measure = () => {
				frame = 0
				const rows = visibleRows(scroller)
				if (!autoScrollDisabledRef.current) {
					setVisible((current) => {
						const first = rows?.first ?? Number.MAX_SAFE_INTEGER
						return current.first === first && current.last === Number.MAX_SAFE_INTEGER
							? current
							: { first, last: Number.MAX_SAFE_INTEGER }
					})
					return
				}
				if (rows) {
					setVisible((current) => (current.first === rows.first && current.last === rows.last ? current : rows))
				}
			}
			const onScroll = () => {
				if (!frame) {
					frame = requestAnimationFrame(measure)
				}
			}
			measure()
			scroller.addEventListener("scroll", onScroll, { passive: true })
			return () => {
				scroller.removeEventListener("scroll", onScroll)
				if (frame) {
					cancelAnimationFrame(frame)
				}
			}
		}, [scrollContainerRef, autoScrollDisabledRef, listKey, turns.length, earlierTurns?.length])

		const shown = width >= MIN_CHAT_WIDTH && turns.length >= MINIMAP_MIN_TURNS
		const { inView, current } = useMemo(() => {
			const seen = getVisibleMinimapTurns(turns, visible.first, visible.last)
			// At the live end the top row wobbles across a turn boundary as streaming rows are
			// re-measured; the reader is following the last turn, so it stays current.
			return visible.last === Number.MAX_SAFE_INTEGER && turns.length ? { ...seen, current: turns.length - 1 } : seen
		}, [turns, visible.first, visible.last])

		// The wheel over the rail scrolls the chat (the rail itself has nothing to scroll). The
		// chat's own wheel listener already reads it as a scroll gesture, so follow stops on "up".
		// biome-ignore lint/correctness/useExhaustiveDependencies: re-attaches when the column mounts or unmounts
		useEffect(() => {
			const column = columnRef.current
			if (!column) {
				return
			}
			const onWheel = (event: WheelEvent) => {
				const scroller = scrollerRef.current
				if (!scroller || event.ctrlKey || event.deltaY === 0) {
					return
				}
				event.preventDefault()
				const unit =
					event.deltaMode === WheelEvent.DOM_DELTA_LINE
						? 16
						: event.deltaMode === WheelEvent.DOM_DELTA_PAGE
							? scroller.clientHeight
							: 1
				scroller.scrollBy({ top: event.deltaY * unit })
			}
			column.addEventListener("wheel", onWheel, { passive: false })
			return () => column.removeEventListener("wheel", onWheel)
		}, [shown])

		const jump = useCallback(
			(index: number) => {
				const turn = turns[index]
				if (!turn) return
				if (turn.index < 0) onJumpEarlier?.(turn.ts)
				else onJump(turn.index)
			},
			[turns, onJump, onJumpEarlier],
		)

		if (!shown) {
			return null
		}

		const activeIndex = active !== null && active < turns.length ? active : null
		const activeTurn = activeIndex === null ? undefined : turns[activeIndex]
		const activeTop = activeIndex === null ? 0 : minimapTopPercent(activeIndex, turns.length)
		// The preview opens to the right, over the chat, and never runs past the chat's right edge.
		const previewWidth = Math.min(320, width - PREVIEW_OFFSET - 8)
		// The first and last previews hang from their strip instead of centering, so they stay on screen.
		const previewShift = activeIndex === 0 ? "0%" : activeIndex === turns.length - 1 ? "-100%" : "-50%"
		const status = activeTurn && minimapTurnStatus(activeTurn)
		const previous = current !== undefined && current > 0 ? current - 1 : undefined
		const next = current !== undefined && current < turns.length - 1 ? current + 1 : undefined
		const indexFromPointer = (event: React.MouseEvent<HTMLElement>) => {
			const rect = event.currentTarget.getBoundingClientRect()
			return minimapIndexFromPointer(turns.length, rect.top, rect.height, event.clientY)
		}
		const move = (delta: number) =>
			setActive((index) => Math.max(0, Math.min(turns.length - 1, (index ?? current ?? 0) + delta)))

		return (
			// The column lies over the rows' 12px left padding instead of taking a flex slot, so the
			// chat text doesn't move when the minimap appears or hides. Only the rail and buttons take
			// the pointer; the rest of the gutter passes clicks and the wheel to the chat.
			<div
				className={cn(
					"group/minimap pointer-events-none absolute inset-y-0 left-0 flex w-3 flex-col items-center justify-center select-none [&>*]:pointer-events-auto",
					width < WIDE_CHAT_WIDTH &&
						"opacity-60 transition-opacity duration-150 focus-within:opacity-100 hover:opacity-100 motion-reduce:transition-none",
				)}
				data-testid="chat-minimap"
				ref={columnRef}>
				<StepButton direction="previous" onClick={() => previous !== undefined && jump(previous)} target={previous} />
				<div className="relative w-full" style={{ height: `min(${(turns.length - 1) * STRIP_SPACING}px, 100% - 56px)` }}>
					<button
						aria-label={`Jump to turn: ${activeTurn?.prompt || "Your prompt"}`}
						className="absolute inset-0 cursor-pointer border-0 bg-transparent p-0 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
						data-testid="chat-minimap-rail"
						onBlur={() => setActive(null)}
						onClick={(event) => {
							const index = indexFromPointer(event)
							if (index !== null) {
								jump(index)
							}
							event.currentTarget.blur()
						}}
						onFocus={() => setActive((index) => index ?? current ?? 0)}
						onKeyDown={(event) => {
							if (event.key === "ArrowDown" || event.key === "ArrowUp") {
								event.preventDefault()
								move(event.key === "ArrowDown" ? 1 : -1)
							} else if (event.key === "Home" || event.key === "End") {
								event.preventDefault()
								setActive(event.key === "Home" ? 0 : turns.length - 1)
							} else if ((event.key === "Enter" || event.key === " ") && activeIndex !== null) {
								event.preventDefault()
								jump(activeIndex)
							} else if (event.key === "Escape") {
								event.currentTarget.blur()
							}
						}}
						onMouseDown={(event) => event.preventDefault()}
						onMouseLeave={() => setActive(null)}
						onMouseMove={(event) => setActive(indexFromPointer(event))}
						type="button">
						{turns.map((turn, index) => {
							const distance = activeIndex === null ? null : Math.abs(index - activeIndex)
							const replyFill = turn.attention ? ATTENTION_FILL[turn.attention] : REPLY_FILL[turn.replyKind]
							const reply = hasReply(turn)
							const prompt = !!turn.prompt || !reply
							return (
								// Transform and opacity only: in-view and the fisheye change on every scroll tick.
								<span
									aria-hidden
									className={cn(
										"absolute left-0.5 flex h-1 w-2.5 origin-left -translate-y-1/2 gap-px transition-[transform,opacity] duration-150 motion-reduce:transition-none",
										distance === 0 || inView.has(index) ? "opacity-100" : "opacity-45",
										distance === null || distance === 0
											? "scale-x-100"
											: distance === 1
												? "scale-x-[0.667]"
												: distance === 2
													? "scale-x-[0.417]"
													: "scale-x-[0.333]",
									)}
									data-attention={turn.attention}
									data-current={index === current || undefined}
									data-in-view={inView.has(index)}
									data-kind={turn.replyKind}
									data-testid="chat-minimap-strip"
									key={minimapTurnKey(turn)}
									style={{ top: `${minimapTopPercent(index, turns.length)}%` }}>
									{prompt && (
										<span
											className={cn(
												"h-full rounded-full",
												USER_FILL,
												reply ? "w-[3px] shrink-0" : "flex-1",
											)}
											data-testid="chat-minimap-strip-user"
										/>
									)}
									{reply && (
										<span
											className={cn(
												"h-full min-w-0 flex-1 rounded-full",
												replyFill,
												turn.streaming && "animate-minimap-live",
											)}
											data-testid="chat-minimap-strip-reply"
										/>
									)}
								</span>
							)
						})}
					</button>
					{activeTurn && (
						<div
							className="pointer-events-none absolute left-[calc(100%+6px)] z-20 rounded-xs border border-solid border-hover-widget-border bg-hover-widget p-2 text-left text-hover-widget-foreground shadow-md"
							data-testid="chat-minimap-preview"
							style={{ top: `${activeTop}%`, transform: `translateY(${previewShift})`, width: previewWidth }}>
							<div className="truncate text-[12px] font-medium leading-5">
								{activeTurn.prompt ? (
									<>
										<span className="font-semibold">You:</span> {activeTurn.prompt}
									</>
								) : (
									"Before your first message"
								)}
							</div>
							{activeTurn.reply && (
								<div className="mt-0.5 line-clamp-3 text-[12px] leading-[18px] text-description">
									<span className={cn("font-semibold", REPLY_LABEL[activeTurn.replyKind])}>Agent:</span>{" "}
									{activeTurn.reply}
								</div>
							)}
							{status && (
								<div
									className={cn(
										"mt-1 text-[11px] text-description",
										activeTurn.attention === "error" && "text-error",
										(activeTurn.attention === "approval" || activeTurn.attention === "question") &&
											"text-warning",
									)}>
									{status}
								</div>
							)}
						</div>
					)}
				</div>
				<StepButton direction="next" onClick={() => next !== undefined && jump(next)} target={next} />
			</div>
		)
	},
)

MiniMap.displayName = "MiniMap"

/** Previous / next turn: shown while the pointer or focus is on the minimap. */
function StepButton({
	direction,
	target,
	onClick,
}: {
	direction: "previous" | "next"
	target: number | undefined
	onClick: () => void
}) {
	const label = direction === "previous" ? "Previous turn" : "Next turn"
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					aria-label={label}
					className="my-1 flex h-4 w-3 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description opacity-0 transition-opacity duration-150 group-hover/minimap:opacity-100 group-focus-within/minimap:opacity-100 hover:bg-toolbar-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder) disabled:pointer-events-none disabled:cursor-default disabled:opacity-0 motion-reduce:transition-none"
					disabled={target === undefined}
					onClick={onClick}
					type="button">
					<span
						aria-hidden
						className={`codicon codicon-chevron-${direction === "previous" ? "up" : "down"} text-[12px]!`}
					/>
				</button>
			</TooltipTrigger>
			<TooltipContent side="right">{label}</TooltipContent>
		</Tooltip>
	)
}
