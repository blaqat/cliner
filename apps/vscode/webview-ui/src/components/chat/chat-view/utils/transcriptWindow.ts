import type { ClineMessage } from "@shared/ExtensionMessage"
import type { MinimapTurn } from "@shared/minimap-turns"
import type { EarlierTurn } from "@shared/transcript-window"

type ChatRow = ClineMessage | ClineMessage[]

function firstMessage(row: ChatRow | undefined): ClineMessage | undefined {
	return Array.isArray(row) ? row[0] : row
}

/**
 * How far the first shared row moved, counted in rendered groups (several messages can share one
 * Virtuoso item): positive when rows were added at the head, negative when rows left it. Row 0 is
 * the Load row or the task bubble, which swap with each other, so neither list's row 0 anchors.
 * Undefined when the lists share no row.
 */
export function headRowShift(previous: ChatRow[], next: ChatRow[]): number | undefined {
	const anchors = new Map<number, number>()
	previous.forEach((row, index) => {
		const ts = firstMessage(row)?.ts
		if (index > 0 && ts !== undefined && !anchors.has(ts)) anchors.set(ts, index)
	})
	for (let index = 1; index < next.length; index++) {
		const anchor = anchors.get(firstMessage(next[index])?.ts as number)
		if (anchor !== undefined) return index - anchor
	}
	return undefined
}

/** Whether both lists start with the same row (the same Load row, or the same first message). */
function sameHead(previous: ChatRow[], next: ChatRow[]): boolean {
	const a = firstMessage(previous[0])
	const b = firstMessage(next[0])
	return !!a && !!b && a.ts === b.ts
}

/** Paged lists start high so earlier pages can be prepended without going below zero. */
export const FIRST_PAGED_ITEM_INDEX = 1_000_000_000

export interface ChatListPosition {
	taskTs: number
	epoch?: number
	start: number
	firstIndex: number
	/** Bumped to remount the list when its rows can't be lined up with the previous ones. */
	generation: number
	rows: ChatRow[]
}

/**
 * Virtuoso's firstItemIndex for the next render. Rows added at the head lower it and rows that left
 * the head raise it by the same number, so every remaining row keeps its index, measured height and
 * place on screen. A list that can't be lined up gets a fresh index and is remounted.
 */
export function nextChatListPosition(
	previous: ChatListPosition | undefined,
	next: Pick<ChatListPosition, "taskTs" | "epoch" | "start" | "rows">,
): ChatListPosition & { headChanged: boolean } {
	const fresh = next.start > 1 ? FIRST_PAGED_ITEM_INDEX : 0
	if (previous?.taskTs !== next.taskTs) return { ...next, firstIndex: fresh, generation: 0, headChanged: false }
	if (previous.start === next.start && (previous.epoch === next.epoch || sameHead(previous.rows, next.rows))) {
		// A new epoch alone (the thread focused again, or its pane switching between the host's view and the
		// live one) starts the window at the same row: every row keeps its index, and the list stays mounted.
		return { ...next, firstIndex: previous.firstIndex, generation: previous.generation, headChanged: false }
	}
	const shift = headRowShift(previous.rows, next.rows)
	if (shift === undefined || previous.firstIndex - shift < 0) {
		return { ...next, firstIndex: fresh, generation: previous.generation + 1, headChanged: true }
	}
	return { ...next, firstIndex: previous.firstIndex - shift, generation: previous.generation, headChanged: shift !== 0 }
}

export function withEarlierMinimapTurns(earlier: EarlierTurn[], loaded: MinimapTurn[], messages: ClineMessage[]): MinimapTurn[] {
	if (!earlier.length) return loaded
	const turns = earlier.map((turn, i) => {
		const index = i - earlier.length
		return {
			...turn,
			index,
			startIndex: index,
			endIndex: index,
			streaming: false,
			attention: turn.attention === "error" ? turn.attention : undefined,
		}
	})
	const first = loaded[0]
	const firstMessage = first && messages.find((message) => message.ts === first.ts)
	const preceding = turns.at(-1)
	if (first && firstMessage?.say !== "user_feedback" && preceding) {
		// A long turn can cross the window edge. Its earlier strip still owns the visible reply.
		Object.assign(preceding, {
			endIndex: first.endIndex,
			reply: first.reply ?? preceding.reply,
			replyKind: first.reply ? first.replyKind : preceding.replyKind,
			tools: preceding.tools + first.tools,
			errors: preceding.errors + first.errors,
			attention: first.attention,
			streaming: first.streaming,
		})
		return [...turns, ...loaded.slice(1)]
	}
	return [...turns, ...loaded]
}

export const LOAD_EARLIER_ROW: ClineMessage = { ts: Number.MIN_SAFE_INTEGER + 1, type: "say" }
