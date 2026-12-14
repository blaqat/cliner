import type { ClineMessage } from "@shared/ExtensionMessage"
import { isUserBubbleMessage } from "./messageUtils"

type ChatRow = ClineMessage | ClineMessage[]

/**
 * A row the pinned prompt can show: a user bubble. A subagent's update arrives as a user message
 * but renders as an update card, so it's not a prompt.
 */
export function isPinnablePrompt(row: ChatRow | undefined): row is ClineMessage {
	return (
		!!row &&
		!Array.isArray(row) &&
		isUserBubbleMessage(row) &&
		!row.text?.trim().startsWith("<subagent_update") &&
		!!(row.text?.trim() || row.images?.length || row.files?.length)
	)
}

/** A rendered list row: its index in the list's data and where its bottom edge is on screen. */
export interface RenderedRow {
	index: number
	bottom: number
}

/**
 * The first row the reader hasn't scrolled past: rows above it ended above `line` (the pinned
 * prompt's bottom edge). Undefined when no row is rendered.
 */
export function firstRowNotPassed(rendered: RenderedRow[], line: number): number | undefined {
	let first: number | undefined
	let lastPassed: number | undefined
	for (const row of rendered) {
		if (row.bottom < line) lastPassed = Math.max(lastPassed ?? row.index, row.index)
		else first = Math.min(first ?? row.index, row.index)
	}
	return first ?? (lastPassed === undefined ? undefined : lastPassed + 1)
}

/**
 * The prompt to pin: the latest prompt among the rows scrolled past. Rows are counted by their
 * place in the list, not by which bubbles happen to be rendered, so a long reply whose prompt is
 * no longer mounted still pins that prompt. `earlier` is the last prompt before the loaded rows.
 */
export function pinnedPrompt(rows: readonly ChatRow[], firstNotPassed: number, earlier?: ClineMessage): ClineMessage | null {
	for (let index = Math.min(firstNotPassed, rows.length) - 1; index >= 0; index--) {
		const row = rows[index]
		if (isPinnablePrompt(row)) return row
	}
	return earlier ?? null
}
