import { execFile as execFileCallback } from "node:child_process"
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import type { Message, MessageWithMetadata } from "@cline/shared"
import type { ChangeWalkthrough, WalkthroughScope } from "@shared/Walkthrough"
import { applyPatch, reversePatch, structuredPatch } from "diff"
import { assertRepository, exists, submoduleLinks, submodulePath } from "@/sdk/worktrees/repositories"
import { Logger } from "@/shared/services/Logger"
import { type ContentChange, type EditTurn, fallback, hash } from "./engine"

const execFile = promisify(execFileCallback)
const MAX_FILE = 2 * 1024 * 1024
const MAX_WARNING = 200

/**
 * An error whose message is safe to show in the webview: short, and free of
 * absolute host paths. Any other error is logged host-side and replaced by a
 * generic message when it would reach the webview.
 */
export class ReviewError extends Error {}

/** Logs the raw error host-side and returns a bounded warning for the webview. */
export function warningFor(label: string, error: unknown): string {
	Logger.warn(`[walkthrough] ${label}`, error)
	const detail = error instanceof ReviewError ? error.message : "could not be read (details are in the extension log)"
	return `${label}: ${detail}`.slice(0, MAX_WARNING)
}
export async function git(cwd: string, args: string[]): Promise<string> {
	return (await execFile("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024, timeout: 30000 })).stdout
}

export async function readDisk(filePath: string): Promise<{ text: string; exists: boolean }> {
	try {
		const stat = await lstat(filePath)
		if (!stat.isFile() || stat.size > MAX_FILE) throw new ReviewError("Cannot review a non-file or a file over 2 MiB")
		return { text: await readFile(filePath, "utf8"), exists: true }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: "", exists: false }
		throw error
	}
}

export interface JournalEdit {
	toolCallId: string
	runId: string
	filePath: string
	before: string
	after: string
	beforeExists: boolean
	afterExists: boolean
}

export async function recordEdits(directory: string, edits: JournalEdit[]): Promise<void> {
	if (edits.length)
		await appendFile(
			path.join(directory, "walkthrough-edits.jsonl"),
			edits.map((e) => JSON.stringify(e)).join("\n") + "\n",
			"utf8",
		)
}

export async function readEdits(directory: string): Promise<JournalEdit[]> {
	try {
		const text = await readFile(path.join(directory, "walkthrough-edits.jsonl"), "utf8")
		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as JournalEdit)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
}

const COMPLETION_TOOLS = new Set(["submit_and_exit", "attempt_completion"])
const PROSE_LINES = 3
const PROSE_CHARS = 320
const DETAIL_CHARS = 8000

/** The completion tool carries its summary in `summary` (submit_and_exit) or `result` (attempt_completion). */
function completionText(block: { name?: string; input?: unknown }): string {
	if (!block.name || !COMPLETION_TOOLS.has(block.name)) return ""
	let input = block.input
	if (typeof input === "string") {
		try {
			input = JSON.parse(input)
		} catch {
			return ""
		}
	}
	if (!input || typeof input !== "object") return ""
	const fields = input as Record<string, unknown>
	const text = fields.summary ?? fields.result
	return typeof text === "string" ? text.trim() : ""
}

/** A few lines of the text, ending in an ellipsis when something was cut. */
function shorten(text: string): string {
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
	let short = lines.slice(0, PROSE_LINES).join("\n")
	if (short.length > PROSE_CHARS) short = `${short.slice(0, PROSE_CHARS - 1).trimEnd()}…`
	else if (lines.length > PROSE_LINES) short = `${short}…`
	return short
}

/**
 * A turn's prose is its final message: the completion summary, else the last
 * assistant text. The whole narration (plan, retries, summary) stays available
 * as `detail` whenever the short prose leaves something out.
 */
function summarizeTurn(texts: string[], completion: string): Pick<EditTurn, "prose" | "detail"> {
	const final = completion || texts.at(-1) || ""
	const narration = [...texts, ...(completion && !texts.includes(completion) ? [completion] : [])].join("\n\n").trim()
	const prose = shorten(final)
	return { prose, ...(narration && narration !== prose ? { detail: narration.slice(0, DETAIL_CHARS) } : {}) }
}

export function transcriptTurns(
	messages: Message[],
	runSpans: number[],
	includeNarration = true,
): { turns: EditTurn[]; toolTurns: Map<string, string>; toolNarration: Map<string, string> } {
	const turns: EditTurn[] = []
	const texts = new Map<EditTurn, { texts: string[]; completion: string }>()
	const toolTurns = new Map<string, string>()
	// What the agent said right before each tool call (once: the next call without new words gets none).
	const toolNarration = new Map<string, string>()
	let pending = ""
	let runCount = 0
	for (const [index, message] of messages.entries()) {
		const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content
		const text = includeNarration
			? blocks
					.filter((b) => b.type === "text")
					.map((b) => b.text)
					.join("\n")
			: ""
		const span = runSpans[index] ?? 0
		runCount += span
		const metadata = (message as MessageWithMetadata).metadata
		if (
			span > 0 &&
			!["compaction", "compaction_summary"].includes(String(metadata?.kind)) &&
			!["system", "status", "error"].includes(String(metadata?.displayRole))
		) {
			const turn: EditTurn = { id: `turn${runCount}`, prose: "", context: text, changes: [], startIndex: index }
			turns.push(turn)
			if (includeNarration) texts.set(turn, { texts: [], completion: "" })
			pending = ""
		}
		const turn = turns.at(-1)
		if (!turn) continue
		if (message.role === "assistant") {
			const narration = texts.get(turn)
			if (narration && text.trim()) {
				narration.texts.push(text.trim())
				turn.context += `\nAssistant: ${text}`
			}
			for (const block of blocks) {
				if (narration && block.type === "text" && block.text.trim()) pending = block.text.trim()
				if (block.type === "tool_use") {
					toolTurns.set(block.id, turn.id)
					if (pending) toolNarration.set(block.id, pending)
					pending = ""
					if (narration) narration.completion = completionText(block) || narration.completion
				}
			}
		}
	}
	for (const [turn, narration] of texts) {
		Object.assign(turn, summarizeTurn(narration.texts, narration.completion))
	}
	return { turns, toolTurns, toolNarration }
}

/** Lines one edit added, trimmed; too-short lines (`}`, `return`) can't anchor a quote reliably. */
function editAddedLines(before: string, after: string): string[] {
	if (before.includes("\0") || after.includes("\0")) return []
	const lines = new Set<string>()
	for (const part of structuredPatch("a", "b", before, after, "", "", { context: 0 }).hunks)
		for (const line of part.lines)
			if (line.startsWith("+") && line.slice(1).trim().length >= 6) lines.add(line.slice(1).trim())
	return [...lines]
}

/** Workspace-relative (or module-prefixed) label for a warning; never an absolute path. */
function relativeLabel(filePath: string, roots: string[], fallbackLabel: string): string {
	try {
		return modulePath(filePath, roots)
	} catch {
		return fallbackLabel
	}
}

/** Root basenames are disambiguated deterministically when two modules have the same name. */
export function modulePath(filePath: string, roots: string[]): string {
	const root = [...roots].sort((a, b) => b.length - a.length).find((r) => filePath === r || filePath.startsWith(r + path.sep))
	if (!root) throw new ReviewError("File is outside the thread workspace")
	const relative = path.relative(root, filePath).split(path.sep).join("/")
	const name = path.basename(root)
	const duplicates = roots.filter((r) => path.basename(r) === name)
	const prefix = duplicates.length > 1 ? `${name}-${hash(root).slice(0, 6)}` : name
	return roots.length > 1 ? `${prefix}/${relative}` : relative
}

/**
 * Resolves symlinks (macOS /tmp is /private/tmp) so paths from different
 * sources compare equal. A file that no longer exists is judged by its nearest
 * existing ancestor, with the missing tail re-appended.
 */
export async function canonicalPath(filePath: string): Promise<string> {
	let ancestor = path.resolve(filePath)
	const tail: string[] = []
	for (;;) {
		try {
			return path.join(await realpath(ancestor), ...tail)
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error
			const parent = path.dirname(ancestor)
			if (parent === ancestor) return path.resolve(filePath)
			tail.unshift(path.basename(ancestor))
			ancestor = parent
		}
	}
}

/** Like canonicalPath, but an unreadable path falls back to its lexical form. */
async function safeCanonical(filePath: string): Promise<string> {
	return canonicalPath(filePath).catch(() => path.resolve(filePath))
}

export async function resolveRoots(paths: string[]) {
	const roots = new Set<string>()
	const repositories = new Set<string>()
	for (const cwd of new Set(paths)) {
		try {
			const root = await safeCanonical((await git(cwd, ["rev-parse", "--show-toplevel"])).trim())
			roots.add(root)
			repositories.add(root)
		} catch {
			roots.add(await safeCanonical(cwd))
		}
	}
	return { roots: [...roots].sort(), repositories }
}

export async function gitRoots(paths: string[]): Promise<string[]> {
	return (await resolveRoots(paths)).roots
}

async function snapshot(root: string, ref: string, file: string): Promise<{ text: string; exists: boolean }> {
	for (const tree of [ref, `${ref}^3`]) {
		try {
			// --filters gives the file as checked out (autocrlf, eol, .gitattributes), not the raw
			// blob: on Windows the blob has LF while the disk has CRLF, and every line would differ.
			const text = await git(root, ["cat-file", "--filters", `${tree}:${file}`])
			if (text.length > MAX_FILE) throw new ReviewError(`Checkpoint file exceeds 2 MiB: ${file}`)
			return { text, exists: true }
		} catch (error) {
			if (error instanceof ReviewError) throw error
		}
	}
	return { text: "", exists: false }
}

async function snapshotPaths(root: string, ref: string): Promise<string[]> {
	await git(root, ["cat-file", "-e", `${ref}^{tree}`])
	let untracked: string[] = []
	try {
		untracked = (await git(root, ["ls-tree", "-r", "-z", "--name-only", `${ref}^3`])).split("\0").filter(Boolean)
	} catch {
		/* Plain commits have no third parent. */
	}
	return untracked
}

/**
 * `before` in the line endings `after` uses, when the two use one style each and they differ.
 * A file whose only change is its line endings then shows no change, and a revert writes the
 * file back in the endings it has on disk.
 */
export function matchLineEndings(before: string, after: string): string {
	const crlf = (text: string) => text.includes("\r\n")
	const lfOnly = (text: string) => /(^|[^\r])\n/.test(text)
	if (crlf(after) && !lfOnly(after) && !crlf(before)) return before.replace(/\n/g, "\r\n")
	if (!crlf(after) && crlf(before) && !lfOnly(before)) return before.replace(/\r\n/g, "\n")
	return before
}

export async function changesBetween(
	root: string,
	roots: string[],
	beforeRef: string,
	afterRef?: string,
	warnings: string[] = [],
): Promise<ContentChange[]> {
	const comparison = beforeRef === "HEAD" ? "wholeGit" : "checkpoint"
	return (await repositoryChanges(root, roots, beforeRef, afterRef, warnings, comparison)).map(({ change }) => change)
}

async function repositoryChanges(
	root: string,
	roots: string[],
	beforeRef: string | undefined,
	// Undefined is the live checkout. Null means the submodule is absent in the later tree.
	afterRef: string | undefined | null,
	warnings: string[],
	comparison: "wholeGit" | "checkpoint" | "checkpointSubmodule",
	recordedPaths: string[] = [],
): Promise<{ change: ContentChange; repository: string }[]> {
	if (beforeRef && beforeRef === afterRef && !recordedPaths.length) return []
	// Commit trees cannot expose stash-only third parents.
	if (beforeRef === "HEAD") beforeRef = "HEAD^{tree}"
	if (afterRef === "HEAD") afterRef = "HEAD^{tree}"
	const sameTree = beforeRef !== undefined && beforeRef === afterRef
	const live = afterRef === undefined
	// Parent checkpoints record only the child's commit. Reading its dirty files here
	// would attribute pre-existing edits to the thread and offer to revert them.
	const workingFiles = live && comparison !== "checkpointSubmodule"
	const afterTree = live && !workingFiles ? "HEAD^{tree}" : afterRef
	const links = await submoduleLinks(root, beforeRef, live ? "HEAD" : (afterRef ?? undefined), workingFiles)
	const submodules = new Set(links.map((link) => link.relative))
	let changed: string[]
	if (sameTree) {
		changed = []
	} else if (beforeRef && (afterTree || workingFiles)) {
		changed = (
			await git(root, ["diff", "--no-renames", "--name-only", "-z", beforeRef, ...(afterTree ? [afterTree] : []), "--"])
		)
			.split("\0")
			.filter(Boolean)
	} else {
		// A submodule may exist in just one of the two trees (or only in the working copy).
		const ref = beforeRef ?? afterTree
		changed = (await git(root, ref ? ["ls-tree", "-r", "-z", "--name-only", ref] : ["ls-files", "--cached", "-z"]))
			.split("\0")
			.filter(Boolean)
	}
	const extras = sameTree
		? []
		: afterTree
			? await snapshotPaths(root, afterTree)
			: workingFiles
				? (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean)
				: []
	// Include checkpoint-untracked files, including ones subsequently deleted.
	const beforeUntracked = sameTree || !beforeRef ? [] : await snapshotPaths(root, beforeRef)
	const files = new Set([...changed, ...extras, ...beforeUntracked])
	const recorded = new Set(recordedPaths)
	for (const file of recorded) files.add(file)
	const changes: { change: ContentChange; repository: string }[] = []
	const missing = { text: "", exists: false }
	for (const file of [...files].sort()) {
		if (submodules.has(file) || (recorded.has(file) && links.some(({ relative }) => file.startsWith(relative + "/"))))
			continue
		try {
			const filePath = path.resolve(root, file)
			const displayPath = modulePath(filePath, roots)
			const after = afterTree ? await snapshot(root, afterTree, file) : workingFiles ? await readDisk(filePath) : missing
			const snapshotBefore = sameTree ? after : beforeRef ? await snapshot(root, beforeRef, file) : missing
			const before = sameTree ? after : { ...snapshotBefore, text: matchLineEndings(snapshotBefore.text, after.text) }
			// Ignored files can be recorded by the edit tool without appearing in either snapshot.
			if (recorded.has(file) && !before.exists && !after.exists && (await isIgnored(root, file))) continue
			if (recorded.has(file) || before.text !== after.text || before.exists !== after.exists)
				changes.push({
					repository: root,
					change: {
						filePath,
						path: displayPath,
						before: before.text,
						after: after.text,
						beforeExists: before.exists,
						afterExists: after.exists,
					},
				})
		} catch (error) {
			warnings.push(warningFor(relativeLabel(path.resolve(root, file), roots, file), error))
		}
	}
	for (const link of links) {
		if (!live && link.before === link.after) continue
		const child = path.resolve(root, link.relative)
		try {
			if (!(await exists(path.join(child, ".git")))) {
				if (link.before === (workingFiles ? link.index : link.after)) continue
				throw new ReviewError("Submodule is not checked out")
			}
			await assertRepository(await submodulePath(root, link.relative))
			const before = link.before ? `${link.before}^{tree}` : undefined
			const after = live ? undefined : link.after ? `${link.after}^{tree}` : null
			const childComparison = comparison === "wholeGit" ? comparison : "checkpointSubmodule"
			changes.push(...(await repositoryChanges(child, roots, before, after, warnings, childComparison)))
		} catch (error) {
			warnings.push(warningFor(relativeLabel(child, roots, link.relative), error))
		}
	}
	return changes
}

export interface CollectionInput {
	taskId: string
	scope: WalkthroughScope
	roots: string[]
	messages: Message[]
	runSpans: number[]
	edits: JournalEdit[]
	checkpoints: Checkpoint[]
	endCheckpoints?: Checkpoint[]
	checkpointRoot: string
}

type Checkpoint = { ref: string; runCount: number; kind?: "commit" | "stash" }

export function checkpointRef(checkpoint: Checkpoint): string {
	return checkpoint.kind === "commit" ? `${checkpoint.ref}^{tree}` : checkpoint.ref
}

async function isIgnored(root: string, file: string): Promise<boolean> {
	return git(root, ["check-ignore", "--no-index", "--", file]).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (Number(error.code) === 1) return false
			throw error
		},
	)
}

export interface ResponseBoundary {
	before?: string
	after?: string
	compareWithCurrent: boolean
}

/** The strip uses the boundaries of the visible response, including any hidden continuation runs. */
export async function collectResponseChanges(
	{ roots }: Awaited<ReturnType<typeof resolveRoots>>,
	checkpointRoot: string | undefined,
	edits: JournalEdit[],
	{ before, after, compareWithCurrent }: ResponseBoundary,
	warnings: string[],
): Promise<ContentChange[]> {
	const files = new Map<string, ContentChange>()
	for (const edit of edits) {
		try {
			const filePath = await safeCanonical(edit.filePath)
			const displayPath = modulePath(filePath, roots)
			const first = files.get(filePath)
			files.set(filePath, {
				filePath,
				path: displayPath,
				before: first?.before ?? edit.before,
				beforeExists: first?.beforeExists ?? edit.beforeExists,
				after: edit.after,
				afterExists: edit.afterExists,
			})
		} catch (error) {
			warnings.push(warningFor("Recorded edit", error))
		}
	}
	const belongsToCheckpoint = (file: string) =>
		checkpointRoot !== undefined &&
		file.startsWith(checkpointRoot + path.sep) &&
		!roots.some((root) => root.startsWith(checkpointRoot + path.sep) && file.startsWith(root + path.sep))
	if (checkpointRoot && before && after) {
		try {
			const recordedPaths = [...files.keys()]
				.filter(belongsToCheckpoint)
				.map((file) => path.relative(checkpointRoot, file).split(path.sep).join("/"))
			for (const { change, repository } of await repositoryChanges(
				checkpointRoot,
				roots,
				before,
				after,
				warnings,
				"checkpoint",
				recordedPaths,
			)) {
				// Gitlinks capture commits in a submodule, not its journaled working files.
				if (repository === checkpointRoot || !files.has(change.filePath)) files.set(change.filePath, change)
			}
		} catch (error) {
			warnings.push(warningFor("Response checkpoints", error))
		}
	} else {
		// Without an ending snapshot, only the edit journal can attribute a path to this response.
		const ref = after ?? before
		let links: Awaited<ReturnType<typeof submoduleLinks>> = []
		let readableCheckpoint = false
		if (checkpointRoot && ref && files.size) {
			try {
				links = await submoduleLinks(checkpointRoot, before, after, false)
				readableCheckpoint = true
			} catch (error) {
				warnings.push(warningFor("Response checkpoint", error))
			}
		}
		for (const change of files.values()) {
			try {
				if (checkpointRoot && ref && readableCheckpoint && belongsToCheckpoint(change.filePath)) {
					const relative = path.relative(checkpointRoot, change.filePath).split(path.sep).join("/")
					if (!links.some((link) => relative.startsWith(link.relative + "/"))) {
						const side = await snapshot(checkpointRoot, ref, relative)
						if (side.exists || !(await isIgnored(checkpointRoot, relative))) {
							if (after) {
								change.after = side.text
								change.afterExists = side.exists
							} else {
								change.before = side.text
								change.beforeExists = side.exists
							}
						}
					}
				}
				if (compareWithCurrent) {
					const disk = await readDisk(change.filePath)
					change.after = disk.text
					change.afterExists = disk.exists
				}
				change.before = matchLineEndings(change.before, change.after)
			} catch (error) {
				warnings.push(warningFor(change.path, error))
			}
		}
	}
	return [...files.values()].filter((change) => change.before !== change.after || change.beforeExists !== change.afterExists)
}

/**
 * Each turn's own changes: its recorded edits, and what changed between its checkpoint and the next
 * turn's (or the disk, for the last turn), which includes files commands changed.
 */
export async function collectTurns(
	input: CollectionInput,
): Promise<{ roots: string[]; repositories: Set<string>; turns: EditTurn[]; warnings: string[] }> {
	const { roots, repositories } = await resolveRoots(input.roots)
	const { turns, toolTurns, toolNarration } = transcriptTurns(input.messages, input.runSpans)
	const warnings: string[] = []

	for (const edit of input.edits) {
		const turn = turns.find((t) => t.id === toolTurns.get(edit.toolCallId))
		// Edits from a truncated/forked transcript must never leak back into the review.
		if (!turn) continue
		try {
			// Journal paths are as the tool saw them; roots and checkpoint changes are real paths.
			const filePath = await safeCanonical(edit.filePath)
			const displayPath = modulePath(filePath, roots)
			const said = toolNarration.get(edit.toolCallId)
			if (said) {
				const added = editAddedLines(edit.before, edit.after)
				if (added.length) (turn.notes ??= []).push({ path: displayPath, text: said, added })
			}
			const existing = turn.changes.find((c) => c.filePath === filePath)
			if (existing) {
				existing.after = edit.after
				existing.afterExists = edit.afterExists
			} else turn.changes.push({ ...edit, filePath, path: displayPath, turnId: turn.id })
		} catch (error) {
			warnings.push(warningFor("Recorded edit", error))
		}
	}
	const checkpoints = [...input.checkpoints].sort((a, b) => a.runCount - b.runCount)

	const checkpointFor = (turn: EditTurn) =>
		checkpoints.filter((checkpoint) => checkpoint.runCount <= Number(turn.id.slice(4))).at(-1)

	if (
		input.scope === "thread" &&
		checkpoints.length &&
		(!turns.length || (checkpointFor(turns[0])?.runCount ?? 0) > checkpoints[0].runCount)
	) {
		try {
			const root = (await git(input.checkpointRoot, ["rev-parse", "--show-toplevel"])).trim()
			const changes = await changesBetween(
				root,
				roots,
				checkpointRef(checkpoints[0]),
				turns[0] && checkpointFor(turns[0]) ? checkpointRef(checkpointFor(turns[0])!) : undefined,
				warnings,
			)
			if (changes.length) {
				turns.unshift({
					id: "earlier",
					prose: "Earlier assistant messages are unavailable in the current transcript.",
					context: "",
					changes: changes.map((change) => ({ ...change, turnId: "earlier" })),
				})
				warnings.push("Earlier edits were recovered from checkpoints; their turn messages are unavailable.")
			}
		} catch (error) {
			warnings.push(warningFor("Earlier edits", error))
		}
	}
	for (const [index, turn] of turns.entries()) {
		const checkpoint = checkpointFor(turn)
		if (!checkpoint) continue
		try {
			const root = (await git(input.checkpointRoot, ["rev-parse", "--show-toplevel"])).trim()
			const next = turns[index + 1] ? checkpointFor(turns[index + 1]) : undefined
			const changes = await repositoryChanges(
				root,
				roots,
				checkpointRef(checkpoint),
				next ? checkpointRef(next) : undefined,
				warnings,
				"checkpoint",
			)
			for (const { change, repository } of changes) {
				const recorded = turn.changes.find((candidate) => candidate.filePath === change.filePath)
				if (recorded) {
					// A parent checkpoint records a child's commit, so it cannot recover the child's dirty baseline.
					if (repository !== root) continue
					recorded.before = matchLineEndings(change.before, recorded.after)
					recorded.beforeExists = change.beforeExists
				} else turn.changes.push({ ...change, turnId: turn.id })
			}
		} catch (error) {
			warnings.push(warningFor(turn.id, error))
		}
	}

	return { roots, repositories, turns, warnings }
}

export async function collect(
	input: CollectionInput,
): Promise<{ walk: ChangeWalkthrough; turns: EditTurn[]; changes: ContentChange[] }> {
	const { roots, repositories, turns, warnings } = await collectTurns(input)
	const checkpoints = input.checkpoints

	if (input.scope === "git") {
		const byFile = new Map<string, ContentChange>()
		for (const root of roots) {
			// An mm container is useful for naming paths even when it has no Git history of its own.
			if (!repositories.has(root) && [...repositories].some((repo) => repo.startsWith(root + path.sep))) continue
			try {
				for (const change of await changesBetween(root, roots, "HEAD", undefined, warnings)) {
					if (!byFile.has(change.filePath)) byFile.set(change.filePath, change)
				}
			} catch (error) {
				warnings.push(warningFor(path.basename(root), error))
			}
		}
		const changes = [...byFile.values()]
		return { walk: fallback(input.taskId, input.scope, turns, changes, warnings), turns, changes }
	}
	const selected = input.scope === "last_turn" ? turns.slice(-1) : turns
	if (!input.edits.length && !checkpoints.length)
		warnings.push(
			"No recorded edits or checkpoints are available for this thread. Use whole git diff to review workspace changes.",
		)
	if (roots.length > 1 && checkpoints.length && !input.edits.length)
		warnings.push(
			"Older checkpoints cover only the thread's primary git root. Other modules need recorded edits or whole git diff.",
		)
	// Review the net live change once, rather than showing edits later overwritten by the thread.
	const byFile = new Map<string, ContentChange>()
	for (const change of selected.flatMap((turn) => turn.changes)) {
		const first = byFile.get(change.filePath)
		byFile.set(change.filePath, {
			...change,
			before: first?.before ?? change.before,
			beforeExists: first?.beforeExists ?? change.beforeExists,
			turnId: undefined,
		})
	}
	const changes: ContentChange[] = []
	for (const change of byFile.values()) {
		try {
			const disk = await readDisk(change.filePath)
			if (disk.text !== change.after || disk.exists !== change.afterExists)
				warnings.push(`${change.path}: changed after the recorded edit; showing current file contents.`)
			changes.push({ ...change, after: disk.text, afterExists: disk.exists })
		} catch (error) {
			warnings.push(warningFor(change.path, error))
		}
	}
	return { walk: fallback(input.taskId, input.scope, selected, changes, warnings), turns: selected, changes }
}

let revertQueue: Promise<unknown> = Promise.resolve()

/** Test seams around the final read and atomic capture. */
export interface RevertHooks {
	beforeWrite?: () => Promise<void>
	afterRead?: () => Promise<void>
	afterCapture?: () => Promise<void>
}

const STALE_FILE = "File changed since this walkthrough. Refresh before reverting."

async function isInside(candidate: string, root: string): Promise<boolean> {
	return candidate === root || candidate.startsWith(root + path.sep)
}

/**
 * The directory must resolve (through symlinks) to a place inside one of the
 * workspace roots. A missing directory is judged by its nearest existing
 * ancestor, so a deleted directory can be recreated but a symlinked one can
 * never lead the write outside the workspace.
 */
async function assertDirectoryInWorkspace(directory: string, roots: string[]): Promise<string> {
	let ancestor = directory
	for (;;) {
		try {
			await lstat(ancestor)
			break
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			const parent = path.dirname(ancestor)
			if (parent === ancestor) throw new ReviewError("Cannot revert outside the thread workspace")
			ancestor = parent
		}
	}
	let resolved: string
	try {
		resolved = await realpath(ancestor)
	} catch (error) {
		// A dangling symlink exists for lstat but cannot be resolved.
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new ReviewError("Cannot revert through a symlinked directory")
		throw error
	}
	for (const root of roots) {
		const realRoot = await realpath(root).catch(() => undefined)
		if (realRoot && (await isInside(resolved, realRoot))) return path.resolve(resolved, path.relative(ancestor, directory))
	}
	throw new ReviewError("Cannot revert outside the thread workspace")
}

/**
 * Reverts only an unchanged reviewed snapshot; later edits always require a
 * refresh. Reverts run one at a time. Capture the directory entry before comparing it,
 * and publish the replacement exclusively so a concurrent save is never overwritten.
 */
export function revertChange(
	change: ContentChange,
	walk: ChangeWalkthrough,
	hunkId: string | undefined,
	roots: string[],
	hooks: RevertHooks = {},
): Promise<void> {
	const run = revertQueue.then(() => performRevert(change, walk, hunkId, roots, hooks))
	revertQueue = run.catch(() => undefined)
	return run
}

async function performRevert(
	change: ContentChange,
	walk: ChangeWalkthrough,
	hunkId: string | undefined,
	roots: string[],
	hooks: RevertHooks,
): Promise<void> {
	try {
		const unchanged = (disk: { text: string; exists: boolean }) =>
			disk.text === change.after && disk.exists === change.afterExists
		const current = await readDisk(change.filePath)
		if (!unchanged(current)) throw new ReviewError(STALE_FILE)
		if (current.text.includes("\0") || change.before.includes("\0"))
			throw new ReviewError("Binary changes cannot be reverted here")
		let restored = change.before
		if (hunkId) {
			const hunk = walk.hunks.find(
				(h) => h.id === hunkId && h.fileId === hash([change.filePath, change.turnId]).slice(0, 24),
			)
			if (!hunk || hunk.synthetic) throw new ReviewError("Unknown or non-text hunk")
			const patch = structuredPatch(change.path, change.path, change.before, change.after, "", "", { context: 3 })
			const part = patch.hunks.find((p) => p.oldStart === hunk.oldStart && p.newStart === hunk.newStart)
			if (!part) throw new ReviewError("Hunk is no longer available")
			const result = applyPatch(current.text, reversePatch({ ...patch, hunks: [part] }), { fuzzFactor: 0 })
			if (result === false) throw new ReviewError("Cannot apply the reverse hunk safely")
			restored = result
		}
		const removing = !change.beforeExists && (!hunkId || restored === "")
		let directory = await assertDirectoryInWorkspace(path.dirname(change.filePath), roots)
		if (!removing) {
			await mkdir(directory, { recursive: true })
			// Creating directories must not have walked through a symlink either.
			directory = await assertDirectoryInWorkspace(directory, roots)
		}
		const target = path.join(directory, path.basename(change.filePath))
		await hooks.beforeWrite?.()
		// Compare-and-write: the check above can be stale by now.
		if (!unchanged(await readDisk(target))) throw new ReviewError(STALE_FILE)
		await hooks.afterRead?.()
		const temporary = await mkdtemp(path.join(directory, ".cline-revert-"))
		const captured = path.join(temporary, "captured")
		let held = false
		let preserve = false
		try {
			if (current.exists) {
				await rename(target, captured)
				held = true
			}
			await hooks.afterCapture?.()
			if (!unchanged(await readDisk(held ? captured : target))) throw new ReviewError(STALE_FILE)
			if (removing) {
				// A save that recreated the pathname belongs to the user.
				if ((await readDisk(target)).exists) throw new ReviewError(STALE_FILE)
			} else {
				const replacement = path.join(temporary, "replacement")
				const mode = held ? (await lstat(captured)).mode & 0o777 : 0o666
				await writeFile(replacement, restored, { encoding: "utf8", mode })
				// Unlike rename, link fails if a concurrent writer recreated target.
				await link(replacement, target)
			}
		} catch (error) {
			if (held) {
				try {
					await link(captured, target)
				} catch {
					preserve = true
					throw new ReviewError(`${STALE_FILE} Saved the captured file in ${path.basename(temporary)}/captured.`)
				}
			}
			if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ReviewError(STALE_FILE)
			throw error
		} finally {
			if (!preserve) await rm(temporary, { recursive: true, force: true })
		}
	} catch (error) {
		if (error instanceof ReviewError) throw error
		Logger.warn(`[walkthrough] Revert of ${change.filePath} failed`, error)
		throw new ReviewError(`Could not revert ${change.path}`)
	}
}
