import os from "node:os"
import { performance } from "node:perf_hooks"

// A short, in-memory record of how long thread opens take, one line per open, copied from Settings › About.
// Nothing is written to disk or sent anywhere.

const MAX_LINES = 40
const lines: string[] = []
let active: OpenTiming | undefined

function clock(): string {
	return new Date().toISOString().slice(11, 23)
}

export class OpenTiming {
	private readonly start = performance.now()
	private last = this.start
	private readonly steps: string[] = []
	private readonly notes: string[] = []
	private done = false

	constructor(private readonly id: string) {}

	/** Records the time since the previous step. */
	step(name: string, detail?: string): void {
		const now = performance.now()
		this.steps.push(`${name} ${Math.round(now - this.last)}${detail ? ` (${detail})` : ""}`)
		this.last = now
	}

	/** Adds a fact about the open, such as what a listing read. */
	note(text: string): void {
		if (this.notes.length < 12) this.notes.push(text)
	}

	finish(outcome?: string): void {
		if (this.done) return
		this.done = true
		if (active === this) active = undefined
		const total = Math.round(performance.now() - this.start)
		const tail = this.notes.length ? ` | ${this.notes.join(" · ")}` : ""
		push(`${clock()} host  ${this.id.slice(-8)} ${total}ms${outcome ? ` ${outcome}` : ""}: ${this.steps.join(" · ")}${tail}`)
	}
}

function push(line: string): void {
	lines.push(line)
	if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES)
}

export function beginOpenTiming(id: string): OpenTiming {
	active?.finish("replaced")
	active = new OpenTiming(id)
	return active
}

/** The open in progress, if any, so work it triggers can add notes. */
export function activeOpenTiming(): OpenTiming | undefined {
	return active
}

/** Times `work` and notes it on the open in progress. */
export async function timeOpenPart<T>(label: string, work: () => Promise<T> | T, detail?: (value: T) => string): Promise<T> {
	const timing = active
	if (!timing) return work()
	const start = performance.now()
	const value = await work()
	const extra = detail?.(value)
	timing.note(`${label} ${Math.round(performance.now() - start)}${extra ? ` ${extra}` : ""}`)
	return value
}

export function openTimingsReport(): string {
	const header = `${process.platform} ${os.release()} · ${os.cpus().length} CPUs · node ${process.versions.node}`
	return [header, ...lines].join("\n")
}
