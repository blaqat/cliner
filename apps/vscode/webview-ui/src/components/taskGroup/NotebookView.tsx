import { CreateNoteRequest } from "@shared/proto/cline/task_group"
import { ABOUT_YOU_ID, ABOUT_YOU_TOKEN_CAP, type NotebookNoteMeta } from "@shared/task-groups"
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react"
import { usePaneEntry, useRowContextMenu } from "@/components/common/RowContextMenu"
import { formatAge } from "@/components/inbox/inboxUtils"
import { useIsActivePane, usePaneScope } from "@/components/panes/paneScopeContext"
import { paneNote, setPaneNote, usePanesState } from "@/components/panes/paneStore"
import { Button } from "@/components/ui/button"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskGroupServiceClient } from "@/services/grpc-client"
import { AboutYouMeter, aboutYouLimitReason } from "./AboutYouMeter"
import { NotebookNoteView } from "./NotebookNoteView"
import { TaskGroupPageHeader } from "./TaskGroupPageHeader"
import { consumeNewNoteRequest, consumeOpenNoteRequest, formatNoteSize, onOpenNoteRequest, useTaskGroup } from "./useTaskGroup"

const FIELD_CLASS =
	"w-full rounded-xs border border-input-border bg-input-background px-2 py-1 text-xs text-input-foreground placeholder:text-input-placeholder focus:outline focus:outline-1 focus:outline-(--vscode-focusBorder)"

/** Slug of a created note from its path (`…/notebook/<slug>.md`). */
export function noteSlugFromPath(filePath: string): string {
	const base = filePath.split(/[\\/]/).pop() ?? ""
	return base.replace(/\.md$/i, "")
}

export function noteMetaLine(note: NotebookNoteMeta, now: number): string {
	const writer = note.updatedBy.kind === "user" ? "by you" : note.updatedBy.threadTitle || "a thread"
	return [formatNoteSize(note.size), writer, formatAge(note.updatedAt, now), note.readers > 0 && `read by ${note.readers}`]
		.filter(Boolean)
		.join(" · ")
}

interface NotebookViewProps {
	taskGroupId: string
	now?: number
	/** The note to open first (a pane can open a note this way, not through the page request). */
	initialNote?: string
}

/** Total About you tokens: what it adds to every request. */
export function notesTokens(notes: Pick<NotebookNoteMeta, "tokens">[]): number {
	return notes.reduce((sum, note) => sum + (note.tokens ?? 0), 0)
}

/**
 * About you, pinned at the top of every task's notebook: the global notes every
 * thread follows, styled like a note row, opening the same list and editor.
 */
export function AboutYouRow() {
	const { navigateToTaskGroup } = useExtensionState()
	const { details } = useTaskGroup(ABOUT_YOU_ID)
	const notes = details?.notes ?? []
	return (
		<button
			className="flex w-full cursor-pointer items-start gap-2 rounded-xs border border-transparent bg-transparent px-2 py-1.5 text-left hover:border-editor-group-border hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"
			data-testid="about-you-row"
			onClick={() => navigateToTaskGroup(ABOUT_YOU_ID, "notebook")}
			title="Open About you"
			type="button">
			<span aria-hidden className="codicon codicon-account mt-0.5 text-[12px] text-(--vscode-charts-purple)" />
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-[13px] text-foreground">About you</span>
				<span className="truncate text-[11px] text-description">
					Every thread, always loaded · {notes.length} {notes.length === 1 ? "note" : "notes"} · ≈ {notesTokens(notes)}{" "}
					tokens
				</span>
			</span>
		</button>
	)
}

/**
 * A notebook as a list: a task's notes, or About you (the global notes every
 * thread follows). Notes open in the sidebar doc editor; `＋ New note` creates
 * one inline and opens it in Edit.
 */
export const NotebookView = ({ taskGroupId, now = Date.now(), initialNote }: NotebookViewProps) => {
	// An unfocused pane leaves the focused view's pending requests alone.
	const background = !useIsActivePane()
	const { details, missing, refresh } = useTaskGroup(taskGroupId)
	const aboutYou = taskGroupId === ABOUT_YOU_ID
	const [selected, setSelected] = useState<NotebookNoteMeta>()
	const paneId = usePaneScope()?.paneId
	// A pane's notebook shows the pane's note: the one Open in new pane asked for, or the one picked
	// here before a reload.
	const panes = usePanesState()
	const pane = paneId ? paneNote(paneId, taskGroupId, panes) : undefined
	const [opening, setOpening] = useState(
		() => initialNote ?? pane?.slug ?? (background ? undefined : consumeOpenNoteRequest(taskGroupId)),
	)
	// Open in new pane on another note of this notebook, into this (reused) pane: that note opens.
	const noteRequest = pane?.request
	const requestedSlug = pane?.slug
	const seenRequest = useRef(noteRequest)
	useEffect(() => {
		if (noteRequest === seenRequest.current) return
		seenRequest.current = noteRequest
		if (requestedSlug) setOpening(requestedSlug)
	}, [noteRequest, requestedSlug])
	const [justCreated, setJustCreated] = useState<string>()
	const [filter, setFilter] = useState("")
	const [creating, setCreating] = useState(() => !background && consumeNewNoteRequest())
	const totalTokens = notesTokens(details?.notes ?? [])
	const full = aboutYou && totalTokens >= ABOUT_YOU_TOKEN_CAP

	// Asked for while this page is already open (search picked one of its notes). An unfocused pane
	// leaves those requests to the focused one.
	useEffect(
		() =>
			background
				? undefined
				: onOpenNoteRequest(() => {
						const slug = consumeOpenNoteRequest(taskGroupId)
						if (slug) setOpening(slug)
					}),
		[taskGroupId, background],
	)

	// A note asked for by slug (a task page card, search, or one just created) opens once the list has it.
	useEffect(() => {
		const slug = opening ?? justCreated
		const note = slug ? details?.notes.find((entry) => entry.slug === slug) : undefined
		if (!note) return
		setSelected(note)
		setOpening(undefined)
	}, [details?.notes, opening, justCreated])

	// The pane remembers the note on screen (or the list), so a reload opens it again.
	useEffect(() => {
		if (!paneId || opening) return
		setPaneNote(paneId, selected ? { taskGroupId, slug: selected.slug } : undefined)
	}, [paneId, opening, selected, taskGroupId])

	const notes = useMemo(() => {
		const query = filter.trim().toLowerCase()
		return [...(details?.notes ?? [])]
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.filter((note) => !query || `${note.name}\n${note.description}`.toLowerCase().includes(query))
	}, [details?.notes, filter])

	if (selected && details)
		return (
			<NotebookNoteView
				initialMode={justCreated === selected.slug ? "edit" : undefined}
				key={selected.slug}
				note={selected}
				onBack={() => {
					setSelected(undefined)
					setJustCreated(undefined)
					refresh()
				}}
				otherTokens={aboutYou ? totalTokens - (selected.tokens ?? 0) : 0}
				taskGroupId={taskGroupId}
				taskTitle={details.group.title}
			/>
		)

	return (
		<div className="flex flex-1 flex-col overflow-hidden" data-testid="notebook-view">
			<TaskGroupPageHeader
				notebook={!aboutYou}
				taskGroupId={taskGroupId}
				title={aboutYou ? "About you" : (details?.group.title ?? "Task")}
			/>
			{missing ? (
				<div className="px-4 py-3 text-sm text-description">This task no longer exists.</div>
			) : (
				<div className="flex-1 overflow-y-auto pb-2">
					{aboutYou && (
						<div className="px-4 pt-2 text-xs" data-testid="about-you-intro">
							<p className="m-0 text-description">
								Preferences every thread follows, in any workspace: tools you use, how you like answers. Project
								facts belong in a task's notebook. Tell Cline “remember …” in a thread and it proposes a change
								here for you to keep.
							</p>
							<div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
								<AboutYouMeter tokens={totalTokens} />
								<span className="text-[11px] text-description">Sent with every request</span>
							</div>
							{aboutYouLimitReason(totalTokens) && (
								<p className="m-0 mt-1 text-[11px] text-(--vscode-editorWarning-foreground)" role="status">
									{aboutYouLimitReason(totalTokens)}
								</p>
							)}
						</div>
					)}
					<div className="flex items-center gap-1.5 px-4 py-2">
						<div className="flex min-w-0 flex-1 items-center gap-1 rounded-xs border border-input-border bg-input-background px-1.5 focus-within:outline focus-within:outline-1 focus-within:outline-(--vscode-focusBorder)">
							<span aria-hidden className="codicon codicon-search text-[12px] text-description" />
							<input
								aria-label="Filter notes"
								className="h-6 min-w-0 flex-1 border-0 bg-transparent p-0 text-xs text-input-foreground outline-none placeholder:text-input-placeholder"
								onChange={(event) => setFilter(event.target.value)}
								placeholder="Filter notes…"
								value={filter}
							/>
						</div>
						<Button
							disabled={full}
							onClick={() => setCreating((value) => !value)}
							size="xs"
							title={full ? "About you is full. Shorten or delete a note to add more." : undefined}>
							＋ New note
						</Button>
					</div>
					{creating && (
						<NewNoteForm
							onCancel={() => setCreating(false)}
							onCreated={(slug) => {
								setCreating(false)
								setJustCreated(slug)
								refresh()
							}}
							taskGroupId={taskGroupId}
						/>
					)}
					{!details && (
						<div className="flex items-center gap-1.5 px-4 py-1 text-xs text-description" role="status">
							<span
								aria-hidden
								className="codicon codicon-loading codicon-modifier-spin text-[12px] motion-reduce:animate-none"
							/>
							Loading notes…
						</div>
					)}
					{details && notes.length === 0 && (
						<div className="px-4 py-1 text-xs text-description">
							{filter.trim()
								? "No notes match."
								: aboutYou
									? "Nothing yet. Add a note like “Tools: use pnpm, never npm”, or tell Cline “remember …” in a thread."
									: "No notes yet. Threads in this task write notes as they learn things."}
						</div>
					)}
					<ul className="m-0 list-none px-2 py-0">
						{!aboutYou && !filter.trim() && (
							<li>
								<AboutYouRow />
							</li>
						)}
						{notes.map((note) => (
							<li key={note.slug}>
								<NoteListRow note={note} now={now} onOpen={() => setSelected(note)} taskGroupId={taskGroupId} />
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	)
}

/** A note in the notebook list; right-click offers Open in new pane. */
function NoteListRow({
	note,
	taskGroupId,
	now,
	onOpen,
}: {
	note: NotebookNoteMeta
	taskGroupId: string
	now: number
	onOpen: () => void
}) {
	const paneEntry = usePaneEntry(
		useMemo(() => ({ kind: "note" as const, taskGroupId, slug: note.slug }), [taskGroupId, note.slug]),
	)
	const { onContextMenu, menu } = useRowContextMenu([paneEntry])
	return (
		<>
			<button
				className="flex w-full cursor-pointer items-start gap-2 rounded-xs border border-transparent bg-transparent px-2 py-1.5 text-left hover:border-editor-group-border hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"
				data-testid="notebook-note-row"
				onClick={onOpen}
				onContextMenu={onContextMenu}
				title={`View ${note.name}`}
				type="button">
				<span aria-hidden className="codicon codicon-book mt-0.5 text-[12px] text-(--vscode-charts-purple)" />
				<span className="flex min-w-0 flex-1 flex-col">
					<span className="truncate text-[13px] text-foreground">{note.name}</span>
					{note.description && <span className="truncate text-[11px] text-foreground/75">{note.description}</span>}
					<span className="truncate text-[11px] text-description">{noteMetaLine(note, now)}</span>
				</span>
			</button>
			{menu}
		</>
	)
}

function NewNoteForm({
	taskGroupId,
	onCreated,
	onCancel,
}: {
	taskGroupId: string
	onCreated: (slug: string) => void
	onCancel: () => void
}) {
	const aboutYou = taskGroupId === ABOUT_YOU_ID
	const [name, setName] = useState("")
	const [description, setDescription] = useState("")
	const [saving, setSaving] = useState(false)
	const [error, setError] = useState<string>()

	const submit = async (event: FormEvent) => {
		event.preventDefault()
		if (!name.trim() || saving) return
		setSaving(true)
		setError(undefined)
		try {
			const { path } = await TaskGroupServiceClient.createNote(
				CreateNoteRequest.create({ taskGroupId, name: name.trim(), description: description.trim() }),
			)
			onCreated(noteSlugFromPath(path))
		} catch (err) {
			console.error("Failed to create note:", err)
			setError(`Couldn't create the note. ${err instanceof Error ? err.message : "Try again."}`)
			setSaving(false)
		}
	}

	return (
		<form
			className="mx-4 mb-2 rounded-sm border border-[color-mix(in_srgb,var(--vscode-charts-purple)_40%,transparent)] bg-[color-mix(in_srgb,var(--vscode-charts-purple)_6%,transparent)] p-2.5"
			data-testid="notebook-new-note-form"
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.stopPropagation()
					onCancel()
				}
			}}
			onSubmit={submit}>
			<div className="text-xs font-semibold text-foreground">New note</div>
			<label className="mt-2 mb-1 block text-[11px] text-description" htmlFor="new-note-name">
				Name
			</label>
			<input
				className={FIELD_CLASS}
				id="new-note-name"
				onChange={(event) => setName(event.target.value)}
				placeholder={aboutYou ? "Tools" : "Review checklist"}
				required
				value={name}
			/>
			{!aboutYou && (
				<>
					<label className="mt-2 mb-1 block text-[11px] text-description" htmlFor="new-note-description">
						Description <span className="opacity-75">(what agents see in the index)</span>
					</label>
					<input
						className={FIELD_CLASS}
						id="new-note-description"
						onChange={(event) => setDescription(event.target.value)}
						placeholder="What it covers, in one line"
						value={description}
					/>
				</>
			)}
			{error && (
				<div className="mt-1.5 text-xs text-error" role="alert">
					{error}
				</div>
			)}
			<div className="mt-2.5 flex gap-1.5">
				<Button disabled={!name.trim() || saving} size="xs" type="submit">
					Create &amp; open
				</Button>
				<Button onClick={onCancel} size="xs" type="button" variant="secondary">
					Cancel
				</Button>
			</div>
		</form>
	)
}
