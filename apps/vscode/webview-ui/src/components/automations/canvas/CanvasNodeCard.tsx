import {
	AUTOMATION_STEP_LABELS,
	type AutomationDefinition,
	type AutomationIssue,
	type AutomationThreadSpec,
	automationWorkspace,
	CONTEXT_PLACEHOLDER,
} from "@shared/automations"
import { forwardRef } from "react"
import { cn } from "@/lib/utils"
import { CARD_PAD, type CanvasBox } from "./layout"
import { type CanvasNodeInfo, type CanvasUse, nodeMember, nodeStep, STEP_ICONS } from "./model"

const CHIP_CLASS =
	"inline-flex max-w-full min-w-0 items-center rounded-full border border-solid border-editor-group-border px-1.5 text-[10.5px] leading-4"

/** "Sonnet 5.5 · Ask · task worktree": a thread's model, mode and where it runs. */
export function threadMeta(thread: AutomationThreadSpec): string {
	const scope = automationWorkspace(thread)
	return [
		thread.model || "Default model",
		thread.mode === "act" ? "Act" : "Ask",
		scope === "task" ? "task worktree" : scope === "thread" ? "own worktree" : scope === "workspace" ? "your workspace" : "",
	]
		.filter(Boolean)
		.join(" · ")
}

function firstLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.replace(/^#+\s*/, "").trim())
			.find(Boolean) ?? ""
	)
}

interface CardText {
	icon: string
	title: string
	/** The kind, after the title. */
	kind?: string
	meta?: string
	/** The prompt or question's first line. */
	detail?: string
	/** Shown in italics when there's no detail. */
	empty?: string
}

function cardText(definition: AutomationDefinition, node: CanvasNodeInfo): CardText {
	if (node.kind === "inputs")
		return {
			icon: "symbol-parameter",
			title: "Inputs",
			meta: definition.arguments.length ? undefined : "No arguments. Select to add one.",
		}
	if (node.kind === "output") {
		const output = definition.output?.trim()
		return {
			icon: "output",
			title: "Output",
			...(output ? { detail: firstLine(output) } : { empty: "Last step's reply" }),
		}
	}
	const member = nodeMember(definition, node)
	if (member) {
		const step = nodeStep(definition, node)
		return {
			icon: STEP_ICONS.thread,
			title: member.title || member.id,
			meta: threadMeta(member),
			...(member.prompt.trim()
				? { detail: firstLine(member.prompt) }
				: { empty: `Uses the prompt on “${step?.title || step?.id}”` }),
		}
	}
	const step = nodeStep(definition, node)
	if (!step) return { icon: "circle", title: node.key }
	const base = { icon: STEP_ICONS[step.kind], title: step.title || step.id, kind: AUTOMATION_STEP_LABELS[step.kind] }
	switch (step.kind) {
		case "task":
			return { ...base, meta: `Finds or opens the task for ${step.ticket || "a ticket"}` }
		case "thread":
			return {
				...base,
				meta: threadMeta(step),
				...(step.prompt.trim() ? { detail: firstLine(step.prompt) } : { empty: "No prompt yet" }),
			}
		case "together": {
			const models = [...new Set(step.threads.map((thread) => thread.model || "Default model"))]
			return {
				...base,
				meta: `${step.threads.length} threads at once · ${models.join(", ")}`,
				...(step.prompt.trim()
					? { detail: firstLine(step.prompt) }
					: { empty: "No shared prompt: each thread has its own" }),
			}
		}
		case "checkpoint":
			return {
				...base,
				...(step.question.trim() ? { detail: firstLine(step.question) } : { empty: "No question yet" }),
			}
		case "each":
			return {
				icon: base.icon,
				title: `For each item in ${step.items.trim() || "…"}`,
				meta: [
					step.title && step.title !== "For each item" ? step.title : "",
					`${step.atOnce} at once`,
					step.ticket.trim() ? `finds each item's task by ${step.ticket}` : "each item gets its own task",
				]
					.filter(Boolean)
					.join(" · "),
			}
	}
}

/** An Ask you's choice chips: its fixed choices, the threads it picks between, or Continue. */
function choiceChips(definition: AutomationDefinition, node: CanvasNodeInfo): string[] {
	const step = nodeStep(definition, node)
	if (step?.kind !== "checkpoint") return []
	if (step.choicesFrom) {
		const source = definition.steps.find((candidate) => candidate.id === step.choicesFrom)
		return source?.kind === "together" ? source.threads.map((thread) => thread.title || thread.id) : [step.choicesFrom]
	}
	return step.choices.length ? step.choices : ["Continue"]
}

export interface CanvasNodeCardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onClick"> {
	definition: AutomationDefinition
	node: CanvasNodeInfo
	box: CanvasBox
	selected: boolean
	tabStop: boolean
	issues: readonly AutomationIssue[]
	uses: readonly CanvasUse[]
	ports: readonly string[]
	/** Chips in a grid of this many columns, each under the thread that feeds it. */
	chipColumns?: number
	position: { index: number; of: number }
	dragging?: boolean
	onSelect: () => void
}

/**
 * One node: kind icon and title, a meta line, the prompt's first line, what it uses, its problems, and
 * its declared outputs as port chips on the bottom edge. A tree item: arrow keys move between them.
 */
export const CanvasNodeCard = forwardRef<HTMLDivElement, CanvasNodeCardProps>(
	(
		{
			definition,
			node,
			box,
			selected,
			tabStop,
			issues,
			uses,
			ports,
			chipColumns,
			position,
			dragging,
			onSelect,
			className,
			style,
			...props
		},
		ref,
	) => {
		const text = cardText(definition, node)
		const step = nodeStep(definition, node)
		const id = nodeMember(definition, node)?.id ?? step?.id
		const chips = choiceChips(definition, node)
		const replyTo =
			step?.kind === "checkpoint" && step.replyTo
				? definition.steps.find((candidate) => candidate.id === step.replyTo)
				: undefined
		return (
			<div
				aria-level={node.level}
				aria-posinset={position.index + 1}
				aria-selected={selected}
				aria-setsize={position.of}
				className={cn(
					"absolute flex cursor-pointer flex-col rounded-xs border border-solid bg-sidebar-background py-1 text-left text-xs text-foreground outline-none hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder) motion-safe:transition-[top] motion-safe:duration-150",
					selected
						? "border-(--vscode-focusBorder) outline outline-1 outline-(--vscode-focusBorder)"
						: issues.length
							? "border-error/60"
							: step?.kind === "each" ||
									step?.kind === "together" ||
									node.kind === "inputs" ||
									node.kind === "output"
								? "border-link/40"
								: "border-editor-group-border",
					dragging && "opacity-50",
					className,
				)}
				data-node-key={node.key}
				data-testid={
					node.kind === "inputs"
						? "builder-node-inputs"
						: node.kind === "output"
							? "builder-node-output"
							: `builder-step-${id}`
				}
				onClick={onSelect}
				ref={ref}
				role="treeitem"
				style={{ left: box.x, top: box.y, width: box.width, paddingLeft: CARD_PAD, paddingRight: CARD_PAD, ...style }}
				tabIndex={tabStop ? 0 : -1}
				{...props}>
				<div className="flex min-w-0 items-center gap-1.5 leading-5">
					<span aria-hidden className={`codicon codicon-${text.icon} shrink-0 text-[13px]! text-description`} />
					<span className="min-w-0 truncate font-medium">{text.title}</span>
					{text.kind && <span className="shrink-0 truncate text-[10.5px] text-description">{text.kind}</span>}
					{issues.length > 0 && (
						<span
							aria-label={`${issues.length} ${issues.length === 1 ? "problem" : "problems"}`}
							className="ml-auto flex shrink-0 items-center gap-0.5 rounded-full bg-input-error-background/30 px-1 text-[10.5px] leading-4 text-error"
							title={issues.map((issue) => issue.message).join("\n")}>
							<span aria-hidden className="codicon codicon-warning text-[11px]!" />
							{issues.length}
						</span>
					)}
				</div>
				{node.kind === "inputs" && definition.arguments.length > 0 && (
					<div className="mt-0.5 flex flex-wrap gap-1">
						{definition.arguments.map((arg, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: names can repeat while being typed
							<span className={cn(CHIP_CLASS, "font-mono")} key={index} title={arg.description || undefined}>
								<span className="truncate">{arg.name || "unnamed"}</span>
								{arg.required && <span className="text-description">*</span>}
							</span>
						))}
						<span className={cn(CHIP_CLASS, "font-mono text-description")}>{CONTEXT_PLACEHOLDER}</span>
					</div>
				)}
				{text.meta && <div className="truncate text-[11px] text-description">{text.meta}</div>}
				{text.detail ? (
					<div className="truncate text-[11px]">{text.detail}</div>
				) : (
					text.empty && <div className="truncate text-[11px] italic text-description">{text.empty}</div>
				)}
				{chips.length > 0 && (
					<div
						className={cn("mt-1 gap-1", chipColumns ? "grid" : "flex flex-wrap")}
						data-testid={id ? `builder-choices-${id}` : undefined}
						style={chipColumns ? { gridTemplateColumns: `repeat(${chipColumns}, minmax(0, 1fr))` } : undefined}>
						{chips.map((chip, index) => (
							<span
								className={cn(CHIP_CLASS, "justify-center border-warning/50", chipColumns && "mx-auto")}
								// biome-ignore lint/suspicious/noArrayIndexKey: choices can repeat while being typed
								key={index}>
								<span className="truncate">{chip}</span>
							</span>
						))}
					</div>
				)}
				{replyTo && (
					<div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-description">
						<span aria-hidden className="codicon codicon-reply text-[11px]!" />
						<span className="truncate">Typed answers go back to {replyTo.title || replyTo.id}</span>
					</div>
				)}
				{issues.length > 0 && (
					<div
						className="flex min-w-0 items-center gap-1 text-[11px] text-error"
						data-testid={id ? `builder-issues-${id}` : `builder-issues-${node.key}`}>
						<span className="min-w-0 truncate">{issues[0].message}</span>
						{issues.length > 1 && <span className="shrink-0">+{issues.length - 1}</span>}
					</div>
				)}
				{uses.length > 0 && (
					<div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1 text-[10.5px] text-description">
						uses
						{uses.map((use) => (
							<span
								className={cn(CHIP_CLASS, "font-mono", !use.source && "border-error/50 text-error")}
								key={use.label}>
								<span className="truncate">{use.label}</span>
							</span>
						))}
					</div>
				)}
				{ports.length > 0 && (
					<div aria-label={`Outputs: ${ports.join(", ")}`} className="mt-1 -mb-3 flex min-w-0 gap-1 overflow-hidden">
						{ports.map((port) => (
							<span className={cn(CHIP_CLASS, "shrink-0 bg-sidebar-background font-mono")} key={port}>
								{port}
							</span>
						))}
					</div>
				)}
			</div>
		)
	},
)
CanvasNodeCard.displayName = "CanvasNodeCard"
