/** Skills, workflows and rules that share a name across places (global and workspace, .cline and .claude…). */

export type DuplicateKind = "skill" | "workflow" | "rule"

export interface NamedItem {
	/** SKILL.md for a skill; the file for a workflow or rule. */
	path: string
	isGlobal: boolean
	enabled: boolean
}

export interface DuplicatePeer extends NamedItem {
	/** Where it lives, for the line under the row: "Workspace .claude/skills". */
	place: string
}

const segments = (filePath: string) => filePath.split(/[\\/]/).filter(Boolean)

/** The name the list shows and the loader goes by: a skill's folder, a workflow's or rule's file without its extension. */
export function itemName(kind: DuplicateKind, filePath: string): string {
	const parts = segments(filePath)
	const name = kind === "skill" ? (parts.at(-2) ?? "") : (parts.at(-1) ?? "")
	return kind === "skill" ? name : name.replace(/\.[^.]+$/, "")
}

/** "Global .agents/skills", "Workspace .clinerules/workflows": the folder holding it, short. */
export function placeOf(kind: DuplicateKind, item: NamedItem): string {
	const parts = segments(item.path)
	const folder = (kind === "skill" ? parts.slice(-4, -2) : parts.slice(-3, -1)).join("/")
	return `${item.isGlobal ? "Global" : "Workspace"} ${folder}`
}

/** For each item that shares its name with another, the others (by the item's path). */
export function findDuplicates(kind: DuplicateKind, items: readonly NamedItem[]): Map<string, DuplicatePeer[]> {
	const byName = new Map<string, NamedItem[]>()
	for (const item of items) {
		const key = itemName(kind, item.path).toLowerCase()
		if (!key) continue
		byName.set(key, [...(byName.get(key) ?? []), item])
	}
	const peers = new Map<string, DuplicatePeer[]>()
	for (const group of byName.values()) {
		if (group.length < 2) continue
		for (const item of group) {
			peers.set(
				item.path,
				group.filter((other) => other.path !== item.path).map((other) => ({ ...other, place: placeOf(kind, other) })),
			)
		}
	}
	return peers
}
