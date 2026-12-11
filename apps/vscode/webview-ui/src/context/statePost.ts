import type { ClineMessage, ExtensionState, ExtensionStateUpdate, PaneThreadView } from "@shared/ExtensionMessage"
import { hasRowRefs, isKnownWindowRef, type KnownWindowRef, type RowOrRef, resolveRowRefs, rowsByTs } from "@shared/state-delta"
import type { TranscriptWindowState } from "@shared/transcript-window"
import deepEqual from "fast-deep-equal"

/** The transcript the webview just left: another thread's, about to show as a pane view. */
export interface LeftTranscript {
	threadId: string
	clineMessages: ClineMessage[]
	transcriptWindow?: TranscriptWindowState
}

type WireView = Omit<PaneThreadView, "clineMessages" | "transcriptWindow"> & {
	clineMessages: RowOrRef[]
	transcriptWindow?: TranscriptWindowState | KnownWindowRef
}

/**
 * A state post with its references (see state-delta.ts) put back from what the webview had before it,
 * looked up as the host checked them: the thread's transcript, the transcript just left, its pane view.
 * `missing` says some couldn't be: those rows are left out (a pane view with any missing keeps its
 * previous view) until the host's state is read again.
 */
export function resolveStatePost(
	post: ExtensionStateUpdate,
	previous: Pick<ExtensionState, "clineMessages" | "transcriptWindow" | "paneThreadViews">,
	left?: LeftTranscript,
): { post: ExtensionStateUpdate; missing: boolean } {
	const incomingViews = post.paneThreadViews as WireView[] | undefined
	const rows = post.clineMessages as RowOrRef[] | undefined
	const window = post.transcriptWindow as TranscriptWindowState | KnownWindowRef | undefined
	if (
		!hasRowRefs(rows) &&
		!isKnownWindowRef(window) &&
		!incomingViews?.some((view) => hasRowRefs(view.clineMessages) || isKnownWindowRef(view.transcriptWindow))
	) {
		return { post, missing: false }
	}
	const sources = (threadId: string | undefined) => {
		if (!threadId) return []
		const view = previous.paneThreadViews?.find((entry) => entry.id === threadId)
		return [
			previous.transcriptWindow?.threadId === threadId
				? { rows: previous.clineMessages, window: previous.transcriptWindow }
				: undefined,
			left?.threadId === threadId ? { rows: left.clineMessages, window: left.transcriptWindow } : undefined,
			view ? { rows: view.clineMessages, window: view.transcriptWindow } : undefined,
		]
	}
	// The first source with a row wins, as the host checks them: later lists override earlier ones here.
	const known = (threadId: string | undefined) =>
		rowsByTs(
			...sources(threadId)
				.map((source) => source?.rows)
				.reverse(),
		)
	const knownWindow = (ref: TranscriptWindowState | KnownWindowRef | undefined) =>
		isKnownWindowRef(ref) ? sources(ref.known).find((source) => source?.window)?.window : ref
	let missing = false
	const next: ExtensionStateUpdate = { ...post }
	if (isKnownWindowRef(window)) {
		next.transcriptWindow = knownWindow(window)
		if (!next.transcriptWindow) missing = true
	}
	if (hasRowRefs(rows)) {
		const threadKnown = known(isKnownWindowRef(window) ? window.known : window?.threadId)
		const resolved = resolveRowRefs(rows, threadKnown)
		if (!resolved) missing = true
		next.clineMessages =
			resolved ?? (rows ?? []).flatMap((row) => (typeof row === "number" ? (threadKnown.get(row) ?? []) : [row]))
	}
	if (incomingViews) {
		const views: PaneThreadView[] = []
		for (const view of incomingViews) {
			const resolved = resolveRowRefs(view.clineMessages, known(view.id))
			const viewWindow = knownWindow(view.transcriptWindow)
			if (resolved && (viewWindow || !view.transcriptWindow)) {
				views.push(
					resolved === view.clineMessages && viewWindow === view.transcriptWindow
						? (view as PaneThreadView)
						: { ...view, clineMessages: resolved, transcriptWindow: viewWindow },
				)
			} else missing = true
		}
		next.paneThreadViews = views
	}
	return { post: next, missing }
}

/** The transcript the webview leaves when `post` applies to `previous` (the host keeps the same one). */
export function nextLeftTranscript(
	post: ExtensionStateUpdate,
	previous: Pick<ExtensionState, "clineMessages" | "transcriptWindow">,
	left: LeftTranscript | undefined,
): LeftTranscript | undefined {
	if (!post.clineMessages) return left
	const threadId = post.transcriptWindow?.threadId
	const before = previous.transcriptWindow?.threadId
	if (!threadId) return undefined
	if (before && before !== threadId) {
		return { threadId: before, clineMessages: previous.clineMessages, transcriptWindow: previous.transcriptWindow }
	}
	return left
}

/** Keys whose values come from the transcript's reducer or their own merge, never compared here. */
const OWN_MERGE = new Set<string>(["clineMessages", "turnState", "transcriptWindow", "paneThreadViews", "clearedKeys"])

/**
 * The post with each value equal to the webview's current one replaced by that one, so an unchanged
 * value keeps its identity and nothing that reads it renders again. History items are kept one by one.
 */
export function keepUnchanged(post: ExtensionStateUpdate, previous: ExtensionState): ExtensionStateUpdate {
	const next: Record<string, unknown> = { ...post }
	const before = previous as unknown as Record<string, unknown>
	for (const key of Object.keys(post)) {
		if (OWN_MERGE.has(key)) continue
		const value = next[key]
		const old = before[key]
		if (value === old || old === undefined || value === undefined) continue
		if (key === "taskHistory") {
			next[key] = keepHistoryItems(value as ExtensionState["taskHistory"], old as ExtensionState["taskHistory"])
			continue
		}
		if (deepEqual(value, old)) next[key] = old
	}
	return next as ExtensionStateUpdate
}

function keepHistoryItems(next: ExtensionState["taskHistory"], previous: ExtensionState["taskHistory"]) {
	const byId = new Map(previous.map((item) => [item.id, item]))
	let same = next.length === previous.length
	const items = next.map((item, index) => {
		const old = byId.get(item.id)
		const kept = old && deepEqual(old, item) ? old : item
		if (kept !== previous[index]) same = false
		return kept
	})
	return same ? previous : items
}

/** The state a full post builds on: none, or (when it lists what's gone) the current state without that. */
export function fullPostBase<T extends object>(previous: T, post: ExtensionStateUpdate): Partial<T> {
	if (!post.clearedKeys) return {}
	const base = { ...previous } as Record<string, unknown>
	for (const key of post.clearedKeys) delete base[key]
	return base as Partial<T>
}
