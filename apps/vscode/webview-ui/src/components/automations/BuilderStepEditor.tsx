import { automationModelName, findAutomationModel } from "@shared/automation-models"
import {
	type AutomationCheckpointStep,
	type AutomationDefinition,
	type AutomationOutput,
	type AutomationStep,
	type AutomationThreadSpec,
	type AutomationThreadStep,
	automationThreads,
	automationWorkspace,
	blankThread,
	CONTEXT_PLACEHOLDER,
	eachStepIndex,
	ITEM_PLACEHOLDER,
	MAX_EACH_AT_ONCE,
	uniqueStepId,
} from "@shared/automations"
import { isThreadWorkspaceChoice } from "@shared/thread-worktrees"
import { useMemo, useRef, useState } from "react"
import { ModelPickButton } from "@/components/models/ModelPickButton"
import type { SelectorRow } from "@/components/models/ModelSelector"
import { selectorDataFromModelSettings } from "@/components/models/modelSelectorRows"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"

export const FIELD_CLASS =
	"w-full min-w-0 rounded-xs border border-input-border bg-input-background px-1.5 py-0.5 text-xs text-input-foreground outline-none placeholder:text-input-placeholder focus:border-(--vscode-focusBorder)"
const LABEL_CLASS = "mt-1.5 mb-0.5 block text-[11px] text-description"
const CHIP_CLASS =
	"cursor-pointer rounded-full border border-solid border-editor-group-border bg-transparent px-1.5 font-mono text-[10.5px] leading-4 text-foreground hover:bg-list-hover"

/**
 * Placeholders a step may use: every argument, the user's context, the item after For each, and every
 * step (or together thread) before it.
 */
export function placeholdersBefore(definition: AutomationDefinition, stepId: string): string[] {
	const index = definition.steps.findIndex((step) => step.id === stepId)
	const each = eachStepIndex(definition.steps)
	return placeholdersFrom(definition, definition.steps.slice(0, Math.max(0, index)), each >= 0 && index > each)
}

/** Placeholders the final output may use: every argument, the context and every step (no item: it's per item). */
export function placeholdersForOutput(definition: AutomationDefinition): string[] {
	return placeholdersFrom(definition, definition.steps, false)
}

function placeholdersFrom(definition: AutomationDefinition, earlier: readonly AutomationStep[], perItem: boolean): string[] {
	return [
		...definition.arguments.map((arg) => `{{${arg.name}}}`),
		`{{${CONTEXT_PLACEHOLDER}}}`,
		...(perItem ? [`{{${ITEM_PLACEHOLDER}}}`] : []),
		...earlier.flatMap((step) =>
			step.kind === "task"
				? []
				: [`{{steps.${step.id}}}`, ...(step.kind === "together" ? step.threads.map((t) => `{{steps.${t.id}}}`) : [])],
		),
		...automationThreads(earlier).flatMap(({ thread }) =>
			(thread.outputs ?? []).filter(({ name }) => !!name).map(({ name }) => `{{steps.${thread.id}.${name}}}`),
		),
	]
}

/** A prompt with clickable placeholders under it; a click inserts at the cursor. */
export function PromptField({
	label,
	value,
	onChange,
	placeholders,
	placeholder,
	readOnly,
	rows = 4,
	testId,
}: {
	label: string
	value: string
	onChange: (next: string) => void
	placeholders: string[]
	placeholder?: string
	readOnly?: boolean
	rows?: number
	testId?: string
}) {
	const ref = useRef<HTMLTextAreaElement>(null)
	const insert = (token: string) => {
		const element = ref.current
		const start = element?.selectionStart ?? value.length
		const end = element?.selectionEnd ?? value.length
		onChange(`${value.slice(0, start)}${token}${value.slice(end)}`)
		requestAnimationFrame(() => {
			element?.focus()
			element?.setSelectionRange(start + token.length, start + token.length)
		})
	}
	return (
		<label className="block">
			<span className={LABEL_CLASS}>{label}</span>
			<textarea
				className={cn(FIELD_CLASS, "resize-y font-[inherit]")}
				data-testid={testId}
				onChange={(event) => onChange(event.target.value)}
				placeholder={placeholder}
				readOnly={readOnly}
				ref={ref}
				rows={rows}
				value={value}
			/>
			{placeholders.length > 0 && (
				<span className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-description">
					Insert
					{placeholders.map((token) => (
						<button className={CHIP_CLASS} key={token} onClick={() => insert(token)} type="button">
							{token}
						</button>
					))}
				</span>
			)}
		</label>
	)
}

const DEFAULT_ROW: SelectorRow = {
	id: "default",
	label: "Default model",
	detail: "The model Settings › Models uses for the step's mode",
	levels: null,
	noLevelsReason: "Uses the default model's level",
}

/** The step's model and level: the same picker as Settings, plus "Default model". Files store the model's name. */
function ModelField({
	thread,
	onChange,
}: {
	thread: AutomationThreadSpec
	onChange: (patch: Partial<AutomationThreadSpec>) => void
}) {
	const { modelSettings, navigateToSettings } = useExtensionState()
	const data = useMemo(() => (modelSettings ? selectorDataFromModelSettings(modelSettings) : undefined), [modelSettings])
	if (!modelSettings || !data) {
		return (
			<label className="block">
				<span className={LABEL_CLASS}>Model (its name, or leave empty for your current model)</span>
				<input
					className={FIELD_CLASS}
					onChange={(event) => onChange({ model: event.target.value })}
					placeholder="Default"
					value={thread.model}
				/>
			</label>
		)
	}
	const row = thread.model ? findAutomationModel(modelSettings, thread.model) : undefined
	const pick = !thread.model
		? { rowId: "default", levelId: "default" }
		: row
			? { rowId: row.id, levelId: thread.level || data.rows.find((r) => r.id === row.id)?.levels?.[0]?.id || "default" }
			: null
	return (
		<div className="flex flex-wrap items-center gap-1.5">
			<span className="text-[11px] text-description">Model</span>
			<ModelPickButton
				ladder={data.ladder}
				modelsLabel="Step model"
				onCommit={(next) => {
					if (next.rowId === "default") return onChange({ model: "", level: "" })
					const chosen = modelSettings.settings.models.find((model) => model.id === next.rowId)
					if (!chosen) return
					const offersLevels = !!data.rows.find((candidate) => candidate.id === next.rowId)?.levels
					onChange({ model: automationModelName(chosen), level: offersLevels ? next.levelId : "" })
				}}
				onManage={(target) => navigateToSettings(target ?? "models")}
				pick={pick}
				rows={[DEFAULT_ROW, ...data.rows]}
			/>
			{thread.model && !row && <span className="text-[11px] text-error">{thread.model} isn't set up here</span>}
		</div>
	)
}

function ModeField({ mode, onChange }: { mode: "ask" | "act"; onChange: (mode: "ask" | "act") => void }) {
	return (
		<div aria-label="Mode" className="flex items-center gap-1.5" role="radiogroup">
			<span className="text-[11px] text-description">Mode</span>
			{(["ask", "act"] as const).map((value) => (
				<button
					aria-checked={mode === value}
					className={cn(
						"cursor-pointer rounded-xs border border-solid px-1.5 text-[11px] leading-4",
						mode === value
							? "border-(--vscode-focusBorder) bg-button-background text-button-foreground"
							: "border-editor-group-border bg-transparent text-foreground hover:bg-list-hover",
					)}
					key={value}
					onClick={() => onChange(value)}
					role="radio"
					type="button">
					{value === "ask" ? "Ask" : "Act"}
				</button>
			))}
			<span className="text-[11px] text-description">{mode === "act" ? "Edits files." : "Reads and answers."}</span>
		</div>
	)
}

function ThreadFields({
	thread,
	onChange,
	placeholders,
	promptLabel = "Prompt",
	promptPlaceholder,
}: {
	thread: AutomationThreadSpec
	onChange: (patch: Partial<AutomationThreadSpec>) => void
	placeholders: string[]
	promptLabel?: string
	promptPlaceholder?: string
}) {
	const scope = automationWorkspace(thread)
	return (
		<>
			<PromptField
				label={promptLabel}
				onChange={(prompt) => onChange({ prompt })}
				placeholder={promptPlaceholder}
				placeholders={placeholders}
				testId={`builder-prompt-${thread.id}`}
				value={thread.prompt}
			/>
			<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
				<ModelField onChange={onChange} thread={thread} />
				<ModeField mode={thread.mode} onChange={(mode) => onChange({ mode })} />
				<label className="flex items-center gap-1 text-[11px]">
					Run in
					<select
						className={cn(FIELD_CLASS, "w-auto")}
						onChange={(event) => {
							const value = event.target.value
							onChange({ worktree: false, worktreeScope: isThreadWorkspaceChoice(value) ? value : undefined })
						}}
						value={scope ?? "default"}>
						<option value="default">Follow the task</option>
						<option value="task">Task worktree</option>
						<option value="thread">Its own worktree</option>
						<option value="workspace">Your workspace</option>
					</select>
				</label>
			</div>
			{(scope === "task" || scope === "thread") && (
				<div className="mt-0.5 text-[11px] text-description">
					{scope === "task"
						? "Creates a worktree that threads in this task can share."
						: "Starts a separate worktree for this thread."}
				</div>
			)}
			<OutputFields onChange={(outputs) => onChange({ outputs })} thread={thread} />
		</>
	)
}

function OutputFields({ thread, onChange }: { thread: AutomationThreadSpec; onChange: (outputs: AutomationOutput[]) => void }) {
	const outputs = thread.outputs ?? []
	const update = (index: number, patch: Partial<AutomationOutput>) =>
		onChange(outputs.map((output, i) => (i === index ? { ...output, ...patch } : output)))
	return (
		<div className="mt-2">
			<div className="flex items-center justify-between gap-2">
				<span className="text-[11px] text-description">Outputs</span>
				<button
					className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"
					onClick={() => onChange([...outputs, { name: "", description: "" }])}
					type="button">
					Add output
				</button>
			</div>
			{outputs.map((output, index) => (
				<div className="mt-1.5 rounded-xs border border-editor-group-border p-1.5" key={index}>
					<div className="flex items-center gap-1.5">
						<input
							aria-label="Output name"
							className={cn(FIELD_CLASS, "font-mono")}
							onChange={(event) => update(index, { name: event.target.value })}
							placeholder="e.g. findings"
							value={output.name}
						/>
						<button
							aria-label={`Remove output ${output.name || index + 1}`}
							className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent text-description hover:bg-list-hover hover:text-foreground"
							onClick={() => onChange(outputs.filter((_, i) => i !== index))}
							type="button">
							<span aria-hidden className="codicon codicon-close text-[12px]" />
						</button>
					</div>
					<input
						aria-label="Output description"
						className={cn(FIELD_CLASS, "mt-1")}
						onChange={(event) => update(index, { description: event.target.value })}
						placeholder="What should the thread record?"
						value={output.description}
					/>
					<label className="mt-1 flex items-center gap-1 text-[11px]">
						<input
							checked={!!output.saveAsNote}
							onChange={(event) => update(index, { saveAsNote: event.target.checked })}
							type="checkbox"
						/>
						Also save as a task note
					</label>
					{output.name && (
						<code className="block break-all text-[10.5px] text-description">{`{{steps.${thread.id}.${output.name}}}`}</code>
					)}
				</div>
			))}
		</div>
	)
}

/** Comma-separated choices, kept as typed until the field loses focus. */
function ChoicesInput({ value, onChange }: { value: string[]; onChange: (choices: string[]) => void }) {
	const [text, setText] = useState(value.join(", "))
	return (
		<input
			className={FIELD_CLASS}
			onBlur={() =>
				onChange(
					text
						.split(",")
						.map((choice) => choice.trim())
						.filter(Boolean),
				)
			}
			onChange={(event) => setText(event.target.value)}
			placeholder="Ship it, Try again"
			value={text}
		/>
	)
}

/**
 * Where an Ask you's typed answer goes: on to the next steps (as this step's output), or back to an
 * earlier Prompt thread, which goes on with it until the user picks a choice.
 */
function ReplyToField({
	definition,
	step,
	onChange,
}: {
	definition: AutomationDefinition
	step: AutomationCheckpointStep
	onChange: (replyTo: string | undefined) => void
}) {
	const index = definition.steps.findIndex((candidate) => candidate.id === step.id)
	const each = eachStepIndex(definition.steps)
	const targets = definition.steps.filter(
		(candidate, i): candidate is AutomationThreadStep =>
			candidate.kind === "thread" && i < index && !(each >= 0 && index > each && i < each),
	)
	const current = step.replyTo ? definition.steps.find((candidate) => candidate.id === step.replyTo) : undefined
	const listed = !step.replyTo || targets.some((target) => target.id === step.replyTo)
	return (
		<label className="block">
			<span className={LABEL_CLASS}>Typing an answer goes to</span>
			<select
				className={FIELD_CLASS}
				data-testid={`builder-reply-to-${step.id}`}
				onChange={(event) => onChange(event.target.value || undefined)}
				value={step.replyTo ?? ""}>
				<option value="">The next steps</option>
				{targets.map((target) => (
					<option key={target.id} value={target.id}>
						{target.title || target.id}
					</option>
				))}
				{!listed && <option value={step.replyTo}>{current?.title || step.replyTo} (not an earlier Prompt thread)</option>}
			</select>
			<span className="mt-0.5 block text-[11px] text-description">
				{step.replyTo
					? `Typed text goes to “${current?.title || step.replyTo}” as a message. Its new reply replaces {{steps.${step.replyTo}}}, and you're asked again until you pick a choice.`
					: targets.length
						? `Typed text becomes this step's output, {{steps.${step.id}}}, and reaches the steps after it.`
						: "Add a Prompt thread step before this one to send typed answers back to it."}
			</span>
		</label>
	)
}

/**
 * The selected node's editor, by kind. For Threads together, `member` edits one of its threads; without
 * it, the step's title, the shared prompt and the list of threads.
 */
export function BuilderStepEditor({
	definition,
	step,
	onChange,
	member,
	onOpenMember,
	onRemoveMember,
}: {
	definition: AutomationDefinition
	step: AutomationStep
	onChange: (next: AutomationStep) => void
	member?: number
	onOpenMember?: (id: string) => void
	/** Removes a Together thread the way the canvas deletes a node, with its Undo. */
	onRemoveMember?: (id: string) => void
}) {
	const placeholders = placeholdersBefore(definition, step.id)
	const titleField = (
		<label className="block">
			<span className={LABEL_CLASS}>{step.kind === "task" ? "Step name" : "Title"}</span>
			<input
				className={FIELD_CLASS}
				data-testid={`builder-title-${step.id}`}
				onChange={(event) => onChange({ ...step, title: event.target.value })}
				value={step.title}
			/>
		</label>
	)
	switch (step.kind) {
		case "task":
			return (
				<div>
					{titleField}
					<label className="block">
						<span className={LABEL_CLASS}>Find the task tagged with this ticket, or make one</span>
						<input
							className={FIELD_CLASS}
							onChange={(event) => onChange({ ...step, ticket: event.target.value })}
							value={step.ticket}
						/>
					</label>
					<label className="block">
						<span className={LABEL_CLASS}>Title for a new task (empty uses the ticket)</span>
						<input
							className={FIELD_CLASS}
							onChange={(event) => onChange({ ...step, newTaskTitle: event.target.value })}
							value={step.newTaskTitle}
						/>
					</label>
				</div>
			)
		case "thread":
			return (
				<div>
					{titleField}
					<ThreadFields
						onChange={(patch) => onChange({ ...step, ...patch })}
						placeholders={placeholders}
						promptPlaceholder="What this thread should do. End with what its reply should contain."
						thread={step}
					/>
				</div>
			)
		case "together": {
			const thread = member !== undefined ? step.threads[member] : undefined
			if (thread) {
				return (
					<div>
						<label className="block">
							<span className={LABEL_CLASS}>Title</span>
							<input
								className={FIELD_CLASS}
								data-testid={`builder-title-${thread.id}`}
								onChange={(event) =>
									onChange({
										...step,
										threads: step.threads.map((t, i) =>
											i === member ? { ...t, title: event.target.value } : t,
										),
									})
								}
								value={thread.title}
							/>
						</label>
						<ThreadFields
							onChange={(patch) =>
								onChange({
									...step,
									threads: step.threads.map((t, i) => (i === member ? { ...t, ...patch } : t)),
								})
							}
							placeholders={placeholders}
							promptLabel={`Its own prompt (empty uses the one on “${step.title || step.id}”)`}
							thread={thread}
						/>
					</div>
				)
			}
			return (
				<div>
					{titleField}
					<PromptField
						label="Prompt for every thread (a thread can have its own instead)"
						onChange={(prompt) => onChange({ ...step, prompt })}
						placeholder="e.g. Review the change and list risks on their lines."
						placeholders={placeholders}
						testId={`builder-prompt-${step.id}`}
						value={step.prompt}
					/>
					<div className={LABEL_CLASS}>Threads, all at once · select one to set its model and prompt</div>
					<ul className="m-0 flex list-none flex-col gap-1 p-0">
						{step.threads.map((t, index) => (
							<li className="flex items-center gap-1.5" key={t.id}>
								<input
									aria-label={`Thread ${index + 1} title`}
									className={FIELD_CLASS}
									onChange={(event) =>
										onChange({
											...step,
											threads: step.threads.map((candidate, i) =>
												i === index ? { ...candidate, title: event.target.value } : candidate,
											),
										})
									}
									value={t.title}
								/>
								{onOpenMember && (
									<button
										className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"
										onClick={() => onOpenMember(t.id)}
										type="button">
										Edit
									</button>
								)}
								<button
									aria-label={`Remove ${t.title || "thread"}`}
									className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description hover:bg-list-hover hover:text-foreground disabled:cursor-default disabled:opacity-40"
									disabled={step.threads.length <= 2}
									onClick={() =>
										onRemoveMember
											? onRemoveMember(t.id)
											: onChange({ ...step, threads: step.threads.filter((_, i) => i !== index) })
									}
									title={step.threads.length <= 2 ? "Together needs at least 2 threads" : "Remove"}
									type="button">
									<span aria-hidden className="codicon codicon-close text-[12px]" />
								</button>
							</li>
						))}
					</ul>
					<button
						className="mt-1.5 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"
						data-testid={`builder-add-member-${step.id}`}
						onClick={() => {
							const id = uniqueStepId(
								`${step.id}-${String.fromCharCode(97 + step.threads.length)}`,
								definition.steps,
							)
							onChange({
								...step,
								threads: [...step.threads, blankThread(id, `Thread ${step.threads.length + 1}`)],
							})
						}}
						type="button">
						＋ Thread
					</button>
				</div>
			)
		}
		case "checkpoint": {
			// The same sources validation accepts: earlier Together steps, in the same item run after For each.
			const index = definition.steps.findIndex((candidate) => candidate.id === step.id)
			const each = eachStepIndex(definition.steps)
			const groups = definition.steps.filter(
				(candidate, i) => candidate.kind === "together" && i < index && !(each >= 0 && index > each && i < each),
			)
			// A source that moved below this step, or was deleted, stays stored until you pick again: say so.
			const missingSource = !!step.choicesFrom && !groups.some((group) => group.id === step.choicesFrom)
			const sourceIndex = definition.steps.findIndex((candidate) => candidate.id === step.choicesFrom)
			const source = definition.steps[sourceIndex]
			const missingTitle = source?.title || step.choicesFrom
			const missingWhy = !source
				? `The step “${step.choicesFrom}” is gone, so it can't give the choices.`
				: source.kind !== "together"
					? `“${missingTitle}” isn't a Threads together step, so it can't give the choices.`
					: sourceIndex > index
						? `“${missingTitle}” runs after this step now, so its threads can't be the choices.`
						: `“${missingTitle}” runs before For each, so each item can't pick from its threads.`
			return (
				<div>
					{titleField}
					<PromptField
						label="What to ask you"
						onChange={(question) => onChange({ ...step, question })}
						placeholders={placeholders}
						rows={2}
						value={step.question}
					/>
					<label className="block">
						<span className={LABEL_CLASS}>Choices</span>
						<select
							className={FIELD_CLASS}
							data-testid={`builder-choices-from-${step.id}`}
							onChange={(event) => onChange({ ...step, choicesFrom: event.target.value })}
							value={step.choicesFrom}>
							<option value="">Fixed choices (or just Continue)</option>
							{groups.map((group) => (
								<option key={group.id} value={group.id}>
									Pick one of the threads in “{group.title}”
								</option>
							))}
							{missingSource && (
								<option value={step.choicesFrom}>“{missingTitle}” (not an earlier Threads together step)</option>
							)}
						</select>
					</label>
					{missingSource ? (
						<div className="mt-0.5 text-[11px] text-description" data-testid={`builder-choices-missing-${step.id}`}>
							{missingWhy}{" "}
							{groups.length ? "Pick another above, or " : "Add a Threads together step before this one, or "}
							<button
								className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"
								onClick={() => onChange({ ...step, choicesFrom: "" })}
								type="button">
								use fixed choices
							</button>
							.
						</div>
					) : (
						groups.length === 0 && (
							<div className="mt-0.5 text-[11px] text-description">
								Add a Threads together step before this one to pick between its threads.
							</div>
						)
					)}
					{!step.choicesFrom && (
						<label className="block">
							<span className={LABEL_CLASS}>Fixed choices, separated by commas (empty shows Continue)</span>
							<ChoicesInput onChange={(choices) => onChange({ ...step, choices })} value={step.choices} />
						</label>
					)}
					<ReplyToField definition={definition} onChange={(replyTo) => onChange({ ...step, replyTo })} step={step} />
					<div className="mt-1 text-[11px] text-description">
						Later steps get the pick with {`{{steps.${step.id}}}`}: the picked thread's reply, or the choice's name.
					</div>
				</div>
			)
		}
		case "each": {
			const itemPlaceholders = [...placeholders, `{{${ITEM_PLACEHOLDER}}}`]
			return (
				<div>
					{titleField}
					<PromptField
						label="The list to go through: one item per line, a JSON list, or comma-separated"
						onChange={(items) => onChange({ ...step, items: items.replace(/\n/g, " ") })}
						placeholder="e.g. {{tickets}} or {{steps.plan.list}}"
						placeholders={placeholders.filter((placeholder) => placeholder !== `{{${CONTEXT_PLACEHOLDER}}}`)}
						rows={1}
						testId={`builder-items-${step.id}`}
						value={step.items}
					/>
					<PromptField
						label="Find each item's task by this ticket (empty makes a new task per item)"
						onChange={(ticket) => onChange({ ...step, ticket: ticket.replace(/\n/g, " ") })}
						placeholder="e.g. {{item}}"
						placeholders={[`{{${ITEM_PLACEHOLDER}}}`]}
						rows={1}
						value={step.ticket}
					/>
					<PromptField
						label="Title for a new task (empty uses the item)"
						onChange={(newTaskTitle) => onChange({ ...step, newTaskTitle: newTaskTitle.replace(/\n/g, " ") })}
						placeholders={itemPlaceholders.filter((placeholder) => !placeholder.startsWith("{{steps."))}
						rows={1}
						value={step.newTaskTitle}
					/>
					<label className="mt-1.5 flex items-center gap-1.5 text-[11px] text-description">
						<span>Items at once</span>
						<input
							aria-label="Items at once"
							className={cn(FIELD_CLASS, "w-14")}
							max={MAX_EACH_AT_ONCE}
							min={1}
							onChange={(event) => onChange({ ...step, atOnce: Number(event.target.value) || 1 })}
							type="number"
							value={step.atOnce}
						/>
						<span>of up to {MAX_EACH_AT_ONCE}</span>
					</label>
					<div className="mt-1 text-[11px] text-description">
						Every step after this one runs once per item, in that item's task, with {`{{${ITEM_PLACEHOLDER}}}`} as the
						item. One item failing doesn't stop the others; Retry goes on with only those that didn't finish.
					</div>
				</div>
			)
		}
	}
}
