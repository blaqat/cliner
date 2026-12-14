import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import type { TurnFileDiffRequest, TurnFilesResult } from "@shared/turn-files"
import {
	type ChangeWalkthrough,
	type WalkthroughAskConfig,
	type WalkthroughAskRequest,
	type WalkthroughAskThread,
	type WalkthroughRequest,
	type WalkthroughRoundup,
	walkthroughAskPick,
} from "@shared/Walkthrough"
import type { Controller } from "@/core/controller"
import { ensureTaskDirectoryExists } from "@/core/storage/disk"
import { HostProvider } from "@/hosts/host-provider"
import { backgroundHandler, useModelSettings } from "@/sdk/model-settings/background"
import { resolveEffectiveConfiguredPick } from "@/sdk/model-settings/host-settings"
import { resolveBackgroundPick } from "@/sdk/model-settings-resolver"
import { answerWalkthrough, askReviewNote, askSelection, buildAskMessages } from "./ask"
import { readAuthoredWalkthrough } from "./authored"
import { collect, gitRoots, revertChange } from "./collection"
import { type ContentChange, cacheKey, formatNotes, generate, hash } from "./engine"
import { buildRoundup, chatText, postMessage, roundupSources, sanitizeComments } from "./roundup"
import { TurnFilesCollector } from "./turn-files"
import {
	applyLocalLayout,
	deleteLocalWalkthrough,
	readLocalWalkthrough,
	saveLocalWalkthrough,
	updateRequestMessage,
} from "./update"

const services = new WeakMap<Controller, WalkthroughService>()
export function walkthroughService(controller: Controller): WalkthroughService {
	let service = services.get(controller)
	if (!service) {
		service = new WalkthroughService(controller)
		services.set(controller, service)
	}
	return service
}

export class WalkthroughService {
	private readonly documents = new Map<string, ChangeWalkthrough>()
	private readonly responseFiles = new TurnFilesCollector()
	private generating = false
	private asking = false
	private roundingUp = false
	constructor(private readonly controller: Controller) {}

	private validate(request: WalkthroughRequest) {
		if (!request.taskId || this.controller.task?.taskId !== request.taskId) throw new Error("Open the requested thread first")
		if (!["thread", "last_turn", "git", "authored"].includes(request.scope)) throw new Error("Unknown walkthrough scope")
	}

	private async current(request: WalkthroughRequest) {
		this.validate(request)
		if (request.scope === "authored") throw new Error("Authored walkthroughs cannot collect local changes or Generate")
		return collect(await this.controller.getWalkthroughCollectionInput(request.taskId, request.scope))
	}

	/** The files each response changed, for the strip at the end of each response. No model call. */
	async turnFiles(taskId: string): Promise<TurnFilesResult> {
		const { input, rows } = await this.responseInput(taskId)
		return { taskId, turns: await this.responseFiles.list(input, rows) }
	}

	/** Opens one file's change in a response (or all of them) in VS Code's diff editor. */
	async openTurnDiff(request: TurnFileDiffRequest): Promise<void> {
		const { input, rows } = await this.responseInput(request.taskId)
		const response = await this.responseFiles.diff(input, rows, request.ts)
		const changes = response.changes.filter((change) => request.path === undefined || change.path === request.path)
		if (!changes.length)
			throw new Error(
				request.path ? `${request.path} no longer has changes from that response.` : "That response changed no files.",
			)
		const label = response.compareWithCurrent ? "compared with the current files" : "this response"
		await HostProvider.diff.openMultiFileDiff({
			title: request.path
				? `${request.path} · ${label}`
				: response.compareWithCurrent
					? `Recorded edits · ${label}`
					: "Files this response changed",
			diffs: changes.map((change) => ({
				filePath: change.filePath,
				leftContent: change.before,
				rightContent: change.after,
			})),
		})
	}

	private async responseInput(taskId: string) {
		this.validate({ taskId, scope: "thread" })
		const rows = [...this.controller.task!.messageStateHandler.getClineMessages()]
		return { rows, input: await this.controller.getWalkthroughCollectionInput(taskId, "thread") }
	}

	private key(request: WalkthroughRequest) {
		return `${request.taskId}:${request.scope}`
	}

	async get(request: WalkthroughRequest): Promise<ChangeWalkthrough> {
		this.validate(request)
		if (request.scope === "authored")
			return this.withAsks(request, await readAuthoredWalkthrough(request.taskId, request.authoredId))
		const { walk } = await this.current(request)
		// "Back to the original layout": forget the updates Cline made to this scope's walkthrough.
		if (request.dropUpdates) {
			await deleteLocalWalkthrough(walk)
			this.documents.delete(this.key(request))
		}
		// Once Cline has updated this scope's walkthrough, that layout is the walkthrough, over the live diff.
		const stored = await readLocalWalkthrough(request.taskId, request.scope)
		const previous = this.documents.get(this.key(request))
		const result = stored
			? applyLocalLayout(stored, walk)
			: previous?.fingerprint === walk.fingerprint && !previous.revision
				? { ...previous, hunks: walk.hunks, warnings: walk.warnings }
				: walk
		this.documents.set(this.key(request), result)
		return this.withAsks(request, result)
	}

	async generate(
		request: WalkthroughRequest,
		oneCall?: import("@shared/model-settings").ModelPick,
	): Promise<ChangeWalkthrough> {
		if (this.generating) throw new Error("A walkthrough is already generating")
		this.generating = true
		try {
			const { walk, turns } = await this.current(request)
			if (!walk.hunks.length) return this.get(request)
			if (!useModelSettings(this.controller.stateManager)) {
				throw new Error("Generate needs your setup moved to the new Settings. Open Settings to see why it hasn't.")
			}
			const handler = await backgroundHandler(this.controller.stateManager, "generate", oneCall)
			if (!handler) throw new Error("Choose a Background text model in Settings > Models")
			const settings = this.controller.stateManager.getGlobalStateKey("modelSettings")!
			const generationPick = resolveBackgroundPick(settings, "generate", oneCall) ?? undefined
			const identity = { settings, oneCall }
			const cache = cacheKey(walk, identity, turns, request.reviewNotes)
			const directory = path.join(await ensureTaskDirectoryExists(request.taskId), "walkthrough-cache")
			const cacheFile = path.join(directory, `${cache}.json`)
			if (!request.regenerate) {
				try {
					const cached = JSON.parse(await readFile(cacheFile, "utf8")) as ChangeWalkthrough
					if (
						cached.version === 1 &&
						cached.fingerprint === walk.fingerprint &&
						Array.isArray(cached.chapters) &&
						Array.isArray(cached.support)
					) {
						const result = { ...cached, generationPick: cached.generationPick ?? generationPick, cacheHit: true }
						await deleteLocalWalkthrough(walk)
						this.documents.set(this.key(request), result)
						return this.withAsks(request, result)
					}
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error
				}
			}
			const previous = this.documents.get(this.key(request))
			const result = {
				...(await generate(walk, turns, handler, request.regenerate ? previous : undefined, request.reviewNotes)),
				generationPick,
				cacheHit: false,
			}
			const latest = await this.current(request)
			if (latest.walk.fingerprint !== walk.fingerprint)
				throw new Error("Changes moved while generating. Refresh and Generate again.")
			await mkdir(directory, { recursive: true })
			await writeFile(cacheFile, JSON.stringify(result), "utf8")
			// A new layout replaces the one Cline updated in place.
			await deleteLocalWalkthrough(walk)
			this.documents.set(this.key(request), result)
			return this.withAsks(request, result)
		} finally {
			this.generating = false
		}
	}

	private async askFile(request: WalkthroughRequest, fingerprint: string) {
		return path.join(
			await ensureTaskDirectoryExists(request.taskId),
			`walkthrough-asks-${hash([request.scope, request.authoredId, fingerprint])}.json`,
		)
	}

	private async readAsks(request: WalkthroughRequest, fingerprint: string): Promise<WalkthroughAskThread[]> {
		try {
			const saved = JSON.parse(await readFile(await this.askFile(request, fingerprint), "utf8"))
			if (!Array.isArray(saved)) throw new Error("Saved walkthrough answers could not be read.")
			return saved
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
			throw error
		}
	}

	private async askConfig(request: WalkthroughRequest, walk: ChangeWalkthrough): Promise<WalkthroughAskConfig> {
		const settings = this.controller.stateManager.getGlobalStateKey("modelSettings")
		const context = settings?.roles.walkthroughAsk?.context ?? "thread"
		if (!settings || !useModelSettings(this.controller.stateManager))
			return {
				pick: null,
				context,
				label: "No Ask model",
				unavailable: "Ask needs model setup. Open Settings > Models to finish it.",
			}
		const pick = walkthroughAskPick(
			settings.roles,
			walk.generationPick,
			await this.controller.getWalkthroughAskModel(request.taskId),
		)
		try {
			const resolved = resolveEffectiveConfiguredPick(this.controller.stateManager, settings, pick)
			const level = resolved.values.levels.find((level) => level.id === pick!.levelId)!
			return { pick, context, label: `${resolved.model.name || resolved.model.upstreamId} · ${level.label}` }
		} catch (error) {
			return { pick, context, label: "Ask model unavailable", unavailable: (error as Error).message }
		}
	}

	private async withAsks(request: WalkthroughRequest, walk: ChangeWalkthrough): Promise<ChangeWalkthrough> {
		return {
			...walk,
			askConfig: await this.askConfig(request, walk),
			askThreads: await this.readAsks(request, walk.fingerprint),
			roundup: await this.readRoundup(request),
		}
	}

	async ask(request: WalkthroughAskRequest): Promise<WalkthroughAskThread> {
		this.validate(request)
		if (this.asking) throw new Error("Another walkthrough question is being answered. Wait for it, then ask again.")
		const question = typeof request.question === "string" ? request.question.trim() : ""
		if (request.quote !== undefined && typeof request.quote !== "string")
			throw new Error("Select text in the walkthrough before asking.")
		if (!question || question.length > 8000) throw new Error("Enter a question of up to 8,000 characters.")
		this.asking = true
		try {
			const { walk } = await this.reviewed(request)
			const saved = await this.readAsks(request, walk.fingerprint)
			const previous = request.askId ? saved.find((item) => item.id === request.askId) : undefined
			if (request.askId && !previous) throw new Error("This answer is no longer available. Select the lines and ask again.")
			const hunk = walk.hunks.find((hunk) => hunk.id === (previous?.hunkId ?? request.hunkId))
			if (!hunk) throw new Error("These lines are no longer in the walkthrough. Refresh and select them again.")
			const selection = askSelection(
				hunk,
				previous ? { ...request, line: previous.line, endLine: previous.endLine } : request,
			)
			const reviewNote = previous ? previous.reviewNote : askReviewNote(walk, hunk.id, request.reviewNoteId, selection)
			const config = await this.askConfig(request, walk)
			if (config.unavailable || !config.pick)
				throw new Error(config.unavailable ?? "Choose an Ask model in Settings > Models.")
			const handler = await backgroundHandler(this.controller.stateManager, "generate", config.pick)
			if (!handler) throw new Error("Choose an Ask model in Settings > Models.")
			const context = await this.controller.getWalkthroughAskContext(request.taskId)
			const answer = await answerWalkthrough(
				handler,
				buildAskMessages(context.messages, config.context, selection.text, question, previous, reviewNote),
				config.context === "selection" ? undefined : context.prefix,
			)
			const result: WalkthroughAskThread = {
				id: previous?.id ?? randomUUID(),
				hunkId: hunk.id,
				line: selection.start,
				endLine: selection.end,
				quote: previous?.quote ?? request.quote?.slice(0, 2000),
				...(reviewNote ? { reviewNote } : {}),
				turns: [...(previous?.turns ?? []), { question, answer, pick: config.pick, context: config.context }],
			}
			const file = await this.askFile(request, walk.fingerprint)
			const temporary = `${file}.${randomUUID()}.tmp`
			await writeFile(temporary, JSON.stringify([...saved.filter((item) => item.id !== result.id), result]), "utf8")
			await rename(temporary, file)
			return result
		} finally {
			this.asking = false
		}
	}

	private async reviewed(request: WalkthroughRequest): Promise<{ walk: ChangeWalkthrough; changes: ContentChange[] }> {
		if (request.scope === "authored") {
			const walk = await this.get(request)
			if (request.fingerprint !== walk.fingerprint) throw new Error("Changes moved. Refresh the walkthrough first.")
			this.checkRevision(request, walk)
			return { walk, changes: [] }
		}
		const current = await this.current(request)
		const walk = this.documents.get(this.key(request))
		if (!walk || request.fingerprint !== walk.fingerprint || current.walk.fingerprint !== walk.fingerprint)
			throw new Error("Changes moved. Refresh the walkthrough first.")
		this.checkRevision(request, walk)
		return { walk, changes: current.changes }
	}

	/** Notes name stops of the revision on screen; a newer one on the host must be loaded first. */
	private checkRevision(request: WalkthroughRequest, walk: ChangeWalkthrough) {
		if (request.revision !== undefined && request.revision !== (walk.revision?.number ?? 0))
			throw new Error("Cline updated this walkthrough. Refresh it first.")
	}

	async openDiff(request: WalkthroughRequest): Promise<void> {
		if (request.scope === "authored") throw new Error("Authored walkthroughs have no local diff to open")
		const { walk, changes } = await this.reviewed(request)
		const change = this.findChange(request, walk, changes)
		await HostProvider.diff.openMultiFileDiff({
			title: change.path,
			diffs: [{ filePath: change.filePath, leftContent: change.before, rightContent: change.after }],
		})
	}

	private findChange(request: WalkthroughRequest, walk: ChangeWalkthrough, changes: ContentChange[]): ContentChange {
		const fileId = request.hunkId ? walk.hunks.find((h) => h.id === request.hunkId)?.fileId : request.fileId
		const change = changes.find((c) => hash([c.filePath, c.turnId]).slice(0, 24) === fileId)
		if (!change) throw new Error("Unknown walkthrough file")
		return change
	}

	async revert(request: WalkthroughRequest): Promise<ChangeWalkthrough> {
		if (request.scope === "authored") throw new Error("Authored walkthroughs cannot revert local files")
		if (request.confirmed !== true) throw new Error("Confirm this revert inline first")
		const { walk, changes } = await this.reviewed(request)
		const input = await this.controller.getWalkthroughCollectionInput(request.taskId, request.scope)
		await revertChange(this.findChange(request, walk, changes), walk, request.hunkId, await gitRoots(input.roots))
		this.documents.delete(this.key(request))
		return this.get(request)
	}

	async sendNotes(request: WalkthroughRequest): Promise<void> {
		const { walk } = await this.reviewed(request)
		const message = formatNotes(walk, {
			stopNotes: request.stopNotes ?? {},
			lineNotes: Array.isArray(request.lineNotes) ? request.lineNotes : [],
			overallNote: request.overallNote,
			reviewResponses: request.reviewResponses,
		})
		this.validate(request)
		await this.controller.task!.handleWebviewAskResponse("messageResponse", message, [], [])
	}

	/** Update from chat: save this layout so Cline can revise it, then ask the thread to do it. */
	async requestUpdate(request: WalkthroughRequest): Promise<void> {
		const { walk } = await this.reviewed(request)
		if (walk.scope !== "authored") await saveLocalWalkthrough(walk)
		const asks = await this.readAsks(request, walk.fingerprint)
		const message = updateRequestMessage(
			walk,
			asks,
			typeof request.instruction === "string" ? request.instruction.slice(0, 8000) : undefined,
		)
		this.validate(request)
		await this.controller.task!.handleWebviewAskResponse("messageResponse", message, [], [])
	}

	private async roundupFile(request: WalkthroughRequest) {
		return path.join(
			await ensureTaskDirectoryExists(request.taskId),
			`walkthrough-roundup-${hash([request.scope, request.authoredId ?? ""]).slice(0, 32)}.json`,
		)
	}

	private async readRoundup(request: WalkthroughRequest): Promise<WalkthroughRoundup | undefined> {
		try {
			const saved = JSON.parse(await readFile(await this.roundupFile(request), "utf8")) as WalkthroughRoundup
			return saved && Array.isArray(saved.comments) ? saved : undefined
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined
			throw error
		}
	}

	private async writeRoundup(request: WalkthroughRequest, roundup: WalkthroughRoundup) {
		const file = await this.roundupFile(request)
		const temporary = `${file}.${randomUUID()}.tmp`
		await writeFile(temporary, JSON.stringify(roundup), "utf8")
		await rename(temporary, file)
	}

	/** Round up comments: one model call that turns notes, Ask why answers and the chat into PR comments. */
	async roundUp(request: WalkthroughRequest): Promise<WalkthroughRoundup> {
		if (this.roundingUp) throw new Error("A round-up is already running. Wait for it to finish.")
		this.roundingUp = true
		try {
			const { walk } = await this.reviewed(request)
			const sources = roundupSources(
				walk,
				{
					stopNotes: request.stopNotes ?? {},
					lineNotes: Array.isArray(request.lineNotes) ? request.lineNotes : [],
					overallNote: request.overallNote,
					reviewResponses: request.reviewResponses,
				},
				await this.readAsks(request, walk.fingerprint),
			)
			const context = await this.controller.getWalkthroughAskContext(request.taskId)
			const chat = chatText(context.messages)
			if (!sources.length && !chat.trim()) throw new Error("Nothing to round up yet. Add notes or ask why on lines first.")
			if (!useModelSettings(this.controller.stateManager))
				throw new Error("Round up needs your setup moved to the new Settings. Open Settings to see why it hasn't.")
			const handler = await backgroundHandler(this.controller.stateManager, "generate", request.pick)
			if (!handler) throw new Error("Choose a Background text model in Settings > Models")
			const comments = await buildRoundup(handler, walk, sources, chat)
			const roundup: WalkthroughRoundup = { comments, builtAt: Date.now(), fingerprint: walk.fingerprint }
			this.validate(request)
			await this.writeRoundup(request, roundup)
			return roundup
		} finally {
			this.roundingUp = false
		}
	}

	/** Keeps the user's edits to the round-up (no model call). */
	async saveRoundup(request: WalkthroughRequest): Promise<WalkthroughRoundup> {
		this.validate(request)
		const walk = await this.storedOrCurrent(request)
		const previous = await this.readRoundup(request)
		const roundup: WalkthroughRoundup = {
			comments: sanitizeComments(request.comments, walk),
			builtAt: previous?.builtAt ?? Date.now(),
			fingerprint: previous?.fingerprint ?? walk.fingerprint,
			...(previous?.postedAt ? { postedAt: previous.postedAt } : {}),
		}
		await this.writeRoundup(request, roundup)
		return roundup
	}

	/** Post: sends the main thread the exact comments to post. The user's click is the approval. */
	async postRoundup(request: WalkthroughRequest): Promise<WalkthroughRoundup> {
		this.validate(request)
		const walk = await this.storedOrCurrent(request)
		const previous = await this.readRoundup(request)
		const roundup: WalkthroughRoundup = {
			comments: sanitizeComments(request.comments, walk),
			builtAt: previous?.builtAt ?? Date.now(),
			fingerprint: previous?.fingerprint ?? walk.fingerprint,
			postedAt: Date.now(),
		}
		const message = postMessage(walk, roundup)
		await this.controller.task!.handleWebviewAskResponse("messageResponse", message, [], [])
		await this.writeRoundup(request, roundup)
		return roundup
	}

	/** The document on screen without the fingerprint check (a round-up outlives diff moves). */
	private async storedOrCurrent(request: WalkthroughRequest): Promise<ChangeWalkthrough> {
		if (request.scope === "authored") return readAuthoredWalkthrough(request.taskId, request.authoredId)
		return this.documents.get(this.key(request)) ?? (await this.current(request)).walk
	}
}
