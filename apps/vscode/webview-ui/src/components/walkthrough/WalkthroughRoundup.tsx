import type { WalkthroughRoundup as Roundup, WalkthroughRoundupComment } from "@shared/Walkthrough"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { InlineNotice } from "@/components/common/InlineNotice"
import { LinkButton } from "@/components/common/LinkButton"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/** How long typing pauses before an edit is saved with the walkthrough. */
export const ROUNDUP_SAVE_DELAY_MS = 500
const BODY_MAX_HEIGHT = 200

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

/** "src/a.ts:10–12", or "General comment" when it isn't on lines. */
export function anchorLabel(comment: Pick<WalkthroughRoundupComment, "path" | "startLine" | "endLine">): string {
	if (!comment.path) return "General comment"
	if (comment.startLine === undefined) return comment.path
	return `${comment.path}:${comment.startLine}${comment.endLine !== undefined && comment.endLine !== comment.startLine ? `–${comment.endLine}` : ""}`
}

/** "12" or "12-18" (also "12–18") into numbers; anything else clears the lines. */
export function parseLines(text: string): { startLine?: number; endLine?: number } {
	const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(text)
	if (!match) return {}
	const start = Number(match[1])
	const end = match[2] === undefined ? undefined : Number(match[2])
	if (!start) return {}
	return end !== undefined && end > start ? { startLine: start, endLine: end } : { startLine: start }
}

function GrowingText({
	value,
	label,
	placeholder,
	onChange,
	autoFocus,
}: {
	value: string
	label: string
	placeholder: string
	onChange: (value: string) => void
	autoFocus?: boolean
}) {
	const ref = useRef<HTMLTextAreaElement>(null)
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever the text changes
	useLayoutEffect(() => {
		const element = ref.current
		if (!element) return
		element.style.height = "auto"
		element.style.height = `${Math.min(element.scrollHeight, BODY_MAX_HEIGHT)}px`
	}, [value])
	return (
		<textarea
			aria-label={label}
			autoFocus={autoFocus}
			className="block w-full resize-none rounded-xs border border-solid border-input-border bg-input-background px-2 py-1.5 font-[inherit] text-xs leading-normal text-input-foreground outline-none placeholder:text-input-placeholder focus:border-(--vscode-focusBorder)"
			onChange={(event) => onChange(event.target.value)}
			placeholder={placeholder}
			ref={ref}
			rows={2}
			style={{ maxHeight: BODY_MAX_HEIGHT }}
			value={value}
		/>
	)
}

function CommentCard({
	comment,
	number,
	onChange,
	onRemove,
}: {
	comment: WalkthroughRoundupComment
	number: number
	onChange: (change: Partial<WalkthroughRoundupComment>) => void
	/** A comment the user added and left empty just goes. */
	onRemove: () => void
}) {
	const [showOriginal, setShowOriginal] = useState(false)
	const [editingAnchor, setEditingAnchor] = useState(false)
	const [linesText, setLinesText] = useState("")
	const originals = comment.sources.filter((source) => source.text.trim() || source.kind === "chat")
	if (comment.dropped)
		return (
			<li
				className="flex items-center gap-2 rounded-xs border border-dashed border-editor-group-border px-2 py-1 text-[11px] text-description"
				data-testid="roundup-comment-dropped">
				<span className="min-w-0 flex-1 truncate">
					Dropped: <span className="line-through">{comment.body.split("\n")[0] || "empty comment"}</span>
				</span>
				<LinkButton onClick={() => onChange({ dropped: false })}>Restore</LinkButton>
			</li>
		)
	return (
		<li className="rounded-xs border border-solid border-editor-group-border px-2 py-1.5" data-testid="roundup-comment">
			<div className="mb-1 flex min-w-0 items-center gap-1.5">
				<span className="shrink-0 text-[11px] text-description tabular-nums">{number}.</span>
				<button
					aria-expanded={editingAnchor}
					className={cn(
						"inline-flex h-4.5 min-w-0 cursor-pointer items-center gap-1 rounded-xs border border-solid border-editor-group-border bg-transparent px-1.5 font-mono text-[11px] hover:bg-list-hover",
						comment.path ? "text-foreground" : "text-description",
					)}
					data-testid="roundup-anchor"
					onClick={() => {
						setLinesText(
							comment.startLine === undefined
								? ""
								: `${comment.startLine}${comment.endLine !== undefined ? `-${comment.endLine}` : ""}`,
						)
						setEditingAnchor(!editingAnchor)
					}}
					title="Change the file and lines this comment goes on"
					type="button">
					<span className="truncate">{anchorLabel(comment)}</span>
				</button>
				<span className="flex-1" />
				{originals.length > 0 && (
					<LinkButton
						aria-expanded={showOriginal}
						className="shrink-0 text-[11px]"
						onClick={() => setShowOriginal(!showOriginal)}>
						{showOriginal ? "Hide original" : "Original"}
					</LinkButton>
				)}
				<HeaderIconButton
					className="size-5 shrink-0"
					icon="trash"
					label="Drop this comment"
					onClick={() => (comment.body.trim() || comment.sources.length ? onChange({ dropped: true }) : onRemove())}
				/>
			</div>
			{editingAnchor && (
				<div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px]" data-testid="roundup-anchor-editor">
					<input
						aria-label="File"
						className="h-5.5 min-w-0 flex-[2_1_8rem] rounded-xs border border-solid border-input-border bg-input-background px-1.5 font-mono text-[11px] text-input-foreground outline-none focus:border-(--vscode-focusBorder)"
						onChange={(event) =>
							onChange({
								path: event.target.value || undefined,
								...(event.target.value ? {} : { startLine: undefined, endLine: undefined }),
								edited: true,
							})
						}
						placeholder="File (empty: general comment)"
						value={comment.path ?? ""}
					/>
					<input
						aria-label="Lines"
						className="h-5.5 w-16 min-w-0 flex-[1_1_4rem] rounded-xs border border-solid border-input-border bg-input-background px-1.5 font-mono text-[11px] text-input-foreground outline-none focus:border-(--vscode-focusBorder) disabled:opacity-50"
						disabled={!comment.path}
						onChange={(event) => {
							setLinesText(event.target.value)
							const lines = parseLines(event.target.value)
							onChange({ startLine: lines.startLine, endLine: lines.endLine, edited: true })
						}}
						placeholder="Lines, e.g. 10-12"
						title={comment.path ? undefined : "Add a file first"}
						value={linesText}
					/>
					<LinkButton onClick={() => setEditingAnchor(false)}>Done</LinkButton>
				</div>
			)}
			<GrowingText
				autoFocus={!comment.body && !comment.sources.length}
				label={`Comment ${number}`}
				onChange={(body) => onChange({ body, edited: true })}
				placeholder="Write the comment…"
				value={comment.body}
			/>
			{showOriginal && (
				<ul className="mt-1.5 mb-0 flex list-none flex-col gap-1.5 border-l-2 border-solid border-y-0 border-r-0 border-editor-group-border p-0 pl-2">
					{originals.map((source, index) => (
						<li className="text-[11px]" key={index}>
							<div className="text-description">{source.label}</div>
							{source.text.trim() ? (
								<p className="m-0 whitespace-pre-wrap break-words text-foreground">{source.text}</p>
							) : (
								<p className="m-0 text-description">Written from the thread's discussion.</p>
							)}
						</li>
					))}
				</ul>
			)}
		</li>
	)
}

/**
 * Round up comments: Cline's PR comments from the walkthrough's notes, Ask why answers and the chat.
 * Everything stays editable and is saved with the walkthrough; nothing is posted until Post, which
 * hands the thread the exact texts to post.
 */
export function WalkthroughRoundup({
	roundup,
	building,
	busy,
	buildDisabled,
	movedSinceBuilt,
	onBuild,
	onSave,
	onPost,
}: {
	roundup?: Roundup
	building: boolean
	busy: boolean
	/** Why Round up can't run now; shown in place of the button's action. */
	buildDisabled?: string
	/** The changes moved since the comments were built: their lines may be off. */
	movedSinceBuilt: boolean
	onBuild: () => void
	onSave: (comments: WalkthroughRoundupComment[]) => void
	onPost: (comments: WalkthroughRoundupComment[]) => void
}) {
	const [comments, setComments] = useState<WalkthroughRoundupComment[]>(roundup?.comments ?? [])
	const [confirmRebuild, setConfirmRebuild] = useState(false)
	const pending = useRef<WalkthroughRoundupComment[]>()
	const timer = useRef<ReturnType<typeof setTimeout>>()
	const save = useRef(onSave)
	save.current = onSave
	// A new build (or a reload) replaces what's on screen.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a different saved round-up resets the list
	useEffect(() => {
		setComments(roundup?.comments ?? [])
		setConfirmRebuild(false)
	}, [roundup?.builtAt, roundup?.postedAt])
	const flush = () => {
		if (timer.current) clearTimeout(timer.current)
		timer.current = undefined
		if (pending.current) save.current(pending.current)
		pending.current = undefined
	}
	// Leaving the page saves what was typed.
	// biome-ignore lint/correctness/useExhaustiveDependencies: flush reads refs only
	useEffect(() => flush, [])
	const update = (next: WalkthroughRoundupComment[]) => {
		setComments(next)
		pending.current = next
		if (timer.current) clearTimeout(timer.current)
		timer.current = setTimeout(flush, ROUNDUP_SAVE_DELAY_MS)
	}
	const change = (id: string, patch: Partial<WalkthroughRoundupComment>) =>
		update(comments.map((comment) => (comment.id === id ? { ...comment, ...patch } : comment)))
	const kept = comments.filter((comment) => !comment.dropped && comment.body.trim())
	const edited = comments.some((comment) => comment.edited || comment.dropped)
	const postHint = kept.length ? undefined : "Keep at least one comment with text to post"

	return (
		<section aria-label="Round up comments" className="mt-5" data-testid="walkthrough-roundup">
			<div className="mb-2 flex h-5 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-description">
				<span aria-hidden className="codicon codicon-checklist text-[12px]!" />
				<span className="shrink-0">PR comments</span>
				<span aria-hidden className="h-px flex-1 bg-editor-group-border" />
			</div>
			{!roundup && (
				<div className="flex flex-col items-start gap-1.5">
					<span className="text-description">
						Cline turns your notes, Ask why answers and the chat into PR comments. You edit them before anything is
						posted.
					</span>
					<Button
						className="h-6 gap-1 px-2"
						disabled={!!buildDisabled || building || busy}
						onClick={onBuild}
						size="xs"
						title={buildDisabled ?? "One call to your Background text model"}
						variant="secondary">
						<span
							aria-hidden
							className={cn(
								"codicon text-[12px]!",
								building ? "codicon-loading codicon-modifier-spin" : "codicon-sparkle",
							)}
						/>
						{building ? "Rounding up…" : "Round up comments"}
					</Button>
					{buildDisabled && <span className="text-[11px] text-description">{buildDisabled}</span>}
				</div>
			)}
			{roundup && (
				<>
					{movedSinceBuilt && (
						<InlineNotice className="mb-2" tone="info">
							The changes moved since these were built; check the lines before posting.
						</InlineNotice>
					)}
					{roundup.postedAt && (
						<InlineNotice className="mb-2" data-testid="roundup-posted" tone="info">
							Sent to the thread to post on {new Date(roundup.postedAt).toLocaleString()}.
						</InlineNotice>
					)}
					{comments.length === 0 && (
						<p className="m-0 mb-2 text-description">
							Nothing worth a PR comment came up. Add one below, or add notes and round up again.
						</p>
					)}
					<ol className="m-0 flex list-none flex-col gap-2 p-0">
						{comments.map((comment, index) => (
							<CommentCard
								comment={comment}
								key={comment.id}
								number={index + 1}
								onChange={(patch) => change(comment.id, patch)}
								onRemove={() => update(comments.filter((item) => item.id !== comment.id))}
							/>
						))}
					</ol>
					<div className="mt-2 flex flex-wrap items-center gap-1.5">
						<Button
							className="h-6 gap-1 px-2"
							onClick={() =>
								update([...comments, { id: crypto.randomUUID(), body: "", sources: [], edited: true }])
							}
							size="xs"
							variant="secondary">
							<span aria-hidden className="codicon codicon-add text-[12px]!" />
							Add comment
						</Button>
						<Button
							className="h-6 gap-1 px-2"
							disabled={!!buildDisabled || building || busy}
							onClick={() => (edited ? setConfirmRebuild(true) : onBuild())}
							size="xs"
							title={buildDisabled ?? "Build the list again from the notes, answers and chat"}
							variant="secondary">
							<span
								aria-hidden
								className={cn(
									"codicon text-[12px]!",
									building ? "codicon-loading codicon-modifier-spin" : "codicon-refresh",
								)}
							/>
							{building ? "Rounding up…" : "Round up again"}
						</Button>
						<span className="flex-1" />
						<Button
							className="h-6 gap-1 px-2.5"
							disabled={!!postHint || busy || building}
							onClick={() => {
								flush()
								onPost(comments)
							}}
							size="xs"
							title={postHint ?? "Sends these exact comments to the thread, which posts them to the PR"}>
							<span aria-hidden className="codicon codicon-send text-[12px]!" />
							{kept.length ? `Post ${plural(kept.length, "comment")}` : "Post"}
						</Button>
					</div>
					{postHint && comments.length > 0 && (
						<p className="m-0 mt-1 text-right text-[11px] text-description">{postHint}</p>
					)}
					{buildDisabled && <p className="m-0 mt-1 text-[11px] text-description">{buildDisabled}</p>}
					{confirmRebuild && (
						<InlineNotice
							actions={
								<>
									<Button
										onClick={() => {
											setConfirmRebuild(false)
											onBuild()
										}}
										size="xs"
										variant="secondary">
										Round up again
									</Button>
									<Button onClick={() => setConfirmRebuild(false)} size="xs" variant="secondary">
										Cancel
									</Button>
								</>
							}
							className="mt-2"
							data-testid="roundup-confirm"
							tone="warning">
							This replaces your edits to these comments.
						</InlineNotice>
					)}
				</>
			)}
		</section>
	)
}
