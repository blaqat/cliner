import { stat } from "node:fs/promises"
import type { ClineMessage } from "@shared/ExtensionMessage"

export const THREAD_TRANSCRIPT_BUDGET = 128 * 1024 * 1024

export async function transcriptFileStamp(file: string): Promise<{ version: string; bytes: number } | undefined> {
	try {
		const info = await stat(file, { bigint: true })
		if (info.isFile()) {
			return {
				version: `${file}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
				bytes: Number(info.size),
			}
		}
	} catch {
		// A source we cannot validate cannot supply a cached transcript.
	}
	return undefined
}

function estimatedBytes(value: unknown): number {
	if (typeof value === "string") return 24 + value.length * 2
	if (!value || typeof value !== "object") return 8
	return Object.values(value).reduce<number>((bytes, part) => bytes + 24 + estimatedBytes(part), 64)
}

// The rows are JSON-shaped. Copy containers while sharing immutable strings such as diff text.
function copyRow<T>(value: T): T {
	if (!value || typeof value !== "object") return value
	if (Array.isArray(value)) return value.map(copyRow) as T
	return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copyRow(part)])) as T
}

interface Entry {
	version: string
	rows: ClineMessage[]
	bytes: number
}

export class ThreadTranscriptCache {
	private readonly entries = new Map<string, Entry>()
	private bytes = 0

	constructor(private readonly budget = THREAD_TRANSCRIPT_BUDGET) {}

	read(id: string, version: string): ClineMessage[] | undefined {
		const entry = this.entries.get(id)
		if (entry?.version !== version) {
			this.evict(id)
			return undefined
		}
		this.entries.delete(id)
		this.entries.set(id, entry)
		return entry.rows.map(copyRow)
	}

	has(id: string, version: string): boolean {
		return this.entries.get(id)?.version === version
	}

	/** Bytes left before warming would have to evict. */
	freeBytes(): number {
		return this.budget - this.bytes
	}

	entryBytes(id: string, version: string, rows: ClineMessage[]): number {
		return estimatedBytes(rows) + 256 + id.length * 2 + version.length * 2
	}

	/** A foreground open may evict old entries. Warming keeps the newest working set. */
	store(id: string, version: string, rows: ClineMessage[], background = false): boolean {
		const bytes = this.entryBytes(id, version, rows)
		const previous = this.entries.get(id)
		if (bytes > this.budget || (background && this.bytes - (previous?.bytes ?? 0) + bytes > this.budget)) return false
		this.evict(id)
		while (this.bytes + bytes > this.budget) this.evict(this.entries.keys().next().value!)
		this.entries.set(id, { version, rows, bytes })
		this.bytes += bytes
		return true
	}

	copy(rows: ClineMessage[]): ClineMessage[] {
		return rows.map(copyRow)
	}

	evict(id: string): void {
		const entry = this.entries.get(id)
		if (!entry) return
		this.bytes -= entry.bytes
		this.entries.delete(id)
	}

	retain(eligible: ReadonlySet<string>): void {
		for (const id of this.entries.keys()) {
			if (!eligible.has(id)) this.evict(id)
		}
	}

	clear(): void {
		this.entries.clear()
		this.bytes = 0
	}
}
