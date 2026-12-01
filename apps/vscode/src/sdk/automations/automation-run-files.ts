import { type FSWatcher, promises as fs, watch } from "node:fs"
import path from "node:path"
import { isActiveRun, isLiveRun } from "@shared/automations"
import { Logger } from "@/shared/services/Logger"
import { withFileLock, writeFileAtomic } from "../file-lock"
import type { StoredAutomationRun } from "./automation-runner"

/** How often a window that owns active runs says it's still open. */
const LEASE_BEAT_MS = 10_000
/** A window that hasn't said so for this long may have closed or crashed. */
const LEASE_STALE_MS = 45_000
/**
 * How long a lease must then stay unrenewed, on this window's own monotonic clock, before this window
 * takes the run over. The wall clock runs on while the machine sleeps, but timers don't: after a wake
 * every lease looks stale until its window's next beat, which comes within one beat of waking.
 */
const LEASE_CONFIRM_MS = LEASE_BEAT_MS * 1.5
/** Lease files of windows gone this long are removed. */
const LEASE_DEAD_MS = 24 * 60 * 60 * 1000
/** Run files read at once: a long history must not run out of open files. */
const READ_AT_ONCE = 16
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
	private readonly base = new Map<string, { rev: number; run: StoredAutomationRun; json?: string }>()
	private beat: ReturnType<typeof setInterval> | undefined
	private watcher: FSWatcher | undefined
	private poll: ReturnType<typeof setInterval> | undefined
	private debounce: ReturnType<typeof setTimeout> | undefined

	constructor(
		private readonly root: () => string,
		readonly owner: string,
		private readonly options: {
			leaseStaleMs?: number
			/** See LEASE_CONFIRM_MS; 0 takes over as soon as a lease is stale. */
			leaseConfirmMs?: number
			now?: () => number
			monotonic?: () => number
		} = {},
	) {}

	private now(): number {
		return this.options.now?.() ?? Date.now()
	}

	private monotonic(): number {
		return this.options.monotonic?.() ?? performance.now()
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

	/** The ids of runs already moved out of the single file, so a run deleted since never comes back. */
	private migratedFile(): string {
		return path.join(this.dir(), ".migrated-ids")
	}

	/**
	 * Moves the single file earlier builds kept into one file per run. An earlier build still open in
	 * another window may write that file again: only runs not moved before are moved then.
	 */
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
		await withFileLock(path.join(this.dir(), ".locks", ".migrate"), async () => {
			const moved = new Set<string>(
				await fs
					.readFile(this.migratedFile(), "utf8")
					.then((text) => JSON.parse(text) as string[])
					.catch(() => []),
			)
			for (const run of runs) {
				if (!run?.id || moved.has(run.id)) continue
				// Another window may be migrating too: the first file written wins.
				await fs
					.writeFile(this.file(run.id), JSON.stringify({ rev: 1, run } satisfies RunFile), { flag: "wx" })
					.catch(() => {})
				moved.add(run.id)
			}
			await writeFileAtomic(this.migratedFile(), JSON.stringify([...moved]))
			await fs.rename(legacy, `${legacy}.migrated`).catch(() => {})
		})
	}

	/**
	 * Each run file as this window last saw it: unchanged files aren't read again. Its time, size and
	 * inode (a new file on every write), so a quick second write on a file system with coarse times counts.
	 */
	private readonly stamps = new Map<string, string>()

	private stampOf(stat: { mtimeMs: number; size: number; ino: number }): string {
		return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
	}

	private async stamp(id: string): Promise<void> {
		const stat = await fs.stat(this.file(id)).catch(() => undefined)
		if (stat) this.stamps.set(id, this.stampOf(stat))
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
		const files: RunFile[] = []
		const queue = [...ids]
		const next = async (): Promise<void> => {
			for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
				const stat = await fs.stat(this.file(id)).catch(() => undefined)
				if (!stat) continue
				const stamp = this.stampOf(stat)
				if (this.base.has(id) && this.stamps.get(id) === stamp) continue
				try {
					const file = await this.read(id)
					if (!file) continue
					this.stamps.set(id, stamp)
					files.push(file)
				} catch (error) {
					// Read again on the next look; a file another window is writing reads fine then.
					Logger.warn(`[automations] Skipped run file ${id} for now:`, error)
				}
			}
		}
		await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, queue.length) }, next))
		return { ids, files }
	}

	/** Every run on disk; remembers them as this window's starting point. */
	async readAll(): Promise<StoredAutomationRun[]> {
		await this.migrate()
		void this.removeDeadLeases()
		const { files } = await this.list()
		for (const file of files) this.base.set(file.run.id, { rev: file.rev, run: file.run })
		return files.map((file) => file.run)
	}

	/**
	 * What other windows changed since this window last looked. `isLocal` says which runs this window is
	 * running: those keep their in-memory state and get only the fields changed elsewhere.
	 */
	async refresh(
		isLocal: (id: string) => boolean,
	): Promise<{ changed: ExternalRun[]; removed: string[]; lost: StoredAutomationRun[] }> {
		const { ids: seen, files } = await this.list()
		const changed: ExternalRun[] = []
		const lost: StoredAutomationRun[] = []
		for (const file of files) {
			const base = this.base.get(file.run.id)
			if (base?.rev === file.rev) continue
			if (isLocal(file.run.id) && this.takenOver(file)) {
				this.base.set(file.run.id, { rev: file.rev, run: file.run })
				this.owned.delete(file.run.id)
				lost.push(file.run)
				continue
			}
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
		return { changed, removed, lost }
	}

	/** Runs whose file names this window as owner, as this window last wrote it. */
	private readonly owned = new Set<string>()

	/** Another window made itself the owner of a run this window owns (it thought this window closed). */
	private takenOver(file: RunFile): boolean {
		return this.owned.has(file.run.id) && !!file.owner && file.owner !== this.owner
	}

	/**
	 * Writes the runs that changed since this window last read or wrote them, and removes the ones it
	 * dropped. Throws when a write fails. Returns the runs whose saved version took fields from another
	 * window, and the runs another window deleted, so the caller can show them.
	 */
	async save(
		runs: readonly StoredAutomationRun[],
		isLocal: (id: string) => boolean,
	): Promise<{ merged: ExternalRun[]; removed: string[]; lost: StoredAutomationRun[] }> {
		const merged: ExternalRun[] = []
		const removed: string[] = []
		const lost: StoredAutomationRun[] = []
		const ids = new Set(runs.map((run) => run.id))
		for (const run of runs) {
			const base = this.base.get(run.id)
			// The base's form is kept, so a save serializes each run once.
			if (base) base.json ??= stableJson(base.run)
			if (base && base.json === stableJson(run)) continue
			if (this.deleted.has(run.id) && !isLocal(run.id)) continue
			const written = await this.write(run, isLocal(run.id))
			if (written === "deleted") removed.push(run.id)
			else if (written && "lost" in written) lost.push(written.lost)
			else if (written) merged.push(written)
		}
		for (const id of [...this.base.keys()]) if (!ids.has(id)) await this.remove(id)
		this.keepLease(runs.some((run) => isActiveRun(run) && isLocal(run.id) && !lost.some(({ id }) => id === run.id)))
		return { merged, removed, lost }
	}

	/** Runs another window deleted: this window never writes them back. */
	private readonly deleted = new Set<string>()

	private async write(
		run: StoredAutomationRun,
		local: boolean,
	): Promise<ExternalRun | { lost: StoredAutomationRun } | "deleted" | undefined> {
		return withFileLock(this.lockFor(run.id), async () => {
			const disk = await this.read(run.id)
			const base = this.base.get(run.id)
			// Another window took it over: this window stops it here and writes nothing over that window's.
			if (local && disk && this.takenOver(disk)) {
				this.base.set(run.id, { rev: disk.rev, run: disk.run })
				this.owned.delete(run.id)
				return { lost: disk.run }
			}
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
			if (file.owner === this.owner) this.owned.add(run.id)
			else this.owned.delete(run.id)
			return patch ? { run: next, patch } : undefined
		})
	}

	private async remove(id: string): Promise<void> {
		await withFileLock(this.lockFor(id), async () => {
			await fs.rm(this.file(id), { force: true })
		})
		this.base.delete(id)
		this.stamps.delete(id)
		this.owned.delete(id)
	}

	/** Leases that looked stale: their time then, and when this window first saw that (monotonic). */
	private readonly staleSeen = new Map<string, { mtime: number; at: number }>()

	/**
	 * Whether the window that wrote `owner` is still open. A lease that looks stale counts as open until it
	 * has stayed unrenewed for LEASE_CONFIRM_MS of this window's running time, so a machine waking from
	 * sleep doesn't let one window take over another's live run.
	 */
	private async alive(owner: string | undefined): Promise<boolean> {
		if (!owner) return false
		if (owner === this.owner) return true
		const lease = await fs.stat(this.leaseFile(owner)).catch(() => undefined)
		// Removed: that window closed.
		if (!lease) {
			this.staleSeen.delete(owner)
			return false
		}
		if (this.now() - lease.mtimeMs < (this.options.leaseStaleMs ?? LEASE_STALE_MS)) {
			this.staleSeen.delete(owner)
			return true
		}
		const confirm = this.options.leaseConfirmMs ?? LEASE_CONFIRM_MS
		if (confirm <= 0) return false
		const seen = this.staleSeen.get(owner)
		const at = this.monotonic()
		if (!seen || seen.mtime !== lease.mtimeMs) {
			this.staleSeen.set(owner, { mtime: lease.mtimeMs, at })
			return true
		}
		return at - seen.at < confirm
	}

	/** Removes the lease files of windows long gone (a crash leaves its file behind). */
	private async removeDeadLeases(): Promise<void> {
		const dir = path.join(this.dir(), ".owners")
		const names = await fs.readdir(dir).catch(() => [] as string[])
		for (const name of names) {
			const file = path.join(dir, name)
			const stat = await fs.stat(file).catch(() => undefined)
			if (stat && this.now() - stat.mtimeMs > LEASE_DEAD_MS) await fs.rm(file, { force: true }).catch(() => {})
		}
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
			this.owned.add(id)
			return { run: disk.run }
		})
	}

	/**
	 * Whether a run that's going on disk belongs to another open window. `includePaused` counts a run
	 * paused there too: that window still holds it and resumes it, so it must not be deleted from here.
	 */
	async ownedElsewhere(id: string, options: { includePaused?: boolean } = {}): Promise<boolean> {
		const disk = await this.read(id).catch(() => undefined)
		const going = disk && (options.includePaused ? isActiveRun(disk.run) : isLiveRun(disk.run))
		return !!disk && disk.owner !== this.owner && !!going && (await this.alive(disk.owner))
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
