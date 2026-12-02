import type { ClineMessage } from "@shared/ExtensionMessage"
import type { MinimapTurn } from "@shared/minimap-turns"
import type { EarlierTurn } from "@shared/transcript-window"

type ChatRow = ClineMessage | ClineMessage[]

function firstMessage(row: ChatRow | undefined): ClineMessage | undefined {
	return Array.isArray(row) ? row[0] : row
}

/** Count rendered groups, since several transcript messages can share one Virtuoso item. */
export function prependedRowCount(previous: ChatRow[], next: ChatRow[]): number {
	const anchors = new Map(previous.map((row, index) => [firstMessage(row)?.ts, index]))
	for (const [index, row] of next.entries()) {
		const anchor = anchors.get(firstMessage(row)?.ts)
		if (anchor !== undefined) return Math.max(0, index - anchor)
	}
	return 0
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
