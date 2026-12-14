import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { firstRowNotPassed, isPinnablePrompt, pinnedPrompt } from "./pinnedPrompt"

const prompt = (ts: number, text = `prompt ${ts}`): ClineMessage => ({ ts, type: "say", say: "user_feedback", text })
const reply = (ts: number): ClineMessage => ({ ts, type: "say", say: "text", text: `reply ${ts}` })

describe("pinned prompt", () => {
	describe("firstRowNotPassed", () => {
		it("counts a row whose bottom is still under the header as passed", () => {
			// Header bottom at 32: row 1 ends at 20, under the header, so row 2 is the first one in view.
			expect(
				firstRowNotPassed(
					[
						{ index: 0, bottom: -100 },
						{ index: 1, bottom: 20 },
						{ index: 2, bottom: 300 },
					],
					32,
				),
			).toBe(2)
		})

		it("goes by list index, not by the order rows are in the DOM", () => {
			expect(
				firstRowNotPassed(
					[
						{ index: 7, bottom: 500 },
						{ index: 5, bottom: -10 },
						{ index: 6, bottom: 40 },
					],
					32,
				),
			).toBe(6)
		})

		it("is the row after the last one when every rendered row is passed, and undefined with none", () => {
			expect(firstRowNotPassed([{ index: 3, bottom: 0 }], 32)).toBe(4)
			expect(firstRowNotPassed([], 32)).toBeUndefined()
		})
	})

	describe("pinnedPrompt", () => {
		it("pins the prompt of the reply being read, however far above it is", () => {
			const rows = [prompt(1), reply(2), prompt(3), ...Array.from({ length: 40 }, (_, i) => reply(10 + i)), prompt(99)]
			expect(pinnedPrompt(rows, 30)?.ts).toBe(3)
		})

		it("uses the prompt before the loaded rows only when no loaded prompt is passed", () => {
			const earlier = prompt(0, "earlier")
			expect(pinnedPrompt([reply(1), reply(2), prompt(3), reply(4)], 2, earlier)?.ts).toBe(0)
			expect(pinnedPrompt([reply(1), reply(2), prompt(3), reply(4)], 4, earlier)?.ts).toBe(3)
			expect(pinnedPrompt([reply(1)], 1)).toBeNull()
		})

		it("skips subagent updates, groups and empty messages", () => {
			const update: ClineMessage = {
				ts: 5,
				type: "say",
				say: "user_feedback",
				text: '<subagent_update id="a">done</subagent_update>',
			}
			const group = [{ ts: 6, type: "say", say: "user_feedback", text: "inside a group" }] as ClineMessage[]
			const empty: ClineMessage = { ts: 7, type: "say", say: "user_feedback", text: "  " }
			expect(pinnedPrompt([prompt(1), reply(2), update, group, empty, reply(8)], 6)?.ts).toBe(1)
		})

		it("pins a prompt sent with only attachments", () => {
			const images: ClineMessage = {
				ts: 4,
				type: "say",
				say: "user_feedback",
				text: "",
				images: ["data:image/png;base64,AA"],
			}
			expect(isPinnablePrompt(images)).toBe(true)
		})

		it("pins the thread's first message", () => {
			const task: ClineMessage = { ts: 1, type: "say", say: "task", text: "build it" }
			expect(pinnedPrompt([task, reply(2), reply(3)], 2)?.ts).toBe(1)
		})
	})
})
