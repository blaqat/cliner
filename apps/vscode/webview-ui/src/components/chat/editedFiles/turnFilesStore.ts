import { StringRequest } from "@shared/proto/cline/common"
import type { TurnFiles, TurnFilesResult } from "@shared/turn-files"
import { useEffect, useSyncExternalStore } from "react"
import { TaskServiceClient } from "@/services/grpc-client"

/** The last answer per thread, and the settled state it was asked for. */
const results = new Map<string, { key?: string; result?: TurnFilesResult }>()
const listeners = new Set<() => void>()
let version = 0

function notify() {
	version++
	for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

/**
 * Asks the host which files each response changed, once per settled state of the thread (a new
 * key after a turn ends). Earlier answers stay on screen until the new one arrives.
 */
export function requestTurnFiles(taskId: string, key: string): void {
	const current = results.get(taskId)
	if (current?.key === key) return
	const pending = { key, result: current?.result }
	results.set(taskId, pending)
	TaskServiceClient.getTurnFiles(StringRequest.create({ value: JSON.stringify({ taskId }) }))
		.then((response) => {
			if (results.get(taskId) !== pending) return
			results.set(taskId, { key, result: JSON.parse(response.value) as TurnFilesResult })
			notify()
		})
		.catch(() => {
			// Preserve the last answer, but allow a return to the same thread and settled key to retry.
			if (results.get(taskId) !== pending) return
			if (pending.result) results.set(taskId, { result: pending.result })
			else results.delete(taskId)
		})
}

/**
 * The files each response of the thread changed. `settledKey` is undefined while a turn runs: the
 * answer from before stays, and a new one is asked for once the turn settles.
 */
export function useTurnFiles(taskId: string | undefined, settledKey: string | undefined): TurnFiles[] | undefined {
	// Only this thread's answer: another thread's (another pane's) doesn't render this one again.
	const turns = useSyncExternalStore(subscribe, () => (taskId ? results.get(taskId)?.result?.turns : undefined))
	useEffect(() => {
		if (taskId && settledKey !== undefined) requestTurnFiles(taskId, settledKey)
	}, [taskId, settledKey])
	return turns
}

/**
 * The response a row ends: the row belongs to the latest response started at or before it, and it
 * ends that response when the next row (or nothing) belongs to a later one.
 */
export function responseEndedBy(
	turns: TurnFiles[],
	rowTs: number,
	nextRowTs: number | undefined,
): { turn: TurnFiles; last: boolean } | undefined {
	let index = -1
	for (let i = turns.length - 1; i >= 0; i--) {
		if (turns[i].ts <= rowTs) {
			index = i
			break
		}
	}
	if (index === -1) return undefined
	const nextStart = turns[index + 1]?.ts
	const last = nextStart === undefined
	if (nextRowTs !== undefined && (nextStart === undefined || nextRowTs < nextStart)) return undefined
	return { turn: turns[index], last }
}

/** Tests: forget every answer. */
export function resetTurnFiles(): void {
	results.clear()
	notify()
}
