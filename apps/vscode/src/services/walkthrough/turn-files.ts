import { setImmediate } from "node:timers/promises"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { TurnFile, TurnFiles } from "@shared/turn-files"
import { diffLines } from "diff"
import { isCheckpointRunUserMessage } from "@/sdk/sdk-checkpoints"
import { isVisibleSdkUserMessage } from "@/sdk/sdk-user-message-mapping"
import {
	type CollectionInput,
	canonicalPath,
	checkpointRef,
	collectResponseChanges,
	git,
	type JournalEdit,
	type ResponseBoundary,
	resolveRoots,
	transcriptTurns,
} from "./collection"
import { type ContentChange, hash } from "./engine"

interface ResponseInput extends ResponseBoundary {
	ts: number
	edits: JournalEdit[]
}

function responseInputs(input: CollectionInput, rows: ClineMessage[]): ResponseInput[] {
	const starts = rows.filter((_, index) => isCheckpointRunUserMessage(rows, index)).map((row) => row.ts)
	const responses = starts.map((ts): ResponseInput => ({ ts, edits: [], compareWithCurrent: false }))
	const { turns, toolTurns } = transcriptTurns(input.messages, input.runSpans, false)
	const startsByRun = new Map(input.checkpoints.map((checkpoint) => [checkpoint.runCount, checkpointRef(checkpoint)]))
	const endsByRun = new Map(input.endCheckpoints?.map((checkpoint) => [checkpoint.runCount, checkpointRef(checkpoint)]))
	const checkpoints = [...startsByRun].sort(([a], [b]) => a - b)
	const responseByTurn = new Map<string, ResponseInput>()

	let messageIndex = 0
	let visible = 0
	let startRef: string | undefined
	let checkpointIndex = 0
	for (const [index, turn] of turns.entries()) {
		const run = Number(turn.id.slice(4))
		while (messageIndex <= turn.startIndex!) {
			if (isVisibleSdkUserMessage(input.messages[messageIndex++])) visible++
		}
		while (checkpointIndex < checkpoints.length && checkpoints[checkpointIndex][0] <= run) {
			startRef = checkpoints[checkpointIndex++][1]
		}
		const response = responses[visible - 1]
		if (!response) continue
		if (index === 0 || responseByTurn.get(turns[index - 1].id) !== response) response.before = startRef
		responseByTurn.set(turn.id, response)
		const next = turns[index + 1]
		// Prefer a recorded finish so edits between responses do not move its boundary. Older
		// responses use the next response's starting checkpoint. Hidden runs overwrite this
		// provisional boundary as they extend the same visible response.
		response.after = endsByRun.get(run) ?? (next && startsByRun.get(Number(next.id.slice(4))))
		response.compareWithCurrent = !next && !response.after
	}

	for (const edit of input.edits) {
		const turnId = toolTurns.get(edit.toolCallId)
		if (turnId) responseByTurn.get(turnId)?.edits.push(edit)
	}
	return responses
}

const MAX_DIFF_CHARS = 128 * 1024
const MAX_DIFF_EDIT_LENGTH = 400
const MAX_CACHED_THREADS = 4

function lineCount(value: string): number {
	if (!value) return 0
	return value.split("\n").length - (value.endsWith("\n") ? 1 : 0)
}

/** "+added −removed" for one change, by line. */
export function turnFile(change: ContentChange): TurnFile {
	const status = !change.beforeExists ? "added" : !change.afterExists ? "deleted" : "modified"
	const file: TurnFile = { path: change.path, added: 0, removed: 0, status }
	if (change.before.includes("\0") || change.after.includes("\0")) return { ...file, binary: true }
	if (change.before.length + change.after.length > MAX_DIFF_CHARS) return { ...file, countsUnavailable: "large" }
	if (!change.before || !change.after) {
		return { ...file, added: lineCount(change.after), removed: lineCount(change.before) }
	}
	const parts = diffLines(change.before, change.after, { maxEditLength: MAX_DIFF_EDIT_LENGTH })
	if (!parts) return { ...file, countsUnavailable: "complex" }
	for (const part of parts) {
		if (part.added) file.added += part.count ?? lineCount(part.value)
		else if (part.removed) file.removed += part.count ?? lineCount(part.value)
	}
	return file
}

type CacheEntry = {
	key: string
	files: Promise<TurnFile[]>
}

function responseKey(response: ResponseInput): string {
	return hash([response.ts, response.before ?? null, response.after ?? null, response.compareWithCurrent, response.edits])
}

export class TurnFilesCollector {
	private readonly threads = new Map<string, { rootsKey: string; responses: Map<number, CacheEntry> }>()

	async list(input: CollectionInput, rows: ClineMessage[]): Promise<TurnFiles[]> {
		const responses = responseInputs(input, rows)
		const rootsKey = JSON.stringify([input.roots, input.checkpointRoot])
		const previous = this.threads.get(input.taskId)
		const cache = previous?.rootsKey === rootsKey ? previous.responses : new Map<number, CacheEntry>()
		this.threads.delete(input.taskId)
		this.threads.set(input.taskId, { rootsKey, responses: cache })
		if (this.threads.size > MAX_CACHED_THREADS) {
			const oldest = this.threads.keys().next().value
			if (oldest !== undefined) this.threads.delete(oldest)
		}
		const active = new Set(responses.map(({ ts }) => ts))
		for (const ts of cache.keys()) {
			if (!active.has(ts)) cache.delete(ts)
		}

		const collect = responseCollector(input)
		const result: TurnFiles[] = []
		for (const response of responses) {
			const key = responseKey(response)
			const cached = cache.get(response.ts)
			if (cached?.key === key) {
				result.push({ ts: response.ts, files: await cached.files })
				continue
			}
			const warnings: string[] = []
			const files = (async () => {
				const summaries: TurnFile[] = []
				for (const change of await collect(response, warnings)) {
					await setImmediate()
					summaries.push(turnFile(change))
				}
				return summaries.sort((a, b) => a.path.localeCompare(b.path))
			})()
			const entry = { key, files }
			if (!response.compareWithCurrent) cache.set(response.ts, entry)
			try {
				result.push({ ts: response.ts, files: await files })
			} catch (error) {
				if (cache.get(response.ts) === entry) cache.delete(response.ts)
				throw error
			} finally {
				if (warnings.length && cache.get(response.ts) === entry) cache.delete(response.ts)
			}
		}
		return result
	}

	async diff(input: CollectionInput, rows: ClineMessage[], ts: number) {
		const response = responseInputs(input, rows).find((candidate) => candidate.ts === ts)
		if (!response) return { changes: [], compareWithCurrent: false }
		const changes = await responseCollector(input)(response, [])
		return { changes, compareWithCurrent: response.compareWithCurrent }
	}
}

function responseCollector(input: CollectionInput) {
	let roots: ReturnType<typeof resolveRoots> | undefined
	let checkpointRoot: Promise<string | undefined> | undefined
	return async (response: ResponseInput, warnings: string[]) => {
		if (!response.edits.length && (!response.before || !response.after || response.before === response.after)) return []
		roots ??= resolveRoots(input.roots)
		if (response.before || response.after) {
			checkpointRoot ??= git(input.checkpointRoot, ["rev-parse", "--show-toplevel"]).then(
				(top) => canonicalPath(top.trim()),
				() => undefined,
			)
		}
		return collectResponseChanges(await roots, await checkpointRoot, response.edits, response, warnings)
	}
}
