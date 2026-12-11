import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import {
	type ChatListPosition,
	FIRST_PAGED_ITEM_INDEX,
	headRowShift,
	LOAD_EARLIER_ROW,
	nextChatListPosition,
	withEarlierMinimapTurns,
} from "./transcriptWindow"

function row(ts: number): ClineMessage {
	return { ts, type: "say", say: "user_feedback", text: `Question ${ts}` }
}

describe("paged chat list", () => {
	it("uses rendered groups when calculating the offset for prepends", () => {
		const loaded = [row(4), [row(5), row(6)], row(7)]
		const previous = [LOAD_EARLIER_ROW, ...loaded]
		const next = [LOAD_EARLIER_ROW, row(1), [row(2), row(3)], ...loaded, row(8)]
		expect(headRowShift(previous, next)).toBe(2)
		// The last page: the task bubble takes the Load row's place.
		expect(headRowShift(previous, [row(1), [row(2), row(3)], ...loaded])).toBe(1)
		expect(headRowShift(previous, [LOAD_EARLIER_ROW, row(9)])).toBeUndefined()
	})

	describe("Virtuoso's first item index", () => {
		const task = row(1)
		const at = (previous: ChatListPosition | undefined, start: number, rows: ChatListPosition["rows"], epoch = 1) =>
			nextChatListPosition(previous, { taskTs: task.ts, epoch, start, rows })

		it("raises the index when rows leave the head, so a later prepend never goes below zero", () => {
			// A new task, not windowed. After a send the host windows it: rows 2 and 3 leave the head.
			const open = at(undefined, 1, [task, row(2), row(3), row(4), row(5)])
			expect(open.firstIndex).toBe(0)
			const windowed = at(open, 4, [LOAD_EARLIER_ROW, row(4), row(5), row(6)], 2)
			expect(windowed).toMatchObject({ firstIndex: 2, generation: 0, headChanged: true })
			// Load earlier brings them back, at the indexes they had.
			const all = at(windowed, 1, [task, row(2), row(3), row(4), row(5), row(6)], 2)
			expect(all).toMatchObject({ firstIndex: 0, generation: 0 })
		})

		it("keeps the index across a send that leaves the loaded rows alone", () => {
			const open = at(undefined, 5, [LOAD_EARLIER_ROW, row(5), row(6)])
			expect(open.firstIndex).toBe(FIRST_PAGED_ITEM_INDEX)
			const prepended = at(open, 3, [LOAD_EARLIER_ROW, row(3), row(4), row(5), row(6)])
			expect(prepended).toMatchObject({ firstIndex: FIRST_PAGED_ITEM_INDEX - 2, headChanged: true })
			const sent = at(prepended, 3, [LOAD_EARLIER_ROW, row(3), row(4), row(5), row(6), row(7)], 2)
			expect(sent).toMatchObject({ firstIndex: FIRST_PAGED_ITEM_INDEX - 2, generation: 0, headChanged: false })
		})

		it("keeps the list across a new epoch that starts at the same row, even one with nothing to line up", () => {
			// A thread still waiting on its first reply has one row: nothing after row 0 to line up by. A new
			// epoch (its pane switching between the host's view and the live one) must not remount it.
			const waiting = at(undefined, 1, [task], 1)
			expect(at(waiting, 1, [task], 7)).toMatchObject({ firstIndex: 0, generation: 0, headChanged: false })
			const windowed = at(undefined, 5, [LOAD_EARLIER_ROW, row(5), row(6)], 1)
			expect(at(windowed, 5, [LOAD_EARLIER_ROW, row(5), row(6)], 3)).toMatchObject({
				firstIndex: FIRST_PAGED_ITEM_INDEX,
				generation: 0,
			})
		})

		it("gives a list it can't line up a fresh index and a new instance", () => {
			const open = at(undefined, 5, [LOAD_EARLIER_ROW, row(5), row(6)])
			const replaced = at(open, 9, [LOAD_EARLIER_ROW, row(9), row(10)], 2)
			expect(replaced).toMatchObject({ firstIndex: FIRST_PAGED_ITEM_INDEX, generation: 1, headChanged: true })
			// Rows prepended to a list that starts at zero would need a negative index.
			const small = at(undefined, 1, [task, row(5)])
			const below = at(small, 3, [LOAD_EARLIER_ROW, row(3), row(4), row(5)], 2)
			expect(below).toMatchObject({ firstIndex: FIRST_PAGED_ITEM_INDEX, generation: 1 })
		})
	})

	it("keeps older minimap strips, with row indexes only for loaded prompts", () => {
		const earlier = { ts: 1, prompt: "Earlier question", replyKind: "agent" as const, tools: 0, errors: 0 }
		const loaded = { ...earlier, ts: 9, index: 1, startIndex: 1, endIndex: 2, streaming: false }
		expect(withEarlierMinimapTurns([earlier], [loaded], [row(9)])).toMatchObject([
			{ ts: 1, index: -1, prompt: "Earlier question" },
			{ ts: 9, index: 1 },
		])
	})
})
