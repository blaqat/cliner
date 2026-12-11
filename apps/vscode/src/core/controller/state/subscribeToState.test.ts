import { describe, expect, it, vi } from "vitest"
import type { ClineMessage, ExtensionState, ExtensionStateUpdate, PaneThreadView } from "@/shared/ExtensionMessage"
import {
	applyMessage as applyMessageForTest,
	applyStateSnapshot,
	createReplicaState,
	type ReplicaState,
} from "../../../../webview-ui/src/components/chat/chat-view/messageReducer"
import {
	keepUnchanged,
	type LeftTranscript,
	nextLeftTranscript,
	resolveStatePost,
} from "../../../../webview-ui/src/context/statePost"
import { sendStateUpdate, subscribeToState } from "./subscribeToState"

const cleanups = vi.hoisted(() => new Map<string, () => void>())
const partialEpoch = vi.hoisted(() => ({ newest: 0 }))
vi.mock("@/services/telemetry", () => ({ telemetryService: { captureGrpcResponseSize: vi.fn() } }))
vi.mock("../grpc-handler", () => ({
	getRequestRegistry: () => ({
		registerRequest: (id: string, cleanup: () => void) => cleanups.set(id, cleanup),
		cancelRequest: (id: string) => {
			cleanups.get(id)?.()
			return cleanups.delete(id)
		},
	}),
}))
vi.mock("../ui/subscribeToPartialMessage", () => ({ newestPostedPartialEpoch: () => partialEpoch.newest }))
vi.mock("@/shared/services/Logger", () => ({ Logger: { error: vi.fn() } }))

const snapshot = (version = "1"): ExtensionStateUpdate => ({
	taskHistoryVersion: version,
	taskHistory: [],
	sessionStatuses: {},
	subagentCounts: {},
	oneViewEnabled: false,
})
const settle = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe("state history transport", () => {
	it("sends history on first delivery and changes, omits unchanged history independently per subscription", async () => {
		const stream = vi.fn().mockResolvedValue(undefined)
		const controller = { getStateToPostToWebview: async () => snapshot() }
		await subscribeToState(controller as never, {}, stream, "first")
		await sendStateUpdate({ ...snapshot(), oneViewEnabled: true })
		await settle()
		expect(JSON.parse(stream.mock.calls[1][0].stateJson)).toEqual({ taskHistoryVersion: "1", oneViewEnabled: true })
		const second = vi.fn().mockResolvedValue(undefined)
		await subscribeToState(controller as never, {}, second, "second")
		expect(JSON.parse(second.mock.calls[0][0].stateJson).taskHistory).toEqual([])
		await sendStateUpdate(snapshot("2"))
		await settle()
		expect(JSON.parse(stream.mock.calls[2][0].stateJson).taskHistory).toEqual([])
		await sendStateUpdate({ oneViewEnabled: false })
		await settle()
		await sendStateUpdate(snapshot("3"))
		await settle()
		expect(JSON.parse(stream.mock.calls[4][0].stateJson).taskHistory).toEqual([])
		await sendStateUpdate({ taskHistory: [] })
		await settle()
		expect(JSON.parse(stream.mock.calls[5][0].stateJson).taskHistory).toEqual([])
		cleanups.get("first")!()
		cleanups.get("second")!()
	})
	it("keeps live fields fresh and never acknowledges history from a partial post", async () => {
		const stream = vi.fn().mockResolvedValue(undefined)
		await subscribeToState({ getStateToPostToWebview: async () => snapshot() } as never, {}, stream, "partial")
		await sendStateUpdate({ taskHistoryVersion: "2", sessionStatuses: { live: "running" } })
		await settle()
		expect(JSON.parse(stream.mock.calls[1][0].stateJson).sessionStatuses).toEqual({ live: "running" })
		await sendStateUpdate(snapshot("2"))
		await settle()
		expect(JSON.parse(stream.mock.calls[2][0].stateJson).taskHistory).toEqual([])
		cleanups.get("partial")!()
	})

	it("queues behind the first successful full post and removes failed subscriptions", async () => {
		let finish!: () => void
		const stream = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						finish = resolve
					}),
			)
			.mockResolvedValue(undefined)
		const initial = subscribeToState({ getStateToPostToWebview: async () => snapshot() } as never, {}, stream, "queued")
		await settle()
		await sendStateUpdate(snapshot())
		await settle()
		expect(stream).toHaveBeenCalledTimes(1)
		finish()
		await initial
		await settle()
		expect(JSON.parse(stream.mock.calls[1][0].stateJson).taskHistory).toBeUndefined()
		cleanups.get("queued")!()
		const failed = vi.fn().mockRejectedValue(new Error("closed"))
		// A first post that can't be sent ends the stream with an error, so the webview subscribes again.
		await expect(
			subscribeToState({ getStateToPostToWebview: async () => snapshot() } as never, {}, failed, "failed"),
		).rejects.toThrow("closed")
		expect(cleanups.has("failed")).toBe(false)
		await sendStateUpdate(snapshot())
		await settle()
		expect(failed).toHaveBeenCalledTimes(1)
	})

	it("ends the stream with an error when the first state can't be built", async () => {
		const stream = vi.fn().mockResolvedValue(undefined)
		const building = Promise.reject(new Error("Task changed while building webview state"))
		await expect(
			subscribeToState({ getStateToPostToWebview: () => building } as never, {}, stream, "unbuilt"),
		).rejects.toThrow("Task changed")
		expect(stream).not.toHaveBeenCalled()
		expect(cleanups.has("unbuilt")).toBe(false)
	})
})

describe("transcript transport", () => {
	it("sends a fresh tail on subscribe and just the prepended rows on the next page", async () => {
		const task = { ts: 1, type: "say", say: "task" } as const
		const earlier = { ts: 2, type: "say", say: "text" } as const
		const tail = { ts: 3, type: "say", say: "text" } as const
		const initial = {
			...snapshot(),
			clineMessages: [task, tail],
			epoch: 1,
			stateVersion: 1,
			transcriptWindow: {
				threadId: "thread",
				start: 2,
				nextCount: 1,
				earlierIds: [2],
				earlierTurns: [],
				earlierUsage: [],
				earlierSubagents: [],
				earlierAutomationOutputs: 0,
				earlierHasCompletion: false,
				earlierHasSubagentReport: false,
			},
		}
		const stream = vi.fn().mockResolvedValue(undefined)
		await subscribeToState({ getStateToPostToWebview: async () => initial } as never, {}, stream, "paged")
		expect(JSON.parse(stream.mock.calls[0][0].stateJson).clineMessages).toEqual([task, tail])
		await sendStateUpdate({ oneViewEnabled: true })
		await sendStateUpdate({
			...initial,
			stateVersion: 2,
			clineMessages: [task, earlier, tail],
			transcriptWindow: { ...initial.transcriptWindow, start: 1, earlierIds: [], nextCount: 0 },
		})
		await settle()
		expect(JSON.parse(stream.mock.calls[2][0].stateJson)).toMatchObject({
			clineMessages: [earlier],
			transcriptOrder: [1, 2, 3],
		})
		cleanups.get("paged")!()
	})
})

describe("pane thread views transport", () => {
	const view = (id: string, key: string) => ({ id, key, clineMessages: [] })

	it("sends a pane view only when its key changes, and again in full after it was unwatched", async () => {
		const stream = vi.fn().mockResolvedValue(undefined)
		const posted = () => JSON.parse(stream.mock.calls.at(-1)![0].stateJson).paneThreadViews?.map((v: { id: string }) => v.id)
		await subscribeToState({ getStateToPostToWebview: async () => snapshot() } as never, {}, stream, "panes")
		await sendStateUpdate({ paneThreadIds: ["a", "b"], paneThreadViews: [view("a", "1"), view("b", "1")] })
		await settle()
		expect(posted()).toEqual(["a", "b"])
		await sendStateUpdate({ paneThreadIds: ["a", "b"], paneThreadViews: [view("a", "1"), view("b", "2")] })
		await settle()
		expect(posted()).toEqual(["b"])
		await sendStateUpdate({ paneThreadIds: ["b"], paneThreadViews: [view("b", "2")] })
		await settle()
		expect(posted()).toEqual([])
		await sendStateUpdate({ paneThreadIds: ["a", "b"], paneThreadViews: [view("a", "1"), view("b", "2")] })
		await settle()
		expect(posted()).toEqual(["a"])
		cleanups.get("panes")!()
	})
})

describe("what a focus switch sends", () => {
	const row = (ts: number, text = `row ${ts}`) => ({ ts, type: "say", say: "text", text }) as const
	const windowOf = (threadId: string, start = 1) => ({
		threadId,
		start,
		nextCount: 0,
		earlierIds: [],
		earlierTurns: [],
		earlierUsage: [],
		earlierSubagents: [],
		earlierAutomationOutputs: 0,
		earlierHasCompletion: false,
		earlierHasSubagentReport: false,
	})
	const rows: Record<string, ReturnType<typeof row>[]> = {
		a: [row(1, "a task"), row(2, "a reply")],
		b: [row(10, "b task"), row(11, "b reply")],
	}
	/** The host's full post with `focused` shown and `watched` in panes (the views read again from disk: new objects). */
	const full = (focused: string, watched: string[], epoch: number, extra: Record<string, unknown> = {}) =>
		({
			...snapshot(),
			version: "4.1.26",
			mode: "act",
			modelSettings: { big: "x".repeat(100) },
			epoch,
			stateVersion: 1,
			clineMessages: rows[focused],
			transcriptWindow: windowOf(focused),
			currentTaskItem: { id: focused },
			paneThreadIds: watched,
			paneThreadViews: watched.map((id) => ({
				id,
				key: `${id}:saved`,
				clineMessages: rows[id].map((message) => ({ ...message })),
				transcriptWindow: windowOf(id),
			})),
			...extra,
		}) as unknown as ExtensionStateUpdate & { paneThreadViews: NonNullable<ExtensionStateUpdate["paneThreadViews"]> }
	const post = (stream: ReturnType<typeof vi.fn>, index = -1) => JSON.parse(stream.mock.calls.at(index)![0].stateJson)

	it("leaves out unchanged values and names the ones that are gone", async () => {
		const stream = vi.fn().mockResolvedValue(undefined)
		await subscribeToState({ getStateToPostToWebview: async () => full("a", [], 1) } as never, {}, stream, "diff")
		expect(post(stream).modelSettings).toEqual({ big: "x".repeat(100) })
		expect(post(stream).clearedKeys).toBeUndefined()
		await sendStateUpdate(full("a", [], 1, { stateVersion: 2, mode: "plan", modelSettings: undefined }))
		await settle()
		const second = post(stream)
		expect(second).not.toHaveProperty("modelSettings")
		expect(second.clearedKeys).toEqual(["modelSettings"])
		expect(second.mode).toBe("plan")
		// Always sent: the transcript's keys and the version.
		expect(second).toHaveProperty("version")
		expect(second).toHaveProperty("currentTaskItem")
		await sendStateUpdate(full("a", [], 1, { stateVersion: 3, mode: "plan" }))
		await settle()
		expect(post(stream)).not.toHaveProperty("mode")
		expect(post(stream).modelSettings).toEqual({ big: "x".repeat(100) })
		cleanups.get("diff")!()
	})

	it("sends rows and windows the webview has as references, both ways across a switch", async () => {
		const stream = vi.fn().mockResolvedValue(undefined)
		// a focused, b in a pane.
		await subscribeToState({ getStateToPostToWebview: async () => full("a", ["b"], 1) } as never, {}, stream, "switch")
		expect(post(stream).paneThreadViews[0].clineMessages).toEqual(rows.b)
		// The user focuses b's pane: b's transcript is the rows of its pane view.
		await sendStateUpdate(full("b", ["a", "b"], 2, { paneThreadViews: [] }))
		await settle()
		const focusB = post(stream)
		expect(focusB.clineMessages).toEqual([10, 11])
		expect(focusB.rowRefsRev).toEqual(expect.any(String))
		expect(focusB.transcriptWindow).toEqual({ known: "b", rev: expect.any(String) })
		// The webview then watches a (just left): its view is the transcript it had.
		await sendStateUpdate(full("b", ["a"], 2, { stateVersion: 2 }))
		await settle()
		const view = post(stream).paneThreadViews[0]
		expect(view.clineMessages).toEqual([1, 2])
		expect(view.transcriptWindow).toEqual({ known: "a", rev: expect.any(String) })
		// A row that changed goes out in full.
		rows.a = [rows.a[0], row(2, "a reply, edited")]
		await sendStateUpdate(
			full("b", ["a"], 2, {
				stateVersion: 3,
				paneThreadViews: [{ ...full("b", ["a"], 2).paneThreadViews[0], key: "a:2" }],
			}),
		)
		await settle()
		expect(post(stream).paneThreadViews[0].clineMessages).toEqual([1, rows.a[1]])
		cleanups.get("switch")!()
	})
})

/**
 * The webview's side of the stream, as ExtensionStateContext applies a post: its references resolved
 * against what it has (a post with one missing isn't applied; the webview subscribes again), the
 * transcript through the replica reducer, pane views merged.
 */
class WebviewReplica {
	state = { clineMessages: [], paneThreadViews: [] } as unknown as ExtensionState
	replica: ReplicaState = createReplicaState()
	left?: LeftTranscript
	missing = 0

	receive(stateJson: string, fresh = false): void {
		const post = JSON.parse(stateJson) as ExtensionStateUpdate
		const resolved = resolveStatePost(post, this.state, this.left)
		if (resolved.missing) {
			this.missing++
			return
		}
		const update = keepUnchanged(resolved.post, this.state)
		if (fresh) this.replica = { ...this.replica, stateVersion: -1 }
		this.replica = applyStateSnapshot(
			this.replica,
			update.clineMessages ?? [],
			update.epoch ?? 0,
			update.stateVersion ?? 0,
			update.turnState,
			update.transcriptWindow,
			update.transcriptOrder,
		)
		let paneThreadViews = this.state.paneThreadViews
		if (update.paneThreadIds) {
			const byId = new Map((paneThreadViews ?? []).map((view) => [view.id, view]))
			for (const view of update.paneThreadViews ?? []) byId.set(view.id, view)
			paneThreadViews = update.paneThreadIds.flatMap((id) => byId.get(id) ?? [])
		}
		const next = {
			...this.state,
			...update,
			clineMessages: this.replica.messages,
			transcriptWindow: this.replica.transcriptWindow,
			paneThreadViews,
		} as ExtensionState
		if (update.clineMessages) {
			this.left = nextLeftTranscript(
				{ clineMessages: next.clineMessages, transcriptWindow: next.transcriptWindow },
				this.state,
				this.left,
			)
		}
		this.state = next
	}

	/** A partial message from the other stream. */
	partial(message: ClineMessage): void {
		const before = this.replica
		this.replica = applyMessageForTest(before, message)
		if (this.replica !== before) this.state = { ...this.state, clineMessages: this.replica.messages }
	}

	pane(id: string): PaneThreadView | undefined {
		return this.state.paneThreadViews?.find((view) => view.id === id)
	}
}

describe("a row rewritten while its transcript is dropped (P1)", () => {
	const windowOf = (threadId: string) => ({
		threadId,
		start: 1,
		nextCount: 0,
		earlierIds: [],
		earlierTurns: [],
		earlierUsage: [],
		earlierSubagents: [],
		earlierAutomationOutputs: 0,
		earlierHasCompletion: false,
		earlierHasSubagentReport: false,
	})
	const row = (ts: number, text: string, seq: number, epoch: number) =>
		({ ts, type: "say", say: "text", text, seq, epoch }) as ClineMessage
	type Rows = Record<string, ClineMessage[]>
	/** The host's full post: `focused` shown, `watched` in panes (views read again from disk: new objects). */
	const full = (
		rows: Rows,
		focused: string,
		watched: string[],
		epoch: number,
		stateVersion: number,
		keys: Record<string, string> = {},
	) =>
		({
			...snapshot(),
			version: "4.1.26",
			epoch,
			stateVersion,
			clineMessages: rows[focused],
			transcriptWindow: windowOf(focused),
			currentTaskItem: { id: focused },
			paneThreadIds: watched,
			paneThreadViews: watched.map((id) => ({
				id,
				key: keys[id] ?? `${id}:1`,
				clineMessages: rows[id].map((message) => ({ ...message })),
				transcriptWindow: windowOf(id),
			})),
		}) as unknown as ExtensionStateUpdate

	/**
	 * The review's order: b shown with a in a pane; the user focuses a; a's reply is rewritten and its
	 * snapshot built; the user goes back to b, whose partial (a newer epoch) reaches the webview before
	 * a's snapshot, so the webview drops that snapshot; then b's post carries a's pane view.
	 */
	async function race(hostSeesThePartial: boolean) {
		partialEpoch.newest = 0
		const rows: Rows = {
			a: [row(1, "a task", 1, 1), row(2, "a reply", 2, 1)],
			b: [row(10, "b task", 3, 1), row(11, "b reply", 4, 1)],
		}
		const stream = vi.fn().mockResolvedValue(undefined)
		const webview = new WebviewReplica()
		const deliverAll = () => {
			for (const call of stream.mock.calls.splice(0)) webview.receive(call[0].stateJson)
		}
		await subscribeToState({ getStateToPostToWebview: async () => full(rows, "b", ["a"], 1, 5) } as never, {}, stream, "p1")
		deliverAll()
		expect(webview.pane("a")?.clineMessages[1].text).toBe("a reply")
		// Focus a: its transcript is its pane view's rows. Its pane view stays cached (the older revision).
		await sendStateUpdate(full(rows, "a", ["a", "b"], 2, 6))
		await settle()
		deliverAll()
		expect(webview.state.clineMessages.map((message) => message.text)).toEqual(["a task", "a reply"])
		// a's reply is rewritten (same ts, newer seq) and a's snapshot is built at epoch 2 ...
		rows.a = [rows.a[0], row(2, "a reply, rewritten", 7, 2)]
		const rewritten = full(rows, "a", ["a", "b"], 2, 8)
		// ... but the user switches back to b first: b's partial, at epoch 3, reaches the webview first.
		webview.partial(row(12, "b streaming", 9, 3))
		if (hostSeesThePartial) partialEpoch.newest = 3
		await sendStateUpdate(rewritten)
		await settle()
		deliverAll()
		// The webview dropped a's snapshot: its epoch is behind.
		expect(webview.state.clineMessages.some((message) => message.text === "a reply, rewritten")).toBe(false)
		// b's post, with a in a pane again (its key changed with the rewrite).
		await sendStateUpdate(full(rows, "b", ["a"], 3, 10, { a: "a:2" }))
		await settle()
		deliverAll()
		cleanups.get("p1")?.()
		return webview
	}

	it("the host doesn't count on a transcript a newer partial made the webview drop", async () => {
		const webview = await race(true)
		expect(webview.missing).toBe(0)
		expect(webview.pane("a")?.clineMessages.map((message) => message.text)).toEqual(["a task", "a reply, rewritten"])
	})

	it("a reference to a row the webview has at another revision is missing, never the old row", async () => {
		// The host can't see the drop here: it references the rewritten row, which the webview has
		// only in its older revision.
		const webview = await race(false)
		expect(webview.missing).toBe(1)
		// The post isn't applied: a's pane keeps the view (and key) it had, which the host doesn't count on.
		expect(webview.pane("a")?.key).toBe("a:1")
		// The webview subscribes again; the new subscription's first post is the whole state.
		const stream = vi.fn().mockResolvedValue(undefined)
		const rows: Rows = {
			a: [row(1, "a task", 1, 1), row(2, "a reply, rewritten", 7, 2)],
			b: [row(10, "b task", 3, 1), row(11, "b reply", 4, 1), row(12, "b streaming", 9, 3)],
		}
		await subscribeToState(
			{ getStateToPostToWebview: async () => full(rows, "b", ["a"], 3, 11, { a: "a:2" }) } as never,
			{},
			stream,
			"p1-resync",
		)
		webview.receive(stream.mock.calls[0][0].stateJson, true)
		expect(webview.pane("a")?.clineMessages.map((message) => message.text)).toEqual(["a task", "a reply, rewritten"])
		expect(webview.state.clineMessages.map((message) => message.text)).toEqual(["b task", "b reply", "b streaming"])
		cleanups.get("p1-resync")?.()
	})

	it("a window reference at another revision is missing too", () => {
		const webview = new WebviewReplica()
		webview.state = {
			...webview.state,
			paneThreadViews: [{ id: "a", key: "a:1", clineMessages: [], transcriptWindow: windowOf("a") }],
		} as ExtensionState
		webview.receive(
			JSON.stringify({
				paneThreadIds: ["a"],
				paneThreadViews: [{ id: "a", key: "a:2", clineMessages: [], transcriptWindow: { known: "a", rev: "other" } }],
			}),
		)
		expect(webview.missing).toBe(1)
		expect(webview.pane("a")?.key).toBe("a:1")
	})
})
