import path from "node:path"
import { Worker } from "node:worker_threads"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { TranscriptSource } from "./thread-transcript-worker"

export type ProjectTranscript = (source: TranscriptSource) => Promise<ClineMessage[] | undefined>

export class ThreadTranscriptPrewarmer {
	private timer?: NodeJS.Timeout
	private worker?: Worker
	private running = false
	private requested = false
	private disposed = false

	constructor(
		private readonly canWarm: () => boolean,
		private readonly warm: (project: ProjectTranscript, waitForIdle: () => Promise<boolean>) => Promise<void>,
	) {}

	request(): void {
		if (this.disposed) return
		this.requested = true
		if (!this.running && !this.timer) {
			this.timer = setTimeout(() => {
				this.timer = undefined
				void this.run()
			}, 2_000)
			this.timer.unref()
		}
	}

	dispose(): void {
		this.disposed = true
		clearTimeout(this.timer)
		void this.worker?.terminate()
	}

	private async waitForIdle(): Promise<boolean> {
		do {
			// Yield between threads and let the renderer or stream use the host first.
			await new Promise<void>((resolve) => setTimeout(resolve, 40).unref())
		} while (!this.disposed && !this.canWarm())
		return !this.disposed
	}

	private async run(): Promise<void> {
		this.running = true
		this.requested = false
		try {
			if (await this.waitForIdle()) {
				await this.warm(
					(source) => this.project(source),
					() => this.waitForIdle(),
				)
			}
		} finally {
			this.running = false
			void this.worker?.terminate()
			this.worker = undefined
			if (this.requested) this.request()
		}
	}

	private project(source: TranscriptSource): Promise<ClineMessage[] | undefined> {
		const worker = (this.worker ??= new Worker(path.join(__dirname, "thread-transcript-worker.js"), {
			resourceLimits: { maxOldGenerationSizeMb: 256 },
		}))
		return new Promise((resolve, reject) => {
			const cleanup = () => {
				worker.off("message", onMessage)
				worker.off("error", onError)
				worker.off("exit", onExit)
			}
			const onMessage = (rows: ClineMessage[] | undefined) => {
				cleanup()
				resolve(rows)
			}
			const onError = (error: Error) => {
				cleanup()
				reject(error)
			}
			const onExit = () => {
				cleanup()
				resolve(undefined)
			}
			worker.once("message", onMessage)
			worker.once("error", onError)
			worker.once("exit", onExit)
			worker.postMessage(source)
		})
	}
}
