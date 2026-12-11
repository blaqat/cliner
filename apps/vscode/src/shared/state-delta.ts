import type { ClineMessage, ExtensionState } from "./ExtensionMessage"

/**
 * How a state post avoids resending what the webview already has (see subscribeToState):
 *
 * - A full post (one with `version`) leaves out each key whose value the webview already has, and
 *   lists in `clearedKeys` the keys that are gone. The webview keeps the rest of its state.
 * - A row the webview already has for that thread (same ts, same content), in the transcript, the
 *   transcript it just left or a pane view, goes out as its ts alone, and a transcript window it
 *   already has goes out as `{ known: threadId }`. A focus switch moves a thread between the
 *   transcript and a pane view, so most of it is already there. The webview looks each one up in
 *   that order: the transcript, the one left, the pane view.
 */
export type RowOrRef = ClineMessage | number

/** A transcript window the webview already has for the thread (the same JSON), sent as this. */
export interface KnownWindowRef {
	known: string
}

export function isKnownWindowRef(window: unknown): window is KnownWindowRef {
	return !!window && typeof window === "object" && typeof (window as KnownWindowRef).known === "string"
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
])

/** Rows with references put back from `known`; undefined when one isn't there. */
export function resolveRowRefs(
	rows: readonly RowOrRef[] | undefined,
	known: ReadonlyMap<number, ClineMessage>,
): ClineMessage[] | undefined {
	if (!rows) return undefined
	let resolved: ClineMessage[] | undefined
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]
		if (typeof row !== "number") {
			resolved?.push(row)
			continue
		}
		const found = known.get(row)
		if (!found) return undefined
		resolved ??= rows.slice(0, index) as ClineMessage[]
		resolved.push(found)
	}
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
