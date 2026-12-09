import { StringRequest } from "@shared/proto/cline/common"
import type { TurnFile, TurnFileDiffRequest, TurnFiles } from "@shared/turn-files"
import { useEffect, useState } from "react"
import { LinkButton } from "@/components/common/LinkButton"
import { cn } from "@/lib/utils"
import { TaskServiceClient } from "@/services/grpc-client"

/** More files than this fold into one line. */
export const FOLD_AFTER = 3

// Unfolded strips by response, so a strip the list remounts (scrolled away and back) stays open.
const unfolded = new Set<string>()

/** Tests: fold every strip again. */
export function resetEditedFilesStrips(): void {
	unfolded.clear()
}

function Counts({ file }: { file: Pick<TurnFile, "added" | "removed" | "binary" | "countsUnavailable"> }) {
	const label = file.binary
		? "binary"
		: file.countsUnavailable === "large"
			? "large file"
			: file.countsUnavailable
				? "counts omitted"
				: undefined
	if (label) return <span className="shrink-0 text-[11px] text-description">{label}</span>
	return (
		<span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
			<span className="text-(--vscode-gitDecoration-addedResourceForeground)">+{file.added}</span>
			<span className="text-(--vscode-gitDecoration-deletedResourceForeground)">−{file.removed}</span>
		</span>
	)
}

const STATUS_ICON: Record<TurnFile["status"], string> = {
	added: "diff-added text-(--vscode-gitDecoration-addedResourceForeground)",
	modified: "diff-modified text-(--vscode-gitDecoration-modifiedResourceForeground)",
	deleted: "diff-removed text-(--vscode-gitDecoration-deletedResourceForeground)",
}

const STATUS_WORD: Record<TurnFile["status"], string> = { added: "added", modified: "changed", deleted: "deleted" }

/**
 * The files one response changed, under its last row: each with +added −removed, opening that
 * response's diff on click. Many files fold into one line ("7 files changed").
 */
export function EditedFilesStrip({ taskId, turn }: { taskId: string; turn: TurnFiles }) {
	const id = `${taskId}:${turn.ts}`
	const many = turn.files.length > FOLD_AFTER
	const [open, setOpen] = useState(() => !many || unfolded.has(id))
	const [error, setError] = useState<string>()
	useEffect(() => {
		if (!many) return
		if (open) unfolded.add(id)
		else unfolded.delete(id)
	}, [id, many, open])
	if (!turn.files.length) return null

	const totals = turn.files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), {
		added: 0,
		removed: 0,
	})
	const label = `${turn.files.length} ${turn.files.length === 1 ? "file" : "files"} changed`
	const openDiff = (path?: string) => {
		setError(undefined)
		const request: TurnFileDiffRequest = { taskId, ts: turn.ts, path }
		TaskServiceClient.openTurnFileDiff(StringRequest.create({ value: JSON.stringify(request) })).catch((reason) =>
			setError(reason instanceof Error ? reason.message : String(reason)),
		)
	}

	const heading = (
		<>
			<span aria-hidden className="codicon codicon-diff shrink-0 text-[13px]! text-description" />
			<span className="min-w-0 truncate text-xs font-medium">{label}</span>
			{!turn.files.some((file) => file.countsUnavailable) && <Counts file={totals} />}
		</>
	)
	return (
		<div
			className="mt-1.5 rounded-xs border border-solid border-editor-group-border bg-code text-xs"
			data-testid="edited-files-strip">
			<div className="flex min-w-0 items-center gap-1.5 px-2 py-1">
				{many ? (
					<button
						aria-expanded={open}
						className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left font-[inherit] text-xs text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"
						onClick={() => setOpen((value) => !value)}
						title={open ? "Fold the list" : "Show each file"}
						type="button">
						<span
							aria-hidden
							className={`codicon codicon-chevron-${open ? "down" : "right"} shrink-0 text-[12px]!`}
						/>
						{heading}
					</button>
				) : (
					<span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">{heading}</span>
				)}
				<LinkButton
					className="shrink-0 text-[11px]"
					onClick={() => openDiff()}
					title="Open every file this response changed in one diff">
					Open all
				</LinkButton>
			</div>
			{open && (
				<ul className="m-0 list-none border-0 text-xs border-t border-solid border-editor-group-border p-0 py-0.5">
					{turn.files.map((file) => {
						const slash = file.path.lastIndexOf("/")
						const name = file.path.slice(slash + 1)
						const dir = slash > 0 ? file.path.slice(0, slash) : ""
						return (
							<li key={file.path}>
								<button
									aria-label={`Open the diff of ${file.path}, ${STATUS_WORD[file.status]} in this response`}
									className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent px-2 py-0.5 text-left font-[inherit] text-xs text-foreground hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
									onClick={() => openDiff(file.path)}
									title={`${file.path}: open what this response changed`}
									type="button">
									<span
										aria-hidden
										className={cn("codicon shrink-0 text-[12px]!", `codicon-${STATUS_ICON[file.status]}`)}
									/>
									<span className="min-w-0 truncate text-xs font-medium">{name}</span>
									{/* The folder gives way first at narrow widths, from its start. */}
									<span className="min-w-0 flex-1 truncate text-left text-xs text-description [direction:rtl]">
										<span className="text-xs" dir="ltr">
											{dir}
										</span>
									</span>
									<Counts file={file} />
								</button>
							</li>
						)
					})}
				</ul>
			)}
			{error && (
				<p
					className="m-0 border-0 border-t border-solid border-editor-group-border px-2 py-1 text-[11px] text-error"
					role="alert">
					Couldn’t open the diff: {error}
				</p>
			)}
		</div>
	)
}
