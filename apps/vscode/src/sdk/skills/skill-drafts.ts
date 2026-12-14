import { type AgentTool, createTool } from "@cline/shared"
import { HookDiscoveryCache } from "@core/hooks/HookDiscoveryCache"
import {
	hookFileName,
	hookStatePath,
	hookTypeForName,
	isValidHookType,
	setManagedHookEnabled,
	VALID_HOOK_TYPES,
} from "@core/hooks/utils"
import {
	type AdditionalSkillItem,
	type AdditionalSkillItemKind,
	isSkillItemKind,
	SKILL_DRAFTS_ID,
	SKILL_ITEM_KINDS,
	type SkillDraftMeta,
	type SkillItemKind,
	slugifySkillName,
} from "@shared/skillsets"
import type { NotebookChange } from "@shared/task-groups"
import { randomUUID } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"
import { automationErrorText, parseAutomationFile } from "../automations/automation-file"
import { type AutomationStore, automationFingerprint } from "../automations/automation-store"
import type { NotebookStore } from "../task-groups/notebook-store"
import {
	assertSafePath,
	buildSkillMarkdown,
	editSkillFrontMatter,
	exists,
	parseSkillMarkdown,
	publishWithoutReplacing,
	shareableWorkflow,
	skillMarkdownDisabled,
	writeInside,
} from "./skill-files"
import { safeZipPath } from "./zip"

/** Where skills and workflows are found and kept; injected so tests use temp folders. */
export interface SkillDraftPlaces {
	/** The open workspace, if any. */
	workspaceRoot?: string
	/** The six folders skills load from, in the loader's order. */
	skillScanDirs(): { path: string; isGlobal: boolean }[]
	/** Where a new skill goes for a scope (~/.agents/skills or <workspace>/.agents/skills). */
	skillsDir(scope: "global" | "workspace"): Promise<string>
	/** Where a new workflow goes for a scope. */
	workflowsDir(scope: "global" | "workspace"): Promise<string>
	/** Folders workflows are found in (global, then workspace). */
	workflowDirs(): Promise<{ path: string; isGlobal: boolean }[]>
	additionalFiles?: {
		directories(kind: AdditionalSkillItemKind): Promise<{ path: string; isGlobal: boolean }[]>
		list(): Promise<AdditionalSkillItem[]>
	}
	automationStore?: AutomationStore
}

export interface SkillDraftContext {
	rootThreadId: string
	store: NotebookStore
	places: SkillDraftPlaces
}

interface SkillDraftInput {
	kind: SkillItemKind
	name: string
	targetPath?: string
	hookType?: string
	description?: string
	content: string
	files?: { path: string; content: string }[]
	scope?: "global" | "workspace"
	summary?: string
}

const MAX_EXTRA_FILES = 20
const MAX_FILE_CHARS = 200_000

const FRONT_MATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)(?:[ \t]*\r?\n)*/

/**
 * A skill's or workflow's front matter exactly as written (BOM and blank lines after it included;
 * just the BOM when there's none), and the body below it. The agent sends only a body, so an edit
 * is diffed against the body and kept under the same front matter.
 */
function splitFrontMatter(text: string): { head: string; body: string } {
	const head = text.match(FRONT_MATTER)?.[0] ?? (text.startsWith("\uFEFF") ? "\uFEFF" : "")
	return { head, body: text.slice(head.length) }
}

/** `text` with the line endings `like` uses, so keeping a one-line edit of a CRLF file changes one line. */
function withLineEndings(text: string, like: string): string {
	return like.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text
}

/** `body` in the line endings of the body it replaces (of the whole file when that has none to go by). */
function bodyLineEndings(body: string, oldBody: string, current: string): string {
	return withLineEndings(body, oldBody.includes("\n") ? oldBody : current)
}

interface ExistingItem {
	kind: SkillItemKind
	name: string
	path: string
	isGlobal: boolean
}

/** Every skill and workflow the user has, for the tool's index and for edits. */
export async function listExistingItems(places: SkillDraftPlaces): Promise<ExistingItem[]> {
	const items: ExistingItem[] = []
	const seen = new Set<string>()
	for (const dir of places.skillScanDirs()) {
		const names = await fs.readdir(dir.path).catch(() => [] as string[])
		for (const name of names.sort()) {
			const skillMd = path.join(dir.path, name, "SKILL.md")
			if (seen.has(skillMd) || !(await exists(skillMd))) continue
			seen.add(skillMd)
			items.push({ kind: "skill", name, path: skillMd, isGlobal: dir.isGlobal })
		}
	}
	for (const dir of await places.workflowDirs()) {
		const names = await fs.readdir(dir.path).catch(() => [] as string[])
		for (const file of names.sort()) {
			if (!(await shareableWorkflow(path.join(dir.path, file)))) continue
			const name = file.replace(/\.md$/i, "")
			const filePath = path.join(dir.path, file)
			if (seen.has(filePath)) continue
			seen.add(filePath)
			items.push({ kind: "workflow", name, path: filePath, isGlobal: dir.isGlobal })
		}
	}
	const additional = (await places.additionalFiles?.list()) ?? []
	return [...items, ...additional]
}

/**
 * Lets the agent propose a new skill or workflow, or an edit to one, when the
 * user asks ("can we make this a skill", /skill). Nothing is written: the
 * proposal is staged and the user keeps, edits or drops it in the turn's
 * review row, like note changes.
 */
export async function createSkillDraftTool(context: SkillDraftContext): Promise<AgentTool> {
	const { store, rootThreadId, places } = context
	let index = await listExistingItems(places)
	const baseDescription =
		"Propose a new skill, workflow, rule, hook or automation, or a change to an existing one. " +
		"Use this when the user asks for one of these files so they can review it before it is written. " +
		"A skill loads when its description matches a task. A workflow starts with /its-name. " +
		"A rule is Markdown instructions. For a new rule you may include front matter. " +
		"For edits to rules, skills and workflows pass the full new body without front matter. " +
		"A hook runs a script on an event. Specify hookType and pass a complete script in content. " +
		"For an automation, pass the complete file including YAML front matter and Markdown steps. " +
		"For updates, read the existing file first and supply its exact targetPath. " +
		"For new files, scope is global (all projects) or workspace."

	const tool = createTool<SkillDraftInput, string | { error: string }>({
		name: "skill_draft",
		description: baseDescription,
		inputSchema: {
			type: "object",
			properties: {
				kind: { type: "string", enum: [...SKILL_ITEM_KINDS] },
				targetPath: { type: "string", description: "Exact path from the list, for an update" },
				hookType: { type: "string", enum: [...VALID_HOOK_TYPES], description: "Required for a new hook" },
				name: { type: "string", description: "lowercase-with-dashes; an existing name edits that one" },
				description: {
					type: "string",
					description: "Skill: one line saying when to use it (Cline matches tasks against it)",
				},
				content: { type: "string", description: "Markdown body, complete hook script or complete automation file" },
				files: {
					type: "array",
					description: "Skill only: extra files relative to the skill folder, e.g. scripts/check.sh",
					items: {
						type: "object",
						properties: { path: { type: "string" }, content: { type: "string" } },
						required: ["path", "content"],
					},
				},
				scope: { type: "string", enum: ["global", "workspace"] },
				summary: { type: "string", description: "One short line for the user: what this is and why" },
			},
			required: ["kind", "name", "content"],
		},
		retryable: false,
		execute: async (input) => {
			try {
				if (!isSkillItemKind(input.kind)) return { error: "Choose a skill, workflow, rule, hook or automation." }
				const slug = slugifySkillName(input.name ?? "")
				if (!slug) return { error: "Use a name with letters or numbers, like release-checklist." }
				if (typeof input.content !== "string" || !input.content.trim()) return { error: "content is required." }
				if (input.kind !== "skill" && input.files?.length) {
					return { error: "This kind uses a single file. Put the text in content." }
				}
				const files: { path: string; content: string }[] = []
				for (const file of input.files ?? []) {
					let relative: string
					try {
						relative = safeZipPath(file.path)
					} catch {
						return { error: `Use a path inside the skill folder: ${file.path}` }
					}
					if (relative.endsWith("/") || /^skill\.md$/i.test(relative)) {
						return { error: `Put the SKILL.md text in content, not files: ${file.path}` }
					}
					if (typeof file.content !== "string" || file.content.length > MAX_FILE_CHARS) {
						return { error: `${file.path} is missing or too long.` }
					}
					files.push({ path: relative, content: file.content })
				}
				if (files.length > MAX_EXTRA_FILES) return { error: `A skill can carry at most ${MAX_EXTRA_FILES} extra files.` }
				const scope = input.scope === "workspace" ? "workspace" : "global"
				if (scope === "workspace" && !places.workspaceRoot) {
					return { error: "No workspace folder is open; use scope global." }
				}
				index = await listExistingItems(places)
				const existing = index.find(
					(item) =>
						item.kind === input.kind &&
						(input.targetPath
							? item.path === input.targetPath
							: slugifySkillName(item.name) === slug && (!input.scope || item.isGlobal === (scope === "global"))),
				)
				if (input.targetPath && !existing) return { error: "Choose a path from the existing items list." }
				const existingHookType = existing && input.kind === "hook" ? hookTypeForName(existing.name) : undefined
				const hookType = existingHookType ?? input.hookType
				if (
					input.kind === "hook" &&
					(!hookType || !isValidHookType(hookType) || (input.hookType && input.hookType !== hookType))
				) {
					return { error: "Choose a hook event. An existing hook keeps its event." }
				}
				const pending = (await store.readPending(SKILL_DRAFTS_ID, rootThreadId)) ?? []
				const named = input.kind === "hook" ? (existing?.name ?? hookType!) : slug
				const baseKey = `${input.kind}-${slugifySkillName(named)}`
				const sameTarget = pending.find(
					(change) =>
						change.skill?.kind === input.kind &&
						change.name === named &&
						(input.kind !== "hook" || existing || change.skill?.draftName === slug) &&
						(existing
							? change.skill?.targetPath === existing.path
							: !change.skill?.targetPath && change.skill?.scope === scope),
				)
				const draftKey =
					sameTarget?.slug ??
					(pending.some((change) => change.slug === baseKey) ? `${baseKey}-${randomUUID()}` : baseKey)
				const staged = pending.find((change) => change.slug === draftKey)
				let baseContent: string | undefined
				let description = input.description?.trim() ?? ""
				if (existing) {
					const text = await fs.readFile(existing.path, "utf8")
					const parsed = parseSkillMarkdown(text)
					baseContent = input.kind === "automation" || input.kind === "hook" ? text : splitFrontMatter(text).body
					description ||= parsed.description ?? ""
				}
				if (input.kind === "skill" && !description) {
					return { error: "A skill needs a description: one line saying when Cline should use it." }
				}
				const baseFiles: Record<string, string | null> = Object.fromEntries(
					[input.kind === "skill" ? "SKILL.md" : `${slug}.md`, ...files.map((file) => file.path)].map((file) => [
						file,
						null,
					]),
				)
				if (existing) {
					for (const relative of [path.basename(existing.path), ...files.map((file) => file.path)]) {
						const target = await assertSafePath(path.dirname(existing.path), relative)
						baseFiles[relative] = await readDraftBase(target)
					}
				}
				const skill: SkillDraftMeta = {
					kind: input.kind,
					...(input.kind === "hook" ? { hookType, ...(existing ? {} : { draftName: slug }) } : {}),
					scope: existing ? (existing.isGlobal ? "global" : "workspace") : scope,
					baseFiles,
					...(files.length ? { files } : {}),
					...(existing
						? { targetPath: existing.path, baseContent, baseFiles: { ...baseFiles, ...staged?.skill?.baseFiles } }
						: {}),
				}
				const change: NotebookChange = {
					op: existing ? "update" : "create",
					slug: draftKey,
					name: named,
					description,
					content:
						input.kind === "skill" || input.kind === "workflow" || (input.kind === "rule" && existing)
							? splitFrontMatter(input.content).body
							: input.content,
					...(input.summary?.trim() ? { summary: input.summary.trim().slice(0, 200) } : {}),
					skill: staged?.skill ? { ...skill, scope: staged.skill.scope, kind: input.kind } : skill,
				}
				await store.stageChange(SKILL_DRAFTS_ID, rootThreadId, change)
				const validation = skillDraftValidation(change)
				if (validation) return `Staged, but it cannot be kept until fixed. ${validation}`
				return `Staged; the user reviews the ${input.kind} when you finish.`
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error) }
			}
		},
	})
	Object.defineProperty(tool, "description", {
		get() {
			const lines = SKILL_ITEM_KINDS.flatMap((kind) => {
				const items = index.filter((item) => item.kind === kind)
				const entries = items
					.slice(0, 40)
					.map((item) => `- ${item.name} (${kind}, ${item.isGlobal ? "global" : "workspace"}): ${item.path}`)
				if (items.length > 40) entries.push(`${items.length - 40} more ${kind}s`)
				return entries
			})
			return `${baseDescription}\n\nExisting files (read one before editing it):\n${lines.join("\n") || "None yet."}`
		},
		enumerable: true,
		configurable: true,
	})
	return tool as AgentTool
}

function skillDraftValidation(change: NotebookChange, content = change.content ?? ""): string | undefined {
	if (change.skill?.kind !== "automation") return undefined
	const parsed = parseAutomationFile(content, change.name)
	return parsed.definition ? undefined : automationErrorText(parsed.errors) || "The automation file has problems."
}

/** Exact disk bytes, including binary extras. Missing is different from empty. */
async function readDraftBase(target: string): Promise<string | null> {
	try {
		return (await fs.readFile(target)).toString("base64")
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
}

/**
 * The SKILL.md to write for `body` over `current` (empty for a new skill). The front matter is the file's own,
 * byte for byte, when its name and description already match; otherwise those two are changed in place. Either
 * way a skill that was off stays off, whether it said `disabled: true` or the legacy `enabled: false`.
 */
function keptSkillMarkdown(current: string, body: string, name: string, description: string): string {
	const { head, body: oldBody } = splitFrontMatter(current)
	const existing = parseSkillMarkdown(current)
	if (head.includes("---")) {
		const kept =
			existing.name === name && existing.description === description
				? head
				: editSkillFrontMatter(head, { name, description })
		if (kept !== undefined) {
			const text = body.replace(/^\s+/, "")
			return `${kept}${bodyLineEndings(text.endsWith("\n") ? text : `${text}\n`, oldBody, current)}`
		}
	}
	const rebuilt = buildSkillMarkdown(body, {
		name,
		description,
		disabled: skillMarkdownDisabled(current),
		extra: existing.extra,
	})
	return withLineEndings(rebuilt, current)
}

/**
 * Keeps a staged skill or workflow: writes its files and switches it on (the
 * user just made it). Returns the change's slug, as the notebook's apply does.
 */
export async function applySkillDraft(
	change: NotebookChange,
	editedContent: string | undefined,
	places: SkillDraftPlaces,
	setEnabled: (kind: "skill" | "workflow", itemPath: string, isGlobal: boolean) => Promise<void>,
	options: { enableHook?: boolean } = {},
): Promise<string> {
	const draft = change.skill
	if (!draft) throw new Error("This proposal has no file.")
	if (change.op === "delete") throw new Error("Skills can't be deleted from the review row.")
	const body = editedContent ?? change.content ?? ""
	const validation = skillDraftValidation(change, body)
	if (validation) throw new Error(validation)
	const name = slugifySkillName(change.name) || change.slug
	if (draft.scope === "workspace" && !places.workspaceRoot) {
		throw new Error(`Open a folder to keep ${name} in this workspace, or switch Where to All projects.`)
	}
	const isGlobal = draft.scope === "global"
	const keepsTarget =
		!!draft.targetPath &&
		(draft.kind === "skill"
			? path.basename(draft.targetPath) === "SKILL.md"
			: draft.kind !== "workflow" || path.basename(draft.targetPath) !== "SKILL.md")
	if (keepsTarget && draft.targetPath) {
		const root = path.dirname(draft.targetPath)
		const relatives = [
			path.basename(draft.targetPath),
			...(draft.kind === "skill" ? (draft.files ?? []).map((file) => file.path) : []),
		]
		const conflict: Record<string, string | null> = {}
		// Preflight every file before writing the main file or any extras.
		for (const relative of relatives) {
			const target = await assertSafePath(root, relative)
			const current = await readDraftBase(target)
			if (!draft.baseFiles || current !== draft.baseFiles[relative]) conflict[relative] = current
		}
		if (Object.keys(conflict).length) {
			draft.conflict = conflict
			throw new Error(`${name} changed on disk. Open its chip and choose Keep mine, Keep theirs, or Open both.`)
		}
		delete draft.conflict
	}
	if (draft.kind === "skill") {
		let dir: string
		let current = ""
		if (keepsTarget && draft.targetPath) {
			dir = path.dirname(draft.targetPath)
			current = await fs.readFile(draft.targetPath, "utf8").catch(() => "")
		} else {
			const root = await places.skillsDir(draft.scope)
			let folder = name
			for (let n = 2; await exists(path.join(root, folder)); n++) folder = `${name}-${n}`
			dir = path.join(root, folder)
		}
		for (const file of draft.files ?? []) await assertSafePath(dir, file.path)
		const skillMd = await writeInside(
			dir,
			"SKILL.md",
			keptSkillMarkdown(current, body, path.basename(dir), change.description || name),
		)
		// A script the agent wrote (a shebang) is executable, as it would be in a shared set.
		for (const file of draft.files ?? [])
			await writeInside(dir, file.path, file.content, file.content.startsWith("#!") ? 0o755 : undefined)
		if (!keepsTarget) await setEnabled("skill", skillMd, isGlobal)
		return change.slug
	}
	if (draft.kind === "automation") {
		if (!places.automationStore) throw new Error("There is no automation store for this proposal.")
		const previous = keepsTarget ? draft.targetPath : undefined
		const base = previous ? draft.baseFiles?.[path.basename(previous)] : undefined
		const fingerprint =
			previous && base != null ? automationFingerprint(previous, Buffer.from(base, "base64").toString("utf8")) : undefined
		await places.automationStore.saveDraft(body, name, draft.scope, previous, fingerprint)
		return change.slug
	}
	const additionalRoot = async (kind: "rule" | "hook") => {
		const dirs = await places.additionalFiles?.directories(kind)
		const candidates = dirs?.filter((dir) => dir.isGlobal === isGlobal) ?? []
		let root: string | undefined
		for (const candidate of candidates) {
			const stat = await fs.stat(candidate.path).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOTDIR") {
					throw new Error("This workspace uses a single .clinerules file. Switch to All projects to keep this hook.")
				}
				if (error.code !== "ENOENT") throw error
				return undefined
			})
			if (stat && !stat.isDirectory()) continue
			root = candidate.path
			break
		}
		if (!root) throw new Error(`There is no folder for this ${kind}.`)
		return root
	}
	if (draft.kind === "hook") {
		const type = draft.hookType
		if (!type || !isValidHookType(type)) throw new Error("Choose a hook event.")
		const root = keepsTarget && draft.targetPath ? path.dirname(draft.targetPath) : await additionalRoot("hook")
		let file = keepsTarget && draft.targetPath ? path.basename(draft.targetPath) : hookFileName(type)
		if (!keepsTarget) {
			for (let n = 2; (await exists(path.join(root, file))) || (await exists(hookStatePath(path.join(root, file)))); n++) {
				file = hookFileName(`${type}-${n}`)
			}
		}
		const target = await assertSafePath(root, file)
		await assertSafePath(root, path.basename(hookStatePath(target)))
		await fs.mkdir(root, { recursive: true })
		const temporary = `.hook-${randomUUID()}.tmp`
		const marker = hookStatePath(target)
		let createdMarker = false
		let published = false
		try {
			await writeInside(root, temporary, body, process.platform === "win32" ? undefined : 0o755)
			if (keepsTarget) {
				await setManagedHookEnabled(target, false)
				await fs.rename(path.join(root, temporary), target)
			} else {
				await fs.writeFile(marker, "off", { flag: "wx" })
				createdMarker = true
				await publishWithoutReplacing(path.join(root, temporary), target)
			}
			published = true
			if (options.enableHook) await setManagedHookEnabled(target, true)
		} finally {
			if (createdMarker && !published) await fs.rm(marker, { force: true })
			await fs.rm(path.join(root, temporary), { force: true })
			await HookDiscoveryCache.getInstance().invalidateAll()
		}
		return change.slug
	}
	let target: string
	let current = ""
	if (keepsTarget && draft.targetPath) {
		target = draft.targetPath
		current = await fs.readFile(target, "utf8").catch(() => "")
	} else {
		const root = draft.kind === "rule" ? await additionalRoot("rule") : await places.workflowsDir(draft.scope)
		let file = name
		for (let n = 2; await exists(path.join(root, `${file}.md`)); n++) file = `${name}-${n}`
		target = path.join(root, `${file}.md`)
	}
	const { head, body: oldBody } = splitFrontMatter(current)
	const text = `${head}${bodyLineEndings(body.endsWith("\n") ? body : `${body}\n`, oldBody, current)}`
	await writeInside(path.dirname(target), path.basename(target), text)
	if (!keepsTarget && draft.kind === "workflow") await setEnabled("workflow", target, isGlobal)
	return change.slug
}
