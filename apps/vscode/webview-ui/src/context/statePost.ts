import type { ClineMessage, ExtensionState, ExtensionStateUpdate, PaneThreadView } from "@shared/ExtensionMessage"
import {
	hasRowRefs,
	isKnownWindowRef,
	jsonRev,
	type KnownWindowRef,
	type RowOrRef,
	resolveRowRefs,
	rowsByTs,
} from "@shared/state-delta"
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

// The webview never changes a row or window object it got, so each one's revision is worked out once.
const revs = new WeakMap<object, string>()
function revOf(value: object): string {
	let rev = revs.get(value)
	if (rev === undefined) {
		rev = jsonRev(JSON.stringify(value))
		revs.set(value, rev)
	}
	return rev
}

/**
 * A state post with its references (see state-delta.ts) put back from what the webview had before it,
 * looked up as the host checked them: the thread's transcript, the transcript just left, its pane view.
 * What's found must be the revision the post names. `missing` says some couldn't be: those rows are
 * left out here (a pane view with any missing keeps its previous view), and the webview doesn't apply
 * the post but subscribes again for a full one (see StateSync).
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
	// The window the reference names, at the revision it names, or undefined.
	const knownWindow = (ref: TranscriptWindowState | KnownWindowRef | undefined) => {
		if (!isKnownWindowRef(ref)) return ref
		const found = sources(ref.known).find((source) => source?.window)?.window
		return found && revOf(found) === ref.rev ? found : undefined
	}
	let missing = false
	const next: ExtensionStateUpdate = { ...post }
	delete next.rowRefsRev
	if (isKnownWindowRef(window)) {
		next.transcriptWindow = knownWindow(window)
		if (!next.transcriptWindow) missing = true
	}
	if (hasRowRefs(rows)) {
		const threadKnown = known(isKnownWindowRef(window) ? window.known : window?.threadId)
		const resolved = resolveRowRefs(rows, threadKnown, post.rowRefsRev, revOf)
		if (!resolved) missing = true
		// Rows whose revision isn't certain are left out: the full post that follows brings them.
		next.clineMessages = resolved ?? (rows ?? []).filter((row): row is ClineMessage => typeof row !== "number")
	}
	if (incomingViews) {
		const views: PaneThreadView[] = []
		for (const view of incomingViews) {
			const resolved = resolveRowRefs(view.clineMessages, known(view.id), view.rowRefsRev, revOf)
			const viewWindow = knownWindow(view.transcriptWindow)
			if (resolved && (viewWindow || !view.transcriptWindow)) {
				views.push(
					resolved === view.clineMessages && viewWindow === view.transcriptWindow && view.rowRefsRev === undefined
						? (view as PaneThreadView)
						: { ...withoutRev(view), clineMessages: resolved, transcriptWindow: viewWindow },
				)
			} else missing = true
		}
		next.paneThreadViews = views
	}
	return { post: next, missing }
}

function withoutRev<T extends { rowRefsRev?: string }>(view: T): Omit<T, "rowRefsRev"> {
	if (view.rowRefsRev === undefined) return view
	const { rowRefsRev: _rev, ...rest } = view
	return rest
}

/**
 * Whether a post that sends only the rows that changed (`transcriptOrder` lists them all) counts on a
 * row the webview's transcript doesn't have. Checked once the post applied; a post the reducer dropped
 * (another epoch or thread) counts on nothing.
 */
export function lacksOrderedRows(
	post: Pick<ExtensionStateUpdate, "transcriptOrder" | "epoch" | "transcriptWindow">,
	replica: { epoch: number; transcriptWindow?: TranscriptWindowState; seqByTs: ReadonlyMap<number, number> },
): boolean {
	const order = post.transcriptOrder
	if (!order || post.epoch !== replica.epoch || post.transcriptWindow?.threadId !== replica.transcriptWindow?.threadId) {
		return false
	}
	return order.some((ts) => !replica.seqByTs.has(ts))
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
