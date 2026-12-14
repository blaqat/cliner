import type { NotebookActionRequest } from "@shared/proto/cline/task_group"
import { looksRunnable, SKILL_ITEM_LABELS } from "@shared/skillsets"
import type { NotebookChange } from "@shared/task-groups"
import { type KeyboardEvent, useEffect, useState } from "react"
import { InlineNotice } from "@/components/common/InlineNotice"
import { LinkButton } from "@/components/common/LinkButton"
import { DocEditor } from "@/components/docEditor/DocEditor"
import { MarkedCode, MarkedNote } from "@/components/docEditor/MarkedNote"
import { NotebookDiff, PROPOSAL_BODY_CLASS } from "@/components/taskGroup/NotebookDiff"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { getCurrentPlatform } from "@/utils/platformUtils"
import { RunsCodeChip } from "./SkillBits"

const FIELD_CLASS =
	"w-full min-w-0 rounded-xs border border-solid border-input-border bg-input-background px-2 py-1 text-xs text-input-foreground placeholder:text-input-placeholder focus:outline focus:outline-1 focus:outline-(--vscode-focusBorder)"

/** Two or three choices as one pill, like the composer's Ask / Act switch. */

/**
 * Enter and Escape commit a field the way leaving it does. Escape stops there, so the opened
 * change doesn't collapse and drop the text; the next Escape collapses it.
 */
function commitOnKey(event: KeyboardEvent<HTMLInputElement>) {
	if (event.key !== "Enter" && event.key !== "Escape") return
	if (event.key === "Escape") event.preventDefault()
	event.currentTarget.blur()
}

export function Segmented<T extends string>({
	label,
	value,
	options,
	onChange,
	disabled,
}: {
	label: string
	value: T
	options: { value: T; label: string; title?: string }[]
	onChange: (value: T) => void
	disabled?: boolean
}) {
	return (
		<div
			aria-label={label}
			className="inline-flex shrink-0 overflow-hidden rounded-full border border-solid border-input-border text-[11px]"
			role="radiogroup">
			{options.map((option) => (
				<button
					aria-checked={value === option.value}
					className={cn(
						"cursor-pointer border-0 px-2.5 py-0.5 font-[inherit] text-[11px] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-(--vscode-focusBorder) disabled:cursor-default",
						value === option.value
							? "bg-(--vscode-button-background) text-(--vscode-button-foreground)"
							: "bg-transparent text-description hover:text-foreground",
					)}
					disabled={disabled}
					key={option.value}
					onClick={() => value !== option.value && onChange(option.value)}
					role="radio"
					title={option.title}
					type="button">
					{option.label}
				</button>
			))}
		</div>
	)
}

/** The files a staged skill will write, scripts flagged. */
export function draftFiles(change: NotebookChange): { path: string; runsCode: boolean }[] {
	const kind = change.skill?.kind ?? "skill"
	const main =
		kind === "skill"
			? "SKILL.md"
			: (change.skill?.targetPath?.split(/[\\/]/).pop() ??
				(kind === "hook"
					? `${change.skill?.hookType ?? change.name}${getCurrentPlatform() === "windows" ? ".ps1" : ""}`
					: `${change.name}.md`))
	const extra = kind === "skill" ? (change.skill?.files ?? []) : []
	return [
		{ path: main, runsCode: kind === "hook" },
		...extra.map((file) => ({ path: file.path, runsCode: looksRunnable(file.path) })),
	]
}

/**
 * A staged skill or workflow opened from the review row: what it is (Kind),
 * where it goes (Where), its name and description, its files, and the body
 * with Preview / Edit. Keep writes it and switches it on.
 */
export function OpenedSkillDraft({
	change,
	sending,
	hasWorkspace,
	hooksEnabled,
	onHooksSettings,
	onKeep,
	onDrop,
	onAction,
}: {
	change: NotebookChange
	sending: boolean
	hasWorkspace: boolean
	hooksEnabled?: boolean
	onHooksSettings?: () => void
	onKeep: () => void
	onDrop: () => void
	onAction: (action: string, extra?: Partial<NotebookActionRequest>) => void
}) {
	const draft = change.skill
	const kind = draft?.kind ?? "skill"
	const scope = draft?.scope ?? "global"
	const [editing, setEditing] = useState(false)
	// An edit opens on what changed; the whole document is one click away.
	const [whole, setWhole] = useState(false)
	const [name, setName] = useState(change.name)
	const [description, setDescription] = useState(change.description)
	useEffect(() => setName(change.name), [change.name])
	useEffect(() => setDescription(change.description), [change.description])
	const content = change.content ?? ""
	const [showBoth, setShowBoth] = useState(false)
	const files = draftFiles(change)
	const scripts = files.filter((file) => file.runsCode).length
	const editsExisting = change.op === "update" && !!draft?.targetPath
	const code = kind === "hook" || kind === "automation"
	const noWorkspace = scope === "workspace" && !hasWorkspace
	const keepBlocked = !!draft?.conflict || !!draft?.validationError || noWorkspace
	const preview = (text: string) =>
		code ? (
			<MarkedCode content={text} diff={change.diff ?? []} />
		) : (
			<MarkedNote content={text} diff={change.op === "create" ? [] : (change.diff ?? [])} />
		)

	// Every change sends the whole target (proto strings can't say "unchanged").
	const target = (patch: Partial<NotebookActionRequest>) =>
		onAction("skill_target", {
			kind,
			isGlobal: scope === "global",
			name: change.name,
			description: change.description,
			...patch,
		})
	const commitName = () => {
		const trimmed = name.trim()
		if (trimmed && trimmed !== change.name) target({ name: trimmed })
		else setName(change.name)
	}
	const commitDescription = () => {
		if (description.trim() !== change.description) target({ description: description.trim() })
	}
	// Keep takes fields the user hasn't left yet with it, in one step.
	const keep = () => {
		const trimmedName = name.trim()
		const nameEdited =
			kind !== "hook" && kind !== "automation" && !editsExisting && !!trimmedName && trimmedName !== change.name
		const descriptionEdited = kind === "skill" && description.trim() !== change.description
		if (!nameEdited && !descriptionEdited) return onKeep()
		onAction("skill_target_keep", {
			kind,
			isGlobal: scope === "global",
			name: nameEdited ? trimmedName : change.name,
			description: descriptionEdited ? description.trim() : change.description,
		})
	}

	return (
		<div className="mt-2 border-0 border-t border-solid border-editor-group-border pt-2" data-testid="skill-draft-opened">
			{draft?.conflict && (
				<InlineNotice className="mb-2 bg-(--vscode-editor-background)" tone="warning">
					Changed on disk: {Object.keys(draft.conflict).join(", ")}. Mine is the file on disk. Theirs is the proposed
					change.
					<div className="mt-1.5 flex flex-wrap gap-1.5">
						<Button disabled={sending} onClick={onDrop} size="xs" variant="secondary">
							Keep mine
						</Button>
						<Button
							disabled={sending || !!draft.validationError}
							onClick={() => onAction("skill_keep_theirs")}
							size="xs">
							Keep theirs
						</Button>
						<Button onClick={() => setShowBoth((value) => !value)} size="xs" variant="secondary">
							Open both
						</Button>
					</div>
					{showBoth &&
						Object.entries(draft.conflict).map(([file, disk]) => (
							<div className="mt-2" key={file}>
								<div className="break-all">{file} · Mine on disk</div>
								<pre className="whitespace-pre-wrap break-all">
									{disk === null
										? "File removed"
										: new TextDecoder().decode(Uint8Array.from(atob(disk), (char) => char.charCodeAt(0)))}
								</pre>
								<div>Theirs from this turn</div>
								<pre className="whitespace-pre-wrap break-all">
									{file === "SKILL.md" || kind !== "skill"
										? content
										: draft.files?.find((entry) => entry.path === file)?.content}
								</pre>
							</div>
						))}
				</InlineNotice>
			)}
			{change.summary && <p className="m-0 mb-2 italic text-description">“{change.summary}”</p>}
			<div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5">
				<span className="text-[11px] text-description">Kind</span>
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{kind === "skill" || kind === "workflow" ? (
						<Segmented
							disabled={sending}
							label="Kind"
							onChange={(value) => target({ kind: value })}
							options={[
								{ value: "skill", label: "Skill" },
								{ value: "workflow", label: "Workflow" },
							]}
							value={kind}
						/>
					) : (
						<span>
							{SKILL_ITEM_LABELS[kind]}
							{kind === "hook" && draft?.hookType ? ` · ${draft.hookType}` : ""}
						</span>
					)}
				</div>
				<span />
				<span className="text-[11px] text-description">
					{kind === "skill" && "Cline loads a skill by itself when a task matches its description."}
					{kind === "workflow" && `A workflow waits for you to type /${change.name}.`}
					{kind === "hook" && "This script runs when its event happens."}
					{kind === "rule" && "Cline reads this rule when it works."}
					{kind === "automation" && "Start this automation from the composer or the Automations tab."}
				</span>
				<span className="text-[11px] text-description">Where</span>
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<Segmented
						disabled={sending || editsExisting}
						label="Where"
						onChange={(value) => target({ isGlobal: value === "global" })}
						options={[
							{ value: "global", label: "All projects" },
							{
								value: "workspace",
								label: "This workspace",
								title: hasWorkspace ? undefined : "Open a folder first",
							},
						]}
						value={scope}
					/>
					{editsExisting && <span className="text-[11px] text-description">edits the one you have</span>}
					{!editsExisting && scope === "workspace" && !hasWorkspace && (
						<span className="text-[11px] text-warning">No folder is open; switch to All projects to keep it.</span>
					)}
				</div>
				<label className="text-[11px] text-description" htmlFor={`skill-name-${change.slug}`}>
					Name
				</label>
				<input
					aria-label={`${SKILL_ITEM_LABELS[kind]} name`}
					className={cn(FIELD_CLASS, "font-mono")}
					disabled={sending || editsExisting || code}
					id={`skill-name-${change.slug}`}
					onBlur={commitName}
					onChange={(event) => setName(event.target.value)}
					onKeyDown={commitOnKey}
					value={name}
				/>
				{kind === "skill" && (
					<>
						<label className="text-[11px] text-description" htmlFor={`skill-description-${change.slug}`}>
							When
						</label>
						<input
							aria-label="Skill description"
							className={FIELD_CLASS}
							disabled={sending}
							id={`skill-description-${change.slug}`}
							onBlur={commitDescription}
							onChange={(event) => setDescription(event.target.value)}
							onKeyDown={commitOnKey}
							placeholder="When should Cline use it?"
							value={description}
						/>
					</>
				)}
				<span className="self-start pt-0.5 text-[11px] text-description">Files</span>
				<ul className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
					{files.map((file) => (
						<li className="flex min-w-0 items-center gap-1.5 text-[11px]" key={file.path}>
							<span
								aria-hidden
								className={cn(
									"codicon shrink-0 text-[11px]!",
									file.runsCode ? "codicon-terminal text-warning" : "codicon-file text-description",
								)}
							/>
							<span className="min-w-0 truncate font-mono">{file.path}</span>
							{file.runsCode && <RunsCodeChip />}
						</li>
					))}
				</ul>
			</div>
			{draft?.validationError && (
				<InlineNotice className="mt-2" tone="error">
					{draft.validationError} Use Edit to fix the file, or Drop to remove the proposal.
				</InlineNotice>
			)}
			{kind === "hook" && hooksEnabled === false && (
				<p className="m-0 mt-2 text-[11px] text-description">
					Hooks are off. <LinkButton onClick={onHooksSettings}>Open hook settings</LinkButton>
				</p>
			)}
			<div className="mt-2">
				{editing ? (
					<DocEditor
						className={PROPOSAL_BODY_CLASS}
						initialMode="edit"
						label={`${change.name} body`}
						onSave={async (body) => {
							onAction("save_pending", { content: body, baseContent: content })
							setEditing(false)
						}}
						plainText={code}
						renderPreview={code ? (text) => <MarkedCode content={text} diff={[]} /> : undefined}
						value={content}
					/>
				) : (
					<div
						className={PROPOSAL_BODY_CLASS}
						data-proposal-scroll
						data-testid="skill-draft-body"
						key={whole ? "file" : "changes"}>
						{change.op === "update" && !whole ? (
							<NotebookDiff jumpToChange lines={change.diff ?? []} />
						) : (
							<div className="rounded-xs bg-(--vscode-editor-background) px-1 py-1">{preview(content)}</div>
						)}
					</div>
				)}
			</div>
			{!editing && (
				<div className="mt-2 flex flex-wrap items-center gap-1.5">
					<Button
						aria-label={`Keep ${change.name}`}
						disabled={sending || keepBlocked}
						onClick={keep}
						onMouseDown={(event) => event.preventDefault()}
						// Don't blur a field on press: the field's own save would race the Keep.
						size="xs"
						title={draft?.validationError}>
						Keep this one
					</Button>
					{kind === "hook" && hooksEnabled && (
						<Button
							disabled={sending || keepBlocked}
							onClick={() => onAction("skill_keep_hook_on")}
							size="xs"
							variant="secondary">
							Keep and turn on
						</Button>
					)}
					<Button aria-label={`Drop ${change.name}`} disabled={sending} onClick={onDrop} size="xs" variant="secondary">
						Drop
					</Button>
					<Button
						aria-label={`Edit ${change.name}`}
						disabled={sending}
						onClick={() => setEditing(true)}
						size="xs"
						variant="secondary">
						Edit
					</Button>
					<span className="flex-1" />
					{change.op === "update" && (
						<LinkButton className="text-[11px]" onClick={() => setWhole((value) => !value)}>
							{whole ? "Show changes" : `Show whole ${kind}`}
						</LinkButton>
					)}
					<span className="text-[11px] text-description">
						{kind === "hook" ? "Off once kept" : scripts ? `${scripts} script${scripts === 1 ? "" : "s"}` : ""}
					</span>
				</div>
			)}
		</div>
	)
}
