import { combineApiRequests } from "@shared/combineApiRequests"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { getApiMetrics, getCostBreakdown, getLastApiReqTotalTokens } from "@shared/getApiMetrics"
import { isUsageRow } from "@shared/transcript-window"
import { describe, expect, it } from "vitest"
import { TranscriptWindow, transcriptPageStart } from "./transcript-window"

function row(ts: number, say: ClineMessage["say"] = "text", text = "row"): ClineMessage {
	return { ts, type: "say", say, text }
}

function transcript(turns: number, length: number): ClineMessage[] {
	return [
		row(1, "task", "First question"),
		...Array.from({ length: turns * length }, (_, i) => row(i + 2, i % length === 0 ? "user_feedback" : "text")),
		{ ts: turns * length + 2, type: "ask", ask: "resume_completed_task" },
	]
}

describe("transcript window", () => {
	it("includes the task header, a whole recent turn and the resume ask", () => {
		const rows = transcript(30, 8)
		const view = new TranscriptWindow().project("thread", rows)
		expect(view.transcriptWindow.start).toBe(97)
		expect(view.clineMessages[0]).toBe(rows[0])
		expect(view.clineMessages[1].say).toBe("user_feedback")
		expect(view.clineMessages.at(-1)?.ask).toBe("resume_completed_task")
		expect(view.transcriptWindow.earlierTurns).toHaveLength(13)
	})

	it("caps JSON size, using byte length and preferring a turn boundary", () => {
		const rows = [
			row(1, "task"),
			row(2, "user_feedback"),
			row(3, "text", "学".repeat(100)),
			row(4, "user_feedback"),
			row(5, "text", "学".repeat(100)),
		]
		expect(transcriptPageStart(rows, rows.length, 600)).toBe(3)
	})

	it("retains the latest indivisible row even when it exceeds the budget", () => {
		const rows = [row(1, "task"), row(2, "user_feedback"), row(3, "text", "学".repeat(100))]
		expect(transcriptPageStart(rows, rows.length, 100)).toBe(2)
	})

	it("prepends current rows without moving the tail and treats retrying the same page as a no-op", () => {
		const rows = transcript(60, 9)
		const window = new TranscriptWindow()
		const initial = window.project("thread", rows)
		const { beforeTs } = initial.transcriptWindow
		rows[300] = { ...rows[300], text: "Edited since open", seq: 3 }
		window.load("thread", rows, { beforeTs })
		const expanded = window.project("thread", rows)
		expect(expanded.transcriptWindow.start).toBe(initial.transcriptWindow.start - initial.transcriptWindow.nextCount)
		expect(expanded.clineMessages).toContain(rows[300])
		expect(expanded.clineMessages.slice(-initial.clineMessages.length + 1)).toEqual(initial.clineMessages.slice(1))
		window.load("thread", rows, { beforeTs })
		expect(window.project("thread", rows).transcriptWindow.start).toBe(expanded.transcriptWindow.start)
	})

	it("keeps loaded pages across a send, and starts over only when the first loaded row is gone", () => {
		// A short new task: everything is loaded, nothing is windowed.
		const rows = transcript(4, 6)
		const window = new TranscriptWindow()
		expect(window.project("thread", rows).transcriptWindow.start).toBe(1)
		// The task grows past a page. A send bumps the epoch, which used to window it again.
		rows.splice(-1, 1, ...transcript(60, 9).slice(rows.length - 1))
		expect(rows.length).toBeGreaterThan(300)
		const grown = window.project("thread", rows)
		expect(grown.transcriptWindow.start).toBe(1)
		expect(grown.clineMessages).toBe(rows)

		// Pages the reader loaded stay loaded after the next send.
		const long = transcript(60, 9)
		const paged = new TranscriptWindow()
		const { beforeTs } = paged.project("thread", long).transcriptWindow
		paged.load("thread", long, { beforeTs })
		const loaded = paged.project("thread", long).transcriptWindow.start
		long.push(row(10_000, "user_feedback"), row(10_001))
		expect(paged.project("thread", long).transcriptWindow.start).toBe(loaded)

		// A restore that removes the first loaded row falls back to a fresh tail window.
		const restored = long.filter((message) => message.ts !== long[loaded].ts)
		const fresh = new TranscriptWindow().project("thread", restored).transcriptWindow.start
		expect(paged.project("thread", restored).transcriptWindow.start).toBe(fresh)
	})

	it("loads through a minimap or message-link target, including the turn's prompt", () => {
		const rows = transcript(50, 6)
		rows[18] = { ...rows[18], sdkMessageIndex: 3 }
		const window = new TranscriptWindow()
		const initial = window.project("thread", rows)
		expect(initial.clineMessages).not.toContain(rows[18])
		expect(window.load("thread", rows, { link: { messageIndex: 3, text: "row" } })).toBe(rows[18].ts)
		expect(window.project("thread", rows).clineMessages[1]).toBe(rows[13])
	})

	it("answers a jump to the task row without loading the whole thread", () => {
		const rows = transcript(50, 6)
		const window = new TranscriptWindow()
		const initial = window.project("thread", rows)
		expect(window.load("thread", rows, { targetTs: rows[0].ts })).toBe(rows[0].ts)
		expect(window.load("thread", rows, { link: { messageIndex: 0, text: "First question" } })).toBe(rows[0].ts)
		const after = window.project("thread", rows)
		expect(after.transcriptWindow.start).toBe(initial.transcriptWindow.start)
		expect(after.clineMessages).toEqual(initial.clineMessages)
	})

	it("preserves usage totals and the latest context usage across the window", () => {
		const rows = transcript(50, 6)
		rows[2] = row(3, "api_req_started", JSON.stringify({ request: "large private request", modelId: "alpha" }))
		rows[3] = row(4, "api_req_finished", JSON.stringify({ tokensIn: 1_000, tokensOut: 200, cacheReads: 80, cost: 0.2 }))
		rows[4] = row(5, "subagent_usage", JSON.stringify({ cost: 0.05, tokensIn: 100 }))
		rows[295] = row(296, "compaction", JSON.stringify({ status: "completed", tokensBefore: 1_200, tokensAfter: 600 }))
		const { clineMessages, transcriptWindow } = new TranscriptWindow().project("thread", rows)
		const expected = combineApiRequests(rows)
		const actual = combineApiRequests([...transcriptWindow.earlierUsage, ...clineMessages.filter(isUsageRow)])
		expect(getApiMetrics(actual)).toEqual(getApiMetrics(expected))
		expect(getCostBreakdown(actual)).toEqual(getCostBreakdown(expected))
		expect(getLastApiReqTotalTokens(actual)).toBe(getLastApiReqTotalTokens(expected))
		expect(JSON.stringify(transcriptWindow.earlierUsage)).not.toContain("private request")
	})

	it("keeps older automation counts and subagent anchors in the summary", () => {
		const rows = transcript(40, 6)
		rows[2] = row(3, "automation_output", "large output")
		rows[3] = row(
			4,
			"subagent",
			JSON.stringify({ items: [{ index: 1, prompt: "Check tests", status: "completed", result: "Large report" }] }),
		)
		const { clineMessages, transcriptWindow } = new TranscriptWindow().project("thread", rows)
		expect(clineMessages).not.toContain(rows[2])
		expect(transcriptWindow.earlierAutomationOutputs).toBe(1)
		expect(transcriptWindow.lastEarlierAutomationOutputTs).toBe(3)
		expect(transcriptWindow.earlierSubagents[0]).toMatchObject({ ts: 4, say: "subagent" })
		expect(transcriptWindow.earlierSubagents[0].text).toContain("Check tests")
		expect(transcriptWindow.earlierSubagents[0].text).not.toContain("Large report")
		expect(transcriptWindow.earlierHasSubagentReport).toBe(true)
	})
})

describe("TranscriptWindow hand-off", () => {
	it("a window started from another's focus keeps the earlier pages that one loaded", () => {
		const rows = Array.from(
			{ length: 400 },
			(_, index) => ({ ts: index + 1, type: "say", say: "text", text: `row ${index}` }) as never,
		)
		const focused = new TranscriptWindow()
		const first = focused.project("thread", rows)
		focused.load("thread", rows, { beforeTs: first.transcriptWindow.beforeTs })
		const loaded = focused.project("thread", rows)
		expect(loaded.transcriptWindow.start).toBeLessThan(first.transcriptWindow.start)
		const pane = new TranscriptWindow()
		pane.importFocus(focused.exportFocus())
		expect(pane.project("thread", rows).transcriptWindow.start).toBe(loaded.transcriptWindow.start)
	})
})
