import type { AutomationRun } from "@shared/automations"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { setAutomationRunsForTest } from "@/hooks/useAutomationRuns"
import { AutomationsChip } from "./AutomationsChip"
import { AutomationInputsRow, AutomationOutputCard, AutomationStepCard } from "./AutomationThreadCards"
import { AutomationThreadHeader } from "./AutomationThreadHeader"
import { AutomationThreadRow } from "./AutomationThreadRow"
import {
	approvalRun,
	askingRun,
	automationItem,
	doneRun,
	eachRun,
	failedRun,
	pausedRun,
	runningRun,
	stepItems,
	stoppedRun,
	threadQuestionRun,
} from "./automationRunFixtures"

/**
 * The automation thread UI against fixture runs: the list row in every state, the automation thread's
 * header and cards, and the composer's automations chip.
 */
const unfolded = { ...runningRun("run-i"), title: "Ticket to PR · P-14 (unfolded)" }
const each = eachRun()
const itemRun = { ...runningRun("item-3"), threadId: "auto-item-3" }
// A failure with a technical reason (it reads short, with Details), and a second run of the same automation.
const technical = failedRun("run-t")
technical.title = "Ticket to PR · P-16"
technical.steps[2].threads[0] = {
	...technical.steps[2].threads[0],
	error: "mock failure FAIL (HTTP 500 from POST http://127.0.0.1:18721/team/openai/responses)",
	fix: undefined,
}
const again = { ...doneRun("run-g2"), values: { ticket: "P-12", base: "release" }, startedAt: Date.now() - 60_000 }
const runs: AutomationRun[] = [
	runningRun(),
	askingRun(),
	threadQuestionRun(),
	approvalRun(),
	failedRun(),
	pausedRun(),
	doneRun(),
	again,
	stoppedRun(),
	technical,
	each,
	unfolded,
	itemRun,
]
const history = runs.flatMap((run) => [automationItem(run), ...stepItems(run)])
try {
	localStorage.setItem("automations.rowFolds", JSON.stringify({ "run-i": true }))
} catch {
	// The unfolded row just starts folded.
}
setAutomationRunsForTest(runs)

const Rows = () => (
	<div className="flex flex-col gap-1 bg-sidebar-background p-2 text-foreground" data-testid="story-rows">
		{runs
			.filter((run) => run.id !== "item-3")
			.map((run) => (
				<AutomationThreadRow
					history={history}
					item={automationItem(run)}
					key={run.id}
					meta={<span className="shrink-0 text-[10px] text-description">2m</span>}
					onOpen={() => {}}
					run={run}
					runs={runs}
				/>
			))}
	</div>
)

const say = (kind: "automation_step" | "automation_output" | "task", text: string, ts: number): ClineMessage => ({
	ts,
	type: "say",
	say: kind,
	text,
})

const Thread = ({ run, resumed }: { run: AutomationRun; resumed?: boolean }) => (
	<div className="flex flex-col gap-2 bg-sidebar-background pb-4 text-foreground" data-testid="story-thread">
		<AutomationThreadHeader item={automationItem(run)} now={run.endedAt ?? 300_000} onShowInputsAndOutputs={() => {}} />
		<div className="flex flex-col gap-2 px-4">
			<AutomationInputsRow item={automationItem(run)} message={say("task", "/ticket-to-pr ticket=P-12", 1)} />
			{run.steps.map((step, index) => (
				<AutomationStepCard
					key={step.id}
					message={say("automation_step", JSON.stringify({ runId: run.id, stepId: step.id }), (index + 1) * 60_000)}
					now={300_000}
				/>
			))}
			{/* Ended three times before, resumed each time: one line (the thread folds the older rows away). */}
			{resumed && (
				<AutomationOutputCard
					endings={4}
					latest={false}
					message={say(
						"automation_output",
						JSON.stringify({ runId: run.id, status: "failed", stepTitle: "Build" }),
						350_000,
					)}
				/>
			)}
			{run.status !== "running" && run.status !== "waiting" && (
				<AutomationOutputCard
					endings={resumed ? 4 : 1}
					latest
					message={say("automation_output", JSON.stringify({ runId: run.id }), 400_000)}
				/>
			)}
		</div>
	</div>
)

const Chip = () => (
	<div className="flex h-[520px] flex-col justify-end bg-sidebar-background text-foreground" data-testid="story-chip">
		<div className="mx-3.5 mb-2 h-16 rounded-xs border border-input-border bg-input-background" />
		{/* The composer's new-thread line (ChatTextArea): the chip wraps to its own line when both don't fit. */}
		<div className="flex min-w-0 flex-wrap items-center gap-x-0.5 gap-y-0.5 px-3 pb-2 text-[11px] text-description">
			<span className="flex min-w-0 max-w-full items-center gap-0.5">
				<span className="shrink-0 px-0.5 opacity-70">In</span>
				<span className="min-w-0 truncate">Your workspace</span>
				<span className="shrink-0 px-0.5 opacity-70">for</span>
				<span className="min-w-0 truncate">No task</span>
			</span>
			<AutomationsChip className="ml-auto max-w-full" />
		</div>
	</div>
)

const meta: Meta = {
	title: "Views/AutomationThreads",
	parameters: { layout: "fullscreen" },
	decorators: [
		createStorybookDecorator(
			{
				taskHistory: history,
				taskGroups: [{ id: "g1", title: "P-12 work", tags: [], createdAt: 1, updatedAt: 1, noteCount: 0 }],
				sessionStatuses: {},
			},
			"max-w-none",
		),
	],
}

export default meta

export const ListRows: StoryObj = { render: () => <Rows /> }
export const ThreadRunning: StoryObj = { render: () => <Thread run={threadQuestionRun()} /> }
export const ThreadDone: StoryObj = { render: () => <Thread run={doneRun()} /> }
export const ThreadFailed: StoryObj = { render: () => <Thread resumed run={technical} /> }
export const ThreadStopped: StoryObj = { render: () => <Thread run={stoppedRun()} /> }
export const ThreadForEach: StoryObj = { render: () => <Thread run={each} /> }
export const ComposerChip: StoryObj = { render: () => <Chip /> }
