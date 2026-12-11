import type { ClineMessage, ExtensionState, ExtensionStateUpdate, PaneThreadView } from "@shared/ExtensionMessage"
import type { TranscriptWindowState } from "@shared/transcript-window"
import { describe, expect, it } from "vitest"
import { fullPostBase, keepUnchanged, nextLeftTranscript, resolveStatePost } from "./statePost"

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

describe("a state post's references", () => {
	it("puts back the transcript's rows and window from the thread's pane view", () => {
		const previous = { clineMessages: A, transcriptWindow: windowOf("a"), paneThreadViews: [view("b", B)] }
		const { post, missing } = resolveStatePost(wire({ clineMessages: [10, 11], transcriptWindow: { known: "b" } }), previous)
		expect(missing).toBe(false)
		expect(post.clineMessages).toEqual(B)
		expect(post.clineMessages?.[0]).toBe(B[0])
		expect(post.transcriptWindow).toBe(previous.paneThreadViews[0].transcriptWindow)
	})

	it("puts back a pane view's rows from the transcript just left, keeping the row objects", () => {
		const left = { threadId: "a", clineMessages: A, transcriptWindow: windowOf("a") }
		const previous = { clineMessages: B, transcriptWindow: windowOf("b"), paneThreadViews: [] }
		const edited = row(2, "edited")
		const { post } = resolveStatePost(
			wire({ paneThreadViews: [{ id: "a", key: "k", clineMessages: [1, edited], transcriptWindow: { known: "a" } }] }),
			previous,
			left,
		)
		expect(post.paneThreadViews?.[0].clineMessages).toEqual([A[0], edited])
		expect(post.paneThreadViews?.[0].clineMessages[0]).toBe(A[0])
		expect(post.paneThreadViews?.[0].transcriptWindow).toBe(left.transcriptWindow)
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
