import { isCheckpointAnswerMessage, isUserBubbleMessage } from "@shared/checkpoint-user-message"
import type { ClineMessage, ClineSaySubagentStatus } from "@shared/ExtensionMessage"
import { getMinimapTurns } from "@shared/minimap-turns"
import { findOpenMessageIndex, type OpenMessageTarget } from "@shared/open-message-target"
import { sideThreadAnswer, sideThreadAnswerText, WRAP_UP_PROMPT } from "@shared/sideThreads"
import { isReportRow } from "@shared/subagent-report"
import { isUsageRow, type TranscriptWindowState } from "@shared/transcript-window"

const PAGE_ROWS = 150
const PAGE_BYTES = 768 * 1024

function isTurnStart(rows: ClineMessage[], at: number): boolean {
	return isUserBubbleMessage(rows[at]) && !isCheckpointAnswerMessage(rows, at)
}

export function transcriptPageStart(rows: ClineMessage[], end: number, budget = PAGE_BYTES): number {
	if (end <= 1) return 1
	let minimumStart = end - 1
	// Bookkeeping at the tail should never be the only row in the first page.
	while (minimumStart > 1) {
		const row = rows[minimumStart]
		if (
			row.ask !== "resume_task" &&
			row.ask !== "resume_completed_task" &&
			row.say !== "checkpoint_created" &&
			!isUsageRow(row)
		)
			break
		minimumStart--
	}
	let start = end
	while (start > 1 && end - start < PAGE_ROWS) {
		const size = Buffer.byteLength(JSON.stringify(rows[start - 1])) + 1
		if (start <= minimumStart && size > budget) break
		budget -= size
		start--
	}
	if (start === 1) return start
	for (let i = start; i < end; i++) {
		if (isTurnStart(rows, i)) return i
	}
	// One turn can exceed the budget. Prefer a request or SDK message boundary within it.
	for (let i = start; i < end; i++) {
		const row = rows[i]
		if (
			row.say === "api_req_started" ||
			(row.sdkMessageIndex !== undefined && row.sdkMessageIndex !== rows[i - 1].sdkMessageIndex)
		) {
			return i
		}
	}
	return start
}

function earlierUsageRow({ ts, type, say, text }: ClineMessage): ClineMessage {
	try {
		const { tokensIn, tokensOut, cacheWrites, cacheReads, cost, modelId, providerId, status, tokensBefore, tokensAfter } =
			JSON.parse(text ?? "{}")
		return {
			ts,
			type,
			say,
			text: JSON.stringify({
				tokensIn,
				tokensOut,
				cacheWrites,
				cacheReads,
				cost,
				modelId,
				providerId,
				status,
				tokensBefore,
				tokensAfter,
			}),
		}
	} catch {
		return { ts, type, say }
	}
}

function earlierSubagentRow({ ts, type, say, ask, text }: ClineMessage): ClineMessage {
	if (say !== "subagent") return { ts, type, say, ask, text }
	try {
		const { items } = JSON.parse(text ?? "{}") as ClineSaySubagentStatus
		return {
			ts,
			type,
			say,
			text: JSON.stringify({
				items: items.map(({ childSessionId, index, prompt, access, status }) => ({
					childSessionId,
					index,
					prompt,
					access,
					status,
				})),
			}),
		}
	} catch {
		return { ts, type, say }
	}
}

function earlierProjection(rows: ClineMessage[], start: number) {
	const earlier = rows.slice(1, start)
	const outputs = earlier.filter((row) => row.say === "automation_output")
	const turns = earlier.length ? getMinimapTurns(earlier, earlier, rows[0], false) : []
	const lastUser = [...earlier].reverse().find(isUserBubbleMessage)
	const wrapUpPrompt = lastUser?.text?.trim() === WRAP_UP_PROMPT ? lastUser : undefined
	const wrapUpAnswer = wrapUpPrompt ? sideThreadAnswer(earlier) : undefined
	return {
		earlierIds: earlier.map((row) => row.ts),
		earlierTurns: turns.map(({ index: _index, startIndex: _start, endIndex: _end, streaming: _streaming, ...turn }) => turn),
		earlierUsage: earlier.filter(isUsageRow).map(earlierUsageRow),
		earlierSubagents: earlier
			.filter((row) => row.say === "subagent" || row.say === "use_subagents" || row.ask === "use_subagents")
			.map(earlierSubagentRow),
		earlierWrapUpRows: wrapUpPrompt && [
			wrapUpPrompt,
			...(wrapUpAnswer
				? [{ ts: wrapUpAnswer.ts, type: "say" as const, say: "text" as const, text: sideThreadAnswerText(wrapUpAnswer) }]
				: []),
		],
		earlierHasSubagentReport: earlier.some((row) => isReportRow(row) && !!row.text),
		earlierHasCompletion: earlier.some(
			(row) =>
				row.ask === "completion_result" ||
				row.say === "completion_result" ||
				row.say === "plan_completion_result" ||
				row.ask === "plan_mode_respond",
		),
		earlierAutomationOutputs: outputs.length,
		lastEarlierAutomationOutputTs: outputs.at(-1)?.ts,
	}
}

/**
 * Tracks the oldest row requested in the current focus. Row IDs survive inserts during a turn, and
 * also epoch bumps (a send, resume, cancel or restore), so pages the reader loaded stay loaded.
 */
export class TranscriptWindow {
	private focus?: { threadId: string; beforeTs?: number }
	private prefix?: { rows: ClineMessage[]; projection: ReturnType<typeof earlierProjection>; nextCount: number }

	clear(): void {
		this.focus = undefined
		this.prefix = undefined
	}

	/** The pages loaded so far, to carry a thread's window between the focused view and a pane. */
	exportFocus(): { threadId: string; beforeTs?: number } | undefined {
		return this.focus && { ...this.focus }
	}

	/**
	 * Lets go of the rows before the window (kept to tell whether they changed). A saved thread's
	 * rows are read again whenever its history changes, so keeping them only holds memory.
	 */
	forgetRows(): void {
		this.prefix = undefined
	}

	/** Starts from pages another window loaded (see {@link exportFocus}). */
	importFocus(focus: { threadId: string; beforeTs?: number } | undefined): void {
		this.focus = focus && { ...focus }
		this.prefix = undefined
	}

	private getStart(threadId: string, rows: ClineMessage[]): number {
		const previous = this.focus
		if (previous?.threadId === threadId) {
			if (previous.beforeTs === undefined) return 1
			// The first loaded row can be gone after an edit or restore. Only then start over.
			const index = rows.findIndex((row) => row.ts === previous.beforeTs)
			if (index >= 1) return index
		}
		const headBytes = rows[0] ? Buffer.byteLength(JSON.stringify(rows[0])) : 0
		const start = transcriptPageStart(rows, rows.length, PAGE_BYTES - headBytes)
		this.setStart(threadId, rows, start)
		return start
	}

	private setStart(threadId: string, rows: ClineMessage[], start: number): void {
		this.focus = { threadId, beforeTs: start > 1 ? rows[start]?.ts : undefined }
		this.prefix = undefined
	}

	project(threadId: string, rows: ClineMessage[]): { clineMessages: ClineMessage[]; transcriptWindow: TranscriptWindowState } {
		const start = this.getStart(threadId, rows)
		const prefix = this.prefix
		if (!prefix || prefix.rows.length !== start || !prefix.rows.every((row, index) => row === rows[index])) {
			this.prefix = {
				rows: rows.slice(0, start),
				projection: earlierProjection(rows, start),
				nextCount: start - transcriptPageStart(rows, start),
			}
		}
		const { projection, nextCount } = this.prefix!
		const firstUser = start > 1 ? rows.findIndex((row, index) => index >= start && row.say === "user_feedback") : -1
		return {
			clineMessages: start === 1 ? rows : [rows[0], ...rows.slice(start)],
			transcriptWindow: {
				threadId,
				start,
				beforeTs: start > 1 ? rows[start]?.ts : undefined,
				nextCount,
				...projection,
				boundaryAnswerTs: firstUser >= 0 && isCheckpointAnswerMessage(rows, firstUser) ? rows[firstUser].ts : undefined,
			},
		}
	}

	load(
		threadId: string,
		rows: ClineMessage[],
		request: { beforeTs?: number; targetTs?: number; link?: OpenMessageTarget },
	): number | undefined {
		const start = this.getStart(threadId, rows)
		if (request.targetTs !== undefined || request.link) {
			const index = request.link
				? findOpenMessageIndex(rows, request.link)
				: rows.findIndex((row) => row.ts === request.targetTs)
			if (index < 0) return undefined
			// The task row always comes with the window; reaching it must not load the whole thread.
			if (index > 0 && index < start) {
				// Bring in a complete turn so a linked row has its prompt and nearby context.
				let targetStart = index
				while (targetStart > 1 && !isTurnStart(rows, targetStart)) targetStart--
				this.setStart(threadId, rows, Math.min(targetStart, start))
			}
			return rows[index].ts
		}
		// A repeated request for the same page is harmless, even if a state post is still in flight.
		if (start > 1 && rows[start]?.ts === request.beforeTs) {
			this.setStart(threadId, rows, transcriptPageStart(rows, start))
		}
		return undefined
	}
}
