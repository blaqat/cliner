export interface StateStreamCallbacks<T> {
	onResponse: (response: T) => void
	onError: (error: Error) => void
	onComplete: () => void
}

interface Timers {
	set: (run: () => void, ms: number) => unknown
	clear: (handle: unknown) => void
	now: () => number
}

export interface StateSyncOptions<T> {
	/** Opens the host's state subscription and returns what cancels it. */
	subscribe: (callbacks: StateStreamCallbacks<T>) => () => void
	/**
	 * Applies a post of the current subscription. `fresh` marks its first one: the host's whole state,
	 * with nothing left out, which replaces what the webview has.
	 */
	apply: (response: T, fresh: boolean) => void
	/** Called each time the webview subscribes again, with why (for diagnostics). */
	onResync?: (reason: string) => void
	timers?: Timers
	/** How long a new subscription may take to send its first post before the webview tries again. */
	firstPostTimeoutMs?: number
}

/** Waits before each try after the first, doubling up to the last. */
export const RESYNC_BACKOFF_MS = [0, 250, 500, 1000, 2000, 4000, 8000] as const
/** After this long without trouble, the next resync starts the backoff again. */
const BACKOFF_RESET_MS = 30_000

const defaultTimers: Timers = {
	set: (run, ms) => setTimeout(run, ms),
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	now: () => Date.now(),
}

/**
 * The webview's state subscription. The host sends each subscriber only what changed since its last
 * post (see state-delta.ts), so when the webview finds it lacks something a post counts on, it can't
 * patch it in: it subscribes again, which gives it a new subscriber on the host with nothing assumed,
 * whose first post is the whole state. That post arrives in order on the stream, so it is never one
 * thread's transcript under another's title, and posts of the replaced subscription are ignored.
 *
 * A resync that fails (the stream errors or ends, or its first post doesn't come) is tried again with
 * backoff until a first post arrives.
 */
export class StateSync<T> {
	private readonly timers: Timers
	private generation = 0
	private cancel?: () => void
	private awaitingFirst = false
	private retry?: unknown
	private watchdog?: unknown
	private attempt = 0
	private lastTrouble = Number.NEGATIVE_INFINITY
	private disposed = false

	constructor(private readonly options: StateSyncOptions<T>) {
		this.timers = options.timers ?? defaultTimers
	}

	start(): void {
		this.open()
	}

	/**
	 * The webview may lack something the host counts on: subscribe again for the whole state. While a
	 * resync is under way this does nothing; its first post settles it.
	 */
	resync(reason: string): void {
		if (this.disposed || this.retry !== undefined || this.awaitingFirst) return
		this.schedule(reason)
	}

	dispose(): void {
		this.disposed = true
		this.generation++
		this.clearTimers()
		this.cancel?.()
		this.cancel = undefined
	}

	private schedule(reason: string): void {
		const now = this.timers.now()
		if (now - this.lastTrouble > BACKOFF_RESET_MS) this.attempt = 0
		this.lastTrouble = now
		const delay = RESYNC_BACKOFF_MS[Math.min(this.attempt, RESYNC_BACKOFF_MS.length - 1)]
		this.attempt++
		this.options.onResync?.(reason)
		this.retry = this.timers.set(() => {
			this.retry = undefined
			this.open()
		}, delay)
	}

	private clearTimers(): void {
		if (this.retry !== undefined) this.timers.clear(this.retry)
		if (this.watchdog !== undefined) this.timers.clear(this.watchdog)
		this.retry = undefined
		this.watchdog = undefined
	}

	private open(): void {
		if (this.disposed) return
		this.cancel?.()
		const generation = ++this.generation
		this.awaitingFirst = true
		const failed = (reason: string) => {
			// An error response also ends the stream: one try for both.
			if (generation !== this.generation || this.disposed || this.retry !== undefined) return
			this.awaitingFirst = false
			this.clearTimers()
			this.schedule(reason)
		}
		this.watchdog = this.timers.set(() => failed("no first post"), this.options.firstPostTimeoutMs ?? 10_000)
		this.cancel = this.options.subscribe({
			onResponse: (response) => {
				if (generation !== this.generation || this.disposed) return
				const fresh = this.awaitingFirst
				if (fresh) {
					this.awaitingFirst = false
					if (this.watchdog !== undefined) this.timers.clear(this.watchdog)
					this.watchdog = undefined
				}
				this.options.apply(response, fresh)
			},
			onError: (error) => failed(`error: ${error.message}`),
			onComplete: () => failed("ended"),
		})
	}
}
