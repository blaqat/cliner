import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { LOAD_EARLIER_ROW, prependedRowCount, withEarlierMinimapTurns } from "./transcriptWindow"

function row(ts: number): ClineMessage {
	return { ts, type: "say", say: "user_feedback", text: `Question ${ts}` }
}

describe("paged chat list", () => {
	it("uses rendered groups when calculating the offset for prepends", () => {
		const previous = [row(4), [row(5), row(6)], row(7)]
		const next = [LOAD_EARLIER_ROW, row(1), [row(2), row(3)], ...previous, row(8)]
		expect(prependedRowCount(previous, next) - 1).toBe(2)
		expect(prependedRowCount(previous, [row(1), [row(2), row(3)], ...previous]) - 1).toBe(1)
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
