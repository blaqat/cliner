import type { ClineMessage, ExtensionState } from "./ExtensionMessage"

/**
 * How a state post avoids resending what the webview already has (see subscribeToState):
 *
 * - A full post (one with `version`) leaves out each key whose value the webview already has, and
 *   lists in `clearedKeys` the keys that are gone. The webview keeps the rest of its state.
 * - A row the webview already has for that thread (same ts, same content), in the transcript, the
 *   transcript it just left or a pane view, goes out as its ts alone, and a transcript window it
 *   already has goes out as `{ known: threadId, rev }`. A focus switch moves a thread between the
 *   transcript and a pane view, so most of it is already there. The webview looks each one up in
 *   that order: the transcript, the one left, the pane view.
 * - The host's idea of what the webview has can be wrong (the webview drops a transcript a newer
 *   epoch has passed). So a list with references carries `rowRefsRev`, the revision of the exact rows
 *   they stand for, and a window reference its `rev`. The webview checks them against what it found:
 *   a different revision is a missing reference, never an older row shown as current.
 */
export type RowOrRef = ClineMessage | number

/** A transcript window the webview already has for the thread (the same JSON), sent as this. */
export interface KnownWindowRef {
	known: string
	/** The window's revision (see jsonRev). */
	rev: string
}

export function isKnownWindowRef(window: unknown): window is KnownWindowRef {
	return !!window && typeof window === "object" && typeof (window as KnownWindowRef).known === "string"
}

/** A 53-bit hash of a JSON string (cyrb53), in base 36. */
export function jsonRev(json: string): string {
	let h1 = 0xdeadbeef
	let h2 = 0x41c6ce57
	for (let index = 0; index < json.length; index++) {
		const code = json.charCodeAt(index)
		h1 = Math.imul(h1 ^ code, 2654435761)
		h2 = Math.imul(h2 ^ code, 1597334677)
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** The revisions of rows, in order, as one revision: what a list's references must resolve to. */
export function rowsRev(revs: readonly string[]): string {
	return jsonRev(revs.join(","))
}

/**
 * Keys a full post always carries: the transcript's (the webview's reducer reads them on every
 * post), the ones with their own "unchanged" rule, and the ones the webview also sets itself.
 */
export const ALWAYS_SENT_KEYS: ReadonlySet<string> = new Set<keyof ExtensionState | "clearedKeys">([
	"version",
	"clineMessages",
	"transcriptOrder",
	"transcriptWindow",
	"epoch",
	"stateVersion",
	"turnState",
	"currentTaskItem",
	"taskHistory",
	"taskHistoryVersion",
	"sessionStatuses",
	"subagentCounts",
	"taskGroups",
	"paneThreadViews",
	"paneThreadIds",
	"autoApprovalSettings",
	"globalClineRulesToggles",
	"localClineRulesToggles",
	"localCursorRulesToggles",
	"localWindsurfRulesToggles",
	"localAgentsRulesToggles",
	"localWorkflowToggles",
	"globalWorkflowToggles",
	"globalSkillsToggles",
	"localSkillsToggles",
	"remoteRulesToggles",
	"remoteWorkflowToggles",
	"shouldShowAnnouncement",
	"userInfo",
	"clearedKeys",
	"rowRefsRev",
])

/**
 * Rows with references put back from `known`; undefined when one isn't there, or when the rows found
 * aren't the revision `rev` says (see rowsRev). `revOf` gives a found row's revision.
 */
export function resolveRowRefs(
	rows: readonly RowOrRef[] | undefined,
	known: ReadonlyMap<number, ClineMessage>,
	rev: string | undefined,
	revOf: (row: ClineMessage) => string,
): ClineMessage[] | undefined {
	if (!rows) return undefined
	let resolved: ClineMessage[] | undefined
	const revs: string[] = []
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]
		if (typeof row !== "number") {
			resolved?.push(row)
			continue
		}
		const found = known.get(row)
		if (!found) return undefined
		revs.push(revOf(found))
		resolved ??= rows.slice(0, index) as ClineMessage[]
		resolved.push(found)
	}
	if (revs.length && (rev === undefined || rowsRev(revs) !== rev)) return undefined
	return resolved ?? (rows as ClineMessage[])
}

/** Whether rows carry references. */
export function hasRowRefs(rows: readonly RowOrRef[] | undefined): boolean {
	return !!rows?.some((row) => typeof row === "number")
}

/** The rows by ts. */
export function rowsByTs(...lists: (readonly ClineMessage[] | undefined)[]): Map<number, ClineMessage> {
	const map = new Map<number, ClineMessage>()
	for (const list of lists) for (const row of list ?? []) map.set(row.ts, row)
	return map
}
