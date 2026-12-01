import { type AutomationRun, resumePoints, stepsForRun } from "@shared/automations"
import { useState } from "react"
import { LinkButton } from "@/components/common/LinkButton"
import { Button } from "@/components/ui/button"
import { useAutomations } from "@/hooks/useAutomations"
import type { useRunActions } from "./runActions"

/**
 * The steps an ended run can go on from, numbered and titled. `skipRetry` leaves out the step Retry
 * already goes on from, for places that show Retry beside the chooser.
 */
export function useResumeChoices(run: AutomationRun, { skipRetry = false }: { skipRetry?: boolean } = {}) {
	const { automations } = useAutomations()
	const definition = automations.find((item) => item.name === run.automation)?.definition
	const { points: resumeIds, retryId } = resumePoints(run, definition)
	const steps = definition ? stepsForRun(definition.steps, run) : run.steps
	const points = skipRetry ? resumeIds.filter((id) => id !== retryId) : resumeIds
	const stepLabel = (id: string) => {
		const index = steps.findIndex((step) => step.id === id)
		const title = run.steps.find((step) => step.id === id)?.title ?? steps[index]?.title ?? id
		return `${index >= 0 ? index + 1 : "?"} · ${title}`
	}
	const retryNumber = steps.findIndex((step) => step.id === retryId) + 1
	return { points, retryId, retryNumber, stepLabel }
}

/**
 * Pick a step and go on from it: that step and every one after it run again, in the same run (and its
 * automation thread, when it has one). Used under a task page's RunBlock and the automation thread's header.
 */
export function ResumeFromStep({
	run,
	actions,
	points,
	stepLabel,
	onClose,
}: {
	run: AutomationRun
	actions: ReturnType<typeof useRunActions>
	points: readonly string[]
	stepLabel: (id: string) => string
	onClose: () => void
}) {
	const [from, setFrom] = useState("")
	const fromId = points.includes(from) ? from : (points.at(-1) ?? "")
	return (
		<div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5" data-testid={`run-resume-chooser-${run.id}`}>
			<select
				aria-label="Step to go on from"
				className="min-w-0 max-w-full flex-1 rounded-xs border border-(--vscode-dropdown-border) bg-(--vscode-dropdown-background) px-1 py-0.5 text-xs text-(--vscode-dropdown-foreground)"
				data-testid={`run-resume-step-${run.id}`}
				onChange={(event) => setFrom(event.target.value)}
				value={fromId}>
				{points.map((id) => (
					<option key={id} value={id}>
						{stepLabel(id)}
					</option>
				))}
			</select>
			<Button
				disabled={actions.busy || !fromId}
				onClick={() => {
					onClose()
					void actions.resumeFrom(fromId)
				}}
				size="xs"
				variant="secondary">
				Go on from here
			</Button>
			<LinkButton onClick={onClose}>Cancel</LinkButton>
			<div className="w-full text-[11px] text-description">
				That step and every step after it run again; earlier ones keep their threads and replies.
			</div>
		</div>
	)
}
