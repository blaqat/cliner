import { type FSWatcher, promises as fs, watch } from "node:fs"
import path from "node:path"
import { isActiveRun, isLiveRun } from "@shared/automations"
import { withFileLock, writeFileAtomic } from "../file-lock"
import type { StoredAutomationRun } from "./automation-runner"

/** How often a window that owns active runs says it's still open. */
const LEASE_BEAT_MS = 10_000
/** A window that hasn't said so for this long closed or crashed. */
const LEASE_STALE_MS = 45_000
/** Picks up a window that went away without anything changing on disk. */
const POLL_MS = 20_000

interface RunFile {
	/** Goes up by one with every write, from any window. */
	rev: number
	/** The window running it, while it's active there. */
	owner?: string
	run: StoredAutomationRun
}

/** A run another window wrote, as this window should now see it. */
export interface ExternalRun {
	run: StoredAutomationRun
	/** For a run this window is running: only the fields another window changed. */
	patch?: Partial<StoredAutomationRun>
}

/** JSON with sorted keys, so the same run always compares equal. */
function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, entry) =>
		entry && typeof entry === "object" && !Array.isArray(entry)
			? Object.fromEntries(
					Object.keys(entry)
						.sort()
						.map((key) => [key, entry[key]]),
				)
			: entry,
	)
}

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b)

/**
 * Automation runs on disk, one file per run, shared by every VS Code window. A window writes only the
 * runs it changed, merged field by field with what other windows wrote since it last looked, so one
 * window never drops another's runs or undoes its changes. The window running a run owns it and keeps
 * a lease fresh; other windows don't treat that run as interrupted while the lease is fresh.
 */
export class AutomationRunFiles {
	/** The version of each run this window last read or wrote. */
	private readonly base = new Map<string, { rev: number; run: StoredAutomationRun }>()
	private beat: ReturnType<typeof setInterval> | undefined
	private watcher: FSWatcher | undefined
	private poll: ReturnType<typeof setInterval> | undefined
	private debounce: ReturnType<typeof setTimeout> | undefined

	constructor(
		private readonly root: () => string,
		readonly owner: string,
		private readonly options: { leaseStaleMs?: number; now?: () => number } = {},
	) {}

	private now(): number {
		return this.options.now?.() ?? Date.now()
	}

	private dir(): string {
		return path.join(this.root(), "automation-runs")
	}

	private file(id: string): string {
		return path.join(this.dir(), `${encodeURIComponent(id)}.json`)
	}

	private lockFor(id: string): string {
		return path.join(this.dir(), ".locks", encodeURIComponent(id))
	}

	private leaseFile(owner: string): string {
		return path.join(this.dir(), ".owners", encodeURIComponent(owner))
	}

	private async read(id: string): Promise<RunFile | undefined> {
		try {
			const parsed = JSON.parse(await fs.readFile(this.file(id), "utf8")) as RunFile
			return parsed?.run?.id === id && typeof parsed.rev === "number" ? parsed : undefined
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
			throw error
		}
	}

	/** Moves the single file earlier builds kept into one file per run, once. */
	private async migrate(): Promise<void> {
		const legacy = path.join(this.root(), "automation-runs.json")
		let runs: StoredAutomationRun[]
		try {
			const parsed = JSON.parse(await fs.readFile(legacy, "utf8"))
			runs = Array.isArray(parsed) ? parsed : []
		} catch {
			return
		}
		await fs.mkdir(this.dir(), { recursive: true })
		for (const run of runs) {
			if (!run?.id) continue
			// Another window may be migrating too: the first file written wins.
			await fs
				.writeFile(this.file(run.id), JSON.stringify({ rev: 1, run } satisfies RunFile), { flag: "wx" })
				.catch(() => {})
		}
		await fs.rename(legacy, `${legacy}.migrated`).catch(() => {})
	}

	/** When each run's file last changed, as this window last saw it: unchanged files aren't read again. */
	private readonly stamps = new Map<string, number>()

	private async stamp(id: string): Promise<void> {
		const stat = await fs.stat(this.file(id)).catch(() => undefined)
		if (stat) this.stamps.set(id, stat.mtimeMs)
		else this.stamps.delete(id)
	}

	/** The runs on disk: their ids, and the files that changed since this window last saw them. */
	private async list(): Promise<{ ids: Set<string>; files: RunFile[] }> {
		let names: string[]
		try {
			names = await fs.readdir(this.dir())
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ids: new Set(), files: [] }
			throw error
		}
		const ids = new Set(
			names.filter((name) => name.endsWith(".json")).map((name) => decodeURIComponent(name.slice(0, -".json".length))),
		)
		const files = await Promise.all(
			[...ids].map(async (id) => {
				const stat = await fs.stat(this.file(id)).catch(() => undefined)
				if (!stat) return undefined
				if (this.base.has(id) && this.stamps.get(id) === stat.mtimeMs) return undefined
				const file = await this.read(id).catch(() => undefined)
				if (file) this.stamps.set(id, stat.mtimeMs)
				return file
			}),
		)
		return { ids, files: files.filter((file): file is RunFile => !!file) }
	}

	/** Every run on disk; remembers them as this window's starting point. */
	async readAll(): Promise<StoredAutomationRun[]> {
		await this.migrate()
		const { files } = await this.list()
		for (const file of files) this.base.set(file.run.id, { rev: file.rev, run: file.run })
		return files.map((file) => file.run)
	}

	/**
	 * What other windows changed since this window last looked. `isLocal` says which runs this window is
	 * running: those keep their in-memory state and get only the fields changed elsewhere.
	 */
	async refresh(isLocal: (id: string) => boolean): Promise<{ changed: ExternalRun[]; removed: string[] }> {
		const { ids: seen, files } = await this.list()
		const changed: ExternalRun[] = []
		for (const file of files) {
			const base = this.base.get(file.run.id)
			if (base?.rev === file.rev) continue
			if (base && isLocal(file.run.id)) {
				const patch = Object.fromEntries(
					[...new Set([...Object.keys(base.run), ...Object.keys(file.run)])]
						.filter(
							(key) =>
								!same(base.run[key as keyof StoredAutomationRun], file.run[key as keyof StoredAutomationRun]),
						)
						.map((key) => [key, file.run[key as keyof StoredAutomationRun]]),
				) as Partial<StoredAutomationRun>
				// Merged into the next write; the base stays so this window's own changes still win.
				if (Object.keys(patch).length) changed.push({ run: file.run, patch })
				continue
			}
			this.base.set(file.run.id, { rev: file.rev, run: file.run })
			changed.push({ run: file.run })
		}
		const removed = [...this.base.keys()].filter((id) => !seen.has(id) && !isLocal(id))
		for (const id of removed) {
			this.base.delete(id)
			this.stamps.delete(id)
			this.deleted.add(id)
		}
		return { changed, removed }
	}

	/**
	 * Writes the runs that changed since this window last read or wrote them, and removes the ones it
	 * dropped. Throws when a write fails. Returns the runs whose saved version took fields from another
	 * window, and the runs another window deleted, so the caller can show them.
	 */
	async save(
		runs: readonly StoredAutomationRun[],
		isLocal: (id: string) => boolean,
	): Promise<{ merged: ExternalRun[]; removed: string[] }> {
		const merged: ExternalRun[] = []
		const removed: string[] = []
		const ids = new Set(runs.map((run) => run.id))
		for (const run of runs) {
			const base = this.base.get(run.id)
			if (base && same(base.run, run)) continue
			if (this.deleted.has(run.id) && !isLocal(run.id)) continue
			const written = await this.write(run, isLocal(run.id))
			if (written === "deleted") removed.push(run.id)
			else if (written) merged.push(written)
		}
		for (const id of [...this.base.keys()]) if (!ids.has(id)) await this.remove(id)
		this.keepLease(runs.some((run) => isActiveRun(run) && isLocal(run.id)))
		return { merged, removed }
	}

	/** Runs another window deleted: this window never writes them back. */
	private readonly deleted = new Set<string>()

	private async write(run: StoredAutomationRun, local: boolean): Promise<ExternalRun | "deleted" | undefined> {
		return withFileLock(this.lockFor(run.id), async () => {
			const disk = await this.read(run.id)
			const base = this.base.get(run.id)
			// Deleted in another window: only the window running it may write it back.
			if (base && !disk && !local) {
				this.base.delete(run.id)
				this.deleted.add(run.id)
				return "deleted"
			}
			let next = run
			let patch: Partial<StoredAutomationRun> | undefined
			if (disk && disk.rev !== base?.rev) {
				// Changed elsewhere since this window looked: keep this window's changes and take the rest.
				const before = (base?.run ?? {}) as Record<string, unknown>
				const ours = run as unknown as Record<string, unknown>
				const theirs = disk.run as unknown as Record<string, unknown>
				const merged: Record<string, unknown> = {}
				const taken: Record<string, unknown> = {}
				for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
					const value = base && same(ours[key], before[key]) ? theirs[key] : ours[key]
					if (value !== undefined) merged[key] = value
					if (!same(value, ours[key])) taken[key] = value
				}
				next = merged as unknown as StoredAutomationRun
				if (Object.keys(taken).length) patch = taken as Partial<StoredAutomationRun>
			}
			// The lease is on disk before any run names this window as its owner.
			if (local && isActiveRun(next) && !this.beat) {
				await this.touchLease()
				this.keepLease(true)
			}
			const file: RunFile = {
				rev: (disk?.rev ?? 0) + 1,
				...((local && isActiveRun(next)) || (!local && disk?.owner) ? { owner: local ? this.owner : disk?.owner } : {}),
				run: next,
			}
			await writeFileAtomic(this.file(run.id), JSON.stringify(file))
			await this.stamp(run.id)
			this.base.set(run.id, { rev: file.rev, run: next })
			return patch ? { run: next, patch } : undefined
		})
	}

	private async remove(id: string): Promise<void> {
		await withFileLock(this.lockFor(id), async () => {
			await fs.rm(this.file(id), { force: true })
		})
		this.base.delete(id)
		this.stamps.delete(id)
	}

	/** Whether the window that wrote `owner` is still open. */
	private async alive(owner: string | undefined): Promise<boolean> {
		if (!owner) return false
		if (owner === this.owner) return true
		const lease = await fs.stat(this.leaseFile(owner)).catch(() => undefined)
		return !!lease && this.now() - lease.mtimeMs < (this.options.leaseStaleMs ?? LEASE_STALE_MS)
	}

	/**
	 * Makes this window the run's owner unless another open window is running it. Returns the run as
	 * saved, which the caller should go on from, or undefined when another window owns it.
	 */
	async claim(id: string): Promise<{ run?: StoredAutomationRun } | undefined> {
		return withFileLock(this.lockFor(id), async () => {
			const disk = await this.read(id)
			if (!disk) return {}
			if (disk.owner !== this.owner && isActiveRun(disk.run) && (await this.alive(disk.owner))) return undefined
			await this.touchLease()
			this.keepLease(true)
			const file: RunFile = { rev: disk.rev + 1, owner: this.owner, run: disk.run }
			await writeFileAtomic(this.file(id), JSON.stringify(file))
			await this.stamp(id)
			this.base.set(id, { rev: file.rev, run: disk.run })
			return { run: disk.run }
		})
	}

	/** Whether a run that's going on disk belongs to another open window. */
	async ownedElsewhere(id: string): Promise<boolean> {
		const disk = await this.read(id).catch(() => undefined)
		return !!disk && disk.owner !== this.owner && isLiveRun(disk.run) && (await this.alive(disk.owner))
	}

	private touchLease(): Promise<void> {
		return writeFileAtomic(this.leaseFile(this.owner), String(this.now()))
	}

	private keepLease(on: boolean): void {
		if (on && !this.beat) {
			this.beat = setInterval(() => void this.touchLease().catch(() => {}), LEASE_BEAT_MS)
			;(this.beat as { unref?: () => void }).unref?.()
		} else if (!on && this.beat) {
			// The lease goes stale on its own; removing it here could race the next claim's first beat.
			clearInterval(this.beat)
			this.beat = undefined
		}
	}

	/** Calls `onChange` when another window may have changed a run (debounced), and now and then anyway. */
	watch(onChange: () => void): void {
		if (this.watcher || this.poll) return
		const fire = () => {
			clearTimeout(this.debounce)
			this.debounce = setTimeout(onChange, 150)
			;(this.debounce as { unref?: () => void }).unref?.()
		}
		void fs
			.mkdir(this.dir(), { recursive: true })
			.then(() => {
				if (this.poll === undefined) return
				this.watcher = watch(this.dir(), (_event, name) => {
					if (!name || String(name).endsWith(".json")) fire()
				})
				this.watcher.on("error", () => {})
			})
			.catch(() => {})
		this.poll = setInterval(fire, POLL_MS)
		;(this.poll as { unref?: () => void }).unref?.()
	}

	/** This window is closing: stop watching and let other windows take over its runs. */
	async dispose(): Promise<void> {
		this.watcher?.close()
		this.watcher = undefined
		clearInterval(this.poll)
		this.poll = undefined
		clearTimeout(this.debounce)
		clearInterval(this.beat)
		this.beat = undefined
		await fs.rm(this.leaseFile(this.owner), { force: true }).catch(() => {})
	}
}
