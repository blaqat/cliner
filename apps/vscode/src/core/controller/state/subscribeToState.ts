import { EmptyRequest } from "@shared/proto/cline/common"
import { State } from "@shared/proto/cline/state"
import { telemetryService } from "@/services/telemetry"
import type { ClineMessage, ExtensionStateUpdate } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import { ALWAYS_SENT_KEYS, jsonRev, type KnownWindowRef, type RowOrRef, rowsRev } from "@/shared/state-delta"
import type { TranscriptWindowState } from "@/shared/transcript-window"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { newestPostedPartialEpoch } from "../ui/subscribeToPartialMessage"

/** A row as the subscriber has it: the row object sent, its seq then, and its JSON once needed. */
interface KnownRow {
	row: ClineMessage
	seq?: number
	json?: string
}

/** A thread's transcript as the subscriber has it. */
interface KnownTranscript {
	threadId: string
	epoch?: number
	version?: number
	rows: Map<number, KnownRow>
	/** Its window's JSON. */
	window?: string
}

// Keep track of active state subscriptions
interface StateSubscription {
	stream: StreamingResponseHandler<State>
	pending: Promise<void>
	/** Why a delivery failed; the subscription is gone then. */
	failure?: unknown
	/** The newest epoch of a transcript sent: an older one is never sent after it. */
	epoch?: number
	historyVersion?: string
	transcript?: KnownTranscript
	/** The transcript before it, of another thread: the thread just left, about to be a pane view. */
	leftTranscript?: KnownTranscript
	// Live statuses/counts can change independently of the persisted history.
	derived: Partial<Record<"sessionStatuses" | "subagentCounts" | "taskGroups", string>>
	/** The key of each pane view this subscriber has (see PaneThreadView.key). */
	paneViewKeys?: Map<string, string>
	/** The rows (and window JSON) of each pane view this subscriber has. */
	paneViewRows?: Map<string, { rows: Map<number, KnownRow>; window?: string }>
	/** Each key's value as this subscriber has it (JSON), for keys a full post can leave out. */
	sentValues?: Map<string, string>
	/** Keys this subscriber has a value for. */
	presentKeys?: Set<string>
}
const activeStateSubscriptions = new Map<StreamingResponseHandler<State>, StateSubscription>()

function knownRows(rows: readonly ClineMessage[]): Map<number, KnownRow> {
	return new Map(rows.map((row) => [row.ts, { row, seq: row.seq }]))
}

function rowJson(known: KnownRow): string {
	known.json ??= JSON.stringify(known.row)
	return known.json
}

/**
 * `rows` with each row the subscriber already has for the thread (its transcript's row, else its pane
 * view's: the webview looks them up in that order) sent as its ts, and the revision of the rows those
 * stand for (see state-delta.ts). The row must be at the same seq (a live row updated in place gets a
 * newer seq) with the same JSON. The revision is of the row as it is now, so a webview that has
 * another revision finds it out.
 */
function withRowRefs(
	rows: ClineMessage[],
	...sources: (Map<number, KnownRow> | undefined)[]
): { rows: RowOrRef[]; rev?: string } {
	if (!sources.some((source) => source?.size)) return { rows }
	const revs: string[] = []
	const sent = rows.map((row) => {
		let known: KnownRow | undefined
		for (const source of sources) {
			known = source?.get(row.ts)
			if (known) break
		}
		if (!known || known.seq !== row.seq) return row
		const json = JSON.stringify(row)
		if (rowJson(known) !== json) return row
		revs.push(jsonRev(json))
		return row.ts
	})
	return revs.length ? { rows: sent, rev: rowsRev(revs) } : { rows }
}

/** The post's JSON: each key once, in order. */
function stateJsonOf(entries: [string, string][]): string {
	return `{${entries.map(([key, json]) => `${JSON.stringify(key)}:${json}`).join(",")}}`
}

function deliver(subscription: StateSubscription, snapshot: ExtensionStateUpdate | Promise<ExtensionStateUpdate>): Promise<void> {
	subscription.pending = subscription.pending
		.then(async () => {
			if (activeStateSubscriptions.get(subscription.stream) !== subscription) return
			const state = await snapshot
			const update: Record<string, unknown> = { ...state }
			const version = state.taskHistoryVersion
			if (version !== undefined && version === subscription.historyVersion) delete update.taskHistory
			const derived = { ...subscription.derived }
			for (const key of ["sessionStatuses", "subagentCounts", "taskGroups"] as const) {
				if (state[key] === undefined) continue
				const json = JSON.stringify(state[key])
				if (version !== undefined && json === derived[key]) delete update[key]
				derived[key] = json
			}
			const threadId = state.transcriptWindow?.threadId
			const previous = subscription.transcript
			const left = subscription.leftTranscript
			// What the subscriber has before this post, by thread, in the order the webview looks it up:
			// its transcript, the transcript it just left, its pane view.
			const sources = (id: string) => [
				previous?.threadId === id ? previous : undefined,
				left?.threadId === id ? left : undefined,
				subscription.paneViewRows?.get(id),
			]
			const rowSources = (id: string) => sources(id).map((source) => source?.rows)
			/** The window, or a reference to the one the subscriber has for its thread when it's the same. */
			const windowOrRef = (window: TranscriptWindowState | undefined, json: string | undefined) => {
				const known = window && sources(window.threadId).find((source) => source?.window !== undefined)?.window
				return window && json && known === json
					? ({ known: window.threadId, rev: jsonRev(json) } satisfies KnownWindowRef)
					: window
			}
			// Pane views go out only when they change; a view no longer watched is forgotten, so it's sent
			// again in full if it comes back. Rows the subscriber already has go out as references.
			let paneViewKeys = subscription.paneViewKeys
			let paneViewRows = subscription.paneViewRows
			if (state.paneThreadIds) {
				const watched = new Set(state.paneThreadIds)
				const keys = new Map([...(paneViewKeys ?? [])].filter(([id]) => watched.has(id)))
				const rows = new Map([...(paneViewRows ?? [])].filter(([id]) => watched.has(id)))
				const changed = (state.paneThreadViews ?? []).filter((view) => keys.get(view.id) !== view.key)
				update.paneThreadViews = changed.map((view) => {
					const window = view.transcriptWindow ? JSON.stringify(view.transcriptWindow) : undefined
					const refs = withRowRefs(view.clineMessages, ...rowSources(view.id))
					const sent = {
						...view,
						clineMessages: refs.rows,
						...(refs.rev ? { rowRefsRev: refs.rev } : {}),
						transcriptWindow: windowOrRef(view.transcriptWindow, window),
					}
					keys.set(view.id, view.key)
					rows.set(view.id, { rows: knownRows(view.clineMessages), window })
					return sent
				})
				paneViewKeys = keys
				paneViewRows = rows
			}
			// Unrelated partial state posts don't replace the transcript a subscriber has.
			let transcript = state.clineMessages ? undefined : previous
			if (state.epoch !== undefined && subscription.epoch !== undefined && state.epoch < subscription.epoch) return
			const windowJson = state.transcriptWindow ? JSON.stringify(state.transcriptWindow) : undefined
			if (state.transcriptWindow) update.transcriptWindow = windowOrRef(state.transcriptWindow, windowJson)
			if (threadId && state.clineMessages) {
				const sameWindow = previous && previous.threadId === threadId && previous.epoch === state.epoch
				if (sameWindow && (previous.version ?? 0) >= (state.stateVersion ?? 0)) return
				transcript = {
					threadId,
					epoch: state.epoch,
					version: state.stateVersion,
					rows: knownRows(state.clineMessages),
					window: windowJson,
				}
				if (sameWindow) {
					update.transcriptOrder = state.clineMessages.map((row) => row.ts)
					update.clineMessages = state.clineMessages.filter((row) => {
						const last = previous.rows.get(row.ts)
						return last?.row !== row || last.seq !== row.seq
					})
				} else {
					const refs = withRowRefs(state.clineMessages, ...rowSources(threadId))
					update.clineMessages = refs.rows
					if (refs.rev) update.rowRefsRev = refs.rev
				}
			} else if (transcript && windowJson && transcript.threadId === threadId) {
				transcript = { ...transcript, window: windowJson }
			}
			// The transcript of another thread is kept as the one just left (the webview keeps it too).
			let leftTranscript =
				transcript && previous && transcript.threadId !== previous.threadId ? previous : transcript ? left : undefined
			// A partial of a newer epoch already posted moved the webview past this transcript: it drops
			// it and keeps what it had. Count on neither transcript then: later posts send their rows.
			const dropped = !!state.clineMessages && state.epoch !== undefined && state.epoch < newestPostedPartialEpoch()
			if (dropped) {
				transcript = undefined
				leftTranscript = undefined
			}
			// A full post leaves out what the subscriber already has and names what's gone.
			const full = "version" in state
			const sentValues = new Map(subscription.sentValues)
			const presentKeys = new Set(subscription.presentKeys)
			const entries: [string, string][] = []
			for (const [key, value] of Object.entries(update)) {
				const json = value === undefined ? undefined : JSON.stringify(value)
				if (json === undefined) continue
				const diffable = !ALWAYS_SENT_KEYS.has(key)
				if (diffable && full && sentValues.get(key) === json && presentKeys.has(key)) continue
				if (diffable) sentValues.set(key, json)
				entries.push([key, json])
			}
			if (full && subscription.sentValues) {
				const cleared = [...presentKeys].filter((key) => (state as Record<string, unknown>)[key] === undefined)
				entries.push(["clearedKeys", JSON.stringify(cleared)])
				for (const key of cleared) {
					presentKeys.delete(key)
					sentValues.delete(key)
				}
			}
			for (const [key, value] of Object.entries(state)) if (value !== undefined) presentKeys.add(key)
			const stateJson = stateJsonOf(entries)
			recordStateSizeTelemetry(Buffer.byteLength(stateJson, "utf8"))
			await subscription.stream({ stateJson }, false)
			// Advance only after delivery succeeds. A partial post cannot establish history.
			if (state.taskHistory !== undefined) subscription.historyVersion = version
			subscription.derived = derived
			if (state.clineMessages && state.epoch !== undefined)
				subscription.epoch = Math.max(subscription.epoch ?? 0, state.epoch)
			subscription.transcript = transcript
			subscription.leftTranscript = leftTranscript
			subscription.paneViewKeys = paneViewKeys
			subscription.paneViewRows = paneViewRows
			subscription.sentValues = sentValues
			subscription.presentKeys = presentKeys
		})
		.catch((error) => {
			Logger.error("Error sending state update:", error)
			subscription.failure = error
			activeStateSubscriptions.delete(subscription.stream)
		})
	return subscription.pending
}

/**
 * Subscribe to state updates
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToState(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<State>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions
	const subscription: StateSubscription = { stream: responseStream, pending: Promise.resolve(), derived: {} }
	activeStateSubscriptions.set(responseStream, subscription)

	// Register cleanup when the connection is closed
	const cleanup = () => {
		activeStateSubscriptions.delete(responseStream)
	}

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "state_subscription" }, responseStream)
	}

	// Send the initial state. If it can't be, the stream ends with an error: the webview subscribes
	// again rather than wait for posts that never come.
	await deliver(subscription, controller.getStateToPostToWebview())
	if (subscription.failure !== undefined) {
		if (requestId) getRequestRegistry().cancelRequest(requestId)
		throw subscription.failure instanceof Error ? subscription.failure : new Error(String(subscription.failure))
	}
}

/**
 * Send a state update to all active subscribers
 * @param state The state to send
 */
export async function sendStateUpdate(state: ExtensionStateUpdate): Promise<void> {
	// Queue independently per subscription; a hidden panel must not block settings RPCs.
	for (const subscription of activeStateSubscriptions.values()) {
		void deliver(subscription, state)
	}
}

function recordStateSizeTelemetry(sizeBytes: number): void {
	telemetryService.captureGrpcResponseSize(sizeBytes, "cline.StateService", "subscribeToState")
}
