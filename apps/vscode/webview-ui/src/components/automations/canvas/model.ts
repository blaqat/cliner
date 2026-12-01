import {
	type AutomationDefinition,
	type AutomationIssue,
	type AutomationStep,
	type AutomationStepKind,
	type AutomationThreadSpec,
	CONTEXT_PLACEHOLDER,
	eachStepIndex,
	ITEM_PLACEHOLDER,
	OUTPUT_ISSUE_AT,
	placeholderRefs,
} from "@shared/automations"

/** The Inputs node (arguments and context) and the Output node (the final output template). */
export const INPUTS_KEY = "@inputs"
export const OUTPUT_KEY = OUTPUT_ISSUE_AT

export type CanvasNodeKind = "inputs" | "step" | "member" | "output"

/** One node of the canvas, in reading order: Inputs, the steps (a together's members after it), Output. */
export interface CanvasNodeInfo {
	/** Stable across edits: the step or member id (a repeated id gets `#2`), or Inputs / Output. */
	key: string
	kind: CanvasNodeKind
	/** The step's index; -1 for Inputs and Output. */
	stepIndex: number
	/** A together member's index in its step. */
	memberIndex?: number
	/** The together step (for a member) or For each step (for a per-item step) it sits under. */
	parent?: string
	/** Tree depth for assistive tech: 1 at the top, +1 inside For each, +1 for a member. */
	level: number
	/** Runs once per item: after the For each step. */
	perItem: boolean
}

export const STEP_ICONS: Record<AutomationStepKind, string> = {
	task: "tasklist",
	thread: "comment",
	together: "split-horizontal",
	checkpoint: "question",
	each: "list-unordered",
}

export function canvasNodes(definition: AutomationDefinition): CanvasNodeInfo[] {
	const each = eachStepIndex(definition.steps)
	const eachKey = each >= 0 ? definition.steps[each].id : undefined
	const used = new Map<string, number>()
	const keyFor = (id: string) => {
		const count = (used.get(id) ?? 0) + 1
		used.set(id, count)
		return count === 1 ? id : `${id}#${count}`
	}
	const nodes: CanvasNodeInfo[] = [{ key: INPUTS_KEY, kind: "inputs", stepIndex: -1, level: 1, perItem: false }]
	definition.steps.forEach((step, stepIndex) => {
		const perItem = each >= 0 && stepIndex > each
		const key = keyFor(step.id)
		const level = perItem ? 2 : 1
		nodes.push({ key, kind: "step", stepIndex, level, perItem, ...(perItem ? { parent: eachKey } : {}) })
		if (step.kind === "together")
			step.threads.forEach((thread, memberIndex) =>
				nodes.push({
					key: keyFor(thread.id),
					kind: "member",
					stepIndex,
					memberIndex,
					parent: key,
					level: level + 1,
					perItem,
				}),
			)
	})
	nodes.push({ key: OUTPUT_KEY, kind: "output", stepIndex: -1, level: 1, perItem: false })
	return nodes
}

export function nodeStep(definition: AutomationDefinition, node: CanvasNodeInfo): AutomationStep | undefined {
	return node.stepIndex >= 0 ? definition.steps[node.stepIndex] : undefined
}

export function nodeMember(definition: AutomationDefinition, node: CanvasNodeInfo): AutomationThreadSpec | undefined {
	const step = nodeStep(definition, node)
	return step?.kind === "together" && node.memberIndex !== undefined ? step.threads[node.memberIndex] : undefined
}

/** The node's title as the user reads it: the step's title, else its id. */
export function nodeLabel(definition: AutomationDefinition, node: CanvasNodeInfo): string {
	if (node.kind === "inputs") return "Inputs"
	if (node.kind === "output") return "Output"
	const member = nodeMember(definition, node)
	if (member) return member.title || member.id
	const step = nodeStep(definition, node)
	return step ? step.title || step.id : ""
}

/** The id placeholders use for the node (`{{steps.<id>}}`); none for Inputs and Output. */
export function nodeId(definition: AutomationDefinition, node: CanvasNodeInfo): string | undefined {
	return nodeMember(definition, node)?.id ?? nodeStep(definition, node)?.id
}

/** A placeholder a node uses, and the node its value comes from (when there is one). */
export interface CanvasUse {
	/** `ticket`, `research`, `plan-a.summary`, `item`, `context`, or `choices: plan`. */
	label: string
	source?: string
}

function nodeTexts(definition: AutomationDefinition, node: CanvasNodeInfo): string[] {
	if (node.kind === "output") return [definition.output ?? ""]
	const member = nodeMember(definition, node)
	if (member) return [member.title, member.prompt]
	const step = nodeStep(definition, node)
	switch (step?.kind) {
		case "task":
			return [step.title, step.ticket, step.newTaskTitle]
		case "thread":
		case "together":
			return [step.title, step.prompt]
		case "checkpoint":
			return [step.title, step.question]
		case "each":
			return [step.title, step.items, step.ticket, step.newTaskTitle]
		default:
			return []
	}
}

/** Which node holds each step and member id (the first, when an id repeats). */
export function nodeKeysById(definition: AutomationDefinition, nodes: readonly CanvasNodeInfo[]): Map<string, string> {
	const byId = new Map<string, string>()
	for (const node of nodes) {
		const id = nodeId(definition, node)
		if (id && !byId.has(id)) byId.set(id, node.key)
	}
	return byId
}

/** What a node reads: its placeholders, plus the Threads together step an Ask you takes its choices from. */
export function nodeUses(definition: AutomationDefinition, node: CanvasNodeInfo, byId: ReadonlyMap<string, string>): CanvasUse[] {
	const uses = new Map<string, CanvasUse>()
	const argNames = new Set(definition.arguments.map((arg) => arg.name))
	const each = eachStepIndex(definition.steps)
	for (const text of nodeTexts(definition, node)) {
		for (const ref of placeholderRefs(text)) {
			if (uses.has(ref.name)) continue
			if (ref.kind === "arg") {
				const source =
					argNames.has(ref.name) || ref.name === CONTEXT_PLACEHOLDER
						? INPUTS_KEY
						: ref.name === ITEM_PLACEHOLDER && each >= 0
							? byId.get(definition.steps[each].id)
							: undefined
				uses.set(ref.name, { label: ref.name, source })
			} else {
				uses.set(ref.name, { label: ref.name, source: byId.get(ref.name.split(".")[0]) })
			}
		}
	}
	const step = nodeStep(definition, node)
	if (node.kind === "step" && step?.kind === "checkpoint" && step.choicesFrom)
		uses.set(`choices:${step.choicesFrom}`, { label: `choices: ${step.choicesFrom}`, source: byId.get(step.choicesFrom) })
	// A node doesn't use itself: For each's own {{item}} in its ticket.
	return [...uses.values()].filter((use) => use.source !== node.key)
}

/** Declared outputs: port chips on the node's bottom edge. */
export function nodePorts(definition: AutomationDefinition, node: CanvasNodeInfo): string[] {
	const step = nodeStep(definition, node)
	const spec = node.kind === "member" ? nodeMember(definition, node) : step?.kind === "thread" ? step : undefined
	return (spec?.outputs ?? []).map((output) => output.name).filter(Boolean)
}

/** Issues by node: a step's or member's id, `arg:*` on Inputs, `@output` on Output. Unplaced ones are general. */
export function issuesByNode(
	issues: readonly AutomationIssue[],
	byId: ReadonlyMap<string, string>,
): { byNode: Map<string, AutomationIssue[]>; general: AutomationIssue[] } {
	const byNode = new Map<string, AutomationIssue[]>()
	const general: AutomationIssue[] = []
	for (const issue of issues) {
		const key = !issue.at
			? undefined
			: issue.at.startsWith("arg:")
				? INPUTS_KEY
				: issue.at === OUTPUT_ISSUE_AT
					? OUTPUT_KEY
					: byId.get(issue.at)
		if (!key) general.push(issue)
		else byNode.set(key, [...(byNode.get(key) ?? []), issue])
	}
	return { byNode, general }
}
