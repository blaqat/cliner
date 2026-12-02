import {
	hasRequestedEnabledState,
	updateUserInstructionMarkdownDisabledState,
} from "@core/context/instructions/user-instructions/frontmatter"
import { hookFileName, hookStatePath, hookTypeForName, setManagedHookEnabled } from "@core/hooks/utils"
import {
	type AdditionalSkillItem,
	type AdditionalSkillItemKind,
	type InstalledSkillset,
	SKILLSET_SUFFIX,
	type SkillItemKind,
	type SkillsetExportResult,
	type SkillsetImportResult,
	type SkillsetItem,
	type SkillsetLibrary,
	type SkillsetManifest,
	slugifySkillName,
} from "@shared/skillsets"
import { randomUUID } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"
import { automationErrorText, parseAutomationFile, serializeAutomation } from "../automations/automation-file"
import {
	assertSafePath,
	buildSkillMarkdown,
	exists,
	listSkillFiles,
	parseSkillMarkdown,
	publishWithoutReplacing,
	shareableSingleFile,
	shareableWorkflow,
	writeInside,
} from "./skill-files"
import { type ParsedSkillsetItem, parseSkillset, skillsetReadme } from "./skillset-format"
import { DEFAULT_ZIP_LIMITS, readZip, writeZip, ZipError } from "./zip"

/** Where items live and how their on/off state is kept. */
export interface SkillsetEnvironment {
	/** Where new global skills go (~/.agents/skills, like New skill…). */
	globalSkillsDir(): Promise<string>
	/** Where global workflows live (~/Documents/Cline/Workflows). */
	globalWorkflowsDir(): Promise<string>
	/** All six skill folders (four in the workspace, two global), for name clashes. */
	skillScanDirs(): { path: string; isGlobal: boolean }[]
	/** The workspace's workflow folder, when a workspace is open. */
	workspaceWorkflowsDir(): string | undefined
	/** The registry of sets that were added. */
	registryPath: string
	/** Every skill Cline sees, with its on/off state. */
	listSkills(): Promise<{ name: string; description: string; path: string; isGlobal: boolean; enabled: boolean }[]>
	/** Every workflow with its on/off state. */
	listWorkflows(): Promise<{ path: string; isGlobal: boolean; enabled: boolean }[]>
	setSkillEnabled(skillMdPath: string, isGlobal: boolean, enabled: boolean): Promise<void>
	setWorkflowEnabled(workflowPath: string, isGlobal: boolean, enabled: boolean): Promise<void>
	additionalFiles?: {
		list(): Promise<AdditionalSkillItem[]>
		directories(kind: AdditionalSkillItemKind): Promise<{ path: string; isGlobal: boolean }[]>
		setEnabled(kind: AdditionalSkillItemKind, file: string, enabled: boolean): Promise<void>
	}
	/** Drops a removed item's toggle entry. */
	forgetToggle(kind: SkillItemKind, itemPath: string, isGlobal: boolean): Promise<void>
	appVersion?: string
}

interface Registry {
	sets: InstalledSkillset[]
}

async function readRegistry(env: SkillsetEnvironment): Promise<Registry> {
	try {
		const raw = JSON.parse(await fs.readFile(env.registryPath, "utf8"))
		return { sets: Array.isArray(raw?.sets) ? raw.sets : [] }
	} catch {
		return { sets: [] }
	}
}

async function writeRegistry(env: SkillsetEnvironment, registry: Registry): Promise<void> {
	await assertSafePath(path.dirname(env.registryPath), path.basename(env.registryPath))
	await fs.mkdir(path.dirname(env.registryPath), { recursive: true })
	const temp = `${env.registryPath}.${process.pid}.${Date.now()}.tmp`
	await writeInside(path.dirname(temp), path.basename(temp), `${JSON.stringify(registry, null, 2)}\n`)
	await fs.rename(temp, env.registryPath)
}

/** Every item's files as one comparable string: identical copies are skipped, not duplicated. */
async function sameSkillFolder(dir: string, item: ParsedSkillsetItem): Promise<boolean> {
	const { files } = await listSkillFiles(dir)
	if (files.length !== item.files.length) return false
	for (const file of item.files) {
		let existing: Buffer
		try {
			existing = await fs.readFile(await assertSafePath(dir, file.path))
		} catch {
			return false
		}
		const incoming = file.data.toString("utf8")
		if (file.path === "SKILL.md") {
			const a = parseSkillMarkdown(existing.toString("utf8"))
			const b = parseSkillMarkdown(incoming)
			if (a.body.trim() !== b.body.trim() || (a.description ?? "") !== (b.description ?? item.description)) return false
		} else if (!existing.equals(file.data)) {
			return false
		}
	}
	return true
}

/** True when `name` or one of its kept-both copies (`name-2`, `name-3`…) is identical: adding a set twice adds nothing. */
async function hasCopy(
	name: string,
	holders: (name: string) => Promise<string | undefined>,
	same: (holder: string) => Promise<boolean>,
	kind: SkillItemKind = "skill",
): Promise<boolean> {
	for (let n = 1; n < 50; n++) {
		const holder = await holders(n === 1 ? name : copyName(name, n, kind))
		if (!holder) return false
		if (holder !== "batch" && (await same(holder))) return true
	}
	return false
}

function copyName(base: string, index: number, kind: SkillItemKind): string {
	if (kind === "hook") {
		const type = hookTypeForName(base)!
		const previous = base === type ? 1 : Number(base.slice(type.length + 1))
		return `${type}-${previous + index - 1}`
	}
	const suffix = `-${index}`
	return `${base.slice(0, 64 - suffix.length)}${suffix}`
}

function nextFreeName(base: string, taken: (name: string) => Promise<boolean>, kind: SkillItemKind = "skill"): Promise<string> {
	const attempt = async (n: number): Promise<string> => {
		const candidate = copyName(base, n, kind)
		return (await taken(candidate)) ? attempt(n + 1) : candidate
	}
	return attempt(2)
}

/**
 * Adds a skillset zip: every skill and workflow lands globally and switched
 * off. A name the user already has (in any of the six skill folders) is kept
 * as `name-2` unless it's an identical copy, which is skipped and counted.
 */
export async function importSkillset(env: SkillsetEnvironment, buffer: Buffer, fileName: string): Promise<SkillsetImportResult> {
	const empty = { fileName, skills: 0, workflows: 0, alreadyHad: 0 }
	let parsed: ReturnType<typeof parseSkillset>
	try {
		parsed = parseSkillset(readZip(buffer), fileName)
	} catch (error) {
		return { ...empty, error: error instanceof ZipError ? error.message : "Couldn't read this file as a zip." }
	}
	if (!parsed.items.length) {
		return {
			...empty,
			error: "No skills, workflows, rules, hooks or automations in this file.",
		}
	}

	const skillsDir = await env.globalSkillsDir()
	const workflowsDir = await env.globalWorkflowsDir()
	const scanDirs = env.skillScanDirs()
	const workflowDirs = [workflowsDir, env.workspaceWorkflowsDir()].filter((dir): dir is string => !!dir)
	const setId = randomUUID()
	const added: SkillsetItem[] = []
	let alreadyHad = 0
	const notAdded: NonNullable<SkillsetImportResult["notAdded"]> = []
	const prepared: { source: string; target: string; hook?: boolean; directory?: boolean }[] = []
	const hookMarkers: string[] = []
	const listedFiles = (await env.additionalFiles?.list()) ?? []
	const temps: string[] = []
	const moved: string[] = []
	const registry = await readRegistry(env)
	const originalSets = [...registry.sets]
	let registryWritten = false
	try {
		for (const item of parsed.items) {
			if (item.kind === "skill") {
				const holders = async (name: string) => {
					for (const dir of scanDirs) if (await exists(path.join(dir.path, name))) return path.join(dir.path, name)
					return added.some((entry) => entry.kind === "skill" && entry.name === name) ? "batch" : undefined
				}
				const current = await holders(item.name)
				if (await hasCopy(item.name, holders, (holder) => sameSkillFolder(holder, item))) {
					alreadyHad++
					continue
				}
				const name = current
					? await nextFreeName(item.name, async (candidate) => !!(await holders(candidate)))
					: item.name
				await assertSafePath(skillsDir)
				await fs.mkdir(skillsDir, { recursive: true })
				const temp = await fs.mkdtemp(path.join(skillsDir, ".skillset-"))
				temps.push(temp)
				const dir = path.join(temp, name)
				const finalDir = path.join(skillsDir, name)
				prepared.push({ source: dir, target: finalDir, directory: true })
				for (const file of item.files) {
					if (file.path === "SKILL.md") {
						const skill = parseSkillMarkdown(file.data.toString("utf8"))
						const text = buildSkillMarkdown(skill.body, {
							name,
							description: skill.description || item.description,
							disabled: true,
							extra: skill.extra,
						})
						await writeInside(dir, "SKILL.md", text)
					} else {
						await writeInside(dir, file.path, file.data, file.mode)
					}
				}
				const skillMd = path.join(finalDir, "SKILL.md")
				const listed = await listSkillFiles(dir)
				added.push({
					kind: "skill",
					name,
					description: item.description,
					path: skillMd,
					isGlobal: true,
					enabled: false,
					files: item.files.map(
						(file) =>
							listed.files.find((entry) => entry.path === file.path) ?? { path: file.path, size: file.data.length },
					),
					runsCode: item.runsCode,
					isNew: true,
					setId,
					...(current ? { clashWith: item.name } : {}),
				})
			} else {
				const kind = item.kind
				const file = item.files[0]
				const original = file.data.toString("utf8")
				let disabledRule: string | undefined
				let automation: ReturnType<typeof parseAutomationFile> | undefined
				const reject = (reason: string) => notAdded.push({ kind, name: item.name, reason })
				if (kind === "hook" && hookFileName(item.name) !== file.path) {
					reject(
						"This hook uses a different script format. Windows needs PowerShell hooks. Other platforms need a native script.",
					)
					continue
				}
				if (kind === "rule") {
					disabledRule = updateUserInstructionMarkdownDisabledState(original, false)
					if (!hasRequestedEnabledState(disabledRule, false)) {
						reject("Fix the rule’s front matter so it can be added switched off.")
						continue
					}
				}
				if (kind === "automation") {
					automation = parseAutomationFile(original, item.name)
					if (!automation.definition) {
						reject(automationErrorText(automation.errors))
						continue
					}
				}
				const directories =
					kind === "workflow"
						? workflowDirs
						: ((await env.additionalFiles?.directories(kind))?.map((dir) => dir.path) ?? [])
				const destination = directories[0]
				if (!destination) {
					reject(`There is no folder for this ${kind}.`)
					continue
				}
				const nameForDisk = (name: string) => (kind === "hook" ? hookFileName(name) : `${name}.md`)
				const holders = async (name: string) => {
					const known = listedFiles.find(
						(entry) =>
							entry.kind === kind &&
							(kind === "hook" ? entry.name === name : slugifySkillName(entry.name) === name),
					)
					if (known) return known.path
					for (const dir of directories) {
						const filePath = path.join(dir, nameForDisk(name))
						if (await exists(filePath)) return filePath
					}
					return added.some((entry) => entry.kind === kind && entry.name === name) ? "batch" : undefined
				}
				const incomingFor = (name: string) => {
					if (disabledRule !== undefined) return Buffer.from(disabledRule)
					if (automation?.definition && name !== automation.name) {
						return Buffer.from(serializeAutomation({ ...automation.definition, name }))
					}
					return file.data
				}
				const current = await holders(item.name)
				if (
					await hasCopy(
						item.name,
						holders,
						async (holder) => {
							const existing = await fs
								.readFile(await assertSafePath(path.dirname(holder), path.basename(holder)))
								.catch(() => undefined)
							if (!existing) return false
							if (kind === "automation") {
								const saved = parseAutomationFile(existing.toString("utf8"), path.basename(holder, ".md"))
								return existing.equals(incomingFor(saved.name))
							}
							if (kind === "rule") {
								return Buffer.from(
									updateUserInstructionMarkdownDisabledState(existing.toString("utf8"), false),
								).equals(incomingFor(item.name))
							}
							return existing.equals(file.data)
						},
						kind,
					)
				) {
					alreadyHad++
					continue
				}
				const name = current
					? await nextFreeName(item.name, async (candidate) => !!(await holders(candidate)), kind)
					: item.name
				const fileName = nameForDisk(name)
				const incoming = incomingFor(name)
				await assertSafePath(destination)
				await fs.mkdir(destination, { recursive: true })
				const temp = await fs.mkdtemp(path.join(destination, ".skillset-"))
				temps.push(temp)
				const source = await writeInside(temp, fileName, incoming, kind === "hook" ? file.mode : undefined)
				const target = path.join(destination, fileName)
				prepared.push({ source, target, hook: kind === "hook" })
				added.push({
					kind,
					name,
					description: automation?.description ?? item.description,
					path: target,
					isGlobal: true,
					enabled: false,
					files: [{ path: fileName, size: incoming.length, ...(item.runsCode ? { runsCode: true } : {}) }],
					runsCode: item.runsCode,
					isNew: true,
					setId,
					...(current ? { clashWith: item.name } : {}),
				})
			}
		}

		const skills = added.filter((item) => item.kind === "skill").length
		const workflows = added.filter((item) => item.kind === "workflow").length
		const rules = added.filter((item) => item.kind === "rule").length
		const hooks = added.filter((item) => item.kind === "hook").length
		const automations = added.filter((item) => item.kind === "automation").length
		const skipped = notAdded.length ? { notAdded } : {}
		if (!added.length) return { ...empty, alreadyHad, ...skipped }
		const set: InstalledSkillset = {
			id: setId,
			name: parsed.name,
			...(parsed.description ? { description: parsed.description } : {}),
			fileName,
			addedAt: Date.now(),
			items: added,
		}
		registry.sets.push(set)
		await writeRegistry(env, registry)
		registryWritten = true
		for (const item of added) {
			if (item.kind === "automation") await env.additionalFiles?.setEnabled("automation", item.path, false)
		}
		for (const entry of prepared) {
			await assertSafePath(path.dirname(entry.target), path.basename(entry.target))
			if (await exists(entry.target)) throw new Error("A destination changed while adding the set. Try adding it again.")
			if (entry.hook) {
				const marker = hookStatePath(entry.target)
				await fs.writeFile(marker, "off", { flag: "wx" })
				hookMarkers.push(marker)
			}
			if (entry.directory) await fs.rename(entry.source, entry.target)
			else await publishWithoutReplacing(entry.source, entry.target)
			moved.push(entry.target)
		}
		for (const item of added) {
			if (item.kind === "skill") await env.setSkillEnabled(item.path, true, false)
			else if (item.kind === "workflow") await env.setWorkflowEnabled(item.path, true, false)
		}
		return { set, fileName, skills, workflows, rules, hooks, automations, alreadyHad, ...skipped }
	} catch (error) {
		for (const target of moved.reverse()) {
			await assertSafePath(target)
			await fs.rm(target, { recursive: true, force: true })
		}
		for (const marker of hookMarkers) await fs.rm(marker, { force: true })
		for (const item of added) await env.forgetToggle(item.kind, item.path, true)
		if (registryWritten) await writeRegistry(env, { sets: originalSets })
		return {
			...empty,
			error: ["EEXIST", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
				? "Two files use the same path as a folder. Ask the sender to fix the set and send it again."
				: `Couldn't add the skillset. ${error instanceof Error ? error.message : "Try adding it again."}`,
		}
	} finally {
		for (const temp of temps) await fs.rm(temp, { recursive: true, force: true })
	}
}

function workflowName(filePath: string): string {
	return path.basename(filePath).replace(/\.(md|markdown|txt)$/i, "")
}

/**
 * Every skill and workflow with its files, plus the sets that were added
 * (their items' on/off and New state read fresh from disk).
 */
export async function listSkillsetLibrary(
	env: SkillsetEnvironment,
	options: { includeFiles?: boolean } = {},
): Promise<SkillsetLibrary> {
	const registry = await readRegistry(env)
	const fromSet = new Map<string, SkillsetItem>()
	for (const set of registry.sets) for (const item of set.items) fromSet.set(path.resolve(item.path), item)

	const skills: SkillsetItem[] = []
	for (const skill of await env.listSkills()) {
		const files = options.includeFiles ? await listSkillFiles(path.dirname(skill.path)) : { files: [], skipped: [] }
		const recorded = fromSet.get(path.resolve(skill.path))
		skills.push({
			kind: "skill",
			name: skill.name,
			description: skill.description,
			path: skill.path,
			isGlobal: skill.isGlobal,
			enabled: skill.enabled,
			files: files.files,
			runsCode: files.files.some((file) => file.runsCode),
			...(files.skipped.length ? { skippedFiles: files.skipped } : {}),
			...(recorded
				? { setId: recorded.setId, isNew: !!recorded.isNew && !skill.enabled, clashWith: recorded.clashWith }
				: {}),
		})
	}
	const workflows: SkillsetItem[] = []
	for (const workflow of await env.listWorkflows()) {
		if (!(await shareableWorkflow(workflow.path))) continue
		const stat = options.includeFiles ? await fs.stat(workflow.path).catch(() => undefined) : undefined
		const text = options.includeFiles ? await fs.readFile(workflow.path, "utf8").catch(() => "") : ""
		const name = workflowName(workflow.path)
		const recorded = fromSet.get(path.resolve(workflow.path))
		workflows.push({
			kind: "workflow",
			name,
			description: text
				? (parseSkillMarkdown(text)
						.body.split("\n")
						.map((line) => line.replace(/^#+\s*/, "").trim())
						.find(Boolean) ?? "")
				: "",
			path: workflow.path,
			isGlobal: workflow.isGlobal,
			enabled: workflow.enabled,
			files: stat ? [{ path: path.basename(workflow.path), size: stat.size }] : [],
			runsCode: false,
			...(recorded
				? { setId: recorded.setId, isNew: !!recorded.isNew && !workflow.enabled, clashWith: recorded.clashWith }
				: {}),
		})
	}
	const additional: SkillsetItem[] = []
	for (const item of (await env.additionalFiles?.list()) ?? []) {
		if (
			!(await shareableSingleFile(item.path, {
				allowPrivateName: item.kind === "rule" && path.basename(item.path) === ".clinerules",
			}))
		)
			continue
		const stat = options.includeFiles ? await fs.stat(item.path).catch(() => undefined) : undefined
		const recorded = fromSet.get(path.resolve(item.path))
		additional.push({
			...item,
			files: stat ? [{ path: path.basename(item.path), size: stat.size, runsCode: item.kind === "hook" }] : [],
			runsCode: item.kind === "hook",
			...(recorded
				? { setId: recorded.setId, isNew: !!recorded.isNew && !item.enabled, clashWith: recorded.clashWith }
				: {}),
		})
	}
	// A set's items as they are now: removed ones drop out; a set with none left is forgotten.
	const present = new Map([...skills, ...workflows, ...additional].map((item) => [path.resolve(item.path), item]))
	const sets = registry.sets
		.map((set) => ({
			...set,
			items: set.items.flatMap((item) => {
				const live = present.get(path.resolve(item.path))
				return live ? [{ ...item, ...live, files: live.files.length ? live.files : item.files }] : []
			}),
		}))
		.filter((set) => set.items.length)
	if (sets.length !== registry.sets.length) {
		await writeRegistry(env, { sets: registry.sets.filter((set) => sets.some((entry) => entry.id === set.id)) })
	}
	skills.sort((a, b) => a.name.localeCompare(b.name))
	workflows.sort((a, b) => a.name.localeCompare(b.name))
	return {
		skills,
		workflows,
		sets,
		rules: additional.filter((item) => item.kind === "rule"),
		hooks: additional.filter((item) => item.kind === "hook"),
		automations: additional.filter((item) => item.kind === "automation"),
		hasWorkspace: env.skillScanDirs().some((dir) => !dir.isGlobal),
	}
}

/** Turn on, remove, or mark seen: items of a set (all when `paths` is empty). */
export async function updateSkillsetItems(
	env: SkillsetEnvironment,
	input: { setId: string; action: "turn_on" | "remove" | "seen"; paths?: string[] },
): Promise<void> {
	const registry = await readRegistry(env)
	const set = registry.sets.find((entry) => entry.id === input.setId)
	if (!set) throw new Error("That skillset is no longer recorded.")
	const chosen = set.items.filter((item) => !input.paths?.length || input.paths.includes(item.path))
	for (const item of chosen) {
		if (input.action === "turn_on") {
			await assertSafePath(path.dirname(item.path), path.basename(item.path))
			if (item.kind === "skill") await env.setSkillEnabled(item.path, item.isGlobal, true)
			else if (item.kind === "workflow") await env.setWorkflowEnabled(item.path, item.isGlobal, true)
			else if (item.kind === "hook") {
				if (process.platform !== "win32") await fs.chmod(item.path, 0o755)
				await setManagedHookEnabled(item.path, true)
			} else await env.additionalFiles?.setEnabled(item.kind, item.path, true)
			item.enabled = true
			item.isNew = false
		} else if (input.action === "seen") {
			item.isNew = false
		} else {
			// Only what the set added: a skill folder named like the set's item, or the workflow file.
			const root = path.dirname(item.path)
			const files = item.kind === "skill" ? item.files.map((file) => file.path) : [path.basename(item.path)]
			// Check the entire removal before deleting anything.
			for (const file of files) await assertSafePath(root, file)
			for (const file of files) {
				const target = await assertSafePath(root, file)
				await fs.rm(target, { force: true })
				let dir = path.dirname(target)
				while (item.kind === "skill" && dir !== path.dirname(root) && (dir === root || dir.startsWith(root + path.sep))) {
					try {
						await fs.rmdir(dir)
					} catch {
						break
					}
					dir = path.dirname(dir)
				}
			}
			if (item.kind === "hook") await fs.rm(hookStatePath(item.path), { force: true })
			await env.forgetToggle(item.kind, item.path, item.isGlobal)
		}
	}
	if (input.action === "remove") set.items = set.items.filter((item) => !chosen.includes(item))
	registry.sets = registry.sets.filter((entry) => entry.items.length)
	await writeRegistry(env, registry)
}

/** The files of a set to save: manifest, README, skills/<name>/…, workflows/<name>.md. */
export async function buildSkillsetZip(
	items: { kind: SkillItemKind; path: string }[],
	meta: { name: string; description?: string; appVersion?: string },
): Promise<{ zip: Buffer; layout: string[]; skipped: string[]; runsCode: number; count: number }> {
	const files: { path: string; data: Buffer; mode?: number }[] = []
	const skipped: string[] = []
	const manifestItems: SkillsetManifest["items"] = []
	const used = new Set<string>()
	const layout: string[] = []
	let runsCode = 0
	const unique = (kind: SkillItemKind, base: string) => {
		let name = base
		for (let n = 2; used.has(`${kind}:${name}`); n++) name = copyName(base, n, kind)
		used.add(`${kind}:${name}`)
		return name
	}
	for (const item of items) {
		if (item.kind === "skill") {
			const dir = path.dirname(item.path)
			await assertSafePath(dir, path.basename(item.path))
			const markdown = parseSkillMarkdown(await fs.readFile(item.path, "utf8"))
			const name = unique("skill", slugifySkillName(markdown.name || path.basename(dir)) || "skill")
			const listed = await listSkillFiles(dir)
			if (!listed.files.some((file) => file.path === "SKILL.md"))
				throw new Error(`${name} needs a regular SKILL.md under 2 MB. Fix that file and try again.`)
			skipped.push(...listed.skipped.map((file) => `${name}/${file}`))
			let scripts = 0
			for (const file of listed.files) {
				const full = await assertSafePath(dir, file.path)
				if (file.path === "SKILL.md") {
					const text = buildSkillMarkdown(markdown.body, {
						name,
						description: markdown.description ?? "",
						extra: markdown.extra,
					})
					files.push({ path: `skills/${name}/SKILL.md`, data: Buffer.from(text) })
				} else {
					const stat = await fs.stat(full)
					files.push({ path: `skills/${name}/${file.path}`, data: await fs.readFile(full), mode: stat.mode })
					if (file.runsCode) scripts++
				}
			}
			if (scripts) runsCode++
			manifestItems.push({ kind: "skill", name, description: markdown.description })
			layout.push(
				`skills/${name}/… (${listed.files.length} file${listed.files.length === 1 ? "" : "s"}${scripts ? `, ${scripts} script${scripts === 1 ? "" : "s"}` : ""})`,
			)
		} else {
			const { kind } = item
			const shareable =
				kind === "workflow"
					? await shareableWorkflow(item.path)
					: await shareableSingleFile(item.path, {
							allowPrivateName: kind === "rule" && path.basename(item.path) === ".clinerules",
						})
			const hookName = path.basename(item.path).replace(/\.ps1$/, "")
			if (
				!shareable ||
				(kind === "hook" && (!hookTypeForName(hookName) || hookFileName(hookName) !== path.basename(item.path)))
			) {
				skipped.push(path.basename(item.path))
				continue
			}
			const data = await fs.readFile(item.path)
			const basename = workflowName(item.path)
			const base = kind === "automation" ? parseAutomationFile(data.toString("utf8"), basename).name : basename
			const name = unique(kind, kind === "hook" ? hookName : slugifySkillName(base) || kind)
			const entry = `${kind}s/${kind === "hook" ? hookFileName(name) : `${name}.md`}`
			files.push({ path: entry, data, ...(kind === "hook" ? { mode: (await fs.stat(item.path)).mode } : {}) })
			if (kind === "hook") runsCode++
			manifestItems.push({ kind, name })
			layout.push(entry)
		}
	}
	const manifest: SkillsetManifest = {
		format: 1,
		name: meta.name,
		...(meta.description ? { description: meta.description } : {}),
		createdWith: `Cline (Fork)${meta.appVersion ? ` ${meta.appVersion}` : ""}`,
		items: manifestItems,
	}
	files.unshift(
		{ path: "skillset.json", data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) },
		{ path: "README.txt", data: Buffer.from(skillsetReadme(manifest)) },
	)
	if (!manifestItems.length) throw new Error("No shareable items remain. Pick a regular file under 2 MB and try again.")
	const total = files.reduce((sum, file) => sum + file.data.length, 0)
	if (files.length > DEFAULT_ZIP_LIMITS.maxEntries)
		throw new Error(`${files.length} files is over the 400-file limit. Pick fewer items.`)
	if (total > DEFAULT_ZIP_LIMITS.maxTotalBytes) throw new Error("This set is over the 20 MB limit. Pick fewer items.")
	if (files.some((file) => file.data.length > DEFAULT_ZIP_LIMITS.maxEntryBytes))
		throw new Error("A file is over the 2 MB limit. Shorten it and try again.")
	return {
		zip: writeZip(files),
		layout: ["skillset.json · README.txt", ...layout],
		skipped,
		runsCode,
		count: manifestItems.length,
	}
}

/** Saves a set to `target` (a path from the save dialog). */
export async function exportSkillset(
	items: { kind: SkillItemKind; path: string }[],
	meta: { name: string; description?: string; appVersion?: string },
	target: string,
): Promise<SkillsetExportResult> {
	if (!items.length) throw new Error("Pick at least one item.")
	const built = await buildSkillsetZip(items, meta)
	await fs.mkdir(path.dirname(target), { recursive: true })
	await fs.writeFile(target, built.zip)
	return {
		path: target,
		fileName: path.basename(target),
		bytes: built.zip.length,
		items: built.count,
		runsCode: built.runsCode,
		skipped: built.skipped,
		layout: built.layout,
	}
}

/** `review-kit.skillset.zip` from a typed name. */
export function skillsetFileName(name: string): string {
	return `${slugifySkillName(name) || "skillset"}${SKILLSET_SUFFIX}`
}
