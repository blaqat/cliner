import { type AutomationRun, resumePoints, stepsForRun } from "@shared/automations"
import { useState } from "react"
import { LinkButton } from "@/components/common/LinkButton"
import { Button } from "@/components/ui/button"
import { useAutomations } from "@/hooks/useAutomations"
import { cn } from "@/lib/utils"
import { StatusSquare } from "./AutomationRunParts"
import { STEP_STATUS_WORDS } from "./automationRunView"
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
 * automation thread, when it has one). The steps are a list you click (one scroll region with the page);
 * nothing is picked until you pick, and the button names the step. Used under a task page's RunBlock and
 * the automation thread's header.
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
	const fromId = points.includes(from) ? from : ""
	const name = `resume-from-${run.id}`
	const picked = fromId ? (run.steps.find((step) => step.id === fromId)?.title ?? stepLabel(fromId)) : ""
	return (
		<div className="mt-1 flex min-w-0 flex-col gap-1" data-testid={`run-resume-chooser-${run.id}`}>
			<fieldset className="m-0 min-w-0 border-0 p-0">
				<legend className="mb-0.5 p-0 text-[11px] text-description">
					Go on from which step? It and every step after it run again; earlier ones keep their threads and replies.
				</legend>
				<div className="flex min-w-0 flex-col gap-px" data-testid={`run-resume-step-${run.id}`} role="radiogroup">
					{points.map((id) => {
						const status = run.steps.find((step) => step.id === id)?.status ?? "pending"
						return (
							<label
								className={cn(
									"flex min-w-0 cursor-pointer items-center gap-1.5 rounded-xs px-1.5 py-0.5 text-xs hover:bg-list-hover",
									fromId === id && "bg-selection text-selection-foreground hover:bg-selection",
								)}
								data-testid={`run-resume-option-${id}`}
								key={id}>
								<input
									checked={fromId === id}
									className="m-0 shrink-0 accent-(--vscode-focusBorder)"
									name={name}
									onChange={() => setFrom(id)}
									type="radio"
									value={id}
								/>
								<StatusSquare small status={status} />
								<span className="ph-no-capture min-w-0 flex-1 truncate">{stepLabel(id)}</span>
								<span className="shrink-0 text-[11px] opacity-75">{STEP_STATUS_WORDS[status]}</span>
							</label>
						)
					})}
				</div>
			</fieldset>
			<div className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Button
					data-testid={`run-resume-go-${run.id}`}
					disabled={actions.busy || !fromId}
					onClick={() => {
						onClose()
						void actions.resumeFrom(fromId)
					}}
					size="xs"
					title={fromId ? undefined : "Pick a step above first"}
					variant="secondary">
					{fromId ? `Go on from ${picked}` : "Pick a step above"}
				</Button>
				<LinkButton onClick={onClose}>Cancel</LinkButton>
			</div>
		</div>
	)
}
