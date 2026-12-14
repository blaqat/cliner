import { describe, expect, it, vi } from "vitest"
import type { ExtensionStateUpdate } from "@/shared/ExtensionMessage"
import { GrpcRequestRegistry } from "../grpc-request-registry"
import {
	endWebviewDocument,
	noteWebviewDocument,
	openWebviewStreams,
	trackWebviewStream,
	untrackWebviewStream,
} from "../webview-streams"
import { sendStateUpdate, subscribeToState } from "./subscribeToState"

const registry = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock("@/services/telemetry", () => ({ telemetryService: { captureGrpcResponseSize: vi.fn() } }))
vi.mock("@/shared/services/Logger", () => ({ Logger: { error: vi.fn(), log: vi.fn() } }))
vi.mock("../grpc-handler", () => ({ getRequestRegistry: () => registry.current }))
vi.mock("../ui/subscribeToPartialMessage", () => ({ newestPostedPartialEpoch: () => 0 }))

const state = (n: number): ExtensionStateUpdate => ({
	taskHistoryVersion: String(n),
	taskHistory: [],
	oneViewEnabled: n % 2 === 0,
})
const settle = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

/** One webview document: what VscodeWebviewProvider and handleGrpcRequest do for its state subscription. */
async function openDocument(owner: object, clientId: string) {
	noteWebviewDocument(owner, clientId)
	const requestId = `${clientId}:state`
	const stream = vi.fn().mockResolvedValue(undefined)
	trackWebviewStream(owner, requestId, clientId)
	await subscribeToState({ getStateToPostToWebview: async () => state(0) } as never, {}, stream, requestId)
	return stream
}

describe("a reloaded webview's streams (P4)", () => {
	it("end when its next document makes its first request: after 2 reloads each post is delivered once", async () => {
		registry.current = new GrpcRequestRegistry()
		const provider = {}
		const first = await openDocument(provider, "doc-1")
		// "Developer: Reload Webviews": the document goes without cancelling anything.
		const second = await openDocument(provider, "doc-2")
		const third = await openDocument(provider, "doc-3")
		expect(openWebviewStreams(provider)).toBe(1)
		for (const stream of [first, second, third]) stream.mockClear()
		await sendStateUpdate(state(1))
		await sendStateUpdate(state(2))
		await settle()
		expect(first).not.toHaveBeenCalled()
		expect(second).not.toHaveBeenCalled()
		expect(third).toHaveBeenCalledTimes(2)
		// More requests from the current document end nothing.
		expect(noteWebviewDocument(provider, "doc-3")).toBe(0)
		endWebviewDocument(provider)
	})

	it("end with the view, and only the owner's", async () => {
		registry.current = new GrpcRequestRegistry()
		const sidebar = {}
		const other = {}
		const mine = await openDocument(sidebar, "sidebar-doc")
		const theirs = await openDocument(other, "other-doc")
		expect(endWebviewDocument(sidebar)).toBe(1)
		mine.mockClear()
		theirs.mockClear()
		await sendStateUpdate(state(3))
		await settle()
		expect(mine).not.toHaveBeenCalled()
		expect(theirs).toHaveBeenCalledTimes(1)
		// A view resolved again starts over: its first document's streams are kept.
		const again = await openDocument(sidebar, "sidebar-doc-2")
		again.mockClear()
		await sendStateUpdate(state(4))
		await settle()
		expect(again).toHaveBeenCalledTimes(1)
		endWebviewDocument(sidebar)
		endWebviewDocument(other)
	})

	it("a stream the webview cancelled itself is forgotten", async () => {
		registry.current = new GrpcRequestRegistry()
		const provider = {}
		await openDocument(provider, "doc")
		untrackWebviewStream("doc:state")
		;(registry.current as GrpcRequestRegistry).cancelRequest("doc:state")
		expect(openWebviewStreams(provider)).toBe(0)
		expect(endWebviewDocument(provider)).toBe(0)
	})
})
