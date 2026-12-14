import {
	AUTOMATION_ARG_KINDS,
	type AutomationArgument,
	type AutomationDefinition,
	CONTEXT_PLACEHOLDER,
	eachStepIndex,
} from "@shared/automations"
import { useRef, useState } from "react"
import { cn } from "@/lib/utils"
import { FIELD_CLASS, PromptField, placeholdersForOutput } from "../BuilderStepEditor"

function ArgumentRow({
	arg,
	onChange,
	onRemove,
}: {
	arg: AutomationArgument
	onChange: (next: AutomationArgument) => void
	onRemove: () => void
}) {
	const saved = (arg.choices ?? []).join(", ")
	const [choices, setChoices] = useState(saved)
	// The draft follows the argument when it changes from outside (undo, a prompt edit, a removed row above).
	const [draftOf, setDraftOf] = useState(saved)
	if (draftOf !== saved) {
		setDraftOf(saved)
		setChoices(saved)
	}
	return (
		<div
			className="mb-1.5 rounded-xs border border-editor-group-border px-2 py-1.5"
			data-testid={`builder-arg-${arg.name || "new"}`}>
			<div className="flex items-center gap-1.5">
				<input
					aria-label="Argument name"
					className={cn(FIELD_CLASS, "min-w-0 flex-1 font-mono")}
					onChange={(event) => onChange({ ...arg, name: event.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, "") })}
					placeholder="ticket"
					value={arg.name}
				/>
				<select
					aria-label="Kind"
					className={cn(FIELD_CLASS, "w-auto shrink-0")}
					onChange={(event) => onChange({ ...arg, kind: event.target.value as AutomationArgument["kind"] })}
					value={arg.kind}>
					{AUTOMATION_ARG_KINDS.map((kind) => (
						<option key={kind} value={kind}>
							{kind}
						</option>
					))}
				</select>
				<label className="flex shrink-0 items-center gap-1 text-[11px]">
					<input
						checked={arg.required}
						onChange={(event) => onChange({ ...arg, required: event.target.checked })}
						type="checkbox"
					/>
					Required
				</label>
				<button
					aria-label={`Remove ${arg.name || "argument"}`}
					className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description hover:bg-list-hover hover:text-foreground"
					onClick={onRemove}
					type="button">
					<span aria-hidden className="codicon codicon-close text-[12px]" />
				</button>
			</div>
			<input
				aria-label="What it is"
				className={cn(FIELD_CLASS, "mt-1")}
				onChange={(event) => onChange({ ...arg, description: event.target.value })}
				placeholder="What it is (shown in the start form)"
				value={arg.description}
			/>
			<div className="mt-1 flex items-center gap-1.5">
				{arg.kind === "choice" && (
					<input
						aria-label="Choices"
						className={FIELD_CLASS}
						onBlur={() =>
							onChange({
								...arg,
								choices: choices
									.split(",")
									.map((choice) => choice.trim())
									.filter(Boolean),
							})
						}
						onChange={(event) => setChoices(event.target.value)}
						placeholder="Choices, separated by commas"
						value={choices}
					/>
				)}
				<input
					aria-label="Default"
					className={FIELD_CLASS}
					onChange={(event) => onChange({ ...arg, default: event.target.value || undefined })}
					placeholder="Default (optional)"
					value={arg.default ?? ""}
				/>
			</div>
			<div className="mt-0.5 text-[11px] text-description">
				{arg.kind === "ticket"
					? "Filled from the thread's or task's ticket tag when it has one; otherwise typed."
					: arg.kind === "branch"
						? "The start form offers the current branch."
						: arg.kind === "choice"
							? "Picked from the list in the start form."
							: "Typed in the start form."}
			</div>
		</div>
	)
}

/** The Inputs node's editor: the arguments typed after /name, and a note on the context. */
export function InputsEditor({
	definition,
	onChange,
}: {
	definition: AutomationDefinition
	onChange: (next: AutomationDefinition) => void
}) {
	// Rows keep their identity across removals, so a row's local draft never lands on another argument.
	// Names can't be keys: they change as you type and can repeat while you do.
	const keys = useRef<number[]>([])
	const nextKey = useRef(0)
	if (keys.current.length !== definition.arguments.length) {
		keys.current = definition.arguments.map(() => nextKey.current++)
	}
	return (
		<div>
			<div className="mt-1.5 mb-1 flex items-center text-[11px] text-description">
				Arguments, typed after /{definition.name || "name"}
				<button
					className="ml-auto cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"
					data-testid="builder-add-arg"
					onClick={() => {
						keys.current = [...keys.current, nextKey.current++]
						onChange({
							...definition,
							arguments: [...definition.arguments, { name: "", kind: "text", required: false, description: "" }],
						})
					}}
					type="button">
					＋ Argument
				</button>
			</div>
			{definition.arguments.length === 0 && (
				<div className="mb-1.5 text-[11px] text-description">
					None. Add one for anything that changes per run, like the ticket.
				</div>
			)}
			{definition.arguments.map((arg, index) => (
				<ArgumentRow
					arg={arg}
					key={keys.current[index]}
					onChange={(next) =>
						onChange({ ...definition, arguments: definition.arguments.map((a, i) => (i === index ? next : a)) })
					}
					onRemove={() => {
						keys.current = keys.current.filter((_, i) => i !== index)
						onChange({ ...definition, arguments: definition.arguments.filter((_, i) => i !== index) })
					}}
				/>
			))}
			<div className="text-[11px] text-description">
				Steps also get <span className="font-mono text-foreground">{`{{${CONTEXT_PLACEHOLDER}}}`}</span>: what you add
				when you start a run, with any images and files.
			</div>
		</div>
	)
}

/** The Output node's editor: the final output template; empty uses the last step's reply. */
export function OutputEditor({
	definition,
	onChange,
}: {
	definition: AutomationDefinition
	onChange: (next: AutomationDefinition) => void
}) {
	const fansOut = eachStepIndex(definition.steps) >= 0
	return (
		<div>
			<PromptField
				label="Final output: shown at the end of the automation thread and under its row"
				onChange={(output) => onChange({ ...definition, output: output || undefined })}
				placeholder="Empty: the reply of the last Prompt thread or Threads together step. Or write it, like {{steps.review}}"
				placeholders={placeholdersForOutput(definition)}
				rows={3}
				testId="builder-output"
				value={definition.output ?? ""}
			/>
			<div className="mt-1 text-[11px] text-description">
				{fansOut
					? "With For each, every item's output is listed under the item's name."
					: "Placeholders fill in when the run ends, like they do in prompts."}
			</div>
		</div>
	)
}
