import { describe, expect, it } from "vitest"
import { RESYNC_BACKOFF_MS, type StateStreamCallbacks, StateSync } from "./stateSync"

/** A fake host: each subscribe is a stream the test drives, and timers the test fires. */
function harness() {
	const streams: { callbacks: StateStreamCallbacks<string>; cancelled: boolean }[] = []
	const applied: { post: string; fresh: boolean }[] = []
	const timers: { run: () => void; at: number; cleared: boolean }[] = []
	let now = 0
	const sync = new StateSync<string>({
		subscribe: (callbacks) => {
			const stream = { callbacks, cancelled: false }
			streams.push(stream)
			return () => {
				stream.cancelled = true
			}
		},
		apply: (post, fresh) => applied.push({ post, fresh }),
		timers: {
			set: (run, ms) => {
				const timer = { run, at: now + ms, cleared: false }
				timers.push(timer)
				return timer
			},
			clear: (timer) => {
				;(timer as { cleared: boolean }).cleared = true
			},
			now: () => now,
		},
		firstPostTimeoutMs: 5000,
	})
	/** Moves the clock on, firing the timers due. */
	const advance = (ms: number) => {
		now += ms
		for (const timer of timers.filter((entry) => !entry.cleared && entry.at <= now)) {
			timer.cleared = true
			timer.run()
		}
	}
	const latest = () => streams[streams.length - 1]
	return { sync, streams, applied, advance, latest }
}

describe("the webview's state subscription", () => {
	it("applies the first post of a subscription as the whole state, then the rest as changes", () => {
		const { sync, applied, latest } = harness()
		sync.start()
		latest().callbacks.onResponse("full")
		latest().callbacks.onResponse("delta")
		expect(applied).toEqual([
			{ post: "full", fresh: true },
			{ post: "delta", fresh: false },
		])
	})

	it("subscribes again for the whole state when a post lacks something, once per resync", () => {
		const { sync, streams, applied, advance, latest } = harness()
		sync.start()
		latest().callbacks.onResponse("full")
		sync.resync("missing")
		sync.resync("missing again")
		advance(0)
		expect(streams).toHaveLength(2)
		expect(streams[0].cancelled).toBe(true)
		// Requests while the new subscription's first post is on its way don't start another.
		sync.resync("missing while waiting")
		advance(0)
		expect(streams).toHaveLength(2)
		latest().callbacks.onResponse("full again")
		expect(applied.at(-1)).toEqual({ post: "full again", fresh: true })
	})

	it("a failed resync is tried again with backoff until a whole state arrives (P2)", () => {
		const { sync, streams, applied, advance, latest } = harness()
		sync.start()
		latest().callbacks.onResponse("full")
		sync.resync("missing")
		advance(0)
		// The host can't build the state: the stream errors (and then ends).
		latest().callbacks.onError(new Error("Task changed while building webview state"))
		latest().callbacks.onComplete()
		advance(RESYNC_BACKOFF_MS[1] - 1)
		expect(streams).toHaveLength(2)
		advance(1)
		expect(streams).toHaveLength(3)
		// No first post at all: the watchdog tries again, after a longer wait.
		advance(5000)
		advance(RESYNC_BACKOFF_MS[2] - 1)
		expect(streams).toHaveLength(3)
		advance(1)
		expect(streams).toHaveLength(4)
		// Each try cancelled the one before; only the last one's posts apply.
		expect(streams.slice(0, 3).every((stream) => stream.cancelled)).toBe(true)
		streams[2].callbacks.onResponse("late post of a dropped try")
		latest().callbacks.onResponse("full at last")
		expect(applied.map((entry) => entry.post)).toEqual(["full", "full at last"])
		expect(applied.at(-1)?.fresh).toBe(true)
	})

	it("a stream that errors or ends later is replaced too, so posts never stop silently", () => {
		const { sync, streams, advance, latest } = harness()
		sync.start()
		latest().callbacks.onResponse("full")
		latest().callbacks.onComplete()
		advance(0)
		expect(streams).toHaveLength(2)
	})

	it("a recovery can't put another thread's transcript under the current title (P3 race)", () => {
		// Thread A is shown; a post lacks a row, so the webview resyncs. Before the new subscription's
		// first post arrives, the user focuses B: the old subscription still delivers B's post, and the
		// new one's first post is the host's whole state at that time, B's.
		const { sync, applied, advance, streams, latest } = harness()
		sync.start()
		latest().callbacks.onResponse(JSON.stringify({ task: "A", transcript: "A" }))
		sync.resync("missing")
		advance(0)
		streams[0].callbacks.onResponse(JSON.stringify({ task: "B", transcript: "B (delta)" }))
		latest().callbacks.onResponse(JSON.stringify({ task: "B", transcript: "B" }))
		// Only posts in the current subscription's order apply: never A's transcript with B's title, or
		// the old subscription's delta (whose base the webview lacks).
		expect(applied.map((entry) => JSON.parse(entry.post))).toEqual([
			{ task: "A", transcript: "A" },
			{ task: "B", transcript: "B" },
		])
	})

	it("stops for good when disposed", () => {
		const { sync, streams, applied, advance, latest } = harness()
		sync.start()
		sync.dispose()
		expect(latest().cancelled).toBe(true)
		latest().callbacks.onResponse("late")
		sync.resync("missing")
		advance(60_000)
		expect(streams).toHaveLength(1)
		expect(applied).toEqual([])
	})
})
