import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import {
	type ChangeWalkthrough,
	hunkLineNumbers,
	localWalkthroughId,
	parseLocalWalkthroughId,
	type WalkthroughAskThread,
	type WalkthroughChapter,
	type WalkthroughHunk,
	type WalkthroughReadyMessage,
	type WalkthroughReview,
	type WalkthroughScope,
	type WalkthroughStop,
} from "@shared/Walkthrough"
import { ensureTaskDirectoryExists } from "@/core/storage/disk"
import { AUTHORED_LIMITS, parseAuthoredPatch, readAuthoredWalkthrough, walkthroughReady } from "./authored"
import { excerpt, hash } from "./engine"
import { parseReview } from "./review"

type LocalScope = Exclude<WalkthroughScope, "authored">

function object(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`)
	return value as Record<string, unknown>
}
function text(value: unknown, label: string, max: number, allowEmpty = false): string {
	if (typeof value !== "string" || (!allowEmpty && !value.trim()) || value.length > max)
		throw new Error(`${label} must be ${allowEmpty ? "a" : "a nonempty"} string of at most ${max} characters`)
	return value
}
function array(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
	return value
}

const chapterStops = (walk: Pick<ChangeWalkthrough, "chapters">) => walk.chapters.flatMap((chapter) => chapter.stops)
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index])

/** Fields that belong to one page load, not to the stored document. */
function storable(walk: ChangeWalkthrough): ChangeWalkthrough {
	const { askConfig: _config, askThreads: _threads, roundup: _roundup, cacheHit: _cache, ...rest } = walk
	return rest
}

async function walkthroughsDirectory(taskId: string) {
	return path.join(await ensureTaskDirectoryExists(taskId), "walkthroughs")
}

const localFile = (directory: string, scope: LocalScope) => path.join(directory, `local-${scope}.json`)

async function writeAtomic(file: string, walk: ChangeWalkthrough) {
	await mkdir(path.dirname(file), { recursive: true })
	const temporary = `${file}.${randomUUID()}.tmp`
	await writeFile(temporary, JSON.stringify(storable(walk)), "utf8")
	await rename(temporary, file)
}

/** The saved layout of a thread's own changes (one per scope), once the user asked for an update. */
export async function readLocalWalkthrough(taskId: string, scope: LocalScope): Promise<ChangeWalkthrough | undefined> {
	try {
		const walk = JSON.parse(
			await readFile(localFile(await walkthroughsDirectory(taskId), scope), "utf8"),
		) as ChangeWalkthrough
		if (walk.version !== 1 || walk.taskId !== taskId || walk.scope !== scope || !Array.isArray(walk.chapters))
			throw new Error("Invalid stored walkthrough")
		return walk
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
}

export async function saveLocalWalkthrough(walk: ChangeWalkthrough): Promise<void> {
	if (walk.scope === "authored") throw new Error("Authored walkthroughs are already stored")
	await writeAtomic(localFile(await walkthroughsDirectory(walk.taskId), walk.scope), walk)
}

/** Forgets Cline's updates to a local walkthrough (Generate, or "Back to the original layout"). */
export async function deleteLocalWalkthrough(walk: Pick<ChangeWalkthrough, "taskId" | "scope">): Promise<void> {
	if (walk.scope === "authored") return
	await rm(localFile(await walkthroughsDirectory(walk.taskId), walk.scope), { force: true })
}

/** A walkthrough update_walkthrough can revise: an authored one by id, or a saved local layout. */
export async function readStoredWalkthrough(taskId: string, walkthroughId: string): Promise<ChangeWalkthrough> {
	const scope = parseLocalWalkthroughId(walkthroughId)
	if (!scope) return readAuthoredWalkthrough(taskId, walkthroughId)
	const walk = await readLocalWalkthrough(taskId, scope)
	if (!walk)
		throw new Error(
			`No saved walkthrough "${walkthroughId}" in this thread. Ask the user to click "Update from chat" on the walkthrough first.`,
		)
	return walk
}

export async function writeStoredWalkthrough(walk: ChangeWalkthrough): Promise<void> {
	if (walk.scope !== "authored") return saveLocalWalkthrough(walk)
	if (!walk.authoredId) throw new Error("An authored walkthrough needs its id")
	await writeAtomic(path.join(await walkthroughsDirectory(walk.taskId), `${walk.authoredId}.json`), walk)
}

export const walkthroughIdOf = (walk: ChangeWalkthrough): string =>
	walk.scope === "authored" ? walk.authoredId! : localWalkthroughId(walk.scope)

/** The chat card for a walkthrough, with what the latest update changed. */
export function updatedReady(walk: ChangeWalkthrough): WalkthroughReadyMessage {
	const ready =
		walk.scope === "authored"
			? walkthroughReady(walk)
			: walkthroughReady({ ...walk, authoredId: walkthroughIdOf(walk) } as ChangeWalkthrough)
	const revision = walk.revision
	return revision
		? {
				...ready,
				updated: {
					revision: revision.number,
					summary: revision.summary,
					changed: revision.changedStopIds.length,
					added: revision.addedStopIds.length,
					removed: revision.removedStopTitles.length,
				},
			}
		: ready
}

/** Review notes after the stops moved: line notes follow their hunk's new stop; notes on a removed stop cover the whole change. */
function carryReview(review: WalkthroughReview | undefined, walk: ChangeWalkthrough): WalkthroughReview | undefined {
	if (!review) return undefined
	const stops = [...chapterStops(walk), ...walk.support]
	const hunks = new Set(walk.hunks.map((hunk) => hunk.id))
	const notes = review.notes.map((note) => {
		const { hunkId, line, endLine, stopId, ...rest } = note
		const keepLines = hunkId !== undefined && hunks.has(hunkId)
		const stop = keepLines
			? stops.find((candidate) => candidate.hunkIds.includes(hunkId))
			: stops.find((candidate) => candidate.id === stopId)
		return {
			...rest,
			...(stop ? { stopId: stop.id } : {}),
			...(keepLines
				? { hunkId, ...(line !== undefined ? { line } : {}), ...(endLine !== undefined ? { endLine } : {}) }
				: {}),
		}
	})
	return { ...review, notes }
}

const MAX_RETIRED = 200

/**
 * Revise a stored walkthrough from update_walkthrough's input. Stops named by id keep their id, so
 * the user's notes and marks stay on them; hunks keep their aliases, so line notes and Ask why
 * answers stay too. The document fingerprint is kept (it names the diff, or the authored change);
 * `revision` counts the updates and says what changed.
 */
export function applyWalkthroughUpdate(walk: ChangeWalkthrough, value: unknown, now = Date.now()): ChangeWalkthrough {
	const input = object(value, "update")
	const summary = text(input.summary, "summary", 500).trim()
	const title = input.title === undefined ? walk.title : text(input.title, "title", 200)
	const focus = input.focus === undefined ? walk.focus : text(input.focus, "focus", 4000, true)
	const authored = walk.scope === "authored"
	const number = (walk.revision?.number ?? 0) + 1
	const oldStops = new Map(chapterStops(walk).map((stop) => [stop.id, stop]))
	let hunks: WalkthroughHunk[] = [...walk.hunks]
	const known = new Set(hunks.map((hunk) => hunk.id))
	const warnings = [...walk.warnings]
	let chapters: WalkthroughChapter[] = walk.chapters
	const changedStopIds: string[] = []
	const addedStopIds: string[] = []
	if (input.chapters !== undefined) {
		const list = array(input.chapters, "chapters")
		if (!list.length || list.length > AUTHORED_LIMITS.chapters) throw new Error("Use 1–8 chapters")
		const used = new Set<string>()
		let stopCount = 0
		let added = 0
		let patchChars = 0
		chapters = list.map((entry, chapterIndex) => {
			const chapter = object(entry, "chapter")
			return {
				id: `c${chapterIndex + 1}`,
				title: text(chapter.title, "chapter.title", 200),
				stops: array(chapter.stops, "chapter.stops").map((entry): WalkthroughStop => {
					if (++stopCount > AUTHORED_LIMITS.stops) throw new Error("Use at most 60 stops")
					const stop = object(entry, "stop")
					const id = stop.id === undefined ? undefined : text(stop.id, "stop.id", 100)
					const old = id === undefined ? undefined : oldStops.get(id)
					if (id !== undefined && !old)
						throw new Error(
							`Unknown stop id "${id}". Use an id this walkthrough lists, or leave id out for a new stop.`,
						)
					if (id !== undefined && used.has(id)) throw new Error(`Stop "${id}" appears twice`)
					if (!old && (stop.title === undefined || stop.prose === undefined))
						throw new Error("A new stop (no id) needs a title and prose")
					let hunkIds = old?.hunkIds ?? []
					if (stop.hunkIds !== undefined)
						hunkIds = array(stop.hunkIds, "stop.hunkIds").map((alias) => {
							if (typeof alias !== "string" || !known.has(alias))
								throw new Error(`Unknown hunk alias "${String(alias)}". Use the aliases this walkthrough lists.`)
							return alias
						})
					if (stop.hunks !== undefined) {
						if (!authored)
							throw new Error(
								"This walkthrough shows local changes: move hunks with hunkIds; new patches can't be added.",
							)
						for (const entry of array(stop.hunks, "stop.hunks")) {
							const hunk = object(entry, "hunk")
							const filePath = text(hunk.path, "hunk.path", 2000)
							const patch = text(hunk.patch, "hunk.patch", AUTHORED_LIMITS.patchChars)
							patchChars += patch.length
							if (patchChars > AUTHORED_LIMITS.patchChars)
								throw new Error("Use at most 300000 new patch characters")
							for (const { warning, ...part } of parseAuthoredPatch(patch)) {
								if (hunks.length >= AUTHORED_LIMITS.hunks) throw new Error("Use at most 400 hunks")
								let n = hunks.length + 1
								while (known.has(`h${n}`)) n++
								const alias = `h${n}`
								if (warning)
									warnings.push(`Fixed the line counts in a hunk header in \`${filePath}\`: ${warning}`)
								hunks.push({
									...part,
									id: alias,
									path: filePath,
									fileId: hash([filePath]).slice(0, 24),
									fingerprint: hash([filePath, part.patch]),
									external: true,
								})
								known.add(alias)
								hunkIds = [...hunkIds, alias]
							}
						}
					}
					hunkIds = [...new Set(hunkIds)]
					const next: WalkthroughStop = {
						id: id ?? `u${number}-${++added}`,
						title: stop.title === undefined ? old!.title : text(stop.title, "stop.title", 200),
						prose: stop.prose === undefined ? old!.prose : text(stop.prose, "stop.prose", 8000, true),
						hunkIds,
					}
					if (old?.turnId) next.turnId = old.turnId
					if (old?.detail && next.prose === old.prose) next.detail = old.detail
					if (!old) addedStopIds.push(next.id)
					else {
						used.add(old.id)
						if (old.title !== next.title || old.prose !== next.prose || !sameList(old.hunkIds, next.hunkIds))
							changedStopIds.push(next.id)
					}
					return next
				}),
			}
		})
		if (!stopCount) throw new Error("Include at least one stop")
	}
	const kept = new Set(chapterStops({ chapters }).map((stop) => stop.id))
	const removed = chapterStops(walk).filter((stop) => !kept.has(stop.id))
	const placed = new Set(chapterStops({ chapters }).flatMap((stop) => stop.hunkIds))
	let support = walk.support
	if (authored) {
		// The agent's own hunks: one no stop shows any more was taken out on purpose.
		hunks = hunks.filter((hunk) => placed.has(hunk.id))
		support = []
	} else {
		// The diff is the truth: every changed hunk stays on the page.
		const rest = hunks.filter((hunk) => !placed.has(hunk.id)).map((hunk) => hunk.id)
		support = rest.length ? [{ id: "support", title: "Supporting changes", prose: "", hunkIds: rest }] : []
	}
	const live = new Set(hunks.map((hunk) => hunk.id))
	const headerChanged = title !== walk.title || focus !== walk.focus
	const outline = (list: WalkthroughChapter[]) =>
		list.map((chapter) => `${chapter.title}\n${chapter.stops.map((stop) => stop.id).join(",")}`)
	const reordered = !sameList(outline(walk.chapters), outline(chapters))
	const next: ChangeWalkthrough = {
		...storable(walk),
		title,
		focus,
		chapters,
		support,
		hunks,
		warnings,
		annotations: walk.annotations?.filter((annotation) => live.has(annotation.hunkId)),
		retiredStops: [
			...(walk.retiredStops ?? []).filter((stop) => !kept.has(stop.id)),
			...removed.map((stop) => ({ id: stop.id, title: stop.title })),
		].slice(-MAX_RETIRED),
	}
	next.review =
		input.review !== undefined ? parseReview(input.review, next) : carryReview(walk.review, next as ChangeWalkthrough)
	if (!next.review) delete next.review
	if (
		!changedStopIds.length &&
		!addedStopIds.length &&
		!removed.length &&
		!headerChanged &&
		!reordered &&
		input.review === undefined
	)
		throw new Error("This update changes nothing. Pass the stops whose title, prose or hunks change.")
	next.revision = {
		number,
		summary: excerpt(summary.replace(/\s+/g, " "), 300),
		changedStopIds,
		addedStopIds,
		removedStopTitles: removed.map((stop) => stop.title),
		headerChanged,
		...(reordered && !addedStopIds.length && !removed.length ? { reordered: true } : {}),
		at: now,
	}
	return next
}

/**
 * A saved local layout over the live diff. Hunks match by content; a hunk that changed follows the
 * stop that showed the same file. New hunks go to Support. A stop whose hunks are all gone is retired.
 */
export function applyLocalLayout(stored: ChangeWalkthrough, live: ChangeWalkthrough): ChangeWalkthrough {
	const liveByFingerprint = new Map(live.hunks.map((hunk) => [hunk.fingerprint, hunk]))
	const used = new Set<string>()
	const exact = new Map<string, string>()
	for (const hunk of stored.hunks) {
		const match = liveByFingerprint.get(hunk.fingerprint)
		if (match && !used.has(match.id)) {
			exact.set(hunk.id, match.id)
			used.add(match.id)
		}
	}
	const storedById = new Map(stored.hunks.map((hunk) => [hunk.id, hunk]))
	const retired: Array<{ id: string; title: string }> = []
	const chapters = stored.chapters
		.map((chapter) => ({
			...chapter,
			stops: chapter.stops.flatMap((stop) => {
				const hunkIds: string[] = []
				for (const id of stop.hunkIds) {
					const mapped = exact.get(id)
					if (mapped) {
						hunkIds.push(mapped)
						continue
					}
					const file = storedById.get(id)?.path
					for (const candidate of live.hunks)
						if (candidate.path === file && !used.has(candidate.id)) {
							used.add(candidate.id)
							hunkIds.push(candidate.id)
						}
				}
				if (stop.hunkIds.length && !hunkIds.length) {
					retired.push({ id: stop.id, title: stop.title })
					return []
				}
				return [{ ...stop, hunkIds }]
			}),
		}))
		.filter((chapter) => chapter.stops.length)
	const rest = live.hunks.filter((hunk) => !used.has(hunk.id)).map((hunk) => hunk.id)
	const support = rest.length ? [{ id: "support", title: "Supporting changes", prose: "", hunkIds: rest }] : []
	const placed: ChangeWalkthrough = {
		...storable(stored),
		taskId: live.taskId,
		scope: live.scope,
		fingerprint: live.fingerprint,
		hunks: live.hunks,
		warnings: live.warnings,
		chapters,
		support,
		annotations: (stored.annotations ?? []).flatMap((annotation) => {
			const hunkId = exact.get(annotation.hunkId)
			return hunkId ? [{ ...annotation, hunkId }] : []
		}),
		retiredStops: [...(stored.retiredStops ?? []), ...retired].slice(-MAX_RETIRED),
	}
	if (stored.review) {
		const notes = stored.review.notes.map((note) => {
			const hunkId = note.hunkId === undefined ? undefined : exact.get(note.hunkId)
			const { hunkId: _h, line, endLine, ...rest } = note
			return hunkId
				? { ...rest, hunkId, ...(line !== undefined ? { line } : {}), ...(endLine !== undefined ? { endLine } : {}) }
				: rest
		})
		placed.review = carryReview({ ...stored.review, notes }, placed)
	}
	return placed
}

const ASK_BUDGET = 8000
const OUTLINE_BUDGET = 12000

function anchorOf(walk: ChangeWalkthrough, hunkId: string, start: number, end: number): string {
	const hunk = walk.hunks.find((candidate) => candidate.id === hunkId)
	if (!hunk) return "lines no longer shown"
	const numbers = hunkLineNumbers(hunk)
	return `${hunk.path}:${numbers[start] ?? "?"}${end > start ? `-${numbers[end] ?? "?"}` : ""}`
}

/** The walkthrough as the agent needs it to revise: ids, titles, hunk aliases and the start of each prose. */
export function walkthroughOutline(walk: ChangeWalkthrough): string {
	const hunkLabel = (id: string) => `${id} ${walk.hunks.find((hunk) => hunk.id === id)?.path ?? "?"}`
	const lines = [`Title: ${walk.title}`, ...(walk.focus ? [`Focus: ${excerpt(walk.focus, 600)}`] : [])]
	for (const chapter of walk.chapters) {
		lines.push(`Chapter "${chapter.title}"`)
		for (const stop of chapter.stops)
			lines.push(
				`- ${stop.id} "${stop.title}" [${stop.hunkIds.map(hunkLabel).join(", ")}]: ${excerpt(stop.prose.replace(/\s+/g, " "), 400)}`,
			)
	}
	if (walk.support.length)
		lines.push(
			`Support: ${walk.support
				.flatMap((stop) => stop.hunkIds)
				.map(hunkLabel)
				.join(", ")}`,
		)
	return excerpt(lines.join("\n"), OUTLINE_BUDGET)
}

/** What "Update from chat" sends to the thread: the request, the Ask why answers and the outline. */
export function updateRequestMessage(walk: ChangeWalkthrough, asks: WalkthroughAskThread[], instruction?: string): string {
	const id = walkthroughIdOf(walk)
	const sections = [
		`Update the walkthrough "${walk.title}" in place with update_walkthrough (walkthroughId: "${id}"). Apply what we discussed about it in this thread and in the Ask why answers below. Pass the unchanged stops by id only, so my notes stay on them. Don't present a new walkthrough or change any files.`,
	]
	if (walk.origin) sections.push(`Origin: ${walk.origin.label}${walk.origin.url ? ` (${walk.origin.url})` : ""}`)
	const asked = instruction?.trim()
	if (asked) sections.push(`What to change:\n${excerpt(asked, 4000)}`)
	let budget = ASK_BUDGET
	const answers: string[] = []
	for (const thread of asks) {
		if (budget <= 0) break
		const turns = thread.turns.map((turn) => `Q: ${turn.question}\nA: ${turn.answer}`).join("\n")
		const entry = excerpt(`> ${anchorOf(walk, thread.hunkId, thread.line, thread.endLine)}\n${turns}`, budget)
		budget -= entry.length
		answers.push(entry)
	}
	if (answers.length) sections.push(`Ask why answers on this walkthrough:\n\n${answers.join("\n\n")}`)
	sections.push(`The walkthrough now:\n${walkthroughOutline(walk)}`)
	return sections.join("\n\n")
}
