import { AUTOMATION_STEP_LABELS, type AutomationDefinition, type AutomationIssue } from "@shared/automations"
import { forwardRef } from "react"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { cn } from "@/lib/utils"
import { getCurrentPlatform } from "@/utils/platformUtils"
import { BuilderStepEditor } from "../BuilderStepEditor"
import { InputsEditor, OutputEditor } from "./InputsOutputEditors"
import { type CanvasNodeInfo, nodeLabel, nodeMember, nodeStep, STEP_ICONS } from "./model"

/** "⌥" on macOS, "Alt+" elsewhere: shown before an arrow in shortcuts. */
export function altKeyPrefix(): string {
	return getCurrentPlatform() === "mac" ? "⌥" : "Alt+"
}

/**
 * The selected node's editor: its title and kind, Move and Delete (with their shortcuts), its problems,
 * the placeholder later steps use, and the fields. A side panel when the builder is wide, else under the node.
 */
export const NodeInspector = forwardRef<
	HTMLElement,
	{
		definition: AutomationDefinition
		node: CanvasNodeInfo
		issues: readonly AutomationIssue[]
		onChange: (next: AutomationDefinition) => void
		onClose: () => void
		onMove: (by: -1 | 1) => void
		onDelete: () => void
		onOpenMember: (id: string) => void
		onRemoveMember: (id: string) => void
		className?: string
		style?: React.CSSProperties
	}
>(({ definition, node, issues, onChange, onClose, onMove, onDelete, onOpenMember, onRemoveMember, className, style }, ref) => {
	const step = nodeStep(definition, node)
	const member = nodeMember(definition, node)
	const label = nodeLabel(definition, node)
	const alt = altKeyPrefix()
	const kind =
		node.kind === "inputs"
			? "Arguments and context"
			: node.kind === "output"
				? "Final output"
				: member
					? `A thread in “${step?.title || step?.id}”`
					: step
						? AUTOMATION_STEP_LABELS[step.kind]
						: ""
	const icon =
		node.kind === "inputs"
			? "symbol-parameter"
			: node.kind === "output"
				? "output"
				: step
					? STEP_ICONS[member ? "thread" : step.kind]
					: "circle"
	const id = member?.id ?? step?.id
	const editable = node.kind === "step" || node.kind === "member"
	return (
		<section
			aria-label={`Edit ${label}`}
			className={cn(
				"rounded-xs border border-solid border-(--vscode-focusBorder) bg-sidebar-background px-2 pt-1 pb-2 text-xs text-foreground",
				className,
			)}
			data-testid="builder-inspector"
			ref={ref}
			style={style}
			tabIndex={-1}>
			<div className="flex min-w-0 items-center gap-1">
				<span aria-hidden className={`codicon codicon-${icon} shrink-0 text-[13px]! text-description`} />
				<span className="min-w-0 truncate font-medium">{label}</span>
				<span className="min-w-0 flex-1 truncate text-[11px] text-description">{kind}</span>
				{editable && (
					<>
						<HeaderIconButton
							icon="arrow-up"
							label={member ? `Move earlier (${alt}←)` : `Move up (${alt}↑)`}
							onClick={() => onMove(-1)}
						/>
						<HeaderIconButton
							icon="arrow-down"
							label={member ? `Move later (${alt}→)` : `Move down (${alt}↓)`}
							onClick={() => onMove(1)}
						/>
						<HeaderIconButton
							data-testid="builder-delete-node"
							icon="trash"
							label={member ? "Remove this thread (Delete)" : "Delete step (Delete)"}
							onClick={onDelete}
						/>
					</>
				)}
				<HeaderIconButton icon="close" label="Close (Esc)" onClick={onClose} />
			</div>
			{issues.length > 0 && (
				<ul className="m-0 mt-0.5 list-none p-0 text-[11px] text-error" data-testid="builder-inspector-issues">
					{issues.map((issue) => (
						<li key={`${issue.at}-${issue.message}`}>{issue.message}</li>
					))}
				</ul>
			)}
			{id && step && step.kind !== "task" && step.kind !== "each" && (
				<div className="truncate text-[11px] text-description" title={`{{steps.${id}}}`}>
					Later steps use its {step.kind === "checkpoint" ? "answer" : "reply"} as{" "}
					<span className="font-mono text-foreground">{`{{steps.${id}}}`}</span>
				</div>
			)}
			{node.kind === "inputs" && <InputsEditor definition={definition} onChange={onChange} />}
			{node.kind === "output" && <OutputEditor definition={definition} onChange={onChange} />}
			{step && (
				<BuilderStepEditor
					definition={definition}
					key={node.key}
					member={node.memberIndex}
					onChange={(next) =>
						onChange({
							...definition,
							steps: definition.steps.map((candidate, index) => (index === node.stepIndex ? next : candidate)),
						})
					}
					onOpenMember={onOpenMember}
					onRemoveMember={onRemoveMember}
					step={step}
				/>
			)}
		</section>
	)
})
NodeInspector.displayName = "NodeInspector"
