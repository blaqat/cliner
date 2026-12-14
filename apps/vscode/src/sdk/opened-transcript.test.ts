import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { openedTranscript } from "./opened-transcript"

const say = (ts: number, text: string, extra: Partial<ClineMessage> = {}): ClineMessage => ({
	ts,
	type: "say",
	say: "text",
	text,
	...extra,
})
const keep = (rows: ClineMessage[]) => rows

describe("openedTranscript", () => {
	it("keeps one row per ts, in its first place with its latest content", () => {
		const { rows } = openedTranscript({
			rawMessages: [
				say(1, "task"),
				say(3, "first batch", { say: "subagent" }),
				say(4, "next"),
				say(3, "second batch", { say: "subagent" }),
			],
			isLegacyTask: false,
			sessionStatus: "completed",
			historyItem: {},
			finalize: keep,
			now: () => 100,
		})
		expect(rows.map((row) => `${row.ts}:${row.text}`)).toEqual(["1:task", "3:second batch", "4:next", "100:"])
	})

	it("ends a completed thread on Resume completed, and an interrupted one on Resume", () => {
		const completed = openedTranscript({
			rawMessages: [say(1, "task")],
			isLegacyTask: false,
			sessionStatus: "completed",
			historyItem: {},
			finalize: keep,
			now: () => 50,
		})
		expect(completed).toMatchObject({ phase: "completed", anchorTs: 50 })
		expect(completed.rows.at(-1)).toMatchObject({ type: "ask", ask: "resume_completed_task" })
		const interrupted = openedTranscript({
			rawMessages: [say(1, "task")],
			isLegacyTask: false,
			sessionStatus: "failed",
			historyItem: {},
			finalize: keep,
			now: () => 60,
		})
		expect(interrupted).toMatchObject({ phase: "resumable", anchorTs: 60 })
	})

	it("adds no Resume to a subagent or an automation, and nothing to an empty thread", () => {
		const rawMessages = [say(1, "task")]
		for (const historyItem of [{ isSubagent: true }, { automation: { runId: "r" } as never }]) {
			const opened = openedTranscript({ rawMessages, isLegacyTask: false, historyItem, finalize: keep })
			expect(opened).toEqual({ rows: rawMessages, phase: "idle" })
		}
		expect(openedTranscript({ rawMessages: [], isLegacyTask: false, historyItem: {}, finalize: keep })).toEqual({
			rows: [],
			phase: "idle",
		})
	})

	it("runs the rows through finalize first", () => {
		const { rows } = openedTranscript({
			rawMessages: [say(1, "task", { partial: true })],
			isLegacyTask: false,
			sessionStatus: "completed",
			historyItem: {},
			finalize: (messages) => messages.map(({ partial: _partial, ...row }) => row as ClineMessage),
			now: () => 9,
		})
		expect(rows[0].partial).toBeUndefined()
	})
})
