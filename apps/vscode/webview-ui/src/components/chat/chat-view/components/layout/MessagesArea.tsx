import type { ClineMessage } from "@shared/ExtensionMessage"
import { LoadEarlierMessagesRequest } from "@shared/proto/cline/task"
import type React from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Virtuoso } from "react-virtuoso"
import ChatRow from "@/components/chat/ChatRow"
import { useTurnFiles } from "@/components/chat/editedFiles/turnFilesStore"
import { StickyUserMessage } from "@/components/chat/task-header/StickyUserMessage"
import { paneDebug, usePaneDebugRender } from "@/components/panes/paneDebug"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import { TaskServiceClient } from "@/services/grpc-client"
import { useChatListViewport } from "../../hooks/useChatListViewport"
import { useThinkingLoaderRow } from "../../hooks/useThinkingLoaderRow"
import type { ChatState, MessageHandlers, ScrollBehavior } from "../../types/chatTypes"
import { isPendingResponseUnconfirmed } from "../../utils/pendingResponse"
import { type ChatListPosition, LOAD_EARLIER_ROW, nextChatListPosition } from "../../utils/transcriptWindow"
import { createMessageRenderer, type RowHandlers } from "../messages/MessageRenderer"
import { ChatList, ESTIMATED_CHAT_ROW_HEIGHT } from "./ChatList"
import { MiniMap } from "./MiniMap"
import { RowStateScope } from "./RowStateScope"

// Sentinel ts for the synthetic "Thinking..." placeholder row. Not a real message; ignored when
// deriving scroll triggers from the tail of the rendered list.
// Virtuoso needs room to assign preceding items lower indices.

const WAITING_ROW_TS = Number.MIN_SAFE_INTEGER

// How long after a row first appears it still counts as new (covers its insert animation).
const ROW_IN_WINDOW_MS = 400

// Synthetic placeholder rendered while waiting for the model with no visible rows streaming.
const WAITING_ROW: ClineMessage = {
	ts: WAITING_ROW_TS,
	type: "say",
	say: "reasoning",
	partial: true,
	text: "",
}

interface MessagesAreaProps {
	task: ClineMessage
	groupedMessages: (ClineMessage | ClineMessage[])[]
	modifiedMessages: ClineMessage[]
	scrollBehavior: ScrollBehavior
	chatState: ChatState
	messageHandlers: MessageHandlers
	onSetQuote?: (text: string) => void
	onJumpEarlier?: (ts: number) => void
}

/**
 * The scrollable messages area with virtualized list
 * Handles rendering of chat rows and browser sessions
 */
export const MessagesArea: React.FC<MessagesAreaProps> = ({
	task,
	groupedMessages,
	modifiedMessages,
	scrollBehavior,
	chatState,
	messageHandlers,
	onSetQuote,
	onJumpEarlier,
}) => {
	usePaneDebugRender("MessagesArea")
	const state = useExtensionState()
	const { clineMessages, currentTaskItem, turnState, transcriptWindow, epoch } = state
	const start = transcriptWindow?.start ?? 1
	const earlierCount = start - 1
	const nextCount = transcriptWindow?.nextCount ?? 0
	const beforeTs = transcriptWindow?.beforeTs
	const [loadingPage, setLoadingPage] = useState<{ taskTs: number; beforeTs: number; error?: boolean }>()
	const loading = loadingPage?.taskTs === task.ts && loadingPage.beforeTs === beforeTs ? loadingPage : undefined
	const listKey = currentTaskItem?.id ?? task?.ts
	const [readyMinimap, setReadyMinimap] = useState<typeof listKey>()
	const deferMinimap = modifiedMessages.length + earlierCount >= 1_000
	useEffect(() => {
		if (!deferMinimap || listKey === undefined) return
		// Hundreds of timeline strips can wait until the first chat rows have painted.
		let nextFrame = 0
		const firstFrame = requestAnimationFrame(() => {
			nextFrame = requestAnimationFrame(() => setReadyMinimap(listKey))
		})
		return () => {
			cancelAnimationFrame(firstFrame)
			cancelAnimationFrame(nextFrame)
		}
	}, [deferMinimap, listKey])
	const lastRawMessage = useMemo(() => clineMessages.at(-1), [clineMessages])

	const {
		virtuosoRef,
		scrollContainerRef,
		toggleRowExpansion,
		handleRowHeightChange,
		handleAtBottomStateChange,
		disableAutoScrollRef,
		scrolledPastUserMessage,
		scrollToIndex,
		scrollToBottomSmooth,
		scrollToBottomAuto,
		handleLastRowContentChange,
	} = scrollBehavior

	const handleScrollToUserMessage = useCallback(() => {
		if (scrolledPastUserMessage) onJumpEarlier?.(scrolledPastUserMessage.ts)
	}, [onJumpEarlier, scrolledPastUserMessage])

	// Prepending rows re-renders the Load row as a new element, so a keyboard user's focus would fall to
	// the page. Remember it and give it to the new Load row (or the list, once everything is loaded).
	const refocusLoadRow = useRef(false)
	useEffect(() => {
		if (!refocusLoadRow.current) return
		let frame = 0
		let waited = 0
		const check = () => {
			const active = document.activeElement
			// The old Load row can stay mounted for a frame or two; wait while it still holds focus.
			if (active?.closest("[data-load-earlier]") && waited++ < 10) {
				frame = requestAnimationFrame(check)
				return
			}
			refocusLoadRow.current = false
			const scroller = scrollContainerRef.current
			// Only when focus fell to the page; never take it from wherever the user went since.
			if (!scroller || (active && active !== document.body)) return
			const button = scroller.querySelector<HTMLButtonElement>("[data-load-earlier] button")
			const target = button ?? scroller.querySelector<HTMLElement>("[data-virtuoso-scroller]")
			if (target && !button && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1")
			target?.focus({ preventScroll: true })
		}
		frame = requestAnimationFrame(check)
		return () => cancelAnimationFrame(frame)
	}, [earlierCount, scrollContainerRef])

	const loadEarlier = useCallback(() => {
		if (!transcriptWindow || beforeTs === undefined || epoch === undefined || (loading && !loading.error)) return
		refocusLoadRow.current = !!document.activeElement?.closest("[data-load-earlier]")
		disableAutoScrollRef.current = true
		const page = { taskTs: task.ts, beforeTs }
		setLoadingPage(page)
		void TaskServiceClient.loadEarlierMessages(
			LoadEarlierMessagesRequest.create({ threadId: transcriptWindow.threadId, epoch, beforeTs }),
		).then(
			() => setLoadingPage((previous) => (previous === page ? undefined : previous)),
			() => setLoadingPage((previous) => (previous === page ? { ...page, error: true } : previous)),
		)
	}, [beforeTs, disableAutoScrollRef, epoch, loading, task.ts, transcriptWindow])

	const { expandedRows, inputValue } = chatState
	const addQuote = onSetQuote ?? chatState.addQuote
	const lastVisibleRow = useMemo(() => groupedMessages.at(-1), [groupedMessages])
	const lastVisibleMessage = useMemo(() => {
		const lastRow = lastVisibleRow
		if (!lastRow) {
			return undefined
		}
		return Array.isArray(lastRow) ? lastRow.at(-1) : lastRow
	}, [lastVisibleRow])
	// A turn (new task or follow-up) was just started from this webview but the backend's
	// streaming TurnState has not round-tripped yet, so the replica's turnState is stale
	// (idle/completed/awaiting_*). Let the loader show optimistically so "Thinking..." renders
	// the moment the send happens instead of popping in after the state post.
	const forcePendingResponseLoader = isPendingResponseUnconfirmed(
		chatState.pendingResponse,
		turnState,
		clineMessages.length + earlierCount,
	)
	const isStreaming = turnState?.phase === "streaming" || !!lastRawMessage?.partial || forcePendingResponseLoader

	// Keep loader in the message flow (not footer). Show/hide logic (waiting heuristic,
	// waiting -> reasoning handoff guard, and anti-flash debounce on turn end) lives in the hook.
	const showThinkingLoaderRow = useThinkingLoaderRow({
		turnState,
		lastRawMessage,
		groupedMessages,
		lastVisibleRow,
		lastVisibleMessage,
		modifiedMessages,
		forceShow: forcePendingResponseLoader,
	})

	// While the list has no visible rows yet (new task just submitted), the loader is rendered as
	// a plain element instead of a Virtuoso item: a cold-mounting virtualized list takes several
	// frames to measure and paint its first item, which visibly delays the "Thinking..." shimmer
	// right when the chat view appears. Once any real row exists the list is warm and the loader
	// goes back to being an in-list row (unchanged behavior).
	const showEmptyListLoader = showThinkingLoaderRow && groupedMessages.length === 0

	const displayedGroupedMessages = useMemo<(ClineMessage | ClineMessage[])[]>(() => {
		if (!showThinkingLoaderRow || showEmptyListLoader) {
			return groupedMessages
		}
		return [...groupedMessages, WAITING_ROW]
	}, [groupedMessages, showThinkingLoaderRow, showEmptyListLoader])

	const listPosition = useRef<ChatListPosition>()
	const position = nextChatListPosition(listPosition.current, { taskTs: task.ts, epoch, start, rows: groupedMessages })
	const { firstIndex: firstItemIndex, headChanged } = position
	const listInstance = `${task.ts}:${position.generation}`
	listPosition.current = position
	// Diagnostics (off unless enabled): a new list instance remounts Virtuoso and places the list again.
	const shownInstance = useRef(listInstance)
	useEffect(() => {
		if (shownInstance.current !== listInstance) paneDebug("Virtuoso.rekey", scrollContainerRef.current)
		shownInstance.current = listInstance
	}, [listInstance, scrollContainerRef])

	const { preparing, ...viewport } = useChatListViewport(
		listInstance,
		displayedGroupedMessages.length - 1,
		isStreaming,
		scrollContainerRef,
		disableAutoScrollRef,
		scrollToBottomAuto,
		firstItemIndex,
	)

	// useScrollBehavior auto-scrolls when groupedMessages.length changes, but rows can change here
	// without that: the waiting row is turnState-driven (e.g. plan -> act auto-continue adds no
	// message), new tool messages merge into the trailing tool group at constant length, and the
	// waiting row gets swapped for a real reasoning row. Pin to bottom for those too, keyed on the
	// rendered list's length and the tail message's ts (stable across partial updates, so this
	// doesn't fire while a message streams; row growth is handled by ChatRow's height observer).
	const lastTailTs = useMemo(() => {
		for (let i = displayedGroupedMessages.length - 1; i >= 0; i--) {
			const row = displayedGroupedMessages[i]
			const message = Array.isArray(row) ? row.at(-1) : row
			if (message && message.ts !== WAITING_ROW_TS) {
				return message.ts
			}
		}
		return undefined
	}, [displayedGroupedMessages])

	useEffect(() => {
		if (disableAutoScrollRef.current) {
			return
		}
		scrollToBottomSmooth()
		// Settle with an instant scroll so late layout shifts can't leave us short of the bottom.
		// No cleanup: a quick follow-up change would cancel the settle scroll.
		setTimeout(() => {
			if (!disableAutoScrollRef.current) {
				scrollToBottomAuto()
			}
		}, 50)
	}, [displayedGroupedMessages.length, lastTailTs, scrollToBottomSmooth, scrollToBottomAuto, disableAutoScrollRef])

	// Re-engage auto scroll when a new turn starts streaming. In the old extension every turn start
	// came from a webview action (send, approve, resume) whose handler reset disableAutoScrollRef;
	// a turnState-driven start like plan -> act auto-continue has no webview-side action, so reset
	// it here to keep the old "new turn pins to bottom" behavior.
	const prevTurnPhaseRef = useRef(turnState?.phase)
	useEffect(() => {
		const prevPhase = prevTurnPhaseRef.current
		prevTurnPhaseRef.current = turnState?.phase
		if (turnState?.phase === "streaming" && prevPhase !== "streaming") {
			disableAutoScrollRef.current = false
			scrollToBottomSmooth()
		}
	}, [turnState?.phase, scrollToBottomSmooth, disableAutoScrollRef])

	// Rows present when a task's list first renders are history; only rows that appear
	// afterwards animate in. The first-seen time keeps the animation from replaying when
	// Virtuoso remounts a row that was scrolled out and back.
	const rowFirstSeenRef = useRef<{ taskTs: number; seen: Map<number, number> } | null>(null)
	if (rowFirstSeenRef.current?.taskTs !== task.ts || headChanged) {
		rowFirstSeenRef.current = { taskTs: task.ts, seen: new Map() }
		for (const row of displayedGroupedMessages) {
			const message = Array.isArray(row) ? row[0] : row
			if (message) {
				rowFirstSeenRef.current.seen.set(message.ts, 0)
			}
		}
	}
	const isNewRow = useCallback((ts: number) => {
		const seen = rowFirstSeenRef.current?.seen
		if (!seen || ts === WAITING_ROW_TS) {
			return false
		}
		const now = Date.now()
		const firstSeen = seen.get(ts)
		if (firstSeen === undefined) {
			seen.set(ts, now)
			return true
		}
		return firstSeen > 0 && now - firstSeen < ROW_IN_WINDOW_MS
	}, [])

	// The files each response changed, asked for once per settled state of the thread.
	const running = turnState?.phase === "streaming" || !!modifiedMessages.at(-1)?.partial
	const settledKey = running ? undefined : `${modifiedMessages.length}:${modifiedMessages.at(-1)?.ts}`
	const turnFiles = useTurnFiles(currentTaskItem?.id, settledKey)

	// The rows' handlers call the latest ones, so a row never renders again just because they're new.
	const latest = useRef({ toggleRowExpansion, handleRowHeightChange, handleLastRowContentChange, addQuote, messageHandlers })
	latest.current = { toggleRowExpansion, handleRowHeightChange, handleLastRowContentChange, addQuote, messageHandlers }
	const canPickOption = !!messageHandlers.handlePickOption
	const rowHandlers = useMemo<RowHandlers>(
		() => ({
			onToggleExpand: (ts, options) => latest.current.toggleRowExpansion(ts, options),
			onHeightChange: (isTaller) => latest.current.handleRowHeightChange(isTaller),
			onLastRowContentChange: () => latest.current.handleLastRowContentChange(),
			onSetQuote: (quote) => latest.current.addQuote(quote),
			onCancelCommand: () => latest.current.messageHandlers.executeButtonAction({ type: "cancel" }),
			pickOption: canPickOption
				? (option, decisionId) =>
						latest.current.messageHandlers.handlePickOption?.(option, decisionId) ?? Promise.resolve()
				: undefined,
			retryFailedRequest: () => latest.current.messageHandlers.retryFailedRequest(),
			sendMessage: (text, images, files) => latest.current.messageHandlers.handleSendMessage(text, images, files),
			isNewRow,
		}),
		[isNewRow, canPickOption],
	)

	const itemContent = useMemo(
		() =>
			createMessageRenderer(displayedGroupedMessages, modifiedMessages, expandedRows, rowHandlers, inputValue, false, {
				files: turnFiles,
				running,
			}),
		[displayedGroupedMessages, modifiedMessages, expandedRows, rowHandlers, inputValue, turnFiles, running],
	)

	// Keep footer as a simple spacer. Thinking loading is rendered as an in-list row.
	const virtuosoComponents = useMemo(
		() => ({
			Footer: () => <div className="min-h-1" />,
			List: ChatList,
		}),
		[],
	)
	const virtuosoContext = useMemo(
		() => ({ rowCount: displayedGroupedMessages.length, disableAutoScrollRef, preparing }),
		[displayedGroupedMessages.length, disableAutoScrollRef, preparing],
	)

	return (
		<div className="overflow-hidden flex flex-col h-full relative">
			{/* Sticky User Message - positioned absolutely to avoid layout shifts. It starts after the
			    left gutter, where the minimap sits, so the minimap's top stays visible and clickable. */}
			<div
				className={cn(
					"absolute top-0 left-[11px] right-0 z-10 pr-[14px] bg-background",
					scrolledPastUserMessage && "pb-2",
				)}>
				<StickyUserMessage
					isVisible={!!scrolledPastUserMessage}
					lastUserMessage={scrolledPastUserMessage}
					onScrollToMessage={handleScrollToUserMessage}
				/>
			</div>

			{/* min-h-0: without it this flex item grows to its content's full height, which stretches
			    Virtuoso past the clipped viewport so its bottom rows can't be scrolled to. The minimap
			    lies over the rows' left padding here, so it never changes the list's width. */}
			<div className="grow min-h-0 flex relative" ref={scrollContainerRef}>
				{/* Empty-list fast path: paint the loader immediately without waiting for the
				    virtualized list's initial measure/render cycle. Mirrors the in-list row's
				    markup (MessageRenderer wrapper + ChatRow) so the swap to a real row later
				    causes no visual jump. Virtuoso stays mounted (empty) underneath, so it is
				    already warm when the first real row arrives. */}
				{showEmptyListLoader && (
					<div className="absolute inset-0 overflow-hidden">
						<ChatRow
							inputValue={inputValue}
							isExpanded={false}
							isLast={true}
							lastModifiedMessage={modifiedMessages.at(-1)}
							message={WAITING_ROW}
							onCancelCommand={rowHandlers.onCancelCommand}
							onHeightChange={rowHandlers.onHeightChange}
							onLastRowContentChange={rowHandlers.onLastRowContentChange}
							onSetQuote={rowHandlers.onSetQuote}
							onToggleExpand={rowHandlers.onToggleExpand}
							sendMessageFromChatRow={rowHandlers.sendMessage}
						/>
					</div>
				)}
				<RowStateScope state={state}>
					<Virtuoso
						atBottomStateChange={handleAtBottomStateChange}
						atBottomThreshold={10}
						className="scrollable grow overflow-y-scroll"
						components={virtuosoComponents}
						context={virtuosoContext}
						data={displayedGroupedMessages}
						defaultItemHeight={ESTIMATED_CHAT_ROW_HEIGHT}
						firstItemIndex={firstItemIndex}
						itemContent={(index, row) =>
							row === LOAD_EARLIER_ROW ? (
								<div className="flex flex-col items-center gap-1 px-3 py-2" data-load-earlier>
									<button
										aria-busy={!!loading && !loading.error}
										className="rounded border border-description/30 px-2 py-1 text-xs text-link hover:bg-toolbar-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"
										onClick={loadEarlier}
										type="button">
										{loading && !loading.error
											? "Loading earlier messages…"
											: `Load ${nextCount} earlier ${nextCount === 1 ? "message" : "messages"} · ${earlierCount.toLocaleString()} left`}
									</button>
									{loading?.error && (
										<span className="text-xs text-error" role="status">
											Couldn’t load earlier messages. Try again.
										</span>
									)}
								</div>
							) : (
								itemContent(index - firstItemIndex, row)
							)
						}
						key={listInstance}
						ref={virtuosoRef} // anything lower causes issues with followOutput
						style={{
							scrollbarWidth: "none", // Firefox
							msOverflowStyle: "none", // IE/Edge
							overflowAnchor: "none", // prevent scroll jump when content expands
						}}
						{...viewport}
					/>
				</RowStateScope>
				{(!deferMinimap || readyMinimap === listKey) && (
					<MiniMap
						autoScrollDisabledRef={disableAutoScrollRef}
						earlierTurns={transcriptWindow?.earlierTurns}
						listKey={task.ts}
						messages={modifiedMessages}
						onJump={scrollToIndex}
						onJumpEarlier={onJumpEarlier}
						rows={groupedMessages}
						scrollContainerRef={scrollContainerRef}
						task={earlierCount ? undefined : task}
						turnActive={turnState?.phase === "streaming"}
					/>
				)}
			</div>
		</div>
	)
}
