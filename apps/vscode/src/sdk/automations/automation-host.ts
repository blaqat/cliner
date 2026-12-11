import { randomUUID } from "node:crypto"
import path from "node:path"
import { type AutomationProblem, type AutomationRun, isActiveRun, stepsForRun } from "@shared/automations"
import { AutomationRunFiles } from "./automation-run-files"
import {
	AutomationRunner,
	type AutomationRunnerDeps,
	type AutomationStartContext,
	type StoredAutomationRun,
} from "./automation-runner"
import { AutomationStore } from "./automation-store"

export interface AutomationsHostDeps
	extends Omit<AutomationRunnerDeps, "load" | "save" | "onChange" | "claim" | "ownedElsewhere"> {
	getWorkspaceRoot: () => string | undefined
	/** Extension storage: trust fingerprints and run history live here, never in the repo. Every window shares it. */
	getStorageDir: () => string
	onRunsChanged: (runs: readonly AutomationRun[]) => void
	/** How long another window's lease lasts without a beat; tests shorten it. */
	leaseStaleMs?: number
	/** How long a stale lease must stay stale before a takeover; tests shorten it. */
	leaseConfirmMs?: number
	/** Optional wall clock for deterministic lease tests. */
	now?: () => number
	/** Optional monotonic clock for deterministic lease confirmation tests. */
	monotonic?: () => number
}

/** The automation store and runner for one extension. */
export class AutomationsHost {
	readonly store: AutomationStore
	readonly runner: AutomationRunner

	constructor(deps: AutomationsHostDeps) {
		this.precheck = deps.precheck
		const files = new AutomationRunFiles(deps.getStorageDir, randomUUID(), {
			leaseStaleMs: deps.leaseStaleMs,
			leaseConfirmMs: deps.leaseConfirmMs,
			now: deps.now,
			monotonic: deps.monotonic,
		})
		this.files = files
		this.store = new AutomationStore({
			getWorkspaceRoot: deps.getWorkspaceRoot,
			getTrustFile: () => path.join(deps.getStorageDir(), "automation-trust.json"),
		})
		this.onRunsChanged = deps.onRunsChanged
		this.runner = new AutomationRunner({
			...deps,
			onChange: (runs) => {
				deps.onRunsChanged(this.marked(runs))
				this.checkOwnership()
			},
			load: async () => {
				const runs = await files.readAll()
				// From now on, follow what other windows write.
				files.watch(() => void this.refresh())
				// Once the runner holds these runs, find the ones another window owns.
				setTimeout(() => this.checkOwnership(), 0)
				return runs
			},
			save: (runs) => {
				// One write at a time, and only the newest runs: changes come in bursts while threads stream.
				// Every caller whose runs a write takes gets that write's result.
				this.pendingRuns = runs
				if (!this.pendingWrite) {
					const write = this.writing.then(async () => {
						this.pendingWrite = undefined
						const next = this.pendingRuns
						this.pendingRuns = undefined
						if (!next) return
						const { merged, removed, lost } = await files.save(next, (id) => this.runner.isLocal(id))
						if (lost.length) await this.runner.lose(lost)
						if (merged.length || removed.length) await this.runner.absorb(merged, removed)
					})
					this.pendingWrite = write
					this.writing = write.catch(() => {})
				}
				return this.pendingWrite
			},
			ownedElsewhere: (runId, options) => files.ownedElsewhere(runId, options),
			claim: (runId) => files.claim(runId),
		})
	}

	private readonly files: AutomationRunFiles
	private readonly onRunsChanged: (runs: readonly AutomationRun[]) => void
	/** Active runs another open window owns, as last checked. */
	private elsewhere = new Set<string>()
	private ownershipCheck: Promise<void> | undefined
	private ownershipAgain = false

	/** The runs as the webview sees them: ones another open window owns are marked, so their controls are off. */
	runsForWebview(): readonly AutomationRun[] {
		return this.marked(this.runner.list())
	}

	private marked(runs: readonly AutomationRun[]): readonly AutomationRun[] {
		if (!this.elsewhere.size) return runs
		return runs.map((run) =>
			this.elsewhere.has(run.id) && isActiveRun(run) && !this.runner.isLocal(run.id) ? { ...run, elsewhere: true } : run,
		)
	}

	/** Re-checks which active runs another window owns (file reads), and republishes when that changed. */
	private checkOwnership(): void {
		if (this.ownershipCheck) {
			this.ownershipAgain = true
			return
		}
		this.ownershipCheck = (async () => {
			do {
				this.ownershipAgain = false
				const next = new Set<string>()
				for (const run of this.runner.list()) {
					if (!isActiveRun(run) || this.runner.isLocal(run.id)) continue
					if (await this.files.ownedElsewhere(run.id, { includePaused: true }).catch(() => false)) next.add(run.id)
				}
				const changed = next.size !== this.elsewhere.size || [...next].some((id) => !this.elsewhere.has(id))
				this.elsewhere = next
				if (changed) this.onRunsChanged(this.marked(this.runner.list()))
			} while (this.ownershipAgain)
		})().finally(() => {
			this.ownershipCheck = undefined
		})
	}

	/** Resolves once the latest ownership check is done (tests). */
	async ownershipChecked(): Promise<void> {
		while (this.ownershipCheck) await this.ownershipCheck
	}
	private writing: Promise<void> = Promise.resolve()
	private pendingWrite: Promise<void> | undefined
	private pendingRuns: readonly StoredAutomationRun[] | undefined
	private readonly precheck: AutomationRunnerDeps["precheck"]

	/** Resolves once the newest runs are on disk. */
	flushed(): Promise<void> {
		return this.writing
	}

	/** Takes in what other windows changed. Queued with this window's writes, so neither sees half of the other. */
	refresh(): Promise<void> {
		const read = this.writing.then(async () => {
			const { changed, removed, lost } = await this.files.refresh((id) => this.runner.isLocal(id))
			if (lost.length) await this.runner.lose(lost)
			if (changed.length || removed.length) await this.runner.absorb(changed, removed)
			else await this.runner.recover()
			// An owner can go away without any run file changing (its window crashed while a run was paused):
			// check again on every refresh, so a run another window no longer holds stops looking held.
			this.checkOwnership()
		})
		this.writing = read.catch(() => {})
		return read
	}

	/** This window is closing: its runs are written, and other windows may take them over. */
	async dispose(): Promise<void> {
		await this.writing
		await this.files.dispose()
	}

	/**
	 * Starts `/name` as the user typed it in the composer. Runs only the version the start form showed
	 * (`fingerprint`), and only once the user saved or trusted it.
	 */
	async start(
		name: string,
		values: Record<string, string>,
		options: { taskGroupId?: string; fingerprint: string; context?: AutomationStartContext },
	): Promise<AutomationRun> {
		const loaded = await this.store.find(name)
		if (!loaded?.definition) throw new Error(`There's no automation called ${name}.`)
		if (loaded.fingerprint !== options.fingerprint)
			throw new Error(`${name} changed since the start form opened. Check what will run, then run it again.`)
		if (!loaded.trusted) throw new Error(`${name} changed since you last trusted it. Review it in Automations first.`)
		return this.runner.start(loaded.definition, values, { taskGroupId: options.taskGroupId, context: options.context })
	}

	/**
	 * What must be fixed in the task before starting or resuming. For each items are checked once
	 * their task is known.
	 */
	async check(
		name: string,
		options: { taskGroupId?: string; resume?: { runId: string; stepId?: string; fresh?: boolean } } = {},
	): Promise<AutomationProblem[]> {
		const loaded = await this.store.find(name)
		if (!loaded?.definition) return []
		if (options.resume) {
			await this.runner.load()
			const run = this.runner
				.list()
				.find((candidate) => candidate.id === options.resume?.runId && candidate.automation === name)
			return run ? this.runner.checkResume(run, loaded.definition, options.resume) : []
		}
		return (await this.precheck?.(stepsForRun(loaded.definition.steps), options.taskGroupId)) ?? []
	}

	/**
	 * Resumes a finished run (Retry, or from a step) or starts it again fresh, with the automation as it
	 * is now, so a fix to its file counts. Only a version the user saved or trusted runs.
	 */
	async resume(runId: string, options: { fromStepId?: string; fresh?: boolean }): Promise<AutomationRun> {
		await this.runner.load()
		const run = this.runner.list().find((candidate) => candidate.id === runId)
		if (!run) throw new Error("That run is gone. Start the automation again.")
		const loaded = await this.store.find(run.automation)
		if (!loaded) throw new Error(`There's no automation called ${run.automation} anymore, so this run can't go on.`)
		if (!loaded.definition) throw new Error(`${run.automation}'s file has problems. Fix it in Automations, then try again.`)
		if (!loaded.trusted)
			throw new Error(`${run.automation} changed since you last trusted it. Review it in Automations first.`)
		return options.fresh
			? this.runner.runAgain(runId, loaded.definition)
			: this.runner.resume(runId, loaded.definition, options.fromStepId)
	}
}
