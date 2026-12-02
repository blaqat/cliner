import { hookTypeForName } from "@core/hooks/utils"
import {
	looksRunnable,
	SKILL_ITEM_KINDS,
	SKILL_ITEM_LABELS,
	SKILLSET_HOW_TO,
	type SkillItemKind,
	type SkillsetManifest,
	slugifySkillName,
} from "@shared/skillsets"
import { fallbackDescription, isPrivateFile, parseSkillMarkdown } from "./skill-files"
import type { ZipEntry } from "./zip"

/** One skill or workflow found in a skillset zip, before it's installed. */
export interface ParsedSkillsetItem {
	kind: SkillItemKind
	name: string
	description: string
	/** Skill: files relative to its folder (SKILL.md first). Workflow: one file, `<name>.md`. */
	files: { path: string; data: Buffer; mode: number }[]
	runsCode: boolean
}

export interface ParsedSkillset {
	name: string
	description?: string
	items: ParsedSkillsetItem[]
}

/** Noise some zip tools add, never part of a set. */
function isNoise(entryPath: string): boolean {
	return entryPath.startsWith("__MACOSX/") || entryPath.split("/").some((segment) => segment === ".DS_Store")
}

/** Removes one folder every entry sits in ("review-kit/skills/…" → "skills/…"). */
function stripCommonFolder(entries: ZipEntry[]): ZipEntry[] {
	const first = entries[0]?.path.split("/")[0]
	if (!first || entries.some((entry) => !entry.path.startsWith(`${first}/`))) return entries
	if (SKILL_ITEM_KINDS.some((kind) => first === `${kind}s`)) return entries
	// A single skill zipped as its folder keeps the folder: it names the skill.
	if (entries.some((entry) => entry.path === `${first}/SKILL.md`)) return entries
	return entries.map((entry) => ({ ...entry, path: entry.path.slice(first.length + 1) }))
}

function skillFromFiles(
	folderName: string,
	files: { path: string; data: Buffer; mode: number }[],
): ParsedSkillsetItem | undefined {
	const skillMd = files.find((file) => file.path === "SKILL.md")
	if (!skillMd) return undefined
	const parsed = parseSkillMarkdown(skillMd.data.toString("utf8"))
	const name = slugifySkillName(parsed.name || folderName)
	if (!name) return undefined
	const kept = files.filter((file) => !isPrivateFile(file.path))
	kept.sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)))
	return {
		kind: "skill",
		name,
		description: parsed.description || fallbackDescription(parsed.body, name),
		files: kept,
		runsCode: kept.some((file) => file.path !== "SKILL.md" && looksRunnable(file.path, file.mode)),
	}
}

/**
 * What a zip holds: `skills/<name>/SKILL.md` folders and `workflows/*.md`
 * (the skillset layout), or a single skill zipped on its own (SKILL.md at the
 * root, or one folder holding it), the shape other agents share skills in.
 */
export function parseSkillset(entries: ZipEntry[], fileName: string): ParsedSkillset {
	const usable = stripCommonFolder(entries.filter((entry) => !isNoise(entry.path)))
	let manifest: Partial<SkillsetManifest> | undefined
	const manifestEntry = usable.find((entry) => entry.path === "skillset.json")
	if (manifestEntry) {
		try {
			manifest = JSON.parse(manifestEntry.data.toString("utf8"))
		} catch {
			manifest = undefined
		}
	}
	const baseName = fileName.replace(/\.skillset\.zip$/i, "").replace(/\.zip$/i, "")
	const items: ParsedSkillsetItem[] = []

	const skillFolders = new Map<string, { path: string; data: Buffer; mode: number }[]>()
	const addTo = (folder: string, file: { path: string; data: Buffer; mode: number }) => {
		const list = skillFolders.get(folder) ?? []
		list.push(file)
		skillFolders.set(folder, list)
	}
	const rootSkill = usable.some((entry) => entry.path === "SKILL.md")
	for (const entry of usable) {
		const parts = entry.path.split("/")
		if (parts[0] === "skills" && parts.length >= 3) {
			addTo(parts[1], { path: parts.slice(2).join("/"), data: entry.data, mode: entry.mode })
		} else {
			const kind = SKILL_ITEM_KINDS.find((kind) => parts[0] === `${kind}s`)
			if (kind) {
				if (kind === "skill" || parts.length !== 2 || isPrivateFile(parts[1])) continue
				const file = parts[1]
				const hookName = file.replace(/\.ps1$/, "")
				const name =
					kind === "hook"
						? hookTypeForName(hookName) && hookName
						: /\.md$/i.test(file) && slugifySkillName(file.replace(/\.md$/i, ""))
				if (!name) continue
				items.push({
					kind,
					name,
					description:
						kind === "hook" ? "" : fallbackDescription(parseSkillMarkdown(entry.data.toString("utf8")).body, name),
					files: [{ path: file, data: entry.data, mode: entry.mode }],
					runsCode: kind === "hook",
				})
			} else if (rootSkill) {
				if (entry.path === "skillset.json" || entry.path === "README.txt") continue
				addTo(`\0${baseName}`, { path: entry.path, data: entry.data, mode: entry.mode })
			} else if (parts.length >= 2) {
				addTo(parts[0], { path: parts.slice(1).join("/"), data: entry.data, mode: entry.mode })
			}
		}
	}
	for (const [folder, files] of skillFolders) {
		const skill = skillFromFiles(folder.replace(/^\0/, ""), files)
		if (skill) items.push(skill)
	}
	// Skills first, each kind by name; a name listed twice keeps the first.
	const seen = new Set<string>()
	const unique = items
		.sort((a, b) => SKILL_ITEM_KINDS.indexOf(a.kind) - SKILL_ITEM_KINDS.indexOf(b.kind) || a.name.localeCompare(b.name))
		.filter((item) => {
			const key = `${item.kind}:${item.name}`
			if (seen.has(key)) return false
			seen.add(key)
			return true
		})
	return {
		name: (typeof manifest?.name === "string" && manifest.name.trim()) || baseName || "skillset",
		description: typeof manifest?.description === "string" ? manifest.description.slice(0, 300) : undefined,
		items: unique,
	}
}

/** The README.txt inside every saved set: what it is and how to add it. */
export function skillsetReadme(manifest: SkillsetManifest): string {
	const lines = [
		`${manifest.name}: a Cline skillset`,
		"",
		...(manifest.description ? [manifest.description, ""] : []),
		SKILLSET_HOW_TO,
		"",
		"New items arrive switched off. Review and turn them on in Rules & workflows › Skills.",
		"",
	]
	for (const kind of SKILL_ITEM_KINDS) {
		const items = manifest.items.filter((item) => item.kind === kind)
		if (!items.length) continue
		lines.push(`${SKILL_ITEM_LABELS[kind]}s:`)
		for (const item of items) {
			lines.push(
				`  - ${kind === "workflow" || kind === "automation" ? "/" : ""}${item.name}${item.description ? `: ${item.description}` : ""}`,
			)
		}
		lines.push("")
	}
	return `${lines.join("\n").trimEnd()}\n`
}
