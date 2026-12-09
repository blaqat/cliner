import { RenameSkillItemRequest } from "@shared/proto/cline/skillset"
import { useState } from "react"
import { LinkButton } from "@/components/common/LinkButton"
import { Button } from "@/components/ui/button"
import { SkillsetServiceClient } from "@/services/grpc-client"
import { type DuplicateKind, type DuplicatePeer, itemName, type NamedItem } from "./duplicateNames"

/**
 * Under a skill, workflow, rule or automation whose name another place also uses: which places,
 * Keep this one (when items can be switched off, turning this one on and the others off; otherwise
 * `note` explains why) and Rename… in place (no dialog).
 */
export function DuplicateNameLine({
	kind,
	item,
	others,
	onKeep,
	note,
	onRenamed,
}: {
	kind: DuplicateKind
	item: NamedItem
	others: readonly DuplicatePeer[]
	/** Turns this one on and every other off. Omit when items can't be switched off. */
	onKeep?: () => void
	/** Shown after the place list when `onKeep` is omitted (e.g. why Keep this one isn't available). */
	note?: string
	onRenamed?: () => void
}) {
	const name = item.name || itemName(kind, item.path)
	const [renaming, setRenaming] = useState(false)
	const [draft, setDraft] = useState(name)
	const [saving, setSaving] = useState(false)
	const [error, setError] = useState("")
	const onlyThisOn = item.enabled && others.every((other) => !other.enabled)
	const save = () => {
		const next = draft.trim()
		if (!next || next === name) {
			setRenaming(false)
			return
		}
		setSaving(true)
		setError("")
		SkillsetServiceClient.renameSkillItem(
			RenameSkillItemRequest.create({ kind, path: item.path, isGlobal: item.isGlobal, enabled: item.enabled, name: next }),
		)
			.then(() => {
				setRenaming(false)
				onRenamed?.()
			})
			.catch((err) => setError(err instanceof Error ? err.message : String(err)))
			.finally(() => setSaving(false))
	}
	return (
		<div className="mt-1 px-2 text-[11px] leading-4" data-testid="duplicate-name-line">
			{renaming ? (
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<input
						aria-label={`New name for ${name}`}
						autoFocus
						className="ph-no-capture h-5 min-w-0 flex-1 rounded-xs border border-(--vscode-focusBorder) bg-input-background px-1 text-[12px] text-input-foreground outline-none"
						data-testid="duplicate-rename-input"
						disabled={saving}
						onChange={(event) => setDraft(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter") save()
							if (event.key === "Escape") {
								setRenaming(false)
								setError("")
							}
						}}
						value={draft}
					/>
					<Button data-testid="duplicate-rename-save" disabled={saving} onClick={save} size="xs">
						{saving ? "Renaming…" : "Rename"}
					</Button>
					<Button
						disabled={saving}
						onClick={() => {
							setRenaming(false)
							setError("")
						}}
						size="xs"
						variant="secondary">
						Cancel
					</Button>
				</div>
			) : (
				<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-description">
					<span aria-hidden className="codicon codicon-warning shrink-0 text-[11px]! text-warning" />
					<span className="ph-no-capture min-w-0">
						Same name in {others.map((other) => other.place).join(", ")}
						{onKeep ? (onlyThisOn ? ". This is the one that's on." : ".") : note ? `. ${note}` : "."}
					</span>
					{onKeep && !onlyThisOn && (
						<LinkButton data-testid="duplicate-keep" onClick={onKeep}>
							Keep this one
						</LinkButton>
					)}
					<LinkButton
						data-testid="duplicate-rename"
						onClick={() => {
							setDraft(name)
							setRenaming(true)
						}}>
						Rename…
					</LinkButton>
				</div>
			)}
			{error && (
				<div className="mt-0.5 text-error" role="alert">
					{error}
				</div>
			)}
		</div>
	)
}
