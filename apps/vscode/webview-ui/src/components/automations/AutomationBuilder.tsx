import {
	AUTOMATION_SAVE_CONFLICT,
	type AutomationDefinition,
	automationDisplayName,
	emptyAutomation,
	validateAutomation,
} from "@shared/automations"
import { SaveAutomationRequest } from "@shared/proto/cline/automation"
import { EmptyRequest, StringRequest } from "@shared/proto/cline/common"
import { useEffect, useMemo, useState } from "react"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { InlineNotice } from "@/components/common/InlineNotice"
import { LinkButton } from "@/components/common/LinkButton"
import { Button } from "@/components/ui/button"
import { applyAutomationList, useAutomations } from "@/hooks/useAutomations"
import { cn } from "@/lib/utils"
import { AutomationServiceClient, FileServiceClient } from "@/services/grpc-client"
import { AutomationPromptEdit } from "./AutomationPromptEdit"
import { stepSummary } from "./automationSummary"
import { FIELD_CLASS, PromptField } from "./BuilderStepEditor"
import { type AutomationBuilderTarget, closeAutomationBuilder } from "./builderNavigation"
import { AutomationCanvas } from "./canvas/AutomationCanvas"

const SECTION_CLASS = "mt-3 mb-1 flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-description"
const LABEL_CLASS = "mt-1.5 mb-0.5 block text-[11px] text-description"

function DescribeBox({ onDraft }: { onDraft: (definition: AutomationDefinition, guesses: string[], model: string) => void }) {
	const [text, setText] = useState("")
	const [drafting, setDrafting] = useState(false)
	const [error, setError] = useState("")
	const draft = () => {
		setDrafting(true)
		setError("")
		AutomationServiceClient.draftAutomation(StringRequest.create({ value: text }))
			.then((response) => {
				try {
					onDraft(JSON.parse(response.definitionJson) as AutomationDefinition, response.guesses, response.model)
				} catch {
					setError("The draft couldn't be read. Try describing it again.")
				}
			})
			.catch((err) => setError(err?.message ?? String(err)))
			.finally(() => setDrafting(false))
	}
	return (
		<div className="mt-2 rounded-xs border border-editor-group-border px-2 py-1.5" data-testid="builder-describe">
			<div className="font-medium">Describe it, Cline drafts it</div>
			<PromptField
				label="What should it do? Name the steps, which run together, where you want to pick, and any models."
				onChange={setText}
				placeholder="Given a ticket: research it, have Opus and GPT each plan a fix, let me pick, then build it in a worktree."
				placeholders={[]}
				rows={3}
				testId="builder-describe-text"
				value={text}
			/>
			<div className="mt-1.5 flex flex-wrap items-center gap-2">
				<Button
					data-testid="builder-draft"
					disabled={drafting || !text.trim()}
					onClick={draft}
					size="xs"
					variant="secondary">
					{drafting ? "Drafting…" : "Draft it"}
				</Button>
				<span className="text-[11px] text-description">
					One model call, on Settings › Models › Background text. Nothing runs or saves until you do.
				</span>
			</div>
			{error && (
				<InlineNotice className="mt-1.5" tone="error">
					{error}
				</InlineNotice>
			)}
		</div>
	)
}

/**
 * The automation builder, open as the Rules & workflows panel's item: edits the name and details, and the steps on a canvas
 * (Inputs, the steps, Output; each node edits in an inspector with the composer's model selector,
 * Ask/Act and worktree), shows problems as you go, and writes the readable file on Save. "View file"
 * shows that file; when the panel is wide it sits beside the editor.
 */
export function AutomationBuilder({
	target,
	onBack = closeAutomationBuilder,
}: {
	target: AutomationBuilderTarget
	/** Back from the builder: to the Automations tab it opened from. */
	onBack?: () => void
}) {
	const { automations, loaded, workspaceDir } = useAutomations({ pollMs: 3000 })
	const initial = target.path ? automations.find((item) => item.path === target.path) : undefined
	const [definition, setDefinition] = useState<AutomationDefinition>(() => initial?.definition ?? emptyAutomation())
	const [baseFingerprint, setBaseFingerprint] = useState(initial?.fingerprint)
	const [scope, setScope] = useState<"workspace" | "global">(initial?.scope ?? (workspaceDir ? "workspace" : "global"))
	const [path, setPath] = useState(target.path)
	const existing = path ? automations.find((item) => item.path === path) : undefined
	const [showDescribe, setShowDescribe] = useState(!!target.describe)
	const [guesses, setGuesses] = useState<string[]>([])
	const [draftedWith, setDraftedWith] = useState("")
	const [fromTask, setFromTask] = useState<"loading" | "done" | "">(target.fromTask ? "loading" : "")
	const [showFile, setShowFile] = useState(false)
	const [fileText, setFileText] = useState("")
	const [saving, setSaving] = useState(false)
	const [saved, setSaved] = useState(false)
	const [error, setError] = useState("")
	// Save found the file changed elsewhere since it was opened: offer to save over it or load it.
	const [conflict, setConflict] = useState(false)
	const [dirty, setDirty] = useState(false)
	const [showPromptEdit, setShowPromptEdit] = useState(!!target.changeWithPrompt)

	// Follow saved changes while the canvas has no local edits.
	const [hydrated, setHydrated] = useState(!!initial?.definition || !target.path)
	useEffect(() => {
		if (dirty || saving || !existing?.definition || (hydrated && existing.fingerprint === baseFingerprint)) return
		setDefinition(existing.definition)
		setBaseFingerprint(existing.fingerprint)
		setScope(existing.scope)
		setHydrated(true)
	}, [baseFingerprint, dirty, existing, hydrated, saving])

	// "Save as an automation" on a task page: its threads become the draft (no model call).
	useEffect(() => {
		if (!target.fromTask) return
		let cancelled = false
		AutomationServiceClient.draftAutomationFromTask(StringRequest.create({ value: target.fromTask }))
			.then((response) => {
				if (cancelled) return
				const draft = JSON.parse(response.definitionJson) as AutomationDefinition
				setDefinition(draft)
				setGuesses(response.guesses)
				setFromTask("done")
			})
			.catch((err) => {
				if (cancelled) return
				setError(err?.message ?? String(err))
				setFromTask("")
			})
		return () => {
			cancelled = true
		}
	}, [target.fromTask])

	const issues = useMemo(() => validateAutomation(definition), [definition])

	useEffect(() => {
		if (!showFile) return
		const timer = setTimeout(() => {
			AutomationServiceClient.previewAutomationFile(StringRequest.create({ value: JSON.stringify(definition) }))
				.then((response) => setFileText(response.value))
				.catch((err) => setFileText(`The file couldn't be shown: ${err?.message ?? err}`))
		}, 200)
		return () => clearTimeout(timer)
	}, [definition, showFile])

	const update = (next: AutomationDefinition) => {
		setDefinition(next)
		setSaved(false)
		setDirty(true)
	}
	const save = (expectedFingerprint = baseFingerprint) => {
		setSaving(true)
		setError("")
		setConflict(false)
		AutomationServiceClient.saveAutomation(
			SaveAutomationRequest.create({
				definitionJson: JSON.stringify(definition),
				scope,
				previousPath: path,
				expectedFingerprint: path ? expectedFingerprint : undefined,
			}),
		)
			.then((response) => {
				applyAutomationList(response)
				setBaseFingerprint(response.automations.find((item) => item.path === response.savedPath)?.fingerprint)
				setPath(response.savedPath)
				setSaved(true)
				setDirty(false)
			})
			.catch((err) => {
				const message = err?.message ?? String(err)
				if (message.includes(AUTOMATION_SAVE_CONFLICT)) setConflict(true)
				else setError(message)
			})
			.finally(() => setSaving(false))
	}
	/** The file as it is on disk now, from a fresh list (another window's save may not have reached this one). */
	const readSaved = async () => {
		const list = await AutomationServiceClient.listAutomations(EmptyRequest.create({}))
		applyAutomationList(list)
		const info = list.automations.find((item) => item.path === path)
		if (!info) throw new Error("This automation file is gone. Save it again to make a new one.")
		return info
	}
	const saveOverConflict = () => {
		readSaved()
			.then((info) => save(info.fingerprint))
			.catch((err) => {
				setConflict(false)
				setPath(undefined)
				setBaseFingerprint(undefined)
				setError(err?.message ?? String(err))
			})
	}
	const loadSaved = () => {
		readSaved()
			.then((info) => {
				const loaded = info.definitionJson ? (JSON.parse(info.definitionJson) as AutomationDefinition) : undefined
				if (!loaded) throw new Error("The saved file has problems, so it can't be opened here. Open the file to fix it.")
				setDefinition(loaded)
				setScope(info.scope === "global" ? "global" : "workspace")
				setBaseFingerprint(info.fingerprint)
				setConflict(false)
				setDirty(false)
				setSaved(false)
			})
			.catch((err) => setError(err?.message ?? String(err)))
	}
	const saveBlock = issues.length ? `Fix ${issues.length === 1 ? "the problem" : `${issues.length} problems`} first` : undefined
	const title = automationDisplayName(definition) || "New automation"

	if (path && showPromptEdit) {
		return (
			<div className="flex flex-1 flex-col overflow-hidden" data-testid="automation-builder">
				<BuilderHeader
					onBack={() => setShowPromptEdit(false)}
					title={title === "New automation" ? existing?.name || "Automation" : title}
				/>
				<div className="min-h-0 flex-1 overflow-y-auto">
					<AutomationPromptEdit
						editorDraft={dirty ? { definition, baseFingerprint } : undefined}
						onDrop={() => setShowPromptEdit(false)}
						onKeep={(list) => {
							const entry = list.automations.find((item) => item.path === list.savedPath)
							if (entry?.definitionJson) {
								const kept = JSON.parse(entry.definitionJson) as AutomationDefinition
								setDefinition(kept)
								setScope(entry.scope === "global" ? "global" : "workspace")
								setHydrated(true)
							}
							applyAutomationList(list)
							setBaseFingerprint(entry?.fingerprint)
							setPath(list.savedPath)
							setSaved(true)
							setDirty(false)
							setError("")
							setShowPromptEdit(false)
						}}
						path={path}
					/>
				</div>
			</div>
		)
	}

	if (target.path && !hydrated) {
		return (
			<div className="flex flex-1 flex-col overflow-hidden" data-testid="automation-builder">
				<BuilderHeader onBack={onBack} title="Automation" />
				<div className="px-4 py-3 text-sm text-description">
					{loaded ? "This automation can't be opened in the builder: its file has problems." : "Loading…"}
					{loaded && (
						<LinkButton className="ml-1" onClick={() => openFile(target.path as string)}>
							Open the file
						</LinkButton>
					)}
				</div>
			</div>
		)
	}

	const editor = (
		<div className="min-w-0 flex-1 px-4 pb-4">
			{fromTask === "loading" && (
				<div className="mt-2 text-description" data-testid="builder-from-task-loading">
					Reading the task's threads…
				</div>
			)}
			{fromTask !== "loading" && (showDescribe || (definition.steps.length === 0 && !path && !fromTask)) && (
				<DescribeBox
					onDraft={(draft, nextGuesses, model) => {
						update({ ...draft, arguments: draft.arguments ?? [], steps: draft.steps ?? [] })
						setGuesses(nextGuesses)
						setDraftedWith(model)
						setShowDescribe(false)
					}}
				/>
			)}
			{(guesses.length > 0 || draftedWith || fromTask === "done") && (
				<InlineNotice className="mt-2" data-testid="builder-guesses" tone="info">
					<div>
						{fromTask === "done"
							? `Made from the task's threads (${definition.steps.length} ${definition.steps.length === 1 ? "step" : "steps"}). Check it before saving.`
							: `Drafted${draftedWith ? ` with ${draftedWith}` : ""}. Check it before saving.`}
					</div>
					{guesses.length > 0 && (
						<ul className="m-0 mt-1 pl-4">
							{guesses.map((guess) => (
								<li key={guess}>{guess}</li>
							))}
						</ul>
					)}
				</InlineNotice>
			)}

			<div className={SECTION_CLASS}>Basics</div>
			<div className="grid grid-cols-1 gap-x-3 min-[560px]:grid-cols-2">
				<label className="block">
					<span className={LABEL_CLASS}>Name (you type it as /name)</span>
					<input
						className={cn(FIELD_CLASS, "font-mono")}
						data-testid="builder-name"
						onChange={(event) => update({ ...definition, name: slugifyName(event.target.value) })}
						placeholder="ticket-to-pr"
						value={definition.name}
					/>
				</label>
				<label className="block">
					<span className={LABEL_CLASS}>Title (optional)</span>
					<input
						className={FIELD_CLASS}
						onChange={(event) => update({ ...definition, title: event.target.value })}
						placeholder="Ticket to PR"
						value={definition.title}
					/>
				</label>
			</div>
			<label className="block">
				<span className={LABEL_CLASS}>Description</span>
				<input
					className={FIELD_CLASS}
					data-testid="builder-description"
					onChange={(event) => update({ ...definition, description: event.target.value })}
					placeholder="One line on what it does"
					value={definition.description}
				/>
			</label>
			<CostLimitField
				key={`${hydrated}-${fromTask}`}
				onChange={(costLimit) => update({ ...definition, costLimit })}
				value={definition.costLimit}
			/>
			<label className="mt-1.5 block">
				<span className={LABEL_CLASS}>Notes from this automation</span>
				<select
					className={FIELD_CLASS}
					onChange={(event) => update({ ...definition, keepNotes: event.target.value === "keep" || undefined })}
					value={definition.keepNotes ? "keep" : "ask"}>
					<option value="ask">Ask me</option>
					<option value="keep">Keep automatically</option>
				</select>
				{definition.keepNotes && (
					<span className="mt-0.5 block text-[11px] text-description">
						Keeps task notes after each turn. About you, skills and workflows still ask.
					</span>
				)}
			</label>
			<div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
				<span className="text-description">Save to</span>
				{(["workspace", "global"] as const).map((value) => (
					<button
						aria-pressed={scope === value}
						className={cn(
							"cursor-pointer rounded-xs border border-solid px-1.5 leading-4 disabled:cursor-default disabled:opacity-50",
							scope === value
								? "border-(--vscode-focusBorder) bg-button-background text-button-foreground"
								: "border-editor-group-border bg-transparent text-foreground hover:bg-list-hover",
						)}
						disabled={value === "workspace" && !workspaceDir}
						key={value}
						onClick={() => {
							setScope(value)
							setSaved(false)
						}}
						title={
							value === "workspace" && !workspaceDir ? "Open a folder to keep automations in the repo" : undefined
						}
						type="button">
						{value === "workspace" ? "This repo" : "Everywhere"}
					</button>
				))}
				<span className="text-description">
					{scope === "workspace"
						? ".clinerules/automations/ (shared with the repo)"
						: "~/.cline/automations/ (just you)"}
				</span>
			</div>

			<div className={SECTION_CLASS}>Steps · {definition.steps.length}</div>
			<AutomationCanvas definition={definition} issues={issues} onChange={update} />
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<Button
					data-testid="builder-save"
					disabled={saving || !!saveBlock}
					onClick={() => save()}
					size="sm"
					title={saveBlock}>
					{saving ? "Saving…" : "Save"}
				</Button>
				{!showDescribe && definition.steps.length > 0 && !path && (
					<LinkButton className="text-[11px]" onClick={() => setShowDescribe(true)}>
						Describe it instead
					</LinkButton>
				)}
				<span className="min-w-0 flex-1 truncate text-[11px] text-description" data-testid="builder-status">
					{saved
						? `Saved. Type /${definition.name} in the chat to run it.`
						: saveBlock
							? saveBlock
							: definition.steps.length
								? stepSummary(definition)
								: ""}
				</span>
			</div>
			{conflict && (
				<InlineNotice className="mt-1.5" data-testid="builder-conflict" tone="warning">
					<span className="block">{AUTOMATION_SAVE_CONFLICT} Saving now would replace those changes.</span>
					<span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
						<LinkButton onClick={saveOverConflict}>Save mine over it</LinkButton>
						<LinkButton onClick={loadSaved}>Load the saved version (drops your edits)</LinkButton>
						{path && <LinkButton onClick={() => openFile(path)}>Open the file</LinkButton>}
					</span>
				</InlineNotice>
			)}
			{error && (
				<InlineNotice className="mt-1.5" tone="error">
					{error}
				</InlineNotice>
			)}
		</div>
	)

	return (
		<div className="flex flex-1 flex-col overflow-hidden" data-testid="automation-builder">
			<BuilderHeader onBack={onBack} title={title}>
				{path && (
					<LinkButton className="shrink-0 text-[11px]" onClick={() => setShowPromptEdit(true)}>
						Change with a prompt…
					</LinkButton>
				)}
				<HeaderIconButton
					aria-pressed={showFile}
					className={showFile ? "text-foreground" : undefined}
					icon="file-code"
					label={showFile ? "Hide the file" : "View the file it saves"}
					onClick={() => setShowFile((value) => !value)}
				/>
				{path && (
					<HeaderIconButton
						icon="go-to-file"
						label="Open the saved file in the editor"
						onClick={() => openFile(path)}
					/>
				)}
			</BuilderHeader>
			{/* One scroll region: the editor and (when wide) the file beside it scroll together. */}
			<div className="flex min-h-0 flex-1 flex-col overflow-y-auto min-[700px]:flex-row min-[700px]:items-start">
				{editor}
				{showFile && (
					<section
						className="mx-4 mb-4 min-w-0 rounded-xs border border-editor-group-border min-[700px]:sticky min-[700px]:top-0 min-[700px]:mx-0 min-[700px]:mr-4 min-[700px]:w-[45%]"
						data-testid="builder-file">
						<div className="border-b border-editor-group-border px-2 py-1 text-[11px] text-description">
							{scope === "workspace" ? ".clinerules" : "~/.cline"}/automations/{definition.name || "name"}.md · what
							Save writes
						</div>
						<pre className="ph-no-capture m-0 whitespace-pre-wrap px-2 py-1.5 font-mono text-[11px] leading-4">
							{fileText}
						</pre>
					</section>
				)}
			</div>
		</div>
	)
}

/** Dollars a run may spend; empty for no limit. Keeps what's typed ("2.") while the number is unfinished. */
function CostLimitField({ value, onChange }: { value: number | undefined; onChange: (next: number | undefined) => void }) {
	const [text, setText] = useState(value === undefined ? "" : String(value))
	return (
		<label className="block">
			<span className={LABEL_CLASS}>Cost limit (optional)</span>
			<span className="flex items-center gap-1.5">
				<span className="text-description">$</span>
				<input
					className={cn(FIELD_CLASS, "w-20 shrink-0")}
					data-testid="builder-cost-limit"
					inputMode="decimal"
					onChange={(event) => {
						const next = event.target.value.replace(/[^0-9.]/g, "")
						setText(next)
						const number = Number(next)
						onChange(next && Number.isFinite(number) && number > 0 ? number : undefined)
					}}
					placeholder="none"
					value={text}
				/>
			</span>
			<span className="mt-0.5 block text-[11px] text-description">
				A run stops itself once its threads spend this much. Resuming allows it again.
			</span>
		</label>
	)
}

function BuilderHeader({ title, children, onBack }: { title: string; children?: React.ReactNode; onBack: () => void }) {
	return (
		<div className="flex min-h-8 items-center gap-1 border-b border-editor-group-border px-2 py-1">
			<HeaderIconButton icon="arrow-left" label="Back" onClick={onBack} />
			<span className="min-w-0 truncate text-xs text-description">Automations ›</span>
			<span className="min-w-0 flex-1 truncate text-xs font-semibold" data-testid="builder-title">
				{title}
			</span>
			{children}
		</div>
	)
}

function openFile(path: string) {
	FileServiceClient.openFile(StringRequest.create({ value: path })).catch((error) =>
		console.error("Failed to open automation:", error),
	)
}

/** Names are typed as `/name`: lowercase, digits, - and _. */
function slugifyName(text: string): string {
	return text
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^a-z0-9_-]/g, "")
		.slice(0, 64)
}
