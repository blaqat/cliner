import { type AutomationRun, isActiveRun } from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"
import { StringRequest } from "@shared/proto/cline/common"
import { useState, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import { AutomationServiceClient } from "@/services/grpc-client"
import { firstLine, stepThreadsOf, subagentsOf } from "./automationRunView"
import { errorText } from "./automationThreadActions"

/** How many step threads the confirm names before "and N more". */
const LISTED = 4

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

// One delete confirm at a time, across every list that shows automation rows: opening one closes the other.
let openId: string | undefined
const listeners = new Set<() => void>()
function setOpenId(next: string | undefined) {
	if (next === openId) return
	openId = next
	for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}

/** Shows the inline delete confirm for this automation thread (and closes any other). */
export const openDeleteConfirm = (threadId: string) => setOpenId(threadId)
export const closeDeleteConfirm = (threadId: string) => {
	if (openId === threadId) setOpenId(undefined)
}
export const useDeleteConfirmOpen = (threadId: string) => useSyncExternalStore(subscribe, () => openId === threadId)

/**
 * Delete… on an automation row, in place (no native dialog): what goes with it, by name: its step
 * threads and their subagents, and its run, stopped first if it's going. For each items' automations stay
 * in their own tasks. Deleting goes through deleteAutomationThread, which keeps Delete's semantics.
 */
export function AutomationDeleteConfirm({
	item,
	run,
	history,
}: {
	item: HistoryItem
	run?: AutomationRun
	history: readonly HistoryItem[]
}) {
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState("")
	const steps = run ? stepThreadsOf(history, run.id) : []
	const subagents = steps.reduce((sum, step) => sum + subagentsOf(history, step.id).length, 0)
	const active = !!run && isActiveRun(run)
	const items = run?.steps.some((step) => step.kind === "each" && !!step.items?.length)
	const title = item.title?.trim() || run?.title || firstLine(item.task, 80)
	const cancel = () => closeDeleteConfirm(item.id)
	const confirm = async () => {
		setBusy(true)
		setError("")
		try {
			await AutomationServiceClient.deleteAutomationThread(StringRequest.create({ value: item.id }))
			closeDeleteConfirm(item.id)
		} catch (err) {
			setError(errorText(err))
			setBusy(false)
		}
	}
	return (
		<div
			className="mt-1 flex cursor-default flex-col gap-1.5 rounded-xs border border-error/50 bg-error/10 px-2 py-1.5 text-[11px] leading-4"
			data-testid="automation-delete-confirm"
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => {
				event.stopPropagation()
				if (event.key === "Escape" && !busy) cancel()
			}}
			role="alert">
			<span className="text-foreground">
				Delete <span className="ph-no-capture font-medium">“{title}”</span>
				{steps.length ? ` and its ${plural(steps.length, "step thread")}` : ""}
				{subagents ? ` (with ${plural(subagents, "subagent thread")})` : ""}?{active ? " Its run stops first." : ""}{" "}
				Deleted threads can’t be restored.
			</span>
			{steps.length > 0 && (
				<ul className="m-0 flex list-none flex-col gap-px p-0 text-description" data-testid="automation-delete-steps">
					{steps.slice(0, LISTED).map((step) => (
						<li className="flex min-w-0 items-center gap-1" key={step.id}>
							<span aria-hidden className="codicon codicon-comment shrink-0 text-[10px]!" />
							<span className="ph-no-capture min-w-0 truncate">
								{step.title?.trim() || firstLine(step.task, 80)}
							</span>
						</li>
					))}
					{steps.length > LISTED && <li>and {steps.length - LISTED} more</li>}
				</ul>
			)}
			{items && <span className="text-description">Each item’s automation stays in its own task.</span>}
			{error && (
				<span className="text-error" data-testid="automation-delete-error">
					Couldn’t delete: {error}
				</span>
			)}
			<span className="flex flex-wrap items-center gap-1.5">
				<Button
					data-testid="automation-delete-confirm-button"
					disabled={busy}
					onClick={() => void confirm()}
					size="xs"
					variant="danger">
					{busy ? "Deleting…" : steps.length ? `Delete all ${steps.length + 1} threads` : "Delete"}
				</Button>
				<Button autoFocus disabled={busy} onClick={cancel} size="xs" variant="secondary">
					Cancel
				</Button>
			</span>
		</div>
	)
}
