import type { ClineMessage } from "@shared/ExtensionMessage"
import type { TurnFile, TurnFiles } from "@shared/turn-files"
import { diffLines } from "diff"
import { isCheckpointRunUserMessage } from "@/sdk/sdk-checkpoints"
import { type SdkUserMessage, visibleSdkUserOrdinalAt } from "@/sdk/sdk-user-message-mapping"
import type { ContentChange, EditTurn } from "./engine"

/**
 * Each response's net change per file, keyed by the chat's user message that started it. A run a
 * hidden prompt started (a mode switch's continuation, a resume) joins the response before it.
 * Every response is listed, including ones that changed nothing, so the chat knows where each ends.
 */
export function changesByResponse(
	turns: EditTurn[],
	sdkMessages: SdkUserMessage[],
	clineMessages: ClineMessage[],
): Map<number, ContentChange[]> {
	// The chat's user messages that start a run, in order (answers to a question don't).
	const starts = clineMessages.filter((_, index) => isCheckpointRunUserMessage(clineMessages, index)).map((m) => m.ts)
	const responses = new Map<number, Map<string, ContentChange>>(starts.map((ts) => [ts, new Map()]))
	for (const turn of turns) {
		if (turn.startIndex === undefined) continue
		const ordinal = visibleSdkUserOrdinalAt(sdkMessages, turn.startIndex)
		const files = ordinal > 0 ? responses.get(starts[ordinal - 1]) : undefined
		if (!files) continue
		for (const change of turn.changes) {
			const first = files.get(change.filePath)
			files.set(
				change.filePath,
				first ? { ...change, before: first.before, beforeExists: first.beforeExists, turnId: first.turnId } : change,
			)
		}
	}
	const result = new Map<number, ContentChange[]>()
	for (const [ts, files] of responses) {
		result.set(
			ts,
			[...files.values()].filter((change) => change.before !== change.after || change.beforeExists !== change.afterExists),
		)
	}
	return result
}

function lineCount(value: string): number {
	if (!value) return 0
	return value.split("\n").length - (value.endsWith("\n") ? 1 : 0)
}

/** "+added −removed" for one change, by line. */
export function turnFile(change: ContentChange): TurnFile {
	const status = !change.beforeExists ? "added" : !change.afterExists ? "deleted" : "modified"
	if (change.before.includes("\0") || change.after.includes("\0"))
		return { path: change.path, added: 0, removed: 0, status, binary: true }
	let added = 0
	let removed = 0
	for (const part of diffLines(change.before, change.after)) {
		if (part.added) added += part.count ?? lineCount(part.value)
		else if (part.removed) removed += part.count ?? lineCount(part.value)
	}
	return { path: change.path, added, removed, status }
}

export function turnFilesList(responses: Map<number, ContentChange[]>): TurnFiles[] {
	return [...responses].map(([ts, changes]) => ({
		ts,
		files: changes.map(turnFile).sort((a, b) => a.path.localeCompare(b.path)),
	}))
}
