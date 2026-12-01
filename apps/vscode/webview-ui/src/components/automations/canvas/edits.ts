import {
	AUTOMATION_STEP_LABELS,
	type AutomationDefinition,
	type AutomationStepKind,
	blankStep,
	eachStepIndex,
} from "@shared/automations"
import type { CanvasNodeInfo } from "./model"

/** The add-step menu's order. */
export const ADD_KINDS: AutomationStepKind[] = ["thread", "together", "checkpoint", "each", "task"]

/** Step kinds a "+" at `index` can add: Open a task only first (and once), For each only once. */
export function kindsAt(definition: AutomationDefinition, index: number): AutomationStepKind[] {
	const opensTask = definition.steps[0]?.kind === "task"
	return ADD_KINDS.filter((kind) =>
		kind === "task"
			? index === 0 && !opensTask
			: !(index === 0 && opensTask) && (kind !== "each" || eachStepIndex(definition.steps) < 0),
	)
}

export function insertStep(
	definition: AutomationDefinition,
	index: number,
	kind: AutomationStepKind,
): { definition: AutomationDefinition; id: string } {
	const step = blankStep(kind, definition.steps)
	const steps = [...definition.steps]
	steps.splice(Math.max(0, Math.min(index, steps.length)), 0, step)
	return { definition: { ...definition, steps }, id: step.id }
}

/** Why the step at `from` can't go to the gap at `to` (an index in the current list); undefined when it can. */
export function moveBlock(definition: AutomationDefinition, from: number, to: number): string | undefined {
	const steps = definition.steps
	if (steps[from]?.kind === "task") return "Open a task always runs first"
	const final = to > from ? to - 1 : to
	if (final === 0 && steps[0]?.kind === "task") return "Open a task runs first; this step can go after it"
	return undefined
}

/** Moves the step at `from` into the gap at `to` (before the step now there); unchanged when it can't. */
export function moveStep(definition: AutomationDefinition, from: number, to: number): AutomationDefinition {
	if (moveBlock(definition, from, to) || to === from || to === from + 1) return definition
	const steps = [...definition.steps]
	const [step] = steps.splice(from, 1)
	steps.splice(to > from ? to - 1 : to, 0, step)
	return { ...definition, steps }
}

/** One place up or down: a step among the steps, a member among its together's threads. */
export function moveNodeBy(
	definition: AutomationDefinition,
	node: CanvasNodeInfo,
	by: -1 | 1,
): { definition: AutomationDefinition } | { reason: string } {
	const step = definition.steps[node.stepIndex]
	if (node.kind === "member" && step?.kind === "together" && node.memberIndex !== undefined) {
		const to = node.memberIndex + by
		if (to < 0 || to >= step.threads.length)
			return { reason: by < 0 ? "It's already the first thread" : "It's already the last thread" }
		const threads = [...step.threads]
		const [thread] = threads.splice(node.memberIndex, 1)
		threads.splice(to, 0, thread)
		return {
			definition: {
				...definition,
				steps: definition.steps.map((candidate, i) => (i === node.stepIndex ? { ...step, threads } : candidate)),
			},
		}
	}
	if (node.kind !== "step" || !step) return { reason: `${node.kind === "inputs" ? "Inputs" : "Output"} doesn't move` }
	const to = by < 0 ? node.stepIndex - 1 : node.stepIndex + 2
	if (to < 0) return { reason: "It's already the first step" }
	if (to > definition.steps.length) return { reason: "It's already the last step" }
	const reason = moveBlock(definition, node.stepIndex, to)
	return reason ? { reason } : { definition: moveStep(definition, node.stepIndex, to) }
}

/** Deletes a step, or one thread of a together (which keeps at least two). */
export function removeNode(
	definition: AutomationDefinition,
	node: CanvasNodeInfo,
): { definition: AutomationDefinition; label: string } | { reason: string } {
	const step = definition.steps[node.stepIndex]
	if (node.kind === "member" && step?.kind === "together" && node.memberIndex !== undefined) {
		if (step.threads.length <= 2)
			return { reason: "Threads together needs at least 2 threads. Delete the whole step from its header instead." }
		const thread = step.threads[node.memberIndex]
		return {
			definition: {
				...definition,
				steps: definition.steps.map((candidate, i) =>
					i === node.stepIndex
						? { ...step, threads: step.threads.filter((_, t) => t !== node.memberIndex) }
						: candidate,
				),
			},
			label: thread.title || thread.id,
		}
	}
	if (node.kind !== "step" || !step)
		return {
			reason:
				node.kind === "inputs"
					? "Inputs can't be deleted. Remove arguments in its editor."
					: "Output can't be deleted. Clear its template to use the last step's reply.",
		}
	return {
		definition: { ...definition, steps: definition.steps.filter((_, i) => i !== node.stepIndex) },
		label: step.title || step.id || AUTOMATION_STEP_LABELS[step.kind],
	}
}
