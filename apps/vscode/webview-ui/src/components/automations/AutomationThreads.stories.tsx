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
	threadQuestionRun,
} from "./automationRunFixtures"

/**
 * The automation thread UI against fixture runs: the list row in every state, the automation thread's
 * header and cards, and the composer's automations chip.
 */
const unfolded = { ...runningRun("run-i"), title: "Ticket to PR · P-14 (unfolded)" }
const each = eachRun()
const itemRun = { ...runningRun("item-3"), threadId: "auto-item-3" }
const runs: AutomationRun[] = [
	runningRun(),
	askingRun(),
	threadQuestionRun(),
	approvalRun(),
	failedRun(),
	pausedRun(),
	doneRun(),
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

const Thread = ({ run }: { run: AutomationRun }) => (
	<div className="flex flex-col gap-2 bg-sidebar-background pb-4 text-foreground" data-testid="story-thread">
		<AutomationThreadHeader item={automationItem(run)} now={run.endedAt ?? 300_000} onShowInputsAndOutputs={() => {}} />
		<div className="flex flex-col gap-2 px-4">
			<AutomationInputsRow item={automationItem(run)} message={say("task", "/ticket-to-pr ticket=P-12", 1)} />
			{run.steps.map((step, index) => (
				<AutomationStepCard
					endTs={(index + 2) * 60_000}
					key={step.id}
					message={say("automation_step", JSON.stringify({ runId: run.id, stepId: step.id }), (index + 1) * 60_000)}
					now={300_000}
				/>
			))}
			{run.status !== "running" && run.status !== "waiting" && (
				<AutomationOutputCard latest message={say("automation_output", JSON.stringify({ runId: run.id }), 400_000)} />
			)}
		</div>
	</div>
)

const Chip = () => (
	<div className="flex h-[520px] flex-col justify-end bg-sidebar-background text-foreground" data-testid="story-chip">
		<div className="mx-3.5 mb-2 h-16 rounded-xs border border-input-border bg-input-background" />
		<div className="flex min-w-0 items-center gap-0.5 px-3 pb-2 text-[11px] text-description">
			<span className="px-0.5 opacity-70">In</span>
			<span>cliner</span>
			<span className="px-0.5 opacity-70">for</span>
			<span>No task</span>
			<AutomationsChip className="ml-auto" />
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
export const ThreadFailed: StoryObj = { render: () => <Thread run={failedRun()} /> }
export const ThreadForEach: StoryObj = { render: () => <Thread run={each} /> }
export const ComposerChip: StoryObj = { render: () => <Chip /> }
