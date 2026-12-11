import type { ClineMessage, ExtensionState, ExtensionStateUpdate, PaneThreadView } from "@shared/ExtensionMessage"
import { jsonRev, rowsRev } from "@shared/state-delta"
import type { TranscriptWindowState } from "@shared/transcript-window"
import { describe, expect, it } from "vitest"
import { applyStateSnapshot, createReplicaState } from "../components/chat/chat-view/messageReducer"
import { fullPostBase, keepUnchanged, lacksOrderedRows, nextLeftTranscript, resolveStatePost } from "./statePost"

const row = (ts: number, text = `row ${ts}`): ClineMessage => ({ ts, type: "say", say: "text", text })
const windowOf = (threadId: string) => ({ threadId, start: 1, nextCount: 0 }) as unknown as TranscriptWindowState
const A = [row(1), row(2)]
const B = [row(10), row(11)]
const view = (id: string, clineMessages: ClineMessage[]): PaneThreadView => ({
	id,
	key: id,
	clineMessages,
	transcriptWindow: windowOf(id),
})
const wire = (post: unknown) => post as ExtensionStateUpdate
/** The revision the host names for rows it references. */
const revOf = (rows: ClineMessage[]) => rowsRev(rows.map((message) => jsonRev(JSON.stringify(message))))
const knownWindow = (threadId: string) => ({ known: threadId, rev: jsonRev(JSON.stringify(windowOf(threadId))) })

describe("a state post's references", () => {
	it("puts back the transcript's rows and window from the thread's pane view", () => {
		const previous = { clineMessages: A, transcriptWindow: windowOf("a"), paneThreadViews: [view("b", B)] }
		const { post, missing } = resolveStatePost(
			wire({ clineMessages: [10, 11], rowRefsRev: revOf(B), transcriptWindow: knownWindow("b") }),
			previous,
		)
		expect(missing).toBe(false)
		expect(post.clineMessages).toEqual(B)
		expect(post.clineMessages?.[0]).toBe(B[0])
		expect(post.transcriptWindow).toBe(previous.paneThreadViews[0].transcriptWindow)
		expect(post).not.toHaveProperty("rowRefsRev")
	})

	it("puts back a pane view's rows from the transcript just left, keeping the row objects", () => {
		const left = { threadId: "a", clineMessages: A, transcriptWindow: windowOf("a") }
		const previous = { clineMessages: B, transcriptWindow: windowOf("b"), paneThreadViews: [] }
		const edited = row(2, "edited")
		const { post } = resolveStatePost(
			wire({
				paneThreadViews: [
					{
						id: "a",
						key: "k",
						clineMessages: [1, edited],
						rowRefsRev: revOf([A[0]]),
						transcriptWindow: knownWindow("a"),
					},
				],
			}),
			previous,
			left,
		)
		expect(post.paneThreadViews?.[0].clineMessages).toEqual([A[0], edited])
		expect(post.paneThreadViews?.[0].clineMessages[0]).toBe(A[0])
		expect(post.paneThreadViews?.[0].transcriptWindow).toBe(left.transcriptWindow)
		expect(post.paneThreadViews?.[0]).not.toHaveProperty("rowRefsRev")
	})

	it("a referenced row the webview has at another revision is missing, not the older row (P1)", () => {
		// The webview's cached pane view of a has the reply before it was rewritten; the host means the rewrite.
		const rewritten = [A[0], row(2, "rewritten")]
		const previous = { clineMessages: B, transcriptWindow: windowOf("b"), paneThreadViews: [view("a", A)] }
		const post = wire({
			paneThreadIds: ["a"],
			paneThreadViews: [{ id: "a", key: "a:2", clineMessages: [1, 2], rowRefsRev: revOf(rewritten) }],
		})
		const { post: resolved, missing } = resolveStatePost(post, previous)
		expect(missing).toBe(true)
		expect(resolved.paneThreadViews).toEqual([])
		// The same references at the revision the webview has resolve.
		const same = wire({ paneThreadViews: [{ id: "a", key: "a:2", clineMessages: [1, 2], rowRefsRev: revOf(A) }] })
		expect(resolveStatePost(same, previous).missing).toBe(false)
		// References without a revision are never trusted.
		expect(
			resolveStatePost(wire({ paneThreadViews: [{ id: "a", key: "a:2", clineMessages: [1, 2] }] }), previous).missing,
		).toBe(true)
	})

	it("a transcript's references at another revision are missing, and its unsure rows left out", () => {
		const previous = { clineMessages: A, transcriptWindow: windowOf("a"), paneThreadViews: [] }
		const fresh = row(3)
		const { post, missing } = resolveStatePost(
			wire({
				clineMessages: [1, 2, fresh],
				rowRefsRev: revOf([A[0], row(2, "rewritten")]),
				transcriptWindow: windowOf("a"),
			}),
			previous,
		)
		expect(missing).toBe(true)
		expect(post.clineMessages).toEqual([fresh])
	})

	it("a window reference at another revision is missing", () => {
		const previous = { clineMessages: [], transcriptWindow: undefined, paneThreadViews: [view("a", [])] }
		const at = (rev: string) =>
			resolveStatePost(
				wire({ paneThreadViews: [{ id: "a", key: "a:2", clineMessages: [], transcriptWindow: { known: "a", rev } }] }),
				previous,
			)
		expect(at("stale").missing).toBe(true)
		expect(at(knownWindow("a").rev).missing).toBe(false)
	})

	it("says when a reference can't be put back, and keeps the view it had", () => {
		const previous = { clineMessages: [], transcriptWindow: undefined, paneThreadViews: [] }
		const { post, missing } = resolveStatePost(
			wire({ paneThreadViews: [{ id: "x", key: "k", clineMessages: [5] }] }),
			previous,
		)
		expect(missing).toBe(true)
		expect(post.paneThreadViews).toEqual([])
	})

	it("a post without references is passed through as is", () => {
		const incoming = wire({ clineMessages: A, transcriptWindow: windowOf("a") })
		expect(resolveStatePost(incoming, { clineMessages: [], paneThreadViews: [] }).post).toBe(incoming)
	})
})

describe("a post that sends only changed rows (P2)", () => {
	it("counts on the rows it orders: one the webview lacks is found out, not skipped silently", () => {
		const window = windowOf("a")
		// The webview has rows 1 and 2; a recovery that failed never brought row 3.
		let replica = applyStateSnapshot(createReplicaState(), A, 1, 1, undefined, window)
		const delta = wire({ epoch: 1, stateVersion: 2, transcriptWindow: window, clineMessages: [], transcriptOrder: [1, 2, 3] })
		replica = applyStateSnapshot(replica, [], 1, 2, undefined, window, [1, 2, 3])
		expect(replica.messages.map((message) => message.ts)).toEqual([1, 2])
		expect(lacksOrderedRows(delta, replica)).toBe(true)
		// Every ordered row here: nothing lacking. Another epoch's (dropped) post counts on nothing.
		expect(lacksOrderedRows({ ...delta, transcriptOrder: [1, 2] }, replica)).toBe(false)
		expect(lacksOrderedRows({ ...delta, epoch: 0 }, replica)).toBe(false)
		expect(lacksOrderedRows({ ...delta, transcriptOrder: undefined }, replica)).toBe(false)
	})
})

describe("the transcript just left", () => {
	const previous = { clineMessages: A, transcriptWindow: windowOf("a") }
	it("is the previous transcript when another thread's arrives", () => {
		expect(nextLeftTranscript(wire({ clineMessages: B, transcriptWindow: windowOf("b") }), previous, undefined)).toEqual({
			threadId: "a",
			clineMessages: A,
			transcriptWindow: previous.transcriptWindow,
		})
	})
	it("stays through posts of the same thread or without a transcript, and goes with home", () => {
		const left = { threadId: "z", clineMessages: [] }
		expect(nextLeftTranscript(wire({ clineMessages: A, transcriptWindow: windowOf("a") }), previous, left)).toBe(left)
		expect(nextLeftTranscript(wire({ mode: "plan" }), previous, left)).toBe(left)
		expect(nextLeftTranscript(wire({ clineMessages: [] }), previous, left)).toBeUndefined()
	})
})

describe("unchanged values", () => {
	it("keep their identity, and history items are kept one by one", () => {
		const history = [
			{ id: "1", ts: 1, task: "x" },
			{ id: "2", ts: 2, task: "y" },
		] as ExtensionState["taskHistory"]
		const previous = { apiConfiguration: { a: 1 }, taskHistory: history } as unknown as ExtensionState
		const post = keepUnchanged(
			wire({ apiConfiguration: { a: 1 }, taskHistory: [{ ...history[0] }, { ...history[1], task: "z" }] }),
			previous,
		)
		expect(post.apiConfiguration).toBe(previous.apiConfiguration)
		expect(post.taskHistory?.[0]).toBe(history[0])
		expect(post.taskHistory?.[1]).not.toBe(history[1])
		expect(keepUnchanged(wire({ taskHistory: history.map((item) => ({ ...item })) }), previous).taskHistory).toBe(history)
	})

	it("a full post that names what's gone builds on the current state without it", () => {
		const previous = { mode: "act", modelSettings: {}, apiConfiguration: {} } as unknown as ExtensionState
		expect(fullPostBase(previous, wire({ version: "1" }))).toEqual({})
		expect(fullPostBase(previous, wire({ version: "1", clearedKeys: ["modelSettings"] }))).toEqual({
			mode: "act",
			apiConfiguration: {},
		})
	})
})
