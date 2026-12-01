import {
	type AutomationDefinition,
	type AutomationEachStep,
	type AutomationFix,
	type AutomationOutput,
	type AutomationProblem,
	type AutomationRun,
	type AutomationRunItem,
	type AutomationRunStatus,
	type AutomationRunStep,
	type AutomationRunThread,
	type AutomationStep,
	type AutomationThreadQuestion,
	type AutomationThreadSpec,
	type AutomationThreadStep,
	type AutomationTogetherStep,
	automationDisplayName,
	automationTaskWorktrees,
	automationWorkspace,
	CONTEXT_PLACEHOLDER,
	DEFAULT_EACH_AT_ONCE,
	eachItemLabel,
	fillPlaceholders,
	formatAutomationCost,
	hasNewAutomationOutputs,
	ITEM_PLACEHOLDER,
	isActiveRun,
	isLiveRun,
	MAX_EACH_AT_ONCE,
	MAX_EACH_ITEMS,
	OUTPUT_ISSUE_AT,
	placeholderRefs,
	placesContext,
	resumePoints,
	runActiveMs,
	splitEachItems,
	stepsForRun,
	threadPrompt,
	ticketKey,
	withArgumentDefaults,
	withContextBlock,
} from "@shared/automations"
import type { ComposerProvenance } from "@shared/composer-provenance"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { ThreadWorkspaceChoice } from "@shared/thread-worktrees"

/** A failure with a known fix ("Worktrees settings"); the run block links there. */
export class AutomationFixableError extends Error {
	constructor(
		message: string,
		readonly fix: AutomationFix,
	) {
		super(message)
	}
}

/** The pre-check found something to fix before anything runs. */
export class AutomationCheckError extends Error {
	constructor(readonly problems: AutomationProblem[]) {
		super(problems.map((problem) => problem.message).join(" "))
	}
}

/**
 * A finished run as kept on disk: the wire run plus every step's full reply and the images the user
 * attached, so a resume can use them.
 */
export type StoredAutomationRun = AutomationRun & {
	outputs?: Record<string, string>
	contextText?: string
	contextImages?: string[]
	userContext?: AutomationUserContext[]
	/** Last known spend of the run's threads, which a reload can no longer ask for. */
	threadCosts?: Record<string, number>
	/** Spend before the current allowance began: kept across a pause, reset by an explicit retry. */
	costBase?: number
	/** The automation thread's id is chosen, but the thread may not exist yet. */
	threadPending?: boolean
}

/** What the user adds when starting a run: text, and attachments the composer allows. */
export interface AutomationStartContext {
	text?: string
	images?: string[]
	files?: string[]
}

interface AutomationUserContext extends AutomationStartContext {
	stepId?: string
	question?: string
	/** The Ask you round it answered. */
	decisionId?: string
	/** The option picked, when the answer was one; `text` then also has what was typed with it. */
	selected?: string
	/** Only steps after this one get it: they started after the user gave it. */
	afterStep?: string
	/** The step that was going when the user gave it: it gets it too when it runs again (a retry). */
	duringStep?: string
}

export interface AutomationSubmission extends AutomationStartContext {
	text: string
	provenance?: ComposerProvenance
}

interface CheckpointAnswer extends AutomationSubmission {
	text: string
	choice: boolean
	/** What the user typed along with a picked choice. */
	feedback?: string
}

export type AutomationThreadRow =
	| { kind: "step"; stepId: string }
	| { kind: "followup"; decisionId: string; question: string; options: string[] }
	| { kind: "answer"; decisionId?: string; answer: AutomationStartContext; selected?: string }
	| { kind: "output"; endedAt: number; status: AutomationRunStatus; stepTitle?: string }

/** How a run thread's turn ended, from its messages. */
export type ThreadTurnEnd = { kind: "done"; reply: string } | { kind: "waiting" }

/** Longest reply kept on the wire for the run block; placeholders get the whole reply. */
const WIRE_REPLY_CHARS = 600
/** Finished runs kept for the task page. */
const KEPT_RUNS = 50

function responseText(text: string | undefined): string {
	try {
		const parsed = JSON.parse(text ?? "")
		if (typeof parsed?.response === "string") return parsed.response
	} catch {
		/* Plain text. */
	}
	return text ?? ""
}

/**
 * What a thread said last when its turn ended. A question for the user means it's waiting (the step
 * goes on once it's answered); otherwise its last reply (completion, Ask-mode response or text) is the
 * step's output.
 */
export function classifyTurnEnd(messages: readonly ClineMessage[]): ThreadTurnEnd {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]
		if (message.partial) continue
		if (message.type === "ask") {
			if (message.ask === "followup") return { kind: "waiting" }
			if (message.ask === "plan_mode_respond" || message.ask === "act_mode_respond")
				return { kind: "done", reply: responseText(message.text).trim() }
			if (message.ask === "completion_result" && message.text?.trim()) return { kind: "done", reply: message.text.trim() }
			continue
		}
		if (["completion_result", "plan_completion_result", "text"].includes(message.say ?? "") && message.text?.trim())
			return { kind: "done", reply: message.text.trim() }
	}
	return { kind: "done", reply: "" }
}

export interface StartThreadInput {
	runId: string
	taskGroupId: string
	title: string
	prompt: string
	model: string
	level: string
	mode: "ask" | "act"
	worktree: boolean
	worktreeScope?: ThreadWorkspaceChoice
	/** Attached with the user's context, on the threads that get it. */
	images?: string[]
	files?: string[]
	onSessionId?: (id: string) => void
	waitToSend?: () => boolean | Promise<boolean>
	parentTaskId?: string
	automationStep?: { runId: string; stepId: string; specId: string }
}

export interface AutomationThreadState {
	status: "running" | "waiting" | "done" | "error" | "stopped"
	messages: readonly ClineMessage[]
	cancelled: boolean
}

export interface AutomationRunnerDeps {
	/** The task tagged with this ticket, else a new one with that tag. */
	findOrCreateTask: (ticket: string, title: string) => Promise<string>
	/** A new task for a run that has no task to run in. */
	createTask: (title: string, ticket?: string) => Promise<string>
	/** Starts a background thread in the task; resolves to its id. Throws with a reason the user can act on. */
	startThread: (input: StartThreadInput) => Promise<string>
	/** Makes the run's automation thread with the id `newThreadId` chose. */
	createRunThread?: (run: AutomationRun, context: AutomationStartContext, threadId?: string) => Promise<string>
	/** An id for a new automation thread, saved with the run before the thread is made. */
	newThreadId?: () => string
	/** Whether a thread still exists (an automation thread a crash may have kept from being made). */
	threadExists?: (threadId: string) => Promise<boolean>
	writeRunRow?: (threadId: string, runId: string, row: AutomationThreadRow) => Promise<void>
	/** Loads a step's thread so it can take a message; throws when it can't. */
	prepareThreadReply?: (threadId: string) => Promise<void>
	sendThreadMessage?: (threadId: string, answer: AutomationSubmission) => Promise<void>
	readThreadQuestion?: (threadId: string) => AutomationThreadQuestion | undefined
	answerThreadQuestion?: (threadId: string, text: string, decisionId?: string) => Promise<void>
	/** Current state after startup, which may have outlasted the thread's first turn. */
	readThreadState?: (threadId: string) => AutomationThreadState | undefined
	stopThread: (threadId: string) => Promise<void>
	askForOutputs?: (threadId: string, names: string[]) => Promise<void>
	saveOutputNote?: (
		groupId: string,
		thread: { threadId: string; title: string },
		output: AutomationOutput,
		value: string,
	) => Promise<string>
	/**
	 * What must be fixed before these steps can run (a worktree that can't be made, no folder open).
	 * Start and resume call it first, so nothing runs when it finds a problem.
	 */
	precheck?: (steps: readonly AutomationStep[], taskGroupId?: string) => Promise<AutomationProblem[]>
	/** Makes sure a run thread keeps the step's title once its turn ends. */
	nameThread?: (threadId: string, title: string) => Promise<void>
	/** What a waiting thread needs from the user, in a few words ("Approve an edit to src/app.ts"). */
	describeWaiting?: (threadId: string) => string | undefined
	/** Dollars a thread has spent so far; undefined once it's no longer loaded. */
	threadCost?: (threadId: string) => number | undefined
	onChange: (runs: readonly AutomationRun[]) => void
	load?: () => Promise<StoredAutomationRun[]>
	/** Saves the runs; rejects when they couldn't be written. */
	save?: (runs: readonly StoredAutomationRun[]) => Promise<void>
	/**
	 * Another VS Code window is running this run right now, so this window must not treat it as
	 * interrupted or run it too.
	 */
	ownedElsewhere?: (runId: string, options?: { includePaused?: boolean }) => Promise<boolean>
	/**
	 * Makes this window the run's owner before it recovers, resumes or stops it. Undefined when another
	 * open window owns it; otherwise the run as saved, which may be newer than this window's copy.
	 */
	claim?: (runId: string) => Promise<{ run?: StoredAutomationRun } | undefined>
	now?: () => number
	newId?: () => string
}

type ThreadOutcome =
	| { kind: "done"; reply: string }
	| { kind: "failed"; error: string; fix?: AutomationFix }
	| { kind: "stopped" }

interface LiveRun {
	run: AutomationRun
	stopped: boolean
	/** Full replies by step or thread id (the wire copy is trimmed). */
	outputs: Record<string, string>
	/** Checkpoint answers waiting by step id. */
	answers: Map<string, { decisionId: string; resolve: (answer: CheckpointAnswer | undefined) => void }>
	/** Execution waits between steps and For each items while paused. */
	unpause?: () => void
	pauseGate?: Promise<void>
	execution?: Promise<void>
	deleting?: boolean
	/** Another window took the run over: this window stops it without writing anything for it. */
	lost?: boolean
	/** Spent before this go (a resume allows the limit again). */
	costBase: number
	keepNotes?: boolean
	/** The user's context; `placed` when the automation puts `{{context}}` itself. */
	context: { text: string; images: string[]; files: string[]; placed: boolean }
	/** An Ask you answer saved before the run went on: the step takes it instead of asking again. */
	savedAnswer?: { stepId: string; answer: CheckpointAnswer }
}

/** The longest context kept on the wire for the run block; threads get all of it. */
const WIRE_CONTEXT_CHARS = 2000

/** How often a run with a cost limit checks what its threads spent. */
const COST_POLL_MS = 3000

function trimReply(reply: string): string {
	return reply.length > WIRE_REPLY_CHARS ? `${reply.slice(0, WIRE_REPLY_CHARS).trimEnd()}…` : reply
}

function runThreadFor(spec: AutomationThreadSpec): AutomationRunThread {
	return {
		id: spec.id,
		title: spec.title,
		model: spec.model,
		level: spec.level,
		mode: spec.mode,
		worktree: spec.worktree,
		...(spec.worktreeScope ? { worktreeScope: spec.worktreeScope } : {}),
		status: "pending",
		...(spec.outputs?.length ? { declaredOutputs: spec.outputs } : {}),
	}
}

function runStepFor(step: AutomationStep): AutomationRunStep {
	switch (step.kind) {
		case "thread":
			return { id: step.id, kind: step.kind, title: step.title, status: "pending", threads: [runThreadFor(step)] }
		case "together":
			return { id: step.id, kind: step.kind, title: step.title, status: "pending", threads: step.threads.map(runThreadFor) }
		case "checkpoint":
			return { id: step.id, kind: step.kind, title: step.title, status: "pending", threads: [] }
		case "task":
			return { id: step.id, kind: step.kind, title: step.title, status: "pending", threads: [] }
		case "each":
			return { id: step.id, kind: step.kind, title: step.title, status: "pending", threads: [], items: [] }
	}
}

function wireContext(context: AutomationStartContext): AutomationRun["context"] {
	const text = context.text?.trim() ?? ""
	if (!text && !context.images?.length && !context.files?.length) return undefined
	return {
		text: text.length > WIRE_CONTEXT_CHARS ? `${text.slice(0, WIRE_CONTEXT_CHARS).trimEnd()}…` : text,
		...(context.files?.length ? { files: [...context.files] } : {}),
		...(context.images?.length ? { images: context.images.length } : {}),
	}
}

/** Placeholder values every step gets besides the arguments: the context, and the item in a For each. */
function runArgs(args: Record<string, string>, context: string, parent?: AutomationRun["parent"]): Record<string, string> {
	return { ...args, [CONTEXT_PLACEHOLDER]: context, ...(parent ? { [ITEM_PLACEHOLDER]: parent.item } : {}) }
}

/** An item's status from its run's. */
function itemStatus(status: AutomationRunStatus): AutomationRunItem["status"] {
	// A paused item hasn't finished: it shows as waiting until it's resumed.
	return status === "paused" ? "waiting" : status
}

function costStopMessage(limit: number, spent: string): string {
	const formattedLimit = formatAutomationCost(limit)
	return `Stopped at its ${formattedLimit} cost limit (${spent} spent). Resume to allow another ${formattedLimit}.`
}

function restoreCostStopMessage(run: AutomationRun): AutomationRun {
	if (run.status !== "stopped" || !run.costLimit || run.costLimit >= 0.01 || !run.error) return run
	// Old runs saved the exact limit and only the rounded spend in the stop message.
	const legacy =
		/^Stopped at its \$\d+\.\d{2} cost limit \(\$(\d+\.\d{2}) spent\)\. Resume to allow another \$\d+\.\d{2}\.$/.exec(
			run.error,
		)
	if (!legacy) return run
	const spent = Number(legacy[1])
	return {
		...run,
		error: costStopMessage(run.costLimit, spent ? formatAutomationCost(spent) : `less than ${formatAutomationCost(0.01)}`),
	}
}

/** Why this window can't act on a run another open window is running. */
const RUNNING_ELSEWHERE = "This automation is running in another VS Code window. Use it there."
/** Why this window can't delete a run another open window is running or holds paused. */
const DELETING_ELSEWHERE = "This automation is running or paused in another VS Code window. Stop it there, then delete it."

/** A run that was going when its window closed: what finished stays, the rest is stopped or skipped. */
function interruptedRun(run: AutomationRun, now: number): AutomationRun {
	return {
		...run,
		status: "stopped",
		endedAt: run.endedAt ?? now,
		error: "VS Code closed while it ran. Finished steps are kept: resume to go on.",
		steps: run.steps.map((step) =>
			step.status === "running" || step.status === "waiting" || step.status === "pending"
				? {
						...step,
						status: step.status === "pending" ? ("skipped" as const) : ("stopped" as const),
						decisionId: undefined,
						...(step.items
							? {
									items: step.items.map((item) =>
										item.status === "pending"
											? { ...item, status: "skipped" as const }
											: item.status === "running" || item.status === "waiting"
												? { ...item, status: "stopped" as const }
												: item,
									),
								}
							: {}),
						threads: step.threads.map((thread) => {
							if (thread.status === "pending") return { ...thread, status: "skipped" as const }
							if (thread.status !== "waiting" && thread.status !== "running") return thread
							return { ...thread, status: "stopped" as const, waitingOn: undefined, missingOutputs: undefined }
						}),
					}
				: step,
		),
	}
}

/** What the user typed along with a picked option (older views sent "Option: text"). */
function feedbackFor(option: string, text: string): string | undefined {
	const typed = text.trim()
	if (!typed || typed === option) return undefined
	if (typed.startsWith(`${option}:`)) return typed.slice(option.length + 1).trim() || undefined
	return typed
}

/**
 * Where context the user adds now applies: the steps after the newest one that started, and that step
 * itself if it's still going (it already has its prompt, but gets the context if it runs again).
 */
function contextScope(run: AutomationRun): Pick<AutomationUserContext, "afterStep" | "duringStep"> {
	const last = run.steps.filter((step) => step.status !== "pending" && step.status !== "skipped").at(-1)
	const going = last && (last.status === "running" || last.status === "waiting")
	return { afterStep: last?.id, ...(going && last.kind !== "checkpoint" ? { duringStep: last.id } : {}) }
}

/** The transcript row for an answer: the picked option shows on the question, the row has what was typed. */
function answerRow(entry: AutomationUserContext): AutomationThreadRow {
	const text = entry.text ?? ""
	const typed = entry.selected !== undefined && text !== entry.selected ? text.slice(entry.selected.length).trim() : text
	return {
		kind: "answer",
		decisionId: entry.decisionId,
		answer: { text: typed, images: entry.images, files: entry.files },
		selected: entry.selected,
	}
}

/**
 * Runs automations: one step after another, a together step's threads at the same time, a checkpoint
 * waits for the user's pick. Every thread is a normal background thread in the run's task, so the user
 * can open it and type in it; the step finishes when its thread's turn ends with a reply. Only the user
 * starts a run (the composer's `/name`): no agent tool reaches this.
 */
export class AutomationRunner {
	private readonly live = new Map<string, LiveRun>()
	private readonly resuming = new Set<string>()
	private readonly deleting = new Set<string>()
	private runs: AutomationRun[] = []
	private readonly waiting = new Map<
		string,
		{
			runId: string
			resolve: (outcome: ThreadOutcome) => void
			reply?: string
			askingAgain?: boolean
			/** False until the turn this wait is for starts: what the thread reports before is its old turn. */
			armed?: boolean
			/** The message is going out: the next "running" is its turn starting. */
			sending?: boolean
		}
	>()
	/** Full replies of every run's steps, by run id (the wire copy is trimmed). */
	private readonly outputs = new Map<string, Record<string, string>>()
	/** The user's full context text and images, by run id (the wire copy is trimmed and counts images). */
	private readonly contexts = new Map<string, { text: string; images: string[] }>()
	/** Last known spend per thread, for threads no longer loaded. */
	private readonly userContexts = new Map<string, AutomationUserContext[]>()
	private readonly costs = new Map<string, number>()
	/** Spend before the current allowance, by run id, for runs not going in this window. */
	private readonly costBases = new Map<string, number>()
	/** Runs whose automation thread id is saved but the thread may not exist yet. */
	private readonly pendingThreads = new Set<string>()
	private costTimer: ReturnType<typeof setInterval> | undefined
	private loaded: Promise<void> | undefined

	constructor(private readonly deps: AutomationRunnerDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now()
	}

	private newId(): string {
		return this.deps.newId?.() ?? `run-${this.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
	}

	/** A stored run's extra fields go to their maps; returns the run as the views see it. */
	private adopt({
		outputs,
		contextText,
		contextImages,
		userContext,
		threadCosts,
		costBase,
		threadPending,
		...run
	}: StoredAutomationRun): AutomationRun {
		if (userContext) this.userContexts.set(run.id, userContext)
		else this.userContexts.delete(run.id)
		if (outputs) this.outputs.set(run.id, outputs)
		if (contextText !== undefined || contextImages?.length)
			this.contexts.set(run.id, { text: contextText ?? run.context?.text ?? "", images: contextImages ?? [] })
		for (const [threadId, cost] of Object.entries(threadCosts ?? {})) this.costs.set(threadId, cost)
		if (costBase !== undefined) this.costBases.set(run.id, costBase)
		if (threadPending) this.pendingThreads.add(run.id)
		else this.pendingThreads.delete(run.id)
		return restoreCostStopMessage(run)
	}

	/** A run as kept on disk: the wire run plus what a reload or another window needs to go on. */
	private stored(run: AutomationRun): StoredAutomationRun {
		const context = this.contexts.get(run.id)
		const costBase = this.live.get(run.id)?.costBase ?? this.costBases.get(run.id)
		const threadCosts = Object.fromEntries(
			run.steps.flatMap((step) =>
				step.threads.flatMap((thread) => {
					const cost = thread.threadId ? this.costs.get(thread.threadId) : undefined
					return cost === undefined ? [] : [[thread.threadId, cost] as const]
				}),
			),
		)
		return {
			...run,
			outputs: { ...this.outputs.get(run.id) },
			userContext: this.userContexts.get(run.id),
			...(context && context.text !== (run.context?.text ?? "") ? { contextText: context.text } : {}),
			...(context?.images.length ? { contextImages: context.images } : {}),
			...(Object.keys(threadCosts).length ? { threadCosts } : {}),
			...(costBase ? { costBase } : {}),
			...(this.pendingThreads.has(run.id) ? { threadPending: true } : {}),
		}
	}

	/** Earlier runs from disk. A run that was going when its window closed shows as stopped; Resume picks it up. */
	load(): Promise<void> {
		this.loaded ??= (async () => {
			const stored = (await this.deps.load?.().catch(() => [])) ?? []
			const known = new Set(this.runs.map((run) => run.id))
			const restored = stored.filter((run) => !known.has(run.id)).map((run) => this.adopt(run))
			this.runs = [...this.runs, ...restored]
			const recovered = await this.recoverInterrupted()
			if (restored.length || recovered) void this.changed().catch(() => {})
		})()
		return this.loaded
	}

	/** Whether this window is running the run. */
	isLocal(runId: string): boolean {
		return this.live.has(runId)
	}

	/**
	 * Runs that show as going but that no open window is running (it closed or crashed) end as stopped,
	 * once this window owns them. A run another open window is running is left alone.
	 */
	private async recoverInterrupted(): Promise<boolean> {
		let recovered = false
		const candidates = this.runs.filter((run) => isLiveRun(run) && !this.live.has(run.id)).map((run) => run.id)
		for (const id of candidates) {
			if (this.resuming.has(id) || this.deleting.has(id)) continue
			if (await this.deps.ownedElsewhere?.(id).catch(() => true)) continue
			const claimed = this.deps.claim ? await this.deps.claim(id).catch(() => undefined) : {}
			if (!claimed || this.live.has(id)) continue
			let run = claimed.run ? this.adopt(claimed.run) : this.runs.find((entry) => entry.id === id)
			if (!run) continue
			if (isLiveRun(run)) {
				// The thread's id was saved first: if the window closed before making it, the run has none.
				if (this.pendingThreads.has(id) && run.threadId && this.deps.threadExists) {
					const exists = await this.deps.threadExists(run.threadId).catch(() => true)
					if (!exists) run = { ...run, threadId: undefined }
				}
				this.pendingThreads.delete(id)
				run = interruptedRun(run, this.now())
			}
			const current = run
			this.runs = this.runs.map((entry) => (entry.id === id ? current : entry))
			recovered = true
			if (current.status === "stopped" && current.error?.startsWith("VS Code closed while it ran")) {
				await this.repairAnswerRow(current)
				if (current.threadId && current.output === undefined) this.saveFinalOutput(current, this.outputs.get(id) ?? {})
				await this.writeEndRow(current).catch(() => {})
			}
		}
		return recovered
	}

	/**
	 * The run saves an answer before its thread shows it. If the window closed in between, the thread
	 * gets the answer row now (a row that's already there isn't written twice).
	 */
	private async repairAnswerRow(run: AutomationRun): Promise<void> {
		const last = [...(this.userContexts.get(run.id) ?? [])].reverse().find((entry) => entry.decisionId)
		if (last) await this.writeRow(run, answerRow(last)).catch(() => {})
	}

	/**
	 * Runs another window changed or removed since this window last looked. A run this window is running
	 * takes only the fields that window changed.
	 */
	async absorb(
		changed: readonly { run: StoredAutomationRun; patch?: Partial<StoredAutomationRun> }[],
		removed: readonly string[],
	): Promise<void> {
		await this.load()
		let touched = false
		for (const id of removed) {
			if (this.live.has(id) || !this.runs.some((run) => run.id === id)) continue
			this.runs = this.runs.filter((run) => run.id !== id)
			this.outputs.delete(id)
			this.contexts.delete(id)
			this.userContexts.delete(id)
			touched = true
		}
		for (const entry of changed) {
			const id = entry.run.id
			const live = this.live.get(id)
			if (live) {
				if (!entry.patch) continue
				// Only what another window may change on a run it isn't running: the run here owns the rest.
				const { seenAt, taskGroupId, userContext } = entry.patch
				if ("seenAt" in entry.patch) live.run.seenAt = seenAt
				if (taskGroupId !== undefined) live.run.taskGroupId = taskGroupId
				if (userContext) this.userContexts.set(id, userContext)
				touched = true
				continue
			}
			if (this.resuming.has(id)) continue
			const run = this.adopt(entry.run)
			const index = this.runs.findIndex((candidate) => candidate.id === id)
			this.runs = index < 0 ? [...this.runs, run] : this.runs.map((candidate, at) => (at === index ? run : candidate))
			touched = true
		}
		const recovered = await this.recoverInterrupted()
		if (touched || recovered) void this.changed().catch(() => {})
	}

	/**
	 * Another window took these runs over, thinking this one had closed (it slept past its lease). They
	 * stop here, threads included, without writing a row or a file, and show as that window saved them.
	 */
	async lose(runs: readonly StoredAutomationRun[]): Promise<void> {
		const threads: string[] = []
		for (const saved of runs) {
			const live = this.live.get(saved.id)
			if (!live) continue
			live.lost = true
			live.stopped = true
			this.releasePause(live)
			for (const step of live.run.steps)
				for (const thread of step.threads)
					if (thread.threadId && (thread.status === "running" || thread.status === "waiting"))
						threads.push(thread.threadId)
			for (const answer of live.answers.values()) answer.resolve(undefined)
			live.answers.clear()
			for (const waiter of this.waiting.values()) if (waiter.runId === saved.id) waiter.resolve({ kind: "stopped" })
			this.live.delete(saved.id)
		}
		await this.absorb(
			runs.map((run) => ({ run })),
			[],
		)
		await Promise.all(threads.map((id) => this.deps.stopThread(id).catch(() => {})))
	}

	/** Ends runs whose window closed without them changing on disk (its lease ran out). */
	async recover(): Promise<void> {
		await this.load()
		if (await this.recoverInterrupted()) void this.changed().catch(() => {})
	}

	/** Throws when another open window is running the run, so this window must leave it alone. */
	private async assertNotElsewhere(runId: string): Promise<void> {
		if (!this.live.has(runId) && (await this.deps.ownedElsewhere?.(runId))) throw new Error(RUNNING_ELSEWHERE)
	}

	list(): readonly AutomationRun[] {
		return this.runs
	}

	private async createRunThread(live: LiveRun): Promise<void> {
		if (this.deps.createRunThread) {
			live.run.threadId = await this.deps.createRunThread(live.run, live.context, live.run.threadId)
		}
		this.pendingThreads.delete(live.run.id)
	}

	/**
	 * Saves a new run, then makes its automation thread. The thread's id is chosen and saved first, so a
	 * window that closes in between leaves a run that knows whether its thread was made.
	 */
	private async registerRun(live: LiveRun, withThread: boolean): Promise<void> {
		const { run } = live
		const planned = withThread && this.deps.createRunThread ? this.deps.newThreadId?.() : undefined
		if (planned) {
			run.threadId = planned
			this.pendingThreads.add(run.id)
		}
		this.live.set(run.id, live)
		this.runs = [...this.runs.filter((entry) => entry.id !== run.id), structuredClone(run)]
		try {
			await this.changed()
			if (withThread) await this.createRunThread(live)
		} catch (error) {
			this.pendingThreads.delete(run.id)
			if (planned) run.threadId = undefined
			throw error
		}
	}

	private async writeRow(run: AutomationRun, row: AutomationThreadRow): Promise<void> {
		if (run.threadId) await this.deps.writeRunRow?.(run.threadId, run.id, row)
	}

	private writeEndRow(run: AutomationRun): Promise<void> {
		const step = run.steps.find((entry) => entry.status === "failed" || entry.status === "stopped")
		return this.writeRow(run, {
			kind: "output",
			endedAt: run.endedAt ?? this.now(),
			status: run.status,
			stepTitle: step?.title,
		})
	}

	private saveFinalOutput(run: AutomationRun, outputs: Record<string, string>, rendered?: string): void {
		const each = run.steps.find((step) => step.kind === "each")
		const fallback = run.steps
			.filter((step) => step.status === "done" && (step.kind === "thread" || step.kind === "together"))
			.at(-1)
		const output = each?.items?.length
			? each.items
					.filter((item) => item.runId && this.outputs.get(item.runId)?.[OUTPUT_ISSUE_AT] !== undefined)
					.map((item) => `### ${item.label}\n\n${this.outputs.get(item.runId!)?.[OUTPUT_ISSUE_AT]}`)
					.join("\n\n")
			: (rendered ?? (fallback ? outputs[fallback.id] : undefined) ?? "")
		outputs[OUTPUT_ISSUE_AT] = output
		run.output = trimReply(output)
		this.outputs.set(run.id, outputs)
	}

	/** The run that started this thread, if any. */
	runForThread(threadId: string): AutomationRun | undefined {
		return this.runs.find((run) => run.steps.some((step) => step.threads.some((thread) => thread.threadId === threadId)))
	}

	noteGroupToKeep(threadId: string): string | undefined {
		const found = this.threadOf(threadId)
		if (
			found &&
			!found.live.stopped &&
			found.live.keepNotes &&
			(found.thread.status === "running" || found.thread.status === "waiting")
		)
			return found.live.run.taskGroupId
		return undefined
	}

	outputValue(runId: string, stepId: string, name: string): string {
		const value = this.outputs.get(runId)?.[stepId === OUTPUT_ISSUE_AT ? stepId : `${stepId}.${name}`]
		if (value === undefined) throw new Error("That output is no longer available.")
		return value
	}

	/**
	 * Publishes the runs and saves them. The returned promise rejects when the save failed: callers that
	 * must not go on unsaved await it; the rest let it run.
	 */
	private changed(): Promise<void> {
		this.syncItems()
		this.runs = this.runs.map((run) => {
			const live = this.live.get(run.id)
			if (live) this.outputs.set(run.id, live.outputs)
			return live ? structuredClone(live.run) : run
		})
		this.deps.onChange(this.runs)
		const recent = new Set(this.runs.slice(-KEPT_RUNS).map(({ id }) => id))
		const kept = this.runs.filter((run) => run.threadId || isActiveRun(run) || recent.has(run.id))
		const saving = this.deps.save?.(kept.map((run) => this.stored(run))) ?? Promise.resolve()
		saving.catch(() => {})
		return saving
	}

	/** A run by id, live first. */
	private runById(id: string): AutomationRun | undefined {
		return this.live.get(id)?.run ?? this.runs.find((run) => run.id === id)
	}

	/**
	 * Brings each For each step's items up to date with their runs (an item's run can also be resumed on
	 * its own task page). A finished fan-out whose last unfinished item then finishes is done.
	 */
	private syncItems(): void {
		const sync = (run: AutomationRun): boolean => {
			let touched = false
			for (const step of run.steps) {
				for (const item of step.items ?? []) {
					const child = item.runId ? this.runById(item.runId) : undefined
					if (!child) continue
					const at = child.steps.find((candidate) => candidate.status !== "done" && candidate.status !== "pending")
					const failed = child.steps.find((candidate) => candidate.status === "failed")
					const next = {
						status: itemStatus(child.status),
						threadId: child.threadId,
						at: at ? at.title : undefined,
						error:
							child.status === "failed" || child.status === "stopped"
								? (failed?.threads.find((thread) => thread.error)?.error ?? failed?.error ?? child.error)
								: undefined,
					}
					if (
						item.status === next.status &&
						item.threadId === next.threadId &&
						item.at === next.at &&
						item.error === next.error
					)
						continue
					Object.assign(item, next)
					touched = true
				}
			}
			return touched
		}
		for (const live of this.live.values()) if (sync(live.run)) this.syncStatus(live)
		this.runs = this.runs.map((run) => {
			// A run going in another window is that window's to update.
			if (this.live.has(run.id) || isLiveRun(run) || !run.steps.some((step) => step.items?.some((item) => item.runId)))
				return run
			const copy = structuredClone(run)
			if (!sync(copy)) return run
			const each = copy.steps.find((step) => step.kind === "each")
			if (each?.items?.length && each.items.every((item) => item.status === "done") && !isLiveRun(copy)) {
				each.status = "done"
				each.error = undefined
				each.fix = undefined
				if (copy.status !== "paused" && copy.steps.every((step) => step.status === "done")) {
					copy.status = "done"
					copy.error = undefined
					copy.fix = undefined
					copy.endedAt = this.now()
					this.saveFinalOutput(copy, this.outputs.get(copy.id) ?? {})
					void this.writeEndRow(copy).catch(() => {})
				}
			}
			return copy
		})
	}

	private async precheck(steps: readonly AutomationStep[], taskGroupId?: string): Promise<void> {
		const problems = (await this.deps.precheck?.(steps, taskGroupId)) ?? []
		if (problems.length) throw new AutomationCheckError(problems)
	}

	/** Checks the steps the requested action will run in this task. Items are checked in their own tasks. */
	async checkResume(
		run: AutomationRun,
		definition: AutomationDefinition,
		{ stepId, fresh }: { stepId?: string; fresh?: boolean },
	): Promise<AutomationProblem[]> {
		const steps = stepsForRun(definition.steps, run)
		const fromId = stepId || resumePoints(run, definition).retryId
		const fromIndex = fresh ? 0 : steps.findIndex((step) => step.id === fromId)
		if (fromIndex < 0) return []
		return (await this.deps.precheck?.(steps.slice(fromIndex), run.taskGroupId)) ?? []
	}

	/**
	 * Starts a run. `taskGroupId` is the task the user started it in; without one (and without an
	 * Open a task step) the run makes a task named after the automation.
	 */
	async start(
		definition: AutomationDefinition,
		values: Readonly<Record<string, string>>,
		options: { taskGroupId?: string; context?: AutomationStartContext; previousItem?: AutomationRun } = {},
	): Promise<AutomationRun> {
		await this.load()
		const args = withArgumentDefaults(definition.arguments, values)
		const missing = definition.arguments.filter((arg) => arg.required && !args[arg.name])
		if (missing.length) throw new Error(`Needs ${missing.map((arg) => arg.name).join(", ")}`)
		const previousItem = options.previousItem
		const parent = previousItem?.parent
		const steps = stepsForRun(definition.steps, previousItem)
		if (parent && !steps.length) throw new Error("The automation no longer has this For each step.")
		await this.precheck(steps, options.taskGroupId)
		const run: AutomationRun = {
			id: this.newId(),
			automation: definition.name,
			title: parent
				? `${automationDisplayName(definition)} · ${eachItemLabel(parent.item)}`
				: automationDisplayName(definition),
			values: args,
			...(parent ? { parent } : {}),
			taskGroupId: options.taskGroupId ?? "",
			status: "running",
			steps: steps.map(runStepFor),
			startedAt: this.now(),
			...(definition.costLimit ? { costLimit: definition.costLimit } : {}),
		}
		const context = wireContext(options.context ?? {})
		if (context) run.context = context
		const fullContext = { text: options.context?.text?.trim() ?? "", images: [...(options.context?.images ?? [])] }
		// The first step that needs a task decides it: an Open a task step, or a task made now.
		const first = steps[0]
		if (!run.taskGroupId && first?.kind === "task" && this.deps.createRunThread) {
			const fill = (text: string) => fillPlaceholders(text, { args: runArgs(args, fullContext.text), outputs: {} })
			const ticket = fill(first.ticket).trim()
			if (!ticket) throw new Error("No ticket to find the task by. Fill in the ticket and run it again.")
			const key = ticketKey(ticket)
			run.taskGroupId = await this.deps.findOrCreateTask(key, fill(first.newTaskTitle).trim() || key)
		}
		if (!run.taskGroupId && first?.kind !== "task") {
			const ticketArg = definition.arguments.find((arg) => arg.kind === "ticket" && args[arg.name])
			const ticket = ticketArg ? ticketKey(args[ticketArg.name]) : undefined
			run.taskGroupId = await this.deps.createTask(ticket ? `${run.title} · ${ticket}` : run.title, ticket)
		}
		const ownIds = new Set(
			steps.flatMap((step) => [step.id, ...(step.kind === "together" ? step.threads.map((thread) => thread.id) : [])]),
		)
		const inherited = previousItem
			? Object.entries(this.outputs.get(previousItem.id) ?? {}).filter(
					([key]) => key !== OUTPUT_ISSUE_AT && !ownIds.has(key.split(".")[0]),
				)
			: []
		const live: LiveRun = {
			run,
			stopped: false,
			outputs: Object.fromEntries(inherited),
			answers: new Map(),
			costBase: 0,
			keepNotes: definition.keepNotes,
			context: { ...fullContext, files: context?.files ?? [], placed: placesContext(definition.steps) },
		}
		if (context) this.contexts.set(run.id, fullContext)
		try {
			await this.registerRun(live, !!run.taskGroupId)
		} catch (error) {
			// Nothing ran: the run goes, so no trace of a run that never started is left.
			this.live.delete(run.id)
			this.runs = this.runs.filter((entry) => entry.id !== run.id)
			this.contexts.delete(run.id)
			void this.changed().catch(() => {})
			throw error
		}
		const parentRun = parent && this.runById(parent.runId)
		const entry = parentRun?.steps
			.find((step) => step.id === parent?.stepId)
			?.items?.find((item) => item.runId === previousItem?.id)
		if (entry) {
			entry.runId = run.id
			entry.taskGroupId = run.taskGroupId
		}
		this.changed()
		live.execution = this.execute(live, definition, steps, runArgs(args, fullContext.text, parent), 0)
		return structuredClone(run)
	}

	/**
	 * Goes on with a finished run (failed, stopped, or done) from one of its steps, using the automation as
	 * it is now, so a fix to the file counts. Steps before `fromStepId` keep their threads and replies;
	 * without it, the first step that didn't finish runs again (Retry), keeping any of its threads that
	 * already replied. Checks the workspace first, so nothing changes when something still needs fixing.
	 */
	async resume(runId: string, definition: AutomationDefinition, fromStepId?: string): Promise<AutomationRun> {
		await this.load()
		const parentId = this.runById(runId)?.parent?.runId
		if (parentId && this.runById(parentId)?.status === "paused") {
			// An item never goes on alone while its For each is paused: resuming that resumes its items.
			if (fromStepId) throw new Error("The For each run this item belongs to is paused. Resume it first.")
			await this.resume(parentId, definition)
			return structuredClone(this.runById(runId) ?? this.runs.find((run) => run.id === runId)!)
		}
		// Reserve before any further wait: two requests must not pass the precheck together.
		if (this.deleting.has(runId)) throw new Error("That run is being deleted.")
		if (this.resuming.has(runId)) throw new Error("That run is already running.")
		this.resuming.add(runId)
		try {
			let prior = this.runs.find((run) => run.id === runId)
			if (!prior) throw new Error("That run is gone. Start the automation again.")
			const active = this.live.get(runId)
			if (!active) {
				// Go on from the run as saved, and only if no other open window is running it.
				if (await this.deps.ownedElsewhere?.(runId)) throw new Error(RUNNING_ELSEWHERE)
				const claimed = this.deps.claim ? await this.deps.claim(runId) : {}
				if (!claimed) throw new Error(RUNNING_ELSEWHERE)
				if (claimed.run) {
					const run = this.adopt(claimed.run)
					this.runs = this.runs.map((entry) => (entry.id === runId ? run : entry))
					prior = run
				}
			}
			if (active?.deleting) throw new Error("That run is being deleted.")
			if (active?.run.status === "paused" && !fromStepId) {
				this.resumePaused(active)
				this.changed()
				return structuredClone(active.run)
			}
			if (active || isLiveRun(prior)) throw new Error("That run is already running.")
			const busyItem = this.itemRuns(prior).find(
				(child) => this.live.has(child.id) || this.resuming.has(child.id) || isLiveRun(child),
			)
			if (busyItem)
				throw new Error(
					`${busyItem.parent ? eachItemLabel(busyItem.parent.item) : "An item"} is still running. Wait for it or stop it first.`,
				)
			if (prior.parent && (this.live.has(prior.parent.runId) || this.resuming.has(prior.parent.runId)))
				throw new Error("The run this item belongs to is still going. Stop it first, or let it retry this item.")
			const resumed = this.prepareResume(prior, definition, fromStepId)
			await this.precheck(resumed.steps.slice(resumed.fromIndex), prior.taskGroupId)
			if (this.deleting.has(runId) || !this.runById(prior.id)) throw new Error("That run changed. Try again.")
			this.userContexts.set(prior.id, resumed.userContext)
			this.live.set(prior.id, resumed.live)
			this.changed()
			resumed.live.execution = this.execute(resumed.live, definition, resumed.steps, resumed.args, resumed.fromIndex)
			return structuredClone(resumed.live.run)
		} finally {
			this.resuming.delete(runId)
		}
	}

	/** The runs of a run's For each items. */
	private itemRuns(run: AutomationRun): AutomationRun[] {
		return run.steps.flatMap((step) =>
			(step.items ?? []).flatMap((item) => {
				const child = item.runId ? this.runById(item.runId) : undefined
				return child ? [child] : []
			}),
		)
	}

	/**
	 * A finished run made ready to go on from a step (or, without one, the first step that didn't finish),
	 * with the automation as it is now. Steps before that keep their threads and replies; a retried
	 * together step keeps threads that replied, and a retried For each keeps items that finished.
	 */
	private prepareResume(
		prior: AutomationRun,
		definition: AutomationDefinition,
		fromStepId?: string,
	): {
		live: LiveRun
		steps: readonly AutomationStep[]
		args: Record<string, string>
		fromIndex: number
		userContext: AutomationUserContext[]
	} {
		const steps = stepsForRun(definition.steps, prior)
		if (prior.parent && !steps.length)
			throw new Error("The automation no longer has this For each step. Start the automation again.")
		const { points, retryId } = resumePoints(prior, definition)
		const fromId = fromStepId ?? retryId
		const fromIndex = prior.status === "paused" && !fromId ? steps.length : steps.findIndex((step) => step.id === fromId)
		if (fromIndex < 0 || (fromId && !points.includes(fromId)))
			throw new Error(
				fromStepId
					? "That step can't run yet: a step before it didn't finish, or the automation changed. Resume from an earlier step."
					: "Every step of this run finished. Use Run again for a fresh run.",
			)
		const args = withArgumentDefaults(definition.arguments, prior.values)
		const missing = definition.arguments.filter((arg) => arg.required && !args[arg.name])
		if (missing.length)
			throw new Error(`The automation now needs ${missing.map((arg) => arg.name).join(", ")}. Use Run again.`)

		const priorOutputs = this.outputs.get(prior.id) ?? {}
		const outputs: Record<string, string> = {}
		// An item's run starts with the replies of the steps before For each: keep those.
		if (prior.parent) {
			const own = new Set(
				steps.flatMap((step) => [step.id, ...(step.kind === "together" ? step.threads.map((t) => t.id) : [])]),
			)
			for (const [key, value] of Object.entries(priorOutputs))
				if (key !== OUTPUT_ISSUE_AT && !own.has(key.split(".")[0])) outputs[key] = value
		}
		const keepThreadOutputs = (thread: AutomationRunThread) => {
			outputs[thread.id] = priorOutputs[thread.id] ?? thread.reply ?? ""
			for (const output of thread.outputs ?? []) {
				const key = `${thread.id}.${output.name}`
				if (priorOutputs[key] !== undefined) outputs[key] = priorOutputs[key]
			}
		}
		const retrying = (kept: AutomationRunStep | undefined, index: number): kept is AutomationRunStep =>
			index === fromIndex &&
			fromStepId === undefined &&
			fromId === retryId &&
			!!kept &&
			(prior.status === "paused" ||
				((prior.status === "failed" || prior.status === "stopped") &&
					(kept.status === "failed" || kept.status === "stopped")))
		const runSteps = steps.map((step, index): AutomationRunStep => {
			const kept = prior.steps.find((candidate) => candidate.id === step.id && candidate.kind === step.kind)
			if (index < fromIndex && kept) {
				outputs[step.id] = priorOutputs[step.id] ?? ""
				for (const thread of kept.threads) keepThreadOutputs(thread)
				return structuredClone(kept)
			}
			const fresh = runStepFor(step)
			// Retrying a together step keeps the threads that already replied; only the others start again.
			if (retrying(kept, index) && step.kind === "together") {
				fresh.threads = fresh.threads.map((thread) => {
					const done = kept.threads.find((candidate) => candidate.id === thread.id && candidate.status === "done")
					if (!done || priorOutputs[thread.id] === undefined || hasNewAutomationOutputs(done, thread.declaredOutputs))
						return thread
					keepThreadOutputs(done)
					return structuredClone(done)
				})
			}
			// Retrying a For each keeps every item and its run: finished ones stay, the others go on.
			if (retrying(kept, index) && step.kind === "each") fresh.items = structuredClone(kept.items ?? [])
			if (kept?.answers) fresh.answers = structuredClone(kept.answers)
			return fresh
		})
		const now = this.now()
		const run: AutomationRun = {
			...structuredClone(prior),
			title: prior.title,
			values: args,
			status: "running",
			steps: runSteps,
			priorMs: runActiveMs(prior, now),
			pausedAt: undefined,
			resumedAt: now,
			endedAt: undefined,
			output: undefined,
			error: undefined,
			fix: undefined,
			...(definition.costLimit ? { costLimit: definition.costLimit } : { costLimit: undefined }),
		}
		const context = this.contexts.get(prior.id) ?? { text: prior.context?.text ?? "", images: [] }
		const live: LiveRun = {
			run,
			stopped: false,
			outputs,
			answers: new Map(),
			// Going on after a pause keeps the allowance the run had; a retry or a resume from a step allows the limit again.
			costBase:
				prior.status === "paused" && fromStepId === undefined ? (this.costBases.get(prior.id) ?? 0) : this.spent(run),
			keepNotes: definition.keepNotes,
			context: { ...context, files: prior.context?.files ?? [], placed: placesContext(definition.steps) },
		}
		// An Ask you retried after it was answered (VS Code closed before the run went on) keeps that answer,
		// unless it was a revision sent back to an earlier step: then the question is asked again.
		const priorContext = this.userContexts.get(prior.id) ?? []
		const from = steps[fromIndex]
		const fromKept = prior.steps.find((candidate) => candidate.id === from?.id && candidate.kind === from?.kind)
		const lastAnswer = fromKept?.answers?.at(-1)
		const savedEntry =
			fromStepId === undefined && from?.kind === "checkpoint" && lastAnswer && (lastAnswer.choice || !from.replyTo)
				? [...priorContext]
						.reverse()
						.find(
							(entry) =>
								entry.stepId === from.id &&
								entry.decisionId &&
								(lastAnswer.choice
									? entry.selected === lastAnswer.text
									: entry.selected === undefined && entry.text === lastAnswer.text),
						)
				: undefined
		if (savedEntry && lastAnswer)
			live.savedAnswer = {
				stepId: from.id,
				answer: {
					text: lastAnswer.text,
					choice: lastAnswer.choice,
					images: savedEntry.images,
					files: savedEntry.files,
				},
			}
		// Ask you steps that run again ask again: their earlier answers no longer reach the steps.
		const redo = new Set(steps.slice(fromIndex).map((step) => step.id))
		const userContext = priorContext.filter(
			(entry) =>
				entry === savedEntry ||
				!((entry.decisionId || entry.question !== undefined) && entry.stepId && redo.has(entry.stepId)),
		)
		return { live, steps, args: runArgs(args, context.text, prior.parent), fromIndex, userContext }
	}

	/** A fresh run of a finished one: same values, same task. */
	async runAgain(runId: string, definition: AutomationDefinition): Promise<AutomationRun> {
		await this.load()
		const prior = this.runs.find((run) => run.id === runId)
		if (!prior) throw new Error("That run is gone. Start the automation again.")
		const parent = prior.parent && this.runById(prior.parent.runId)
		if (parent && isActiveRun(parent)) throw new Error("Wait for the For each run to finish before running this item again.")
		if (this.deleting.has(runId)) throw new Error("That run is being deleted.")
		const context = this.contexts.get(runId)
		return this.start(definition, prior.values, {
			taskGroupId: prior.taskGroupId || undefined,
			previousItem: prior.parent ? prior : undefined,
			context: { text: context?.text ?? prior.context?.text, images: context?.images, files: prior.context?.files },
		})
	}

	/**
	 * Runs `steps` (the run's part of the automation) from `fromIndex`. `args` holds the arguments plus
	 * `context`, and `item` in an item's run.
	 */
	private async execute(
		live: LiveRun,
		definition: AutomationDefinition,
		steps: readonly AutomationStep[],
		args: Record<string, string>,
		fromIndex: number,
		checkItemWorkspace = false,
	): Promise<void> {
		const { run } = live
		const fill = (text: string) => fillPlaceholders(text, { args, outputs: live.outputs })
		const { threadSteps: taskWorktreeSteps } = automationTaskWorktrees(steps)
		this.watchCosts()
		try {
			if (checkItemWorkspace) await this.precheck(steps.slice(fromIndex), run.taskGroupId)
			for (const [index, step] of steps.entries()) {
				if (index < fromIndex) continue
				while (live.pauseGate) await live.pauseGate
				if (live.stopped) break
				const runStep = run.steps[index]
				const useTaskWorktree = taskWorktreeSteps.has(step.id)
				runStep.title = fill(step.title) || step.id
				runStep.status = "running"
				runStep.startedAt = this.now()
				await this.writeRow(run, { kind: "step", stepId: step.id })
				while (live.pauseGate) await live.pauseGate
				if (live.stopped) break
				this.changed()
				switch (step.kind) {
					case "task": {
						const ticket = fill(step.ticket).trim()
						if (!ticket) throw new Error("No ticket to find the task by. Fill in the ticket and run it again.")
						const key = ticketKey(ticket)
						if (!run.threadId)
							run.taskGroupId = await this.deps.findOrCreateTask(key, fill(step.newTaskTitle).trim() || key)
						live.outputs[step.id] = ticket
						runStep.status = "done"
						break
					}
					case "thread": {
						const outcome = await this.runThread(live, step, step, runStep.threads[0], fill, useTaskWorktree)
						if (outcome.kind !== "done") return this.finishStep(live, runStep, outcome)
						live.outputs[step.id] = outcome.reply
						runStep.status = "done"
						break
					}
					case "together": {
						const outcomes = await Promise.all(
							step.threads.map((thread, i) =>
								this.runThread(live, step, thread, runStep.threads[i], fill, useTaskWorktree),
							),
						)
						const bad = outcomes.find((outcome) => outcome.kind !== "done")
						if (bad) return this.finishStep(live, runStep, bad)
						step.threads.forEach((thread, i) => {
							const outcome = outcomes[i]
							if (outcome.kind === "done") live.outputs[thread.id] = outcome.reply
						})
						live.outputs[step.id] = step.threads
							.map((thread) => `### ${fill(thread.title) || thread.id}\n\n${live.outputs[thread.id] ?? ""}`)
							.join("\n\n")
						runStep.status = "done"
						break
					}
					case "checkpoint": {
						const source = step.choicesFrom
							? (definition.steps.find((candidate) => candidate.id === step.choicesFrom) as
									| AutomationTogetherStep
									| undefined)
							: undefined
						const choices = source
							? source.threads.map((thread) => fill(thread.title) || thread.id)
							: step.choices.length
								? step.choices
								: ["Continue"]
						runStep.choices = choices
						while (!live.stopped) {
							while (live.pauseGate) await live.pauseGate
							if (live.stopped) break
							// Filled each round: a revision in between changes what {{steps.x}} says.
							runStep.question = fill(step.question)
							// Answered before VS Code closed, but the run didn't go on: that answer counts.
							const saved = live.savedAnswer?.stepId === step.id ? live.savedAnswer.answer : undefined
							live.savedAnswer = undefined
							let answer: CheckpointAnswer | undefined = saved
							if (!answer) {
								const decisionId = `automation:${run.id}:${step.id}:${run.resumedAt ?? run.startedAt}:${runStep.answers?.length ?? 0}`
								await this.writeRow(run, {
									kind: "followup",
									decisionId,
									question: runStep.question,
									options: choices,
								})
								if (live.stopped) break
								const response = new Promise<CheckpointAnswer | undefined>((resolve) =>
									live.answers.set(step.id, { decisionId, resolve }),
								)
								runStep.status = "waiting"
								runStep.decisionId = decisionId
								this.syncStatus(live)
								this.changed()
								answer = await response
								runStep.decisionId = undefined
							}
							if (!answer || live.stopped) break
							runStep.status = "running"
							this.syncStatus(live)
							if (!answer.choice && step.replyTo) {
								while (live.pauseGate) await live.pauseGate
								if (live.stopped) break
								const target = steps.find((candidate) => candidate.id === step.replyTo)
								const targetStep = run.steps.find((candidate) => candidate.id === step.replyTo)
								const targetThread = targetStep?.threads[0]
								if (
									target?.kind !== "thread" ||
									!targetStep ||
									!targetThread?.threadId ||
									!this.deps.sendThreadMessage
								)
									throw new Error(
										"The thread this answer goes to is missing. Resume from that step and try again.",
									)
								const threadId = targetThread.threadId
								// Loaded before anything waits on it: reloading a thread reports its old turn as ended.
								await this.deps.prepareThreadReply?.(threadId)
								if (live.stopped) break
								targetStep.status = "running"
								targetStep.endedAt = undefined
								targetThread.status = "running"
								this.changed()
								const outcome = await this.awaitThread(live, target, targetThread, threadId, async () => {
									if (!live.stopped) await this.deps.sendThreadMessage!(threadId, answer)
								})
								if (outcome.kind !== "done") {
									runStep.status = "stopped"
									return this.finishStep(live, targetStep, outcome)
								}
								targetStep.status = "done"
								targetStep.endedAt = this.now()
								continue
							}
							if (answer.choice) runStep.choice = answer.text
							const picked = answer.choice && source?.threads[choices.indexOf(answer.text)]
							live.outputs[step.id] = picked ? (live.outputs[picked.id] ?? "") : answer.text
							runStep.status = "done"
							this.syncStatus(live)
							break
						}
						break
					}
					case "each": {
						const outcome = await this.runEach(live, definition, step, runStep, args, fill)
						if (outcome === "stopped") break
						if (outcome === "failed") {
							runStep.status = "failed"
							runStep.endedAt = this.now()
							run.status = "failed"
							run.endedAt = this.now()
							return
						}
						runStep.status = "done"
						break
					}
				}
				if (runStep.status === "done") runStep.endedAt = this.now()
				this.changed()
			}
			while (live.pauseGate) await live.pauseGate
			if (!live.stopped) {
				run.status = "done"
				run.endedAt = this.now()
			}
		} catch (error) {
			if (live.stopped) return
			run.status = "failed"
			const message = error instanceof Error ? error.message : String(error)
			const fix =
				error instanceof AutomationCheckError
					? error.problems[0]?.fix
					: error instanceof AutomationFixableError
						? error.fix
						: undefined
			run.endedAt = this.now()
			const failed = run.steps.find((step) => step.status === "running")
			// The step that failed says why; the run only carries what belongs to no step.
			if (failed) {
				failed.status = "failed"
				failed.endedAt = this.now()
				failed.error = message
				failed.fix = fix
			} else {
				run.error = message
				run.fix = fix
			}
		} finally {
			if (!isActiveRun(run) && !live.lost) {
				this.skipRest(run)
				if (!live.deleting) {
					this.saveFinalOutput(run, live.outputs, definition.output?.trim() ? fill(definition.output) : undefined)
					await this.writeEndRow(run).catch((error) => {
						run.error ??= `Couldn't save the automation's output row. ${error instanceof Error ? error.message : String(error)}`
					})
				}
			}
			// Record the final state while the run is still live, then let it go.
			this.changed()
			if (this.live.get(run.id) === live) this.live.delete(run.id)
		}
	}

	/**
	 * For each: one run per item, each in the item's task, running the steps after this one, `atOnce` at a
	 * time. An item that fails doesn't stop the others; the step fails once they've all ended, and a retry
	 * goes on with only the items that didn't finish.
	 */
	private async runEach(
		live: LiveRun,
		definition: AutomationDefinition,
		step: AutomationEachStep,
		runStep: AutomationRunStep,
		args: Record<string, string>,
		fill: (text: string) => string,
	): Promise<"done" | "failed" | "stopped"> {
		const items = splitEachItems(fill(step.items))
		if (!items.length)
			throw new Error(`The list to go through is empty (${step.items.trim() || "no items"}). Fill it in and retry.`)
		if (items.length > MAX_EACH_ITEMS)
			throw new Error(`That's ${items.length} items; a run goes through at most ${MAX_EACH_ITEMS}. Shorten the list.`)
		const body = definition.steps.slice(definition.steps.indexOf(step) + 1)
		const kept = runStep.items ?? []
		runStep.items = items.map(
			(item): AutomationRunItem =>
				kept.find((candidate) => candidate.item === item) ?? { item, label: eachItemLabel(item), status: "pending" },
		)
		runStep.error = undefined
		this.changed()
		const queue = runStep.items.filter(
			(entry) => entry.status !== "done" || !entry.runId || this.runById(entry.runId)?.status !== "done",
		)
		const claimedTasks = new Set([live.run.taskGroupId, ...kept.flatMap((item) => item.taskGroupId ?? [])])
		for (const entry of queue) if (entry.status !== "pending") entry.status = "pending"
		const atOnce = Math.min(MAX_EACH_AT_ONCE, Math.max(1, Math.floor(step.atOnce) || DEFAULT_EACH_AT_ONCE))
		const work = async () => {
			while (queue.length) {
				while (live.pauseGate) await live.pauseGate
				if (live.stopped) return
				const entry = queue.shift()
				if (!entry) return
				await this.runItem(live, definition, step, body, entry, items, args, claimedTasks)
			}
		}
		await Promise.all(Array.from({ length: Math.min(atOnce, queue.length) }, work))
		this.changed()
		if (live.stopped) return "stopped"
		const unfinished = runStep.items.filter((entry) => entry.status !== "done")
		if (unfinished.length) {
			runStep.error = `${unfinished.length} of ${items.length} items didn't finish. Retry goes on with only ${
				unfinished.length === 1 ? "that one" : "those"
			}.`
			return "failed"
		}
		live.outputs[step.id] = items.join("\n")
		return "done"
	}

	/** One item: a run of the steps after For each in the item's task, or the item's earlier run going on. */
	private async runItem(
		live: LiveRun,
		definition: AutomationDefinition,
		step: AutomationEachStep,
		body: readonly AutomationStep[],
		entry: AutomationRunItem,
		items: readonly string[],
		args: Record<string, string>,
		claimedTasks: Set<string>,
	): Promise<void> {
		const { run } = live
		entry.status = "running"
		entry.error = undefined
		this.changed()
		try {
			const prior = entry.runId ? this.runs.find((candidate) => candidate.id === entry.runId) : undefined
			let item: { live: LiveRun; steps: readonly AutomationStep[]; args: Record<string, string>; fromIndex: number }
			if (prior && !this.live.has(prior.id) && !isLiveRun(prior)) {
				// Retry: the item's run goes on from its step that didn't finish.
				const resumed = this.prepareResume(prior, definition)
				this.userContexts.set(prior.id, resumed.userContext)
				item = resumed
				item.live.run.costLimit = undefined
				item.live.outputs = { ...live.outputs, ...item.live.outputs }
			} else {
				const itemArgs = { ...args, [ITEM_PLACEHOLDER]: entry.item }
				const fillItem = (text: string) => fillPlaceholders(text, { args: itemArgs, outputs: live.outputs })
				const ticket = fillItem(step.ticket).trim()
				const key = ticket ? ticketKey(ticket) : undefined
				const title = fillItem(step.newTaskTitle).trim() || key || entry.label
				let taskGroupId = key ? await this.deps.findOrCreateTask(key, title) : await this.deps.createTask(title)
				// Distinct items may resolve to the same ticket. Each gets its own task.
				if (claimedTasks.has(taskGroupId)) taskGroupId = await this.deps.createTask(title, key)
				claimedTasks.add(taskGroupId)
				if (live.stopped) {
					entry.status = "skipped"
					return
				}
				const parent = {
					runId: run.id,
					stepId: step.id,
					item: entry.item,
					index: items.indexOf(entry.item),
					total: items.length,
				}
				const itemRun: AutomationRun = {
					id: this.newId(),
					automation: run.automation,
					title: `${run.title} · ${entry.label}`,
					values: run.values,
					taskGroupId,
					status: "running",
					steps: body.map(runStepFor),
					startedAt: this.now(),
					...(run.context ? { context: run.context } : {}),
					parent,
				}
				item = {
					live: {
						run: itemRun,
						stopped: false,
						outputs: { ...live.outputs },
						answers: new Map(),
						costBase: 0,
						keepNotes: live.keepNotes,
						context: live.context,
					},
					steps: body,
					args: itemArgs,
					fromIndex: 0,
				}
				const context = this.contexts.get(run.id)
				if (context) this.contexts.set(itemRun.id, context)
				while (live.pauseGate) await live.pauseGate
				if (live.stopped) return
				entry.runId = itemRun.id
				entry.taskGroupId = itemRun.taskGroupId
				try {
					await this.registerRun(item.live, !!run.threadId)
				} catch (error) {
					itemRun.status = "failed"
					itemRun.error = error instanceof Error ? error.message : String(error)
					itemRun.endedAt = this.now()
					this.skipRest(itemRun)
					void this.changed().catch(() => {})
					this.live.delete(itemRun.id)
					throw error
				}
			}
			entry.runId = item.live.run.id
			entry.taskGroupId = item.live.run.taskGroupId
			this.live.set(entry.runId, item.live)
			if (live.run.status === "paused") this.pauseLive(item.live)
			this.changed()
			if (live.stopped) await this.stop(entry.runId)
			item.live.execution = this.execute(item.live, definition, item.steps, item.args, item.fromIndex, true)
			await item.live.execution
			const ended = this.runById(entry.runId)
			if (ended) entry.status = itemStatus(ended.status)
		} catch (error) {
			entry.status = "failed"
			entry.error = error instanceof Error ? error.message : String(error)
		}
		this.changed()
	}

	private finishStep(live: LiveRun, runStep: AutomationRunStep, outcome: ThreadOutcome): void {
		const { run } = live
		if (outcome.kind === "failed") {
			// The thread row says why (it's the thread's problem); the step only marks where it stopped.
			runStep.status = "failed"
			runStep.fix = outcome.fix
			run.status = "failed"
		} else {
			runStep.status = "stopped"
			if (run.status !== "stopped") {
				run.status = "stopped"
				run.error = live.stopped ? undefined : "A thread was stopped from its own page."
			}
		}
		run.endedAt = this.now()
		runStep.endedAt = run.endedAt
	}

	/** Waiting when any thread or Ask you step needs the user; running otherwise. */
	private syncStatus(live: LiveRun): void {
		if (!isLiveRun(live.run)) return
		const waiting = live.run.steps.some(
			(step) =>
				step.status === "waiting" ||
				step.threads.some((thread) => thread.status === "waiting") ||
				!!step.items?.some((item) => item.status === "waiting"),
		)
		live.run.status = waiting ? "waiting" : "running"
	}

	/** Dollars the run's threads have spent in all. */
	private spent(run: AutomationRun): number {
		let total = 0
		for (const step of run.steps) {
			for (const item of step.items ?? []) {
				const child = item.runId ? this.runById(item.runId) : undefined
				if (child) total += this.spent(child)
			}
			for (const thread of step.threads) {
				if (!thread.threadId) continue
				const cost = this.deps.threadCost?.(thread.threadId)
				if (cost !== undefined) this.costs.set(thread.threadId, cost)
				total += this.costs.get(thread.threadId) ?? 0
			}
		}
		return total
	}

	/** Stops runs that went past their cost limit. Polls only while such a run is going. */
	private watchCosts(): void {
		if (this.costTimer || !this.deps.threadCost) return
		this.costTimer = setInterval(() => {
			const limited = [...this.live.values()].filter((live) => live.run.costLimit && !live.stopped)
			if (!limited.length) {
				clearInterval(this.costTimer)
				this.costTimer = undefined
				return
			}
			for (const live of limited) this.checkCost(live)
		}, COST_POLL_MS)
		;(this.costTimer as { unref?: () => void }).unref?.()
	}

	private checkCost(itemOrRun: LiveRun): void {
		// An item's run counts toward the limit of the run it belongs to.
		const parentId = itemOrRun.run.parent?.runId
		const live = (parentId && this.live.get(parentId)) || itemOrRun
		const limit = live.run.costLimit
		if (!limit || live.stopped) return
		const spent = this.spent(live.run) - live.costBase
		if (spent < limit) return
		void this.stop(live.run.id, {
			error: costStopMessage(limit, formatAutomationCost(spent)),
		})
	}

	private skipRest(run: AutomationRun): void {
		for (const step of run.steps) {
			if (step.status === "pending") step.status = "skipped"
			for (const item of step.items ?? []) if (item.status === "pending") item.status = "skipped"
			for (const thread of step.threads) if (thread.status === "pending") thread.status = "skipped"
		}
	}

	private async runThread(
		live: LiveRun,
		step: AutomationThreadStep | AutomationTogetherStep,
		spec: AutomationThreadSpec,
		runThread: AutomationRunThread,
		fill: (text: string) => string,
		useTaskWorktree: boolean,
	): Promise<ThreadOutcome> {
		if (live.stopped) return { kind: "stopped" }
		// Kept from before a retry: it already replied.
		if (runThread.status === "done" && live.outputs[spec.id] !== undefined)
			return { kind: "done", reply: live.outputs[spec.id] }
		runThread.title = fill(spec.title) || spec.id
		runThread.status = "running"
		const scope = automationWorkspace(spec) ?? (useTaskWorktree ? "task" : undefined)
		runThread.worktreeScope = scope
		runThread.worktree = scope === "task" || scope === "thread"
		const template = threadPrompt(step, spec)
		const { context } = live
		// The user's context goes where the automation puts {{context}}, else after every thread's prompt.
		const getsContext = context.placed
			? placeholderRefs(template).some((ref) => ref.kind === "arg" && ref.name === CONTEXT_PLACEHOLDER)
			: !!context.text || context.images.length > 0 || context.files.length > 0
		const refs = new Set(placeholderRefs(template).flatMap((ref) => (ref.kind === "step" ? [ref.name.split(".")[0]] : [])))
		// Only what the user said before this step started: resuming from an earlier step doesn't hand it
		// answers given later. Context from the For each a run belongs to reaches every step of the item.
		const order = (id: string | undefined) => (id ? live.run.steps.findIndex((candidate) => candidate.id === id) : -1)
		const at = order(step.id)
		const additions = this.contextForRun(live.run).filter((entry) => {
			const after = order(entry.afterStep)
			return after < 0 || after < at || entry.duringStep === step.id
		})
		const fromYou = additions
			.filter((entry) => !entry.stepId || !refs.has(entry.stepId))
			.map(
				(entry) =>
					[entry.question, entry.text].filter(Boolean).join("\n\n") ||
					(entry.files?.length || entry.images?.length ? "[Attachments]" : ""),
			)
			.filter(Boolean)
			.join("\n\n")
		const prompt = context.placed ? fill(template) : withContextBlock(fill(template), context.text)
		const images = [...(getsContext ? context.images : []), ...additions.flatMap((entry) => entry.images ?? [])]
		const files = [...(getsContext ? context.files : []), ...additions.flatMap((entry) => entry.files ?? [])]
		let threadId: string
		try {
			threadId = await this.deps.startThread({
				runId: live.run.id,
				taskGroupId: live.run.taskGroupId,
				title: runThread.title,
				prompt: fromYou ? `${prompt}\n\n## From you\n\n${fromYou}` : prompt,
				model: spec.model,
				level: spec.level,
				mode: spec.mode,
				worktree: runThread.worktree,
				...(scope ? { worktreeScope: scope } : {}),
				...(images.length ? { images } : {}),
				...(files.length ? { files } : {}),
				...(live.run.threadId
					? {
							parentTaskId: live.run.threadId,
							automationStep: { runId: live.run.id, stepId: step.id, specId: spec.id },
							waitToSend: () => {
								if (!live.pauseGate) return !live.stopped
								return (async () => {
									while (live.pauseGate) await live.pauseGate
									return !live.stopped
								})()
							},
						}
					: {}),
				...(live.run.threadId || spec.outputs?.length || live.keepNotes
					? {
							onSessionId: (id: string) => {
								runThread.threadId = id
							},
						}
					: {}),
			})
		} catch (error) {
			runThread.status = "failed"
			runThread.error = error instanceof Error ? error.message : String(error)
			runThread.fix = error instanceof AutomationFixableError ? error.fix : undefined
			this.changed()
			return { kind: "failed", error: runThread.error, fix: runThread.fix }
		}
		runThread.threadId = threadId
		this.changed()
		if (live.stopped) {
			await this.deps.stopThread(threadId).catch(() => {})
			return { kind: "stopped" }
		}
		return this.awaitThread(live, spec, runThread, threadId)
	}

	private async awaitThread(
		live: LiveRun,
		spec: AutomationThreadSpec,
		runThread: AutomationRunThread,
		threadId: string,
		send?: () => Promise<void>,
	): Promise<ThreadOutcome> {
		if (live.stopped) return { kind: "stopped" }
		// A reply sent now is the turn that counts: what the thread reports before the send is its old turn.
		const ended = new Promise<ThreadOutcome>((resolve) =>
			this.waiting.set(threadId, { runId: live.run.id, resolve, ...(send ? { armed: false } : {}) }),
		)
		let outcome: ThreadOutcome
		try {
			if (send) {
				const waiter = this.waiting.get(threadId)
				if (waiter) waiter.sending = true
				// A turn that starts during the send arms the wait then, so one that ends at once (a provider
				// error, a quick question) still counts; one that hasn't started yet counts from here.
				await send()
				if (waiter) waiter.armed = true
			} else {
				// The first turn may finish before startup returns.
				const state = this.deps.readThreadState?.(threadId)
				if (state)
					this.threadStatusChanged(
						threadId,
						state.status,
						() => state.messages,
						() => state.cancelled,
					)
			}
			outcome = await ended
		} catch (error) {
			outcome = { kind: "failed", error: error instanceof Error ? error.message : String(error) }
		}
		this.waiting.delete(threadId)
		runThread.waitingOn = undefined
		runThread.question = undefined
		runThread.missingOutputs = undefined
		if (outcome.kind === "done") {
			try {
				for (const output of spec.outputs ?? []) {
					const recorded = runThread.outputs?.find(({ name }) => name === output.name)
					if (recorded && output.saveAsNote && this.deps.saveOutputNote)
						recorded.noteSlug = await this.deps.saveOutputNote(
							live.run.taskGroupId,
							{ threadId, title: runThread.title },
							output,
							live.outputs[`${spec.id}.${output.name}`],
						)
					if (live.stopped) return { kind: "stopped" }
				}
			} catch (error) {
				runThread.status = "failed"
				runThread.error = `Couldn't save an output as a note. ${error instanceof Error ? error.message : String(error)}`
				this.changed()
				return { kind: "failed", error: runThread.error }
			}
			runThread.status = "done"
			runThread.reply = trimReply(outcome.reply)
			live.outputs[spec.id] = outcome.reply
			void this.deps.nameThread?.(threadId, runThread.title).catch(() => {})
		} else if (outcome.kind === "failed") {
			runThread.status = "failed"
			runThread.error = outcome.error
		} else runThread.status = "stopped"
		this.syncStatus(live)
		this.changed()
		return outcome
	}

	private threadOf(threadId: string): { live: LiveRun; thread: AutomationRunThread } | undefined {
		for (const live of this.live.values()) {
			for (const step of live.run.steps) {
				const thread = step.threads.find((candidate) => candidate.threadId === threadId)
				if (thread) return { live, thread }
			}
		}
		return undefined
	}

	outputsForThread(threadId: string) {
		const found = this.threadOf(threadId)
		if (!found) return undefined
		const { live, thread } = found
		const outputs = thread.declaredOutputs
		if (!outputs?.length) return undefined
		const active = () =>
			!live.stopped && (thread.status === "running" || thread.status === "waiting") && this.live.get(live.run.id) === live
		if (!active()) return undefined
		return {
			outputs,
			active,
			missing: () => outputs.filter(({ name }) => live.outputs[`${thread.id}.${name}`] === undefined),
			record: (name: string, value: string) => {
				if (!active() || thread.status !== "running")
					throw new Error("This automation step is no longer recording outputs.")
				if (!outputs.some((output) => output.name === name)) throw new Error(`"${name}" is not declared by this step.`)
				live.outputs[`${thread.id}.${name}`] = value
				thread.outputs = [
					...(thread.outputs ?? []).filter((output) => output.name !== name),
					{ name, firstLine: trimReply(value.trimStart().split(/\r?\n/, 1)[0]) },
				]
				this.changed()
			},
		}
	}

	async answerMissingOutputs(runId: string, threadId: string, askAgain: boolean): Promise<void> {
		const found = this.threadOf(threadId)
		const waiter = this.waiting.get(threadId)
		const missing = found?.thread.missingOutputs
		if (
			!found ||
			found.live.stopped ||
			waiter?.runId !== runId ||
			waiter.reply === undefined ||
			!missing?.length ||
			waiter.askingAgain
		)
			throw new Error("That step is no longer waiting for outputs.")
		if (!askAgain) {
			found.thread.missingOutputs = undefined
			waiter.resolve({ kind: "done", reply: waiter.reply })
			return
		}
		if (!this.deps.askForOutputs) throw new Error("Open the thread and ask it for the missing outputs.")
		waiter.askingAgain = true
		try {
			await this.deps.askForOutputs(threadId, missing)
		} finally {
			waiter.askingAgain = false
		}
	}

	/**
	 * A thread's session status changed. `messages` is read only when its turn ended, to tell a finished
	 * reply from a question for the user. A turn the user cancelled in the thread isn't a reply either,
	 * and neither is an error: the step waits until they retry or resume it in the thread (or stop the
	 * run and retry the step from the run). Threads no run is waiting on are ignored.
	 */
	threadStatusChanged(
		threadId: string,
		status: "running" | "waiting" | "done" | "error" | "stopped",
		readMessages: () => readonly ClineMessage[],
		wasCancelled: () => boolean = () => false,
	): void {
		const found = this.threadOf(threadId)
		const waiter = this.waiting.get(threadId)
		if (!found || !waiter) return
		if (waiter.armed === false) {
			if (status !== "running" || !waiter.sending) return
			waiter.armed = true
		}
		const { live, thread } = found
		const set = (next: AutomationRunThread["status"], waitingOn?: string, question?: AutomationThreadQuestion) => {
			if (
				thread.status === next &&
				thread.waitingOn === waitingOn &&
				JSON.stringify(thread.question) === JSON.stringify(question)
			)
				return
			thread.question = question
			thread.status = next
			thread.waitingOn = next === "waiting" ? waitingOn : undefined
			this.syncStatus(live)
			this.changed()
		}
		this.checkCost(live)
		if (live.stopped) return
		if (status === "running") {
			thread.missingOutputs = undefined
			set("running")
		} else if (status === "waiting") {
			set(
				"waiting",
				this.deps.describeWaiting?.(threadId) ?? "Needs your answer in the thread",
				this.deps.readThreadQuestion?.(threadId),
			)
		} else if (status === "error") {
			if (!live.run.threadId) set("waiting", "Hit an error: open it and press Retry")
			else {
				const problem = readMessages()
					.filter((message) => message.ask === "api_req_failed" || message.say === "error")
					.at(-1)
				waiter.resolve({
					kind: "failed",
					error: problem?.text || "The thread hit an error. Open it for details, or retry this step.",
				})
			}
		} else if (status === "stopped") {
			waiter.resolve({ kind: "stopped" })
		} else if (wasCancelled()) {
			set("waiting", "You stopped its turn: send a message there to go on")
		} else {
			const end = classifyTurnEnd(readMessages())
			if (end.kind === "waiting")
				set(
					"waiting",
					this.deps.describeWaiting?.(threadId) ?? "Answer its question",
					this.deps.readThreadQuestion?.(threadId),
				)
			else {
				const missing = thread.declaredOutputs
					?.filter(({ name }) => live.outputs[`${thread.id}.${name}`] === undefined)
					.map(({ name }) => name)
				if (missing?.length) {
					waiter.reply = end.reply
					thread.missingOutputs = missing
					set("waiting", `Missing outputs: ${missing.join(", ")}`)
				} else waiter.resolve({ kind: "done", reply: end.reply })
			}
		}
	}

	private contextForRun(run: AutomationRun): AutomationUserContext[] {
		const parent = run.parent && this.runById(run.parent.runId)
		return [...(parent ? this.contextForRun(parent) : []), ...(this.userContexts.get(run.id) ?? [])]
	}

	private addUserContext(runId: string, entry: AutomationUserContext): void {
		this.userContexts.set(runId, [...(this.userContexts.get(runId) ?? []), entry])
	}

	/** The user's pick on a legacy run block. */
	answer(runId: string, stepId: string, choice: string): Promise<void> {
		return this.answerQuestion(runId, stepId, { text: choice, choice: true })
	}

	async answerQuestion(runId: string, stepId: string, answer: CheckpointAnswer, decisionId?: string): Promise<void> {
		await this.assertNotElsewhere(runId)
		const live = this.live.get(runId)
		const step = live?.run.steps.find((candidate) => candidate.id === stepId)
		const pending = live?.answers.get(stepId)
		if (!live || live.stopped || !step || !pending || (decisionId && pending.decisionId !== decisionId))
			throw new Error("That run isn't waiting for this answer anymore.")
		// Answering while paused would mean something different after a restart: resume first, then answer.
		if (live.run.status === "paused") throw new Error("This automation is paused. Resume it, then answer its question.")
		if (answer.choice && !step.choices?.includes(answer.text)) throw new Error(`Pick one of: ${step.choices?.join(", ")}`)
		if (!answer.text.trim() && !answer.images?.length && !answer.files?.length) throw new Error("Enter an answer first.")
		// Reserve this round before persisting so two clicks cannot both answer it.
		live.answers.delete(stepId)
		const feedback = answer.choice ? answer.feedback?.trim() : undefined
		const entry: AutomationUserContext = {
			text: feedback ? `${answer.text}\n\n${feedback}` : answer.text,
			images: answer.images,
			files: answer.files,
			stepId,
			question: step.question,
			decisionId: pending.decisionId,
			afterStep: stepId,
			...(answer.choice ? { selected: answer.text } : {}),
		}
		const answersBefore = step.answers
		const contextBefore = this.userContexts.get(runId)
		step.answers = [...(step.answers ?? []), { text: answer.text, choice: answer.choice, ts: this.now() }]
		this.addUserContext(runId, entry)
		// The run keeps the answer before the thread shows it: if the window closes in between, the next
		// load writes the missing row instead of asking again while the thread shows it answered.
		try {
			await this.changed()
		} catch (error) {
			step.answers = answersBefore
			if (contextBefore) this.userContexts.set(runId, contextBefore)
			else this.userContexts.delete(runId)
			if (live.stopped) pending.resolve(undefined)
			else live.answers.set(stepId, pending)
			void this.changed().catch(() => {})
			throw error
		}
		await this.writeRow(live.run, answerRow(entry)).catch(() => this.writeRow(live.run, answerRow(entry)).catch(() => {}))
		if (!live.stopped) {
			step.status = "running"
			this.syncStatus(live)
			this.changed()
		}
		pending.resolve(live.stopped ? undefined : answer)
	}

	async submitToRun(
		runId: string,
		submission: AutomationSubmission,
		decisionId?: string,
		selectedOption?: string,
	): Promise<void> {
		await this.load()
		const run = this.runById(runId)
		if (!run || !isActiveRun(run) || this.deleting.has(runId)) {
			const command = run ? `/${run.automation}` : "the automation"
			throw new Error(`This automation has ended. Run it again from ⋯ or start ${command} in a thread.`)
		}
		await this.assertNotElsewhere(runId)
		const { images, files } = submission
		const step = run.steps.find((entry) => entry.kind === "checkpoint" && entry.status === "waiting")
		if (run.status === "paused") {
			// While paused, Send adds context, before and after a restart alike; the question waits for Resume.
			// Typed text may carry the shown question's id (the composer attaches it): it's context all the same.
			if (selectedOption !== undefined) throw new Error("This automation is paused. Resume it, then answer its question.")
			decisionId = undefined
		} else if (step && this.live.has(runId)) {
			if (selectedOption !== undefined)
				return this.answerQuestion(
					runId,
					step.id,
					{ ...submission, text: selectedOption, choice: true, feedback: feedbackFor(selectedOption, submission.text) },
					decisionId,
				)
			if (!submission.text.trim() && !images?.length && !files?.length) return
			return this.answerQuestion(runId, step.id, { ...submission, choice: false }, decisionId)
		}
		if (decisionId || selectedOption !== undefined) throw new Error("That run isn't waiting for this answer anymore.")
		const { text } = submission
		if (!text.trim() && !images?.length && !files?.length) return
		const entry: AutomationUserContext = { text, images, files, ...contextScope(run) }
		this.addUserContext(runId, entry)
		try {
			await this.changed()
			await this.writeRow(run, answerRow(entry))
		} catch (error) {
			// Not added: the draft goes back to the composer, and sending it again must not add it twice.
			this.userContexts.set(
				runId,
				(this.userContexts.get(runId) ?? []).filter((candidate) => candidate !== entry),
			)
			void this.changed().catch(() => {})
			throw error
		}
	}

	async answerStepQuestion(runId: string, threadId: string, text: string, decisionId?: string): Promise<void> {
		const found = this.threadOf(threadId)
		const asked = found?.thread.question
		if (
			!found ||
			found.live.run.id !== runId ||
			!asked ||
			!this.deps.answerThreadQuestion ||
			(decisionId && asked.decisionId && asked.decisionId !== decisionId)
		)
			throw new Error("That step is no longer asking a question. Open its thread to see what it needs.")
		if (!text.trim()) throw new Error("Enter an answer first.")
		await this.deps.answerThreadQuestion(threadId, text, decisionId ?? asked.decisionId)
	}

	async markSeen(runId: string): Promise<void> {
		await this.load()
		const run = this.runById(runId)
		if (!run) return
		run.seenAt = this.now()
		await this.changed()
	}

	async pause(runId: string): Promise<void> {
		await this.load()
		await this.assertNotElsewhere(runId)
		const live = this.live.get(runId)
		if (!live || !isLiveRun(live.run)) return
		this.pauseLive(live)
		await this.changed()
	}

	private pauseLive(live: LiveRun): void {
		if (!isLiveRun(live.run)) return
		live.run.status = "paused"
		live.run.pausedAt = this.now()
		live.pauseGate = new Promise<void>((resolve) => {
			live.unpause = resolve
		})
		for (const child of this.live.values()) if (child.run.parent?.runId === live.run.id) this.pauseLive(child)
	}

	private releasePause(live: LiveRun): void {
		live.pauseGate = undefined
		live.unpause?.()
		live.unpause = undefined
		live.run.pausedAt = undefined
	}

	private resumePaused(live: LiveRun): void {
		const now = this.now()
		live.run.priorMs = runActiveMs(live.run, now)
		live.run.resumedAt = now
		live.run.status = "running"
		this.syncStatus(live)
		this.releasePause(live)
		for (const child of this.live.values())
			if (child.run.parent?.runId === live.run.id && child.run.status === "paused") this.resumePaused(child)
	}

	/**
	 * Why this window can't delete the run right now, or undefined when it can: another open window is
	 * running it or holds it paused (it would resume it against deleted threads), or it's being deleted.
	 */
	async deletionBlocked(runId: string): Promise<string | undefined> {
		await this.load()
		if (!this.live.has(runId) && (await this.deps.ownedElsewhere?.(runId, { includePaused: true }))) return DELETING_ELSEWHERE
		if (this.deleting.has(runId)) return "That run is already being deleted."
		return undefined
	}

	/** Holds the run while history stops work and deletes the thread tree. */
	async stopForDeletion(runId: string): Promise<() => void> {
		const blocked = await this.deletionBlocked(runId)
		if (blocked) throw new Error(blocked)
		this.deleting.add(runId)
		const release = () => {
			this.deleting.delete(runId)
		}
		try {
			const live = this.live.get(runId)
			if (live) {
				live.deleting = true
				await this.stop(runId)
				await live.execution
			}
			return release
		} catch (error) {
			release()
			throw error
		}
	}

	remove(runId: string): void {
		const run = this.runById(runId)
		if (!run) return
		const context = this.contextForRun(run)
		for (const child of this.itemRuns(run))
			this.userContexts.set(child.id, [...context, ...(this.userContexts.get(child.id) ?? [])])
		this.runs = this.runs.filter((entry) => entry.id !== runId)
		this.contexts.delete(runId)
		this.userContexts.delete(runId)
		this.outputs.delete(runId)
		this.changed()
	}

	moveThread(threadId: string, taskGroupId: string): void {
		const run = this.runs.find((entry) => entry.threadId === threadId)
		if (!run) return
		const current = this.runById(run.id) ?? run
		current.taskGroupId = taskGroupId
		this.changed()
	}

	/** Stops a run: running threads are stopped, the rest is skipped. Everything done so far stays. */
	async stop(runId: string, options: { error?: string } = {}): Promise<void> {
		const live = this.live.get(runId)
		if (!live) {
			await this.load()
			await this.assertNotElsewhere(runId)
			if (this.runById(runId)?.status !== "paused") return
			// A run paused in another window is that window's to stop.
			const claimed = this.deps.claim ? await this.deps.claim(runId) : {}
			if (!claimed) throw new Error(RUNNING_ELSEWHERE)
			if (claimed.run) {
				const saved = this.adopt(claimed.run)
				this.runs = this.runs.map((entry) => (entry.id === runId ? saved : entry))
			}
			const paused = this.runById(runId)
			if (paused?.status !== "paused" || this.live.has(runId)) return
			paused.status = "stopped"
			paused.endedAt = this.now()
			paused.error = options.error
			paused.pausedAt = undefined
			for (const step of paused.steps) {
				step.decisionId = undefined
				if (step.status === "running" || step.status === "waiting") step.status = "stopped"
				for (const thread of step.threads) {
					if (thread.status === "running" || thread.status === "waiting") thread.status = "stopped"
					thread.waitingOn = undefined
					thread.question = undefined
					thread.missingOutputs = undefined
				}
			}
			this.skipRest(paused)
			await Promise.all(this.itemRuns(paused).map((item) => this.stop(item.id)))
			this.saveFinalOutput(paused, this.outputs.get(runId) ?? {})
			await this.writeEndRow(paused)
			this.changed()
			return
		}
		if (live.stopped || !isActiveRun(live.run)) return
		live.stopped = true
		this.releasePause(live)
		live.run.status = "stopped"
		live.run.error = options.error
		live.run.endedAt = this.now()
		const running: string[] = []
		for (const step of live.run.steps) {
			if (step.status === "running" || step.status === "waiting") {
				step.status = "stopped"
				step.endedAt = live.run.endedAt
				step.decisionId = undefined
			}
			for (const thread of step.threads) {
				if (thread.threadId && (thread.status === "running" || thread.status === "waiting")) running.push(thread.threadId)
				if (thread.status === "running" || thread.status === "waiting") {
					thread.status = "stopped"
					thread.waitingOn = undefined
					thread.question = undefined
					thread.missingOutputs = undefined
				}
			}
		}
		for (const answer of live.answers.values()) answer.resolve(undefined)
		live.answers.clear()
		for (const waiter of this.waiting.values()) if (waiter.runId === runId) waiter.resolve({ kind: "stopped" })
		this.changed()
		const items = [...this.live.values()].filter((candidate) => candidate.run.parent?.runId === runId)
		await Promise.all([
			...running.map((id) => this.deps.stopThread(id).catch(() => {})),
			...items.map((item) => this.stop(item.run.id)),
		])
	}
}
