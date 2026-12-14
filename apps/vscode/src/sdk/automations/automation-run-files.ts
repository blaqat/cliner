import { promises as fs } from "node:fs"
import path from "node:path"
import { Logger } from "@/shared/services/Logger"
import { writeFileAtomic } from "../file-lock"
import type { StoredAutomationRun } from "./automation-runner"

const READ_AT_ONCE = 16

/** Run history on disk, one file per run. Each save atomically replaces only the runs that changed locally. */
export class AutomationRunFiles {
	private readonly saved = new Map<string, string>()

	constructor(private readonly root: () => string) {}

	private dir(): string {
		return path.join(this.root(), "automation-runs")
	}

	private file(id: string): string {
		return path.join(this.dir(), `${encodeURIComponent(id)}.json`)
	}

	async readAll(): Promise<StoredAutomationRun[]> {
		let names: string[]
		try {
			names = await fs.readdir(this.dir())
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
			throw error
		}
		const queue = names.filter((name) => name.endsWith(".json"))
		const runs: StoredAutomationRun[] = []
		const read = async () => {
			for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
				try {
					const file = path.join(this.dir(), name)
					// Older per-run files also had a revision and sometimes an owner.
					const { run } = JSON.parse(await fs.readFile(file, "utf8")) as { run?: StoredAutomationRun }
					if (typeof run?.id !== "string" || this.file(run.id) !== file) continue
					this.saved.set(run.id, JSON.stringify({ run }))
					runs.push(run)
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT")
						Logger.warn(`[automations] Skipped unreadable run file ${name}:`, error)
				}
			}
		}
		await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, queue.length) }, read))
		return runs
	}

	/** The host serializes saves, so this always compares against the last successful write. */
	async save(runs: readonly StoredAutomationRun[]): Promise<void> {
		const ids = new Set<string>()
		for (const run of runs) {
			ids.add(run.id)
			const json = JSON.stringify({ run })
			if (this.saved.get(run.id) === json) continue
			await writeFileAtomic(this.file(run.id), json)
			this.saved.set(run.id, json)
		}
		for (const id of this.saved.keys()) {
			if (ids.has(id)) continue
			await fs.rm(this.file(id), { force: true })
			this.saved.delete(id)
		}
	}
}
