import type { ModelPick, RoleSettings, WalkthroughAskContext } from "./model-settings"

export type WalkthroughScope = "thread" | "last_turn" | "git" | "authored"

export interface WalkthroughHunk {
	id: string
	fingerprint: string
	fileId: string
	path: string
	header: string
	patch: string
	oldStart: number
	newStart: number
	turnId?: string
	synthetic?: boolean
	/** Authored walkthroughs: the hunk came from the agent (e.g. a merge request), not a local file. No open-diff or revert. */
	external?: boolean
}

export interface WalkthroughStop {
	id: string
	title: string
	prose: string
	/** Free layout only: the turn's full narration behind "Show more". */
	detail?: string
	hunkIds: string[]
	turnId?: string
}

export interface WalkthroughChapter {
	id: string
	title: string
	stops: WalkthroughStop[]
}

/**
 * A short note shown inside a hunk's diff, above the line it explains, to break a long change
 * into readable pieces. "turn" quotes what the agent said right before making that edit (free);
 * "why" is written by Generate.
 */
export interface WalkthroughAnnotation {
	hunkId: string
	/** Index into the hunk's body lines (see hunkBodyLines) the note sits above. */
	line: number
	text: string
	kind: "turn" | "why"
	/** "turn" notes: the turn that made the edit, e.g. "turn3". */
	turnId?: string
}

/** A reviewer's note on a selection inside one hunk (lines are indexes into hunkBodyLines). */
export interface WalkthroughLineNote {
	hunkId: string
	/** First selected line. */
	line: number
	/** Last selected line; absent for a single line. */
	endLine?: number
	/** The exact text selected, when it wasn't whole lines. */
	quote?: string
	note: string
}

/** A hunk patch's lines after its `@@` header, without "\ No newline" markers: what annotations and line notes index. */
export function hunkBodyLines(patch: string): string[] {
	return patch
		.replace(/\n$/, "")
		.split("\n")
		.filter((line) => !line.startsWith("@@") && !line.startsWith("\\"))
}

/** The file line number a body line shows: the new file's for added and unchanged lines, the old file's for removed ones. */
export function hunkLineNumbers(hunk: Pick<WalkthroughHunk, "patch" | "oldStart" | "newStart">): number[] {
	let oldLine = hunk.oldStart
	let newLine = hunk.newStart
	return hunkBodyLines(hunk.patch).map((line) => {
		if (line.startsWith("+")) return newLine++
		if (line.startsWith("-")) return oldLine++
		oldLine++
		return newLine++
	})
}

/** Cline's review notes: four kinds; only "high" severity is marked. */
export type WalkthroughReviewKind = "risk" | "suggestion" | "question" | "nice"

/**
 * A note Cline wrote about the change (separate from the reviewer's own notes and from "why"
 * annotations, which only explain). It points at the whole change (no stopId), a stop, or lines
 * in one hunk (line/endLine index hunkBodyLines, like WalkthroughLineNote).
 */
export interface WalkthroughReviewNote {
	id: string
	kind: WalkthroughReviewKind
	severity?: "high"
	title: string
	text: string
	stopId?: string
	hunkId?: string
	line?: number
	endLine?: number
}

export interface WalkthroughReview {
	summary?: string
	notes: WalkthroughReviewNote[]
}

/** Caps Cline is asked to stay under, enforced when a review is parsed. */
export const REVIEW_NOTES_PER_STOP = 3
export const REVIEW_NOTES_TOTAL = 10

/**
 * The reviewer's answer to one of Cline's notes. Fix and reply go into Send under the note;
 * dismissed notes (and notes left alone) are left out of Send.
 */
export interface WalkthroughReviewResponse {
	fix?: boolean
	reply?: string
	dismissed?: boolean
}

export interface WalkthroughAskTurn {
	question: string
	answer: string
	pick: ModelPick
	context: WalkthroughAskContext
}

/** The Cline review note an Ask why thread is about, as it read when the thread started. */
export type WalkthroughAskReviewNote = Pick<WalkthroughReviewNote, "id" | "kind" | "severity" | "title" | "text">

export interface WalkthroughAskThread {
	id: string
	hunkId: string
	line: number
	endLine: number
	quote?: string
	/** Set when the user asked about one of Cline's review notes; every turn sends it as context. */
	reviewNote?: WalkthroughAskReviewNote
	turns: WalkthroughAskTurn[]
}

export interface WalkthroughAskConfig {
	pick: ModelPick | null
	context: WalkthroughAskContext
	label: string
	unavailable?: string
}

export interface WalkthroughAskRequest extends WalkthroughRequest {
	question: string
	askId?: string
	line?: number
	endLine?: number
	quote?: string
	/** One of Cline's review notes on these lines: the host reads it from the walkthrough and adds it as context. */
	reviewNoteId?: string
}

/** Explicit saved choices win; an unavailable choice must be fixed, never silently replaced. */
export function walkthroughAskPick(
	roles: RoleSettings,
	generated: ModelPick | undefined,
	thread: ModelPick | null,
): ModelPick | null {
	return roles.walkthroughAsk?.pick ?? generated ?? thread
}

export interface ChangeWalkthrough {
	version: 1
	taskId: string
	scope: WalkthroughScope
	fingerprint: string
	source: "fallback" | "generated" | "authored"
	title: string
	focus: string
	chapters: WalkthroughChapter[]
	support: WalkthroughStop[]
	hunks: WalkthroughHunk[]
	/** Notes inside the diff (see WalkthroughAnnotation). */
	annotations?: WalkthroughAnnotation[]
	/** Cline's review notes, when asked for (Generate "Add review notes", or the agent's present_walkthrough). */
	review?: WalkthroughReview
	warnings: string[]
	generationPick?: ModelPick
	askConfig?: WalkthroughAskConfig
	askThreads?: WalkthroughAskThread[]
	profileId?: string
	cacheHit?: boolean
	/** Authored walkthroughs only: the stored document's id within the thread. */
	authoredId?: string
	/** Authored walkthroughs only: where the change lives, e.g. { label: "GitLab MR !128", url }. */
	origin?: WalkthroughOrigin
	/** Set once the agent has revised this walkthrough in place (update_walkthrough). */
	revision?: WalkthroughRevision
	/** Stops a revision removed, so notes left on them can be offered back instead of dropped. */
	retiredStops?: Array<{ id: string; title: string }>
	/** The saved "Round up comments" list for this walkthrough, with the user's edits. */
	roundup?: WalkthroughRoundup
}

/** What the latest in-place update changed. Stop ids that survive keep their notes. */
export interface WalkthroughRevision {
	/** 1 for the first update, then counts up. */
	number: number
	/** The agent's one-line summary of what changed. */
	summary: string
	/** Existing stops whose title, prose or hunks changed. */
	changedStopIds: string[]
	/** Stops the update added. */
	addedStopIds: string[]
	/** Titles of stops the update removed. */
	removedStopTitles: string[]
	/** Whether the title or focus changed. */
	headerChanged: boolean
	/** Stops moved or chapters were renamed (beyond what added and removed explain). */
	reordered?: boolean
	at: number
}

/**
 * The id `update_walkthrough` takes: an authored walkthrough's authoredId, or `local:<scope>` for
 * the page's own changes (saved when the user clicks "Update from chat").
 */
export const localWalkthroughId = (scope: Exclude<WalkthroughScope, "authored">) => `local:${scope}`
export function parseLocalWalkthroughId(id: string | undefined): Exclude<WalkthroughScope, "authored"> | undefined {
	const scope = id?.startsWith("local:") ? id.slice(6) : undefined
	return scope === "thread" || scope === "last_turn" || scope === "git" ? scope : undefined
}

/** Input of the agent's `update_walkthrough` tool: revise an existing walkthrough in place. */
export interface WalkthroughUpdateInput {
	walkthroughId: string
	/** One line: what changed and why, shown to the user above the walkthrough. */
	summary: string
	title?: string
	focus?: string
	/**
	 * The full new structure, in order. A stop with an `id` keeps that stop (and the user's notes on it);
	 * its other fields replace the old ones only when given. Stops left out are removed.
	 */
	chapters?: Array<{
		title: string
		stops: Array<{
			id?: string
			title?: string
			prose?: string
			/** Existing hunk aliases ("h3") this stop shows, replacing its old ones. */
			hunkIds?: string[]
			/** Authored walkthroughs only: new unified-diff hunks to add to this stop. */
			hunks?: Array<{ path: string; patch: string }>
		}>
	}>
	/** Replaces Cline's review notes (same shape as present_walkthrough's review). */
	review?: AuthoredWalkthroughInput["review"]
}

/** One PR review comment in a round-up. Anchors are file line numbers (new side; old side for removed lines). */
export interface WalkthroughRoundupComment {
	id: string
	body: string
	path?: string
	startLine?: number
	endLine?: number
	/** The words it came from (notes, Ask why turns, chat), for "Original". */
	sources: Array<{ kind: "note" | "ask" | "review" | "chat"; label: string; text: string }>
	/** Dropped by the user: kept so it can be restored, never posted. */
	dropped?: boolean
	/** Written or edited by the user. */
	edited?: boolean
}

export interface WalkthroughRoundup {
	comments: WalkthroughRoundupComment[]
	builtAt: number
	/** The diff the comments were anchored on; anchors may be off once it moves. */
	fingerprint: string
	/** Set when Post sent the comments to the thread. */
	postedAt?: number
}

export interface WalkthroughOrigin {
	label: string
	url?: string
}

/**
 * Input of the agent's `present_walkthrough` tool: a walkthrough the agent authored
 * from changes that aren't local (e.g. someone's merge request fetched over MCP).
 * Each hunk patch is unified-diff text (a hunk starting with "@@", or a file diff).
 */
export interface AuthoredWalkthroughInput {
	title: string
	focus?: string
	origin?: WalkthroughOrigin
	chapters: Array<{
		title: string
		stops: Array<{
			title: string
			prose: string
			hunks: Array<{ path: string; patch: string }>
		}>
	}>
	/** Only when the user asked for review notes. Lines are anchored by their exact text, like "why" notes. */
	review?: {
		summary?: string
		notes: Array<{
			kind: WalkthroughReviewKind
			severity?: "high"
			title: string
			text: string
			/** The stop's title; omit for a note on the whole change. */
			stop?: string
			/** With `lines`: the file the lines are in. */
			path?: string
			/** Exact text of the line(s) the note is about, copied from the patch. */
			lines?: string
		}>
	}
}

/** Payload of the `walkthrough_ready` chat row (JSON in ClineMessage.text). */
export interface WalkthroughReadyMessage {
	authoredId: string
	title: string
	origin?: WalkthroughOrigin
	stopCount: number
	fileCount: number
	/** Cline's review notes, for the card's "8 notes · 1 high". */
	reviewCount?: number
	reviewHighCount?: number
	/** update_walkthrough's card: what the update changed. */
	updated?: { revision: number; summary: string; changed: number; added: number; removed: number }
}

export interface WalkthroughNotes {
	stopNotes: Record<string, string>
	lineNotes?: WalkthroughLineNote[]
	overallNote?: string
	/** Answers to Cline's review notes, by note id. */
	reviewResponses?: Record<string, WalkthroughReviewResponse>
}

/** JSON payloads for TaskService's walkthrough RPCs. No file content from the webview is trusted. */
export interface WalkthroughRequest {
	pick?: import("./model-settings").ModelPick
	taskId: string
	scope: WalkthroughScope
	regenerate?: boolean
	fingerprint?: string
	fileId?: string
	hunkId?: string
	confirmed?: boolean
	stopNotes?: Record<string, string>
	lineNotes?: WalkthroughLineNote[]
	overallNote?: string
	reviewResponses?: Record<string, WalkthroughReviewResponse>
	/** Generate: also write review notes (the webview remembers the choice). */
	reviewNotes?: boolean
	/** With scope "authored": which stored walkthrough. */
	authoredId?: string
	/** The revision on screen; a newer one on the host rejects notes meant for the old stops. */
	revision?: number
	/** Get, local scopes: forget Cline's updates and show the original layout again. */
	dropUpdates?: boolean
	/** Update from chat: what the user wants changed (optional). */
	instruction?: string
	/** Round up / Post: the comment list. */
	comments?: WalkthroughRoundupComment[]
}
