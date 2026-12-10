import { EmptyRequest } from "@shared/proto/cline/common"
import { State } from "@shared/proto/cline/state"
import { telemetryService } from "@/services/telemetry"
import type { ClineMessage, ExtensionStateUpdate } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"

// Keep track of active state subscriptions
interface StateSubscription {
	stream: StreamingResponseHandler<State>
	pending: Promise<void>
	historyVersion?: string
	transcript?: {
		threadId: string
		epoch?: number
		version?: number
		rows: Map<number, { row: ClineMessage; seq?: number }>
	}
	// Live statuses/counts can change independently of the persisted history.
	derived: Partial<Record<"sessionStatuses" | "subagentCounts" | "taskGroups", string>>
	/** The key of each pane view this subscriber has (see PaneThreadView.key). */
	paneViewKeys?: Map<string, string>
}
const activeStateSubscriptions = new Map<StreamingResponseHandler<State>, StateSubscription>()

function deliver(subscription: StateSubscription, snapshot: ExtensionStateUpdate | Promise<ExtensionStateUpdate>): Promise<void> {
	subscription.pending = subscription.pending
		.then(async () => {
			if (activeStateSubscriptions.get(subscription.stream) !== subscription) return
			const state = await snapshot
			const update = { ...state }
			const version = state.taskHistoryVersion
			if (version !== undefined && version === subscription.historyVersion) delete update.taskHistory
			const derived = { ...subscription.derived }
			for (const key of ["sessionStatuses", "subagentCounts", "taskGroups"] as const) {
				if (state[key] === undefined) continue
				const json = JSON.stringify(state[key])
				if (version !== undefined && json === derived[key]) delete update[key]
				derived[key] = json
			}
			// Pane views go out only when they change; a view no longer watched is forgotten, so it's sent
			// again in full if it comes back.
			let paneViewKeys = subscription.paneViewKeys
			if (state.paneThreadIds) {
				const watched = new Set(state.paneThreadIds)
				const keys = new Map([...(paneViewKeys ?? [])].filter(([id]) => watched.has(id)))
				const changed = (state.paneThreadViews ?? []).filter((view) => keys.get(view.id) !== view.key)
				for (const view of changed) keys.set(view.id, view.key)
				update.paneThreadViews = changed
				paneViewKeys = keys
			}
			const threadId = state.transcriptWindow?.threadId
			const previous = subscription.transcript
			// Unrelated partial state posts don't replace the transcript a subscriber has.
			let transcript = state.clineMessages ? undefined : previous
			if (state.epoch !== undefined && previous?.epoch !== undefined && state.epoch < previous.epoch) return
			if (threadId && state.clineMessages) {
				const sameWindow = previous && previous.threadId === threadId && previous.epoch === state.epoch
				if (sameWindow && (previous.version ?? 0) >= (state.stateVersion ?? 0)) return
				const rows = new Map(state.clineMessages.map((row) => [row.ts, { row, seq: row.seq }]))
				transcript = { threadId, epoch: state.epoch, version: state.stateVersion, rows }
				if (sameWindow) {
					update.transcriptOrder = state.clineMessages.map((row) => row.ts)
					update.clineMessages = state.clineMessages.filter((row) => {
						const last = previous.rows.get(row.ts)
						return last?.row !== row || last.seq !== row.seq
					})
				}
			}
			const stateJson = JSON.stringify(update)
			recordStateSizeTelemetry(Buffer.byteLength(stateJson, "utf8"))
			await subscription.stream({ stateJson }, false)
			// Advance only after delivery succeeds. A partial post cannot establish history.
			if (state.taskHistory !== undefined) subscription.historyVersion = version
			subscription.derived = derived
			subscription.transcript = transcript
			subscription.paneViewKeys = paneViewKeys
		})
		.catch((error) => {
			Logger.error("Error sending state update:", error)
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

	// Send the initial state
	await deliver(subscription, controller.getStateToPostToWebview())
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
