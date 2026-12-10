import { describe, expect, it, vi } from "vitest"
import type { ExtensionStateUpdate } from "@/shared/ExtensionMessage"
import { sendStateUpdate, subscribeToState } from "./subscribeToState"

const cleanups = vi.hoisted(() => new Map<string, () => void>())
vi.mock("@/services/telemetry", () => ({ telemetryService: { captureGrpcResponseSize: vi.fn() } }))
vi.mock("../grpc-handler", () => ({
	getRequestRegistry: () => ({ registerRequest: (id: string, cleanup: () => void) => cleanups.set(id, cleanup) }),
}))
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
		await subscribeToState({ getStateToPostToWebview: async () => snapshot() } as never, {}, failed)
		await sendStateUpdate(snapshot())
		await settle()
		expect(failed).toHaveBeenCalledTimes(1)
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
