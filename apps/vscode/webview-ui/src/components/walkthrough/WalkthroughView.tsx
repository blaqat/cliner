import type { ModelPick } from "@shared/model-settings"
import { StringRequest } from "@shared/proto/cline/common"
import type {
	ChangeWalkthrough,
	WalkthroughRoundup as Roundup,
	WalkthroughAskThread,
	WalkthroughHunk,
	WalkthroughOrigin,
	WalkthroughRequest,
	WalkthroughReviewResponse,
	WalkthroughRoundupComment,
	WalkthroughScope,
	WalkthroughStop,
} from "@shared/Walkthrough"
import { parseLocalWalkthroughId } from "@shared/Walkthrough"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { latestMessageTs, startSideThread } from "@/components/chat/chat-view/utils/asideUtils"
import { buildThreadPath } from "@/components/chat/chat-view/utils/threadUtils"
import { handleMenuKeyDown } from "@/components/chat/composer/menuKeyboard"
import { Breadcrumb, type Crumb } from "@/components/chat/task-header/Breadcrumb"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { InlineNotice } from "@/components/common/InlineNotice"
import { LinkButton } from "@/components/common/LinkButton"
import { MENU_ICON_CLASS, MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from "@/components/common/menuStyles"
import { useNavigationHistory } from "@/components/navigation/NavigationHistoryContext"
import { useOneView } from "@/components/oneView/OneViewContext"
import { settingsTargetFromHost } from "@/components/settings/settingsTargets"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import { TaskServiceClient, UiServiceClient } from "@/services/grpc-client"
import { GenerateControl } from "./GenerateControl"
import {
	EMPTY_REVIEW_FILTER,
	groupReviewNotes,
	type PlacedReviewNote,
	placeReviewNotes,
	type ReviewFilter,
	shownByFilter,
} from "./reviewNotes"
import {
	carryOverReview,
	discardUnplacedNotes,
	dropStale,
	type LineRange,
	lineNoteEntry,
	lineNoteKey,
	loadReviewStore,
	loadSeenRevision,
	migrateRegeneratedReview,
	notesToSend,
	parseLineNoteKey,
	type ReviewRecord,
	type ReviewStore,
	recoverUnplacedNotes,
	retireRemovedStopNotes,
	type StopReview,
	saveReviewStore,
	saveSeenRevision,
	stopReviewFor,
	summarizeStale,
	unplacedNotes,
} from "./reviewState"
import {
	type AskBox,
	type AskFromNote,
	type AskOpen,
	askSideThreadPrompt,
	askTranscript,
	type DiffAsk,
	REVIEW_ASK,
} from "./WalkthroughAsk"
import type { LineNotes } from "./WalkthroughDiff"
import { ReviewChip, ReviewNoteCard, type ReviewNoteHandlers, ReviewPanel } from "./WalkthroughReviewNotes"
import { WalkthroughRoundup } from "./WalkthroughRoundup"
import {
	InlineCodeProse,
	NoteEditor,
	NoteQuote,
	type RevertTarget,
	type StopReviewNotes,
	WalkthroughStopCard,
} from "./WalkthroughStopCard"
import { countChanges, EMPTY_FOLDS, type Folds, foldAll, supportSummary, unfoldAll } from "./walkthroughUtils"

const request = (value: WalkthroughRequest) => StringRequest.create({ value: JSON.stringify(value) })
const parse = (response: { value: string }) => JSON.parse(response.value) as ChangeWalkthrough
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`
const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** "Send 2 notes, 1 fix, 1 reply": what one message to the thread carries. */
function sendLabel(sending: { notes: number; fixes: number; replies: number; count: number }) {
	if (!sending.count) return "Send"
	// A note can be both a fix and a reply; the parts still name what goes.
	const parts = [
		sending.notes > 0 && plural(sending.notes, "note"),
		sending.fixes > 0 && counted(sending.fixes, "fix", "fixes"),
		sending.replies > 0 && counted(sending.replies, "reply", "replies"),
	].filter(Boolean)
	return `Send ${parts.join(", ")}`
}

/** Brings what a jump landed on into view and lights it up briefly in the find-match color. */
function flash(element: Element | null | undefined) {
	if (!element) return
	element.scrollIntoView?.({ block: "center", behavior: "smooth" })
	if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
	;(element as HTMLElement).animate?.(
		[{ backgroundColor: "var(--vscode-editor-findMatchHighlightBackground)" }, { backgroundColor: "transparent" }],
		{ duration: 1400, easing: "ease-out" },
	)
}
const openExternal = (url: string) =>
	UiServiceClient.openUrl(StringRequest.create({ value: url })).catch((err) =>
		console.error("Failed to open walkthrough origin:", err),
	)

const SCOPES: { scope: WalkthroughScope; label: string }[] = [
	{ scope: "thread", label: "This thread" },
	{ scope: "last_turn", label: "Last turn" },
	{ scope: "git", label: "Whole git diff" },
]

// While the page is open, the agent may keep editing; re-check the diff after activity settles.
const RECHECK_DELAY_MS = 1200

const EMPTY_HINT: Record<WalkthroughScope, string> = {
	thread: "This thread hasn't changed any files.",
	last_turn: "The last turn didn't change any files.",
	git: "No uncommitted changes in the workspace.",
	authored: "This walkthrough has no changes.",
}

/**
 * `Task › Thread › Walkthrough`: the thread's changes as one long scroll of
 * chapters and stops. Free by default (grouped by turn); Generate and Ask make
 * model calls only when clicked. Notes go to the thread as one message.
 *
 * With `authoredId` the page instead shows one stored agent-authored walkthrough
 * (e.g. a merge request the agent presented): no scope switch, no Generate, and
 * no open-diff/revert — the changes aren't local files.
 */
export default function WalkthroughView({
	taskId,
	authoredId: openedId,
	onDone,
}: {
	taskId: string
	/** An authored walkthrough's id, or `local:<scope>` (an updated walkthrough's card) to open that scope. */
	authoredId?: string
	onDone: () => void
}) {
	const openedScope = parseLocalWalkthroughId(openedId)
	const authoredId = openedScope ? undefined : openedId
	const {
		modelSettings,
		currentTaskItem,
		taskHistory,
		taskGroups,
		navigateToTaskGroup,
		navigateToSettings,
		windowFocused,
		clineMessages,
		transcriptWindow,
	} = useExtensionState()
	const navigation = useNavigationHistory()
	// One view: it sits beside the list, which is home, so no Home crumb and the list toggle leads the header.
	const oneView = useOneView()
	const [scope, setScope] = useState<WalkthroughScope>(openedScope ?? "thread")
	useEffect(() => {
		if (openedScope) setScope(openedScope)
	}, [openedScope])
	// An authoredId pins the page to the stored authored doc; the scope switch is not offered.
	const authored = authoredId !== undefined
	const activeScope: WalkthroughScope = authored ? "authored" : scope
	const [walk, setWalk] = useState<ChangeWalkthrough>()
	const [store, setStore] = useState<ReviewStore>(() => loadReviewStore(taskId, activeScope, authoredId))
	const [loading, setLoading] = useState(true)
	const [generating, setGenerating] = useState(false)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState("")
	// Set when a background check finds a different diff than the one on screen.
	const [moved, setMoved] = useState(false)
	const [pickedModel, setPickedModel] = useState<ModelPick>()
	const generatePick =
		pickedModel ??
		modelSettings?.settings.roles.background.overrides.generate ??
		modelSettings?.settings.roles.background.pick
	// Fold state per scope and layout, kept while the page is open (not persisted).
	const [foldsByWalk, setFoldsByWalk] = useState<Record<string, Folds>>({})
	const [overallOpen, setOverallOpen] = useState(false)
	const [menuOpen, setMenuOpen] = useState(false)
	// One note box at a time: a stop's (N opens it) or a line's (＋ beside the line).
	const [editingStopId, setEditingStopId] = useState<string>()
	// The selection whose note box is open: its hunk, lines and the exact text picked.
	const [editingLine, setEditingLine] = useState<{ fingerprint: string } & LineRange & { quote?: string }>()
	// The open Ask why box for a new question (one on the page): its hunk (by id, as an authored
	// walkthrough can show one hunk twice) and lines. Each box gets a new id.
	const [askingLine, setAskingLine] = useState<{ hunkId: string } & AskBox>()
	const askIds = useRef(0)
	// Cline's review notes: Generate's "Add review notes" (remembered), the kind filter and what's open.
	// Applies to the next Generate only: notes depend on what's asked for, so the choice isn't remembered.
	const [reviewNotesOn, setReviewNotesOn] = useState(false)
	const [reviewFilter, setReviewFilter] = useState<ReviewFilter>(EMPTY_REVIEW_FILTER)
	const [openCallouts, setOpenCallouts] = useState<Record<string, boolean>>({})
	const [openStopNotes, setOpenStopNotes] = useState<Record<string, boolean>>({})
	const [activeReviewId, setActiveReviewId] = useState<string>()
	const [replyingId, setReplyingId] = useState<string>()
	const [reveals, setReveals] = useState<Record<string, number>>({})
	// Update from chat: the optional "what to change" box, open under the header.
	const [updateOpen, setUpdateOpen] = useState(false)
	const [updateText, setUpdateText] = useState("")
	const [seenRevision, setSeenRevision] = useState(() => loadSeenRevision(taskId, activeScope, authoredId))
	const [roundingUp, setRoundingUp] = useState(false)
	const scroller = useRef<HTMLDivElement>(null)
	// The stop J/K last moved to; cleared when the user scrolls, so keys follow what's on screen.
	const keyedStop = useRef<string>()
	const sequence = useRef(0)
	// Generate finishes long after it starts; it must merge into the latest notes, not a stale render's.
	const storeRef = useRef(store)
	storeRef.current = store
	// Which store `store` is now; an answer can land after the page has moved to another one.
	const liveStore = useRef({ taskId, scope: activeScope, authoredId })
	liveStore.current = { taskId, scope: activeScope, authoredId }

	const fetchFree = useCallback(
		async (forScope: WalkthroughScope) =>
			parse(await TaskServiceClient.getChangeWalkthrough(request({ taskId, scope: forScope, authoredId }))),
		[taskId, authoredId],
	)

	const persist = useCallback(
		(next: ReviewStore) => {
			storeRef.current = next
			saveReviewStore(taskId, activeScope, authoredId, next)
			setStore(next)
		},
		[taskId, activeScope, authoredId],
	)
	/** Notes on stops Cline's update removed wait in the banner instead of disappearing. */
	const settleRetired = (next: ChangeWalkthrough) => {
		const settled = retireRemovedStopNotes(storeRef.current, next)
		if (settled !== storeRef.current) persist(settled)
	}

	// Each scope (and each authored doc) has its own walkthrough and review state.
	// biome-ignore lint/correctness/useExhaustiveDependencies: settleRetired follows the same store
	useEffect(() => {
		const id = ++sequence.current
		setWalk(undefined)
		setMoved(false)
		setError("")
		setLoading(true)
		const loaded = loadReviewStore(taskId, activeScope, authoredId)
		storeRef.current = loaded
		setStore(loaded)
		setSeenRevision(loadSeenRevision(taskId, activeScope, authoredId))
		setUpdateOpen(false)
		fetchFree(activeScope)
			.then((next) => {
				if (id !== sequence.current) return
				settleRetired(next)
				setWalk(next)
			})
			.catch((err) => id === sequence.current && setError(message(err)))
			.finally(() => id === sequence.current && setLoading(false))
		return () => {
			sequence.current++
		}
	}, [taskId, activeScope, authoredId, fetchFree])

	// biome-ignore lint/correctness/useExhaustiveDependencies: settleRetired reads the live store
	const checkMoved = useCallback(async () => {
		if (!walk) return
		const id = sequence.current
		try {
			const next = await fetchFree(activeScope)
			if (id !== sequence.current) return
			if (next.fingerprint !== walk.fingerprint) setMoved(true)
			else if ((next.revision?.number ?? 0) !== (walk.revision?.number ?? 0)) {
				// Cline updated this walkthrough in place: its stops keep their notes, so show it now.
				settleRetired(next)
				setWalk(next)
			}
		} catch {
			// A failed background check changes nothing on screen.
		}
	}, [walk, activeScope, fetchFree])

	const messageCount = (clineMessages?.length ?? 0) + (transcriptWindow?.start ?? 1) - 1
	const firstCheck = useRef(true)
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-check on focus and on new thread activity only
	useEffect(() => {
		if (firstCheck.current) {
			firstCheck.current = false
			return
		}
		if (!walk || loading || busy || generating || moved || windowFocused === false) return
		const timer = setTimeout(() => void checkMoved(), RECHECK_DELAY_MS)
		return () => clearTimeout(timer)
	}, [windowFocused, messageCount])

	const run = async (operation: () => Promise<void>): Promise<boolean> => {
		setBusy(true)
		setError("")
		try {
			await operation()
			return true
		} catch (err) {
			const text = message(err)
			setError(text)
			if (/changes moved/i.test(text)) void checkMoved()
			return false
		} finally {
			setBusy(false)
		}
	}

	const refresh = () =>
		run(async () => {
			const id = ++sequence.current
			const next = await fetchFree(activeScope)
			if (id !== sequence.current) return
			setWalk(next)
			setMoved(false)
			persist(retireRemovedStopNotes(dropStale(storeRef.current, next.fingerprint), next))
		})

	/** Local scopes: forget Cline's updates. Notes on stops that don't come back wait in the banner. */
	const dropUpdates = () =>
		run(async () => {
			if (!walk) return
			const id = ++sequence.current
			const next = parse(
				await TaskServiceClient.getChangeWalkthrough(request({ taskId, scope: activeScope, dropUpdates: true })),
			)
			if (id !== sequence.current) return
			const before = [...walk.chapters.flatMap((chapter) => chapter.stops), ...walk.support]
			persist(
				retireRemovedStopNotes(dropStale(storeRef.current, next.fingerprint), {
					...next,
					retiredStops: before.map((stop) => ({ id: stop.id, title: stop.title })),
				}),
			)
			setWalk(next)
			setMoved(false)
		})

	const generate = async () => {
		if (!walk || !generatePick) return
		const regenerate = walk.source === "generated"
		setGenerating(true)
		setReviewNotesOn(false)
		setError("")
		try {
			const id = ++sequence.current
			const next = parse(
				await TaskServiceClient.generateChangeWalkthrough(
					request({
						taskId,
						scope: activeScope,
						fingerprint: walk.fingerprint,
						pick: generatePick,
						regenerate,
						...(reviewNotesOn ? { reviewNotes: true } : {}),
					}),
				),
			)
			if (id !== sequence.current) return
			// A regenerated layout reuses stop ids for different stops: notes follow their
			// stop where one matches, and the rest wait in the banner (never dropped).
			if (regenerate) persist(migrateRegeneratedReview(storeRef.current, walk, next))
			setWalk(next)
			setMoved(false)
			setReviewNotesOn(false)
		} catch (err) {
			setError(message(err))
		} finally {
			setGenerating(false)
		}
	}

	const review: StopReview = walk ? stopReviewFor(store, walk) : { notes: {}, reviewed: {} }
	const record: ReviewRecord = walk ? (store[walk.fingerprint] ?? {}) : {}
	const overallNote = record.overallNote ?? ""

	/** Ask instead was answered: its note goes, from the store it was saved in, if it still reads what was asked. */
	const removeAskedNote = (from: AskFromNote, question: string) => {
		if (!from.origin || question !== from.question) return
		const { taskId: task, scope: where, authoredId: doc, walk: fingerprint, key } = from.origin
		const live = liveStore.current
		const isLive = live.taskId === task && live.scope === where && live.authoredId === doc
		const source = isLive ? storeRef.current : loadReviewStore(task, where, doc)
		const current = source[fingerprint]
		const entry = current?.lineNotes?.[key]
		if (!current || entry === undefined || lineNoteEntry(entry).note !== from.text) return
		const { [key]: _asked, ...lineNotes } = current.lineNotes ?? {}
		const next = { ...source, [fingerprint]: { ...current, lineNotes } }
		saveReviewStore(task, where, doc, next)
		if (isLive) {
			storeRef.current = next
			setStore(next)
		}
	}
	const openAsk = (hunk: WalkthroughHunk, open: AskOpen) => {
		const fromNote = open.fromNote &&
			walk && {
				...open.fromNote,
				origin: { taskId, scope: activeScope, authoredId, walk: walk.fingerprint, key: lineNoteKey(hunk, open) },
			}
		setAskingLine({ ...open, ...(fromNote ? { fromNote } : {}), hunkId: hunk.id, id: ++askIds.current })
	}

	const updateRecord = (change: (current: ReviewRecord) => ReviewRecord) => {
		if (!walk) return
		persist({ ...storeRef.current, [walk.fingerprint]: change(storeRef.current[walk.fingerprint] ?? {}) })
	}
	const updateStop = (stopId: string, change: Partial<{ note: string; reviewed: boolean }>) =>
		updateRecord((current) => {
			const stops = walk ? (current[walk.source] ?? { notes: {}, reviewed: {} }) : { notes: {}, reviewed: {} }
			const next: StopReview = {
				notes: change.note === undefined ? stops.notes : { ...stops.notes, [stopId]: change.note },
				reviewed: change.reviewed === undefined ? stops.reviewed : { ...stops.reviewed, [stopId]: change.reviewed },
			}
			return walk ? { ...current, [walk.source]: next } : current
		})

	// Note ids belong to one review; a new document starts with nothing open. A new Ask why answer
	// keeps the document (and its review), so the note it's about stays open above it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset whenever the document changes
	useEffect(() => {
		setOpenCallouts({})
		setOpenStopNotes({})
		setActiveReviewId(undefined)
		setReplyingId(undefined)
		setAskingLine(undefined)
	}, [walk?.fingerprint, walk?.source, walk?.review])
	const placed = useMemo(() => placeReviewNotes(walk), [walk])
	const reviewGroups = useMemo(() => (walk ? groupReviewNotes(walk, placed) : []), [walk, placed])
	const reviewShown = placed.filter((note) => shownByFilter(reviewFilter, note))
	const responses = record.reviewResponses ?? {}
	const respond = (id: string, change: Partial<WalkthroughReviewResponse>) =>
		updateRecord((current) => {
			const merged = { ...current.reviewResponses?.[id], ...change }
			const next: WalkthroughReviewResponse = {
				...(merged.fix ? { fix: true } : {}),
				...(merged.reply ? { reply: merged.reply } : {}),
				...(merged.dismissed ? { dismissed: true } : {}),
			}
			const { [id]: _old, ...rest } = current.reviewResponses ?? {}
			const all = Object.keys(next).length ? { ...rest, [id]: next } : rest
			return { ...current, reviewResponses: Object.keys(all).length ? all : undefined }
		})
	const reviewHandlers: ReviewNoteHandlers = {
		response: (id) => responses[id],
		respond,
		replying: replyingId,
		onReplying: (id) => {
			setReplyingId(id)
			if (id) {
				setEditingStopId(undefined)
				setEditingLine(undefined)
			}
		},
		askWhy: (note) => askAboutReviewNote(note, true),
	}
	const reviewCard = (note: PlacedReviewNote, className?: string, handlers = reviewHandlers) =>
		walk && <ReviewNoteCard className={className} handlers={handlers} placed={note} walk={walk} />
	const highOpen = reviewShown.filter((note) => note.note.severity === "high" && !responses[note.note.id]?.dismissed).length

	const foldKey = walk ? `${activeScope}:${authoredId ?? ""}:${walk.source}` : ""
	const folds = foldsByWalk[foldKey] ?? EMPTY_FOLDS
	const setFolds = (change: (current: Folds) => Folds) =>
		setFoldsByWalk((all) => ({ ...all, [foldKey]: change(all[foldKey] ?? EMPTY_FOLDS) }))
	const toggleChapter = (chapterId: string) =>
		setFolds((current) => ({
			...current,
			collapsedChapters: { ...current.collapsedChapters, [chapterId]: !current.collapsedChapters[chapterId] },
		}))
	const collapseAll = () => walk && setFolds(() => foldAll(walk))
	const expandAll = () => setFolds(unfoldAll)

	const input = walk
		? { taskId, scope: activeScope, fingerprint: walk.fingerprint, authoredId, revision: walk.revision?.number ?? 0 }
		: undefined
	const actions = {
		busy: busy || generating || moved,
		hunkOpen: (hunk: WalkthroughHunk) => !folds.collapsedHunks[hunk.fingerprint],
		toggleHunk: (hunk: WalkthroughHunk) =>
			setFolds((current) => ({
				...current,
				collapsedHunks: { ...current.collapsedHunks, [hunk.fingerprint]: !current.collapsedHunks[hunk.fingerprint] },
			})),
		annotations: (hunk: WalkthroughHunk) => (walk?.annotations ?? []).filter((annotation) => annotation.hunkId === hunk.id),
		ask: (hunk: WalkthroughHunk): DiffAsk => ({
			config: walk?.askConfig && {
				...walk.askConfig,
				unavailable:
					walk.askConfig.unavailable ??
					(walk.askConfig.pick && modelSettings?.availability[walk.askConfig.pick.modelId]?.available === false
						? modelSettings.availability[walk.askConfig.pick.modelId].reason
						: undefined),
			},
			threads: (walk?.askThreads ?? []).filter((thread) => thread.hunkId === hunk.id),
			open: askingLine?.hunkId === hunk.id ? askingLine : undefined,
			onOpen: (open) => openAsk(hunk, open),
			onUpdate: (id, change) =>
				setAskingLine((current) => (current?.id !== id ? current : change && { ...current, ...change })),
			onAnswered: (box, question) => box.fromNote && removeAskedNote(box.fromNote, question),
			disabledReason: moved ? "Changes moved. Refresh the walkthrough before asking." : undefined,
			openSettings: () => {
				const target = walk?.askConfig?.pick && modelSettings?.availability[walk.askConfig.pick.modelId]?.target
				navigateToSettings(target ? settingsTargetFromHost(target) : "role:walkthroughAsk")
			},
			refresh: () => void refresh(),
			// The walkthrough's own thread forks; a subagent's or a side thread's doesn't.
			openAsSideThread:
				currentTaskItem?.id === taskId && !currentTaskItem.isSubagent && !currentTaskItem.parentTaskId
					? async (thread) => {
							const messageTs = latestMessageTs(clineMessages ?? [])
							if (messageTs === undefined) throw new Error("This thread has no messages to start from yet.")
							await startSideThread({ taskId, messageTs, text: askSideThreadPrompt(hunk.path, thread) })
							onDone()
						}
					: undefined,
			ask: async (range, question, askId) => {
				if (!walk) return false
				const id = sequence.current
				const result = await TaskServiceClient.askWalkthrough(
					StringRequest.create({
						value: JSON.stringify({
							taskId,
							scope: activeScope,
							authoredId,
							fingerprint: walk.fingerprint,
							hunkId: hunk.id,
							line: range.start,
							endLine: range.end,
							quote: range.quote,
							...(range.reviewNote ? { reviewNoteId: range.reviewNote.id } : {}),
							question,
							askId,
						}),
					}),
				)
				const thread = JSON.parse(result.value) as WalkthroughAskThread
				if (id !== sequence.current) return false
				setWalk((current) =>
					current?.fingerprint === walk.fingerprint
						? {
								...current,
								askThreads: [...(current.askThreads ?? []).filter((item) => item.id !== thread.id), thread],
							}
						: current,
				)
				return true
			},
			isAdded: (thread) =>
				lineNoteEntry(record.lineNotes?.[lineNoteKey(hunk, { start: thread.line, end: thread.endLine })]).note.includes(
					askTranscript(thread),
				),
			addToSend: (thread) =>
				updateRecord((current) => {
					const key = lineNoteKey(hunk, { start: thread.line, end: thread.endLine })
					const existing = lineNoteEntry(current.lineNotes?.[key])
					return {
						...current,
						lineNotes: {
							...current.lineNotes,
							[key]: {
								...existing,
								note: [existing.note.trim(), askTranscript(thread)].filter(Boolean).join("\n\n"),
							},
						},
					}
				}),
		}),
		lineNotes: (hunk: WalkthroughHunk): LineNotes => ({
			list: Object.entries(record.lineNotes ?? {}).flatMap(([key, value]) => {
				const range = parseLineNoteKey(key)
				return range?.fingerprint === hunk.fingerprint ? [{ ...range, ...lineNoteEntry(value) }] : []
			}),
			set: (range, note, quote) =>
				updateRecord((current) => ({
					...current,
					lineNotes: { ...current.lineNotes, [lineNoteKey(hunk, range)]: { note, ...(quote ? { quote } : {}) } },
				})),
			editing: editingLine?.fingerprint === hunk.fingerprint ? editingLine : undefined,
			onEdit: (range) => {
				setEditingLine(range && { fingerprint: hunk.fingerprint, ...range })
				if (range) {
					setEditingStopId(undefined)
					setReplyingId(undefined)
				}
			},
		}),
		review: (hunk: WalkthroughHunk) =>
			walk?.review
				? {
						notes: reviewShown.filter((note) => note.hunkId === hunk.id),
						isOpen: (id: string) => !!openCallouts[id],
						isDismissed: (id: string) => !!responses[id]?.dismissed,
						onMarker: (ids: string[]) => {
							const opening = !ids.some((id) => openCallouts[id])
							setOpenCallouts((current) => ({ ...current, ...Object.fromEntries(ids.map((id) => [id, opening])) }))
							// The panel highlights the note too, so the list and the code agree.
							setActiveReviewId(opening ? ids[0] : undefined)
						},
						// In the diff the note is already in view: Ask why opens right under it.
						renderCallout: (note: PlacedReviewNote) =>
							reviewCard(note, "rounded-none", {
								...reviewHandlers,
								askWhy: (placed) => askAboutReviewNote(placed, false),
							}),
					}
				: undefined,
		openDiff: (fileId: string) => {
			if (input) void run(async () => void (await TaskServiceClient.openWalkthroughDiff(request({ ...input, fileId }))))
		},
		revert: (target: RevertTarget) =>
			run(async () => {
				if (!input || !walk) return
				const id = ++sequence.current
				const next = parse(
					await TaskServiceClient.revertWalkthroughChange(request({ ...input, ...target, confirmed: true })),
				)
				if (id !== sequence.current) return
				// The revert is the user's own move: keep what still maps onto the new stops.
				persist(carryOverReview(store, walk, next))
				setWalk(next)
				setMoved(false)
			}),
	}

	const sending = notesToSend(walk ?? EMPTY_WALK, review, overallNote, record.lineNotes, record.reviewResponses)
	const send = () =>
		run(async () => {
			if (!input || !walk || !sending.count) return
			await TaskServiceClient.sendWalkthroughNotes(
				request({
					...input,
					stopNotes: sending.stopNotes,
					lineNotes: sending.lineNotes,
					overallNote: sending.overallNote,
					...(sending.reviewResponses ? { reviewResponses: sending.reviewResponses } : {}),
				}),
			)
			// Sent notes now live in the thread; reviewed marks and dismissals stay.
			const dismissed = Object.fromEntries(
				Object.entries(record.reviewResponses ?? {})
					.filter(([, response]) => response.dismissed)
					.map(([id]) => [id, { dismissed: true }]),
			)
			updateRecord((current) => ({
				...current,
				overallNote: undefined,
				lineNotes: undefined,
				reviewResponses: Object.keys(dismissed).length ? dismissed : undefined,
				[walk.source]: { notes: {}, reviewed: current[walk.source]?.reviewed ?? {} },
			}))
			onDone()
		})

	/** Update from chat: Cline revises this walkthrough in place from the thread's discussion. */
	const requestUpdate = () =>
		run(async () => {
			if (!input) return
			await TaskServiceClient.requestWalkthroughUpdate(request({ ...input, instruction: updateText.trim() || undefined }))
			setUpdateOpen(false)
			setUpdateText("")
			onDone()
		})

	/** Round up comments: one model call; the saved list comes back with the walkthrough later. */
	const roundUp = async () => {
		if (!input || !walk) return
		const id = sequence.current
		setRoundingUp(true)
		setError("")
		try {
			const roundup = JSON.parse(
				(
					await TaskServiceClient.roundUpWalkthrough(
						request({
							...input,
							stopNotes: sending.stopNotes,
							lineNotes: sending.lineNotes,
							overallNote: sending.overallNote,
							...(sending.reviewResponses ? { reviewResponses: sending.reviewResponses } : {}),
						}),
					)
				).value,
			) as Roundup
			if (id === sequence.current) setWalk((current) => current && { ...current, roundup })
		} catch (err) {
			setError(message(err))
		} finally {
			setRoundingUp(false)
		}
	}
	const roundupRequest = () => ({ taskId, scope: activeScope, authoredId, fingerprint: walk?.fingerprint })
	const saveRoundup = (comments: WalkthroughRoundupComment[]) =>
		TaskServiceClient.saveWalkthroughRoundup(request({ ...roundupRequest(), comments })).catch((err) =>
			setError(`Couldn't save the PR comments: ${message(err)}`),
		)
	const postRoundup = (comments: WalkthroughRoundupComment[]) =>
		run(async () => {
			const roundup = JSON.parse(
				(await TaskServiceClient.postWalkthroughRoundup(request({ ...roundupRequest(), comments }))).value,
			) as Roundup
			setWalk((current) => current && { ...current, roundup })
			onDone()
		})
	const scrollToRoundup = () =>
		requestAnimationFrame(() =>
			scroller.current
				?.querySelector('[data-testid="walkthrough-roundup"]')
				?.scrollIntoView?.({ block: "start", behavior: "smooth" }),
		)

	const crumbs = useMemo((): Crumb[] => {
		const path = buildThreadPath(currentTaskItem, taskHistory ?? [])
		const thread = path.threads[path.threads.length - 1]
		const groupId = path.taskGroupId
		return [
			...(oneView.enabled
				? []
				: [
						{
							id: "home",
							kind: "home" as const,
							label: "Home",
							onSelect: () => (navigation ? navigation.navigate({ kind: "home" }) : onDone()),
						},
					]),
			...(groupId
				? [
						{
							id: `task:${groupId}`,
							kind: "task" as const,
							label: taskGroups?.find((group) => group.id === groupId)?.title ?? "Task",
							onSelect: () => navigateToTaskGroup(groupId),
						},
					]
				: []),
			...path.threads.slice(0, -1).map((ancestor) => ({
				id: ancestor.id,
				kind: "thread" as const,
				label: ancestor.title,
				sub: ancestor.sub,
				onSelect: () => navigation?.navigate({ kind: "thread", id: ancestor.id }),
			})),
			{ id: taskId, kind: "thread", label: thread?.title || "Thread", sub: thread?.sub, onSelect: onDone },
			{
				id: `walkthrough:${taskId}${authoredId ? `:${authoredId}` : ""}`,
				kind: "page",
				label: "Walkthrough",
			},
		]
	}, [currentTaskItem, taskHistory, taskGroups, taskId, authoredId, navigation, navigateToTaskGroup, onDone, oneView.enabled])

	const mainStops = walk?.chapters.flatMap((chapter) => chapter.stops) ?? []
	// What Cline's latest update changed, until the user dismisses it.
	const revision = walk?.revision && walk.revision.number > seenRevision ? walk.revision : undefined
	const changeOf = (stop: WalkthroughStop): "updated" | "new" | undefined =>
		revision?.addedStopIds.includes(stop.id) ? "new" : revision?.changedStopIds.includes(stop.id) ? "updated" : undefined
	const dismissRevision = () => {
		if (!walk?.revision) return
		saveSeenRevision(taskId, activeScope, authoredId, walk.revision.number)
		setSeenRevision(walk.revision.number)
	}
	const jumpToChange = () => {
		const first = mainStops.find((stop) => changeOf(stop))
		if (!first) return
		const chapter = walk?.chapters.find((c) => c.stops.some((stop) => stop.id === first.id))
		if (chapter && folds.collapsedChapters[chapter.id]) toggleChapter(chapter.id)
		setReveals((current) => ({ ...current, [first.id]: (current[first.id] ?? 0) + 1 }))
		scrollToStop(first.id)
	}
	// Why Update from chat and Round up can't run right now (the page shows it).
	const actionBlocked = moved ? "Changes moved. Refresh the walkthrough first." : undefined
	// Why Send is off: dismissed and untouched review notes stay out of it.
	const nothingToSend = placed.length ? "Fix, reply or add a note to send" : "Add a note to send"
	const reviewedCount = mainStops.filter((stop) => review.reviewed[stop.id]).length
	const supportHunks = walk?.support.reduce((sum, stop) => sum + stop.hunkIds.length, 0) ?? 0
	const stale = walk ? summarizeStale(store, walk.fingerprint) : { notes: 0, reviewed: 0 }
	const showMoved = moved || stale.notes + stale.reviewed > 0
	const unplaced = walk ? unplacedNotes(store, walk.fingerprint) : []
	// Numbered up front so a collapsed chapter doesn't renumber the ones after it.
	const stopNumbers = new Map(mainStops.map((stop, index) => [stop.id, index + 1]))
	const fileCount = walk ? new Set(walk.hunks.map((h) => h.fileId)).size : 0
	const totals = (walk?.hunks ?? [])
		.filter((hunk) => !hunk.synthetic)
		.reduce(
			(sum, hunk) => {
				const counts = countChanges(hunk.patch)
				return { added: sum.added + counts.added, removed: sum.removed + counts.removed }
			},
			{ added: 0, removed: 0 },
		)
	const allCollapsed = !!walk?.chapters.length && walk.chapters.every((chapter) => folds.collapsedChapters[chapter.id])
	const complete = mainStops.length > 0 && reviewedCount === mainStops.length
	// Narrative stops can carry no hunks (authored walkthroughs allow it); the page still has content.
	const contentful = !!walk && (walk.hunks.length > 0 || mainStops.length > 0)

	const lineNoteCount = (stop: WalkthroughStop) =>
		(walk?.hunks ?? [])
			.filter((hunk) => stop.hunkIds.includes(hunk.id))
			.reduce(
				(sum, hunk) =>
					sum +
					Object.entries(record.lineNotes ?? {}).filter(
						([key, value]) =>
							lineNoteEntry(value).note.trim() && parseLineNoteKey(key)?.fingerprint === hunk.fingerprint,
					).length,
				0,
			)

	// Every stop on the page in order, support last (what J/K walk through).
	const pageStops = [...mainStops, ...(folds.supportOpen ? (walk?.support ?? []) : [])]
	const scrollToStop = (stopId: string) => {
		keyedStop.current = stopId
		// After the fold re-renders, so the next stop lands where the reviewed one was.
		requestAnimationFrame(() =>
			scroller.current
				?.querySelector(`[data-stop-id="${CSS.escape(stopId)}"]`)
				?.scrollIntoView?.({ block: "start", behavior: "smooth" }),
		)
	}
	const nextUnreviewed = (after?: string) => {
		const start = after ? mainStops.findIndex((stop) => stop.id === after) + 1 : 0
		return [...mainStops.slice(start), ...mainStops.slice(0, start)].find(
			(stop) => stop.id !== after && !review.reviewed[stop.id],
		)
	}
	const markReviewed = (stopId: string, reviewed: boolean) => {
		updateStop(stopId, { reviewed })
		if (editingStopId === stopId) setEditingStopId(undefined)
		const next = reviewed ? nextUnreviewed(stopId) : undefined
		if (next) {
			// Its chapter may be folded.
			const chapter = walk?.chapters.find((c) => c.stops.some((stop) => stop.id === next.id))
			if (chapter && folds.collapsedChapters[chapter.id]) toggleChapter(chapter.id)
			scrollToStop(next.id)
		}
	}

	/** From Cline's review: open the note at its line (or on its stop) and bring it into view. */
	const jumpToReviewNote = (note: PlacedReviewNote) => {
		const stopId = note.stopId
		if (!walk || !stopId) return
		const id = note.note.id
		const chapter = walk.chapters.find((c) => c.stops.some((stop) => stop.id === stopId))
		if (chapter && folds.collapsedChapters[chapter.id]) toggleChapter(chapter.id)
		if (!chapter) setFolds((current) => ({ ...current, supportOpen: true }))
		const hunk = note.hunkId ? walk.hunks.find((h) => h.id === note.hunkId) : undefined
		if (hunk && folds.collapsedHunks[hunk.fingerprint])
			setFolds((current) => ({ ...current, collapsedHunks: { ...current.collapsedHunks, [hunk.fingerprint]: false } }))
		if (hunk) setOpenCallouts((current) => ({ ...current, [id]: true }))
		else setOpenStopNotes((current) => ({ ...current, [stopId]: true }))
		setReveals((current) => ({ ...current, [stopId]: (current[stopId] ?? 0) + 1 }))
		setActiveReviewId(id)
		keyedStop.current = stopId
		// After the folds and the reveal render.
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				const root = scroller.current
				const stop = root?.querySelector(`[data-stop-id="${CSS.escape(stopId)}"]`)
				flash(
					hunk
						? root?.querySelector(`[data-review-callout="${CSS.escape(id)}"]`)
						: stop?.querySelector(`[data-review-note="${CSS.escape(id)}"]`),
				)
			}),
		)
	}

	/** Ask why about one of Cline's line notes: the Ask box opens under the note, starting with a question for its kind. */
	const askAboutReviewNote = (placed: PlacedReviewNote, jump: boolean) => {
		const hunk = walk?.hunks.find((candidate) => candidate.id === placed.hunkId)
		if (!hunk || placed.line === undefined) return
		const { id, kind, severity, title, text } = placed.note
		setEditingLine(undefined)
		setReplyingId(undefined)
		openAsk(hunk, {
			start: placed.line,
			end: placed.endLine ?? placed.line,
			reviewNote: { id, kind, ...(severity ? { severity } : {}), title, text },
			question: REVIEW_ASK[kind],
		})
		if (jump) jumpToReviewNote(placed)
	}

	const stopReview = (stop: WalkthroughStop): StopReviewNotes | undefined => {
		if (!walk?.review || reviewFilter.all) return undefined
		const here = reviewShown.filter((note) => note.stopId === stop.id)
		if (!here.length) return undefined
		return {
			stopNotes: here.filter((note) => !note.hunkId),
			openCount: here.filter((note) => !responses[note.note.id]?.dismissed).length,
			open: !!openStopNotes[stop.id],
			onToggle: () => setOpenStopNotes((current) => ({ ...current, [stop.id]: !current[stop.id] })),
			renderNote: (note) => reviewCard(note),
		}
	}

	const renderStop = (stop: WalkthroughStop, numbered: boolean) => (
		<WalkthroughStopCard
			actions={actions}
			change={changeOf(stop)}
			editing={editingStopId === stop.id}
			key={stop.id}
			lineNoteCount={lineNoteCount(stop)}
			note={review.notes[stop.id] ?? ""}
			number={numbered ? stopNumbers.get(stop.id) : undefined}
			onEditing={(open) => {
				setEditingStopId(open ? stop.id : undefined)
				if (open) {
					setEditingLine(undefined)
					setReplyingId(undefined)
				}
			}}
			onNote={(note) => updateStop(stop.id, { note })}
			onReviewed={(reviewed) => markReviewed(stop.id, reviewed)}
			reveal={reveals[stop.id]}
			review={stopReview(stop)}
			reviewed={!!review.reviewed[stop.id]}
			stop={stop}
			walk={walk as ChangeWalkthrough}
		/>
	)

	/** The stop keys act on: the one J/K moved to, else the first one still on screen. */
	const currentStopId = (): string | undefined => {
		if (keyedStop.current && pageStops.some((stop) => stop.id === keyedStop.current)) return keyedStop.current
		const top = scroller.current?.getBoundingClientRect().top ?? 0
		const elements = [...(scroller.current?.querySelectorAll<HTMLElement>("[data-stop-id]") ?? [])]
		const visible = elements.find((element) => element.getBoundingClientRect().bottom > top + 8)
		return visible?.dataset.stopId ?? pageStops[0]?.id
	}

	// J/K move between stops, R marks the current one reviewed, N notes it, Esc goes back to the thread.
	const keys = useRef<(event: KeyboardEvent) => void>(() => {})
	keys.current = (event: KeyboardEvent) => {
		if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || menuOpen) return
		const target = event.target instanceof Element ? event.target : null
		if (
			target?.closest(
				"input, textarea, select, [contenteditable='true'], [role='menu'], [role='dialog'], [data-radix-popper-content-wrapper]",
			)
		)
			return
		const key = event.key.toLowerCase()
		if (key === "escape") {
			event.preventDefault()
			onDone()
			return
		}
		if (!pageStops.length || !["j", "k", "r", "n"].includes(key)) return
		event.preventDefault()
		const current = currentStopId()
		const index = Math.max(
			0,
			pageStops.findIndex((stop) => stop.id === current),
		)
		if (key === "j" || key === "k") {
			const next = pageStops[Math.min(pageStops.length - 1, Math.max(0, index + (key === "j" ? 1 : -1)))]
			if (next) scrollToStop(next.id)
		} else if (key === "r" && current) {
			markReviewed(current, !review.reviewed[current])
		} else if (key === "n" && current) {
			setEditingLine(undefined)
			setEditingStopId(current)
		}
	}
	useEffect(() => {
		const listener = (event: KeyboardEvent) => keys.current(event)
		window.addEventListener("keydown", listener)
		return () => window.removeEventListener("keydown", listener)
	}, [])

	const menuItem = (icon: string, label: string, onSelect: () => void, disabled = false) => (
		<button
			className={MENU_ITEM_CLASS}
			disabled={disabled}
			onClick={() => {
				setMenuOpen(false)
				onSelect()
			}}
			role="menuitem"
			type="button">
			<span aria-hidden className={cn(MENU_ICON_CLASS, `codicon-${icon}`)} />
			{label}
		</button>
	)

	return (
		<section
			className={cn(
				"flex flex-col overflow-hidden bg-background",
				oneView.enabled ? "min-h-0 min-w-0 flex-1" : "fixed inset-0",
			)}
			data-testid="walkthrough-page">
			<div className="px-4 pt-2 pb-1">
				<div
					className="flex h-7.5 items-center gap-1 rounded-xs border border-transparent pl-0.5 pr-1 bg-(--vscode-toolbar-hoverBackground)/40"
					data-testid="walkthrough-header">
					{oneView.listToggle}
					<Breadcrumb crumbs={crumbs} />
					<div className="flex shrink-0 items-center gap-0.5">
						{!!walk?.chapters.length && (
							<HeaderIconButton
								icon={allCollapsed ? "expand-all" : "collapse-all"}
								label={allCollapsed ? "Expand all" : "Collapse all"}
								onClick={allCollapsed ? expandAll : collapseAll}
							/>
						)}
						<Popover onOpenChange={setMenuOpen} open={menuOpen}>
							<PopoverTrigger asChild>
								<HeaderIconButton icon="ellipsis" label="More actions" />
							</PopoverTrigger>
							<PopoverContent align="end" className="w-56 p-1 motion-reduce:animate-none" side="bottom">
								<div className="flex flex-col" onKeyDown={handleMenuKeyDown} role="menu">
									{menuItem("refresh", "Refresh", () => void refresh(), busy || loading)}
									{menuItem("collapse-all", "Collapse all", collapseAll, !walk?.chapters.length)}
									{menuItem("expand-all", "Expand all", expandAll, !walk?.chapters.length)}
									<div className={MENU_SEPARATOR_CLASS} role="separator" />
									{menuItem(
										"clear-all",
										"Clear notes and marks",
										() => updateRecord(() => ({})),
										!walk || (!reviewedCount && !sending.count),
									)}
									{!authored &&
										!!walk?.revision &&
										menuItem(
											"discard",
											"Back to the original layout",
											() => void dropUpdates(),
											busy || loading,
										)}
									{menuItem("comment-discussion", "Back to thread", onDone)}
								</div>
							</PopoverContent>
						</Popover>
						<HeaderIconButton icon="close" label="Close walkthrough" onClick={onDone} tooltip="Back to the thread" />
					</div>
				</div>
			</div>

			<div
				className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-6 text-xs"
				onScroll={() => {
					keyedStop.current = undefined
				}}
				ref={scroller}>
				{!authored && (
					<div className="flex flex-wrap items-center gap-2" data-testid="walkthrough-toolbar">
						<div
							aria-label="Scope"
							className="inline-flex h-6 items-stretch gap-px rounded-xs border border-solid border-editor-group-border p-px"
							role="group">
							{SCOPES.map((option) => (
								<Button
									aria-pressed={scope === option.scope}
									className={cn(
										"h-full rounded-[1px] px-2 py-0",
										scope !== option.scope && "text-description hover:bg-list-hover hover:text-foreground",
									)}
									disabled={generating}
									key={option.scope}
									onClick={() => setScope(option.scope)}
									size="xs"
									variant={scope === option.scope ? "default" : "ghost"}>
									{option.label}
								</Button>
							))}
						</div>
						<span className="flex-1" />
						<GenerateControl
							disabled={!walk || !walk.hunks.length || busy || moved}
							generating={generating}
							modelSettings={modelSettings}
							onGenerate={() => void generate()}
							onOpenModels={() => navigateToSettings("models")}
							onPick={setPickedModel}
							onReviewNotes={setReviewNotesOn}
							pick={generatePick}
							regenerate={walk?.source === "generated"}
							reviewNotes={reviewNotesOn}
						/>
					</div>
				)}

				{error && (
					<InlineNotice
						actions={
							<LinkButton aria-label="Dismiss error" onClick={() => setError("")}>
								Dismiss
							</LinkButton>
						}
						className="mt-3"
						tone="error">
						{error}
					</InlineNotice>
				)}
				{walk && unplaced.length > 0 && (
					<InlineNotice
						actions={
							<>
								<Button
									disabled={busy}
									onClick={() => persist(recoverUnplacedNotes(store, walk.fingerprint))}
									size="xs"
									variant="secondary">
									Add to overall note
								</Button>
								<Button
									disabled={busy}
									onClick={() => persist(discardUnplacedNotes(store, walk.fingerprint))}
									size="xs"
									variant="secondary">
									Discard
								</Button>
							</>
						}
						className="mt-3"
						data-testid="walkthrough-unplaced"
						tone="warning">
						{plural(unplaced.length, "note")} from the previous layout did not fit a new stop.
					</InlineNotice>
				)}
				{walk && showMoved && (
					<InlineNotice
						actions={
							<Button disabled={busy} onClick={() => void refresh()} size="xs" variant="secondary">
								Refresh
							</Button>
						}
						className="mt-3"
						data-testid="walkthrough-moved"
						tone="warning">
						Changes moved; refresh.
						{stale.notes + stale.reviewed > 0 &&
							` ${[stale.notes && plural(stale.notes, "note"), stale.reviewed && `${stale.reviewed} reviewed`].filter(Boolean).join(" and ")} from the earlier changes will be cleared.`}
					</InlineNotice>
				)}

				{loading && !walk && (
					<div
						className="flex flex-col items-center gap-2 py-12 text-center text-description"
						data-testid="walkthrough-loading"
						role="status">
						<span aria-hidden className="codicon codicon-loading codicon-modifier-spin text-[16px]!" />
						Collecting changes…
					</div>
				)}

				{contentful && (
					<header className="mt-4">
						<h2 className="m-0 text-[15px] leading-snug font-semibold text-foreground">{walk?.title}</h2>
						{walk?.focus && (
							<InlineCodeProse className="mt-1 text-[12px] leading-normal text-description" text={walk.focus} />
						)}
						<div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-description">
							{authored ? (
								<>
									<span
										className="inline-flex h-4.5 items-center gap-1 rounded-xs border border-solid border-link/40 px-1.5 text-link"
										data-testid="walkthrough-source"
										title="Written by the agent from changes that aren't in this workspace">
										<span aria-hidden className="codicon codicon-sparkle text-[11px]!" />
										Authored
									</span>
									{walk?.origin && <OriginChip origin={walk.origin} />}
								</>
							) : (
								<span
									className={cn(
										"inline-flex h-4.5 items-center gap-1 rounded-xs border border-solid px-1.5",
										walk?.source === "generated" ? "border-link/40 text-link" : "border-editor-group-border",
									)}
									data-testid="walkthrough-source"
									title={
										walk?.source === "generated"
											? walk.cacheHit
												? "Grouped by idea · saved result for these changes"
												: "Grouped by idea"
											: "Grouped by the agent's turns"
									}>
									<span
										aria-hidden
										className={cn(
											"codicon text-[11px]!",
											walk?.source === "generated" ? "codicon-sparkle" : "codicon-history",
										)}
									/>
									{walk?.source === "generated" ? "Generated" : "From turns"}
								</span>
							)}
							<span>{plural(fileCount, "file")}</span>
							<span className="flex items-center gap-1 font-mono tabular-nums">
								<span className="text-(--vscode-gitDecoration-addedResourceForeground)">+{totals.added}</span>
								<span className="text-(--vscode-gitDecoration-deletedResourceForeground)">−{totals.removed}</span>
							</span>
							{placed.length > 0 && (
								<ReviewChip all={placed} filter={reviewFilter} highOpen={highOpen} onFilter={setReviewFilter} />
							)}
						</div>
						<div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="walkthrough-actions">
							<Button
								aria-expanded={updateOpen}
								className="h-6 gap-1 px-2"
								disabled={!!actionBlocked || busy || generating}
								onClick={() => setUpdateOpen(!updateOpen)}
								size="xs"
								title={actionBlocked ?? "Cline revises this walkthrough from what you discussed in the thread"}
								variant="secondary">
								<span aria-hidden className="codicon codicon-sync text-[12px]!" />
								Update from chat
							</Button>
							<Button
								className="h-6 gap-1 px-2"
								disabled={roundingUp || busy || (!walk?.roundup && !!actionBlocked)}
								onClick={() => {
									scrollToRoundup()
									if (!walk?.roundup) void roundUp()
								}}
								size="xs"
								title={
									walk?.roundup
										? "Go to the PR comments"
										: (actionBlocked ??
											"Cline turns your notes, Ask why answers and the chat into PR comments")
								}
								variant="secondary">
								<span
									aria-hidden
									className={cn(
										"codicon text-[12px]!",
										roundingUp ? "codicon-loading codicon-modifier-spin" : "codicon-checklist",
									)}
								/>
								{roundingUp ? "Rounding up…" : "Round up comments"}
							</Button>
						</div>
						{updateOpen && (
							<div
								className="mt-2 flex flex-col gap-1.5 rounded-xs border border-solid border-editor-group-border p-2"
								data-testid="walkthrough-update-box">
								<textarea
									aria-label="What should change"
									autoFocus
									className="block w-full resize-y rounded-xs border border-solid border-input-border bg-input-background px-2 py-1.5 font-[inherit] text-xs leading-normal text-input-foreground outline-none placeholder:text-input-placeholder focus:border-(--vscode-focusBorder)"
									onChange={(event) => setUpdateText(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Escape") {
											event.preventDefault()
											event.stopPropagation()
											setUpdateOpen(false)
										} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
											event.preventDefault()
											void requestUpdate()
										}
									}}
									placeholder="What should change? (optional)"
									rows={2}
									value={updateText}
								/>
								<span className="text-[11px] text-description">
									Cline also reads this thread and your Ask why answers. It updates this walkthrough in place,
									and your notes stay on the stops it keeps.
								</span>
								<div className="flex items-center justify-end gap-1.5">
									<Button onClick={() => setUpdateOpen(false)} size="xs" variant="secondary">
										Cancel
									</Button>
									<Button
										className="gap-1"
										disabled={!!actionBlocked || busy}
										onClick={() => void requestUpdate()}
										size="xs"
										title={actionBlocked ?? "Sends the request to the thread"}>
										<span aria-hidden className="codicon codicon-send text-[12px]!" />
										Send to thread
									</Button>
								</div>
							</div>
						)}
					</header>
				)}

				{walk && revision && (
					<InlineNotice
						actions={
							<>
								{(revision.changedStopIds.length > 0 || revision.addedStopIds.length > 0) && (
									<Button onClick={jumpToChange} size="xs" variant="secondary">
										Show
									</Button>
								)}
								<LinkButton aria-label="Dismiss what changed" onClick={dismissRevision}>
									Dismiss
								</LinkButton>
							</>
						}
						className="mt-3"
						data-testid="walkthrough-updated"
						tone="info">
						<span className="font-medium">Cline updated this walkthrough:</span> {revision.summary}
						<span className="block text-[11px] text-description" data-testid="walkthrough-updated-counts">
							{revisionCounts(revision)}
						</span>
					</InlineNotice>
				)}

				{walk && walk.warnings.length > 0 && (
					<ul className="mt-3 mb-0 flex list-none flex-col gap-1 rounded-xs border border-solid border-editor-group-border bg-code px-2 py-1.5 text-[11px] text-description">
						{walk.warnings.map((warning) => (
							<li className="flex gap-1.5" key={warning}>
								<span aria-hidden className="codicon codicon-info mt-px text-[11px]!" />
								<InlineCodeProse className="min-w-0" text={warning} />
							</li>
						))}
					</ul>
				)}

				{contentful && walk?.review && (
					<ReviewPanel
						activeId={activeReviewId}
						all={placed}
						filter={reviewFilter}
						groups={reviewGroups}
						handlers={reviewHandlers}
						onFilter={setReviewFilter}
						onJump={jumpToReviewNote}
						walk={walk}
					/>
				)}

				{walk && !contentful && (
					<div
						className="flex flex-col items-center gap-1.5 py-12 text-center text-description"
						data-testid="walkthrough-empty">
						<span aria-hidden className="codicon codicon-diff text-[24px]! opacity-60" />
						<span className="text-[13px] font-medium text-foreground">No changes</span>
						<span>{EMPTY_HINT[activeScope]}</span>
						{!authored && scope !== "git" && (
							<LinkButton className="mt-1" onClick={() => setScope("git")}>
								Show the whole git diff
							</LinkButton>
						)}
					</div>
				)}

				{walk?.chapters.map((chapter) => {
					const open = !folds.collapsedChapters[chapter.id]
					const done = chapter.stops.filter((stop) => review.reviewed[stop.id]).length
					return (
						<section aria-label={chapter.title} className="mt-5" data-testid="walkthrough-chapter" key={chapter.id}>
							<button
								aria-controls={`walkthrough-chapter-${chapter.id}`}
								aria-expanded={open}
								className="group mb-2 flex h-5 w-full cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent p-0 text-left text-[11px] font-semibold uppercase tracking-wider text-description hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"
								onClick={() => toggleChapter(chapter.id)}
								type="button">
								<span aria-hidden className={`codicon codicon-chevron-${open ? "down" : "right"} text-[12px]!`} />
								<span className="min-w-0 truncate">{chapter.title}</span>
								<span
									className={cn(
										"shrink-0 font-normal normal-case tracking-normal tabular-nums",
										done === chapter.stops.length && done > 0 && "text-success",
									)}>
									{done}/{chapter.stops.length}
								</span>
								<span aria-hidden className="h-px flex-1 bg-editor-group-border" />
							</button>
							{open && (
								<div className="flex flex-col gap-2.5" id={`walkthrough-chapter-${chapter.id}`}>
									{chapter.stops.map((stop) => renderStop(stop, true))}
								</div>
							)}
						</section>
					)
				})}

				{walk && walk.support.length > 0 && (
					<section className="mt-5" data-testid="walkthrough-support">
						<button
							aria-expanded={folds.supportOpen}
							className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-xs border border-dashed border-editor-group-border bg-transparent px-2 text-left text-xs text-description hover:bg-list-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"
							onClick={() => setFolds((current) => ({ ...current, supportOpen: !current.supportOpen }))}
							type="button">
							<span
								aria-hidden
								className={`codicon codicon-chevron-${folds.supportOpen ? "down" : "right"} text-[12px]!`}
							/>
							<span className="font-semibold">Support</span>
							<span className="min-w-0 flex-1 truncate text-[11px]">{supportSummary(walk)}</span>
							<span className="shrink-0 text-[11px] tabular-nums">{plural(supportHunks, "hunk")}</span>
						</button>
						{folds.supportOpen && (
							<div className="mt-2 flex flex-col gap-2.5">
								{walk.support.map((stop) => renderStop(stop, false))}
							</div>
						)}
					</section>
				)}

				{contentful && (
					<section aria-label="Overall" className="mt-5">
						<div className="mb-2 flex h-5 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-description">
							<span aria-hidden className="codicon codicon-comment-discussion text-[12px]!" />
							<span className="shrink-0">Overall</span>
							<span aria-hidden className="h-px flex-1 bg-editor-group-border" />
						</div>
						{overallOpen ? (
							<NoteEditor
								label="Note on the whole change"
								onChange={(value) => updateRecord((current) => ({ ...current, overallNote: value }))}
								onDone={() => setOverallOpen(false)}
								placeholder="Anything about the whole change…"
								value={overallNote}
							/>
						) : overallNote.trim() ? (
							<NoteQuote label="Overall" note={overallNote} onEdit={() => setOverallOpen(true)} />
						) : (
							<Button className="h-6 gap-1 px-2" onClick={() => setOverallOpen(true)} size="xs" variant="secondary">
								<span aria-hidden className="codicon codicon-comment text-[12px]!" />
								Add a note on the whole change
							</Button>
						)}
					</section>
				)}

				{contentful && walk && (
					<WalkthroughRoundup
						buildDisabled={actionBlocked}
						building={roundingUp}
						busy={busy || generating}
						key={`${activeScope}:${authoredId ?? ""}`}
						movedSinceBuilt={!!walk.roundup && walk.roundup.fingerprint !== walk.fingerprint}
						onBuild={() => void roundUp()}
						onPost={(comments) => void postRoundup(comments)}
						onSave={(comments) => void saveRoundup(comments)}
						roundup={walk.roundup}
					/>
				)}
			</div>

			{/* Every way on from here, where the mouse ends up after reading: back, progress, send. */}
			<div
				className="flex items-center gap-2 border-t border-solid border-x-0 border-b-0 border-editor-group-border bg-background px-3 py-2"
				data-testid="walkthrough-send-bar">
				<Button
					className="h-6 shrink-0 gap-1 px-1.5"
					onClick={onDone}
					size="xs"
					title="Back to the thread (Esc)"
					variant="ghost">
					<span aria-hidden className="codicon codicon-arrow-left text-[12px]!" />
					Thread
				</Button>
				{mainStops.length > 0 ? (
					<div className="flex min-w-0 flex-1 items-center gap-1.5">
						<div
							aria-label="Stops reviewed"
							aria-valuemax={mainStops.length}
							aria-valuemin={0}
							aria-valuenow={reviewedCount}
							className="h-1 w-12 shrink overflow-hidden rounded-full bg-editor-group-border"
							role="progressbar">
							<div
								className="h-full rounded-full bg-success transition-[width] motion-reduce:transition-none"
								style={{ width: `${(reviewedCount / mainStops.length) * 100}%` }}
							/>
						</div>
						<span
							className={cn(
								"min-w-0 truncate text-[11px] tabular-nums",
								complete ? "text-success" : "text-description",
							)}
							data-testid="walkthrough-progress"
							title="J/K: next or previous stop · R: mark reviewed · N: note · Esc: back to the thread">
							{reviewedCount} / {mainStops.length} reviewed
						</span>
						{!complete && (
							<HeaderIconButton
								className="size-5 shrink-0"
								icon="arrow-down"
								label="Next stop to review"
								onClick={() => {
									const next = nextUnreviewed(currentStopId())
									if (!next) return
									const chapter = walk?.chapters.find((c) => c.stops.some((stop) => stop.id === next.id))
									if (chapter && folds.collapsedChapters[chapter.id]) toggleChapter(chapter.id)
									scrollToStop(next.id)
								}}
							/>
						)}
					</div>
				) : (
					<span className="flex-1" />
				)}
				{!sending.count && (
					<span
						className="hidden min-w-0 shrink truncate text-[11px] text-description min-[420px]:inline"
						data-testid="walkthrough-send-hint">
						{nothingToSend}
					</span>
				)}
				<Button
					className="h-6 shrink-0 gap-1 px-2.5"
					disabled={!sending.count || busy || generating || moved}
					onClick={() => void send()}
					size="xs"
					title={sending.count ? "Sends every note to the thread as one message" : nothingToSend}>
					<span aria-hidden className="codicon codicon-send text-[12px]!" />
					{sendLabel(sending)}
				</Button>
			</div>
		</section>
	)
}

/** "2 stops changed · 1 new · 1 removed: Old title": what an update did, in one line. */
export function revisionCounts(revision: NonNullable<ChangeWalkthrough["revision"]>): string {
	const parts = [
		revision.changedStopIds.length > 0 && `${plural(revision.changedStopIds.length, "stop")} changed`,
		revision.addedStopIds.length > 0 && `${revision.addedStopIds.length} new`,
		revision.removedStopTitles.length > 0 &&
			`${revision.removedStopTitles.length} removed (${revision.removedStopTitles.slice(0, 3).join(", ")}${revision.removedStopTitles.length > 3 ? "…" : ""})`,
		revision.headerChanged && "title or focus changed",
		revision.reordered && "stops reordered",
	].filter(Boolean)
	return parts.length ? parts.join(" · ") : "Cline's review notes changed"
}

/** The authored walkthrough's "where this change lives" chip; links out when it has a URL. */
function OriginChip({ origin }: { origin: WalkthroughOrigin }) {
	const chipClass = "inline-flex h-4.5 min-w-0 max-w-full items-center gap-1 rounded-xs border border-solid px-1.5"
	if (origin.url)
		return (
			<button
				className={cn(
					chipClass,
					"cursor-pointer border-editor-group-border bg-transparent font-[inherit] text-[11px] text-link hover:bg-list-hover hover:text-link-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)",
				)}
				data-testid="walkthrough-origin"
				onClick={() => openExternal(origin.url as string)}
				title={origin.url}
				type="button">
				<span className="truncate">{origin.label}</span>
				<span aria-hidden className="codicon codicon-link-external shrink-0 text-[11px]!" />
			</button>
		)
	return (
		<span className={cn(chipClass, "border-editor-group-border")} data-testid="walkthrough-origin">
			<span className="truncate">{origin.label}</span>
		</span>
	)
}

const EMPTY_WALK: ChangeWalkthrough = {
	version: 1,
	taskId: "",
	scope: "thread",
	fingerprint: "",
	source: "fallback",
	title: "",
	focus: "",
	chapters: [],
	support: [],
	hunks: [],
	warnings: [],
}
