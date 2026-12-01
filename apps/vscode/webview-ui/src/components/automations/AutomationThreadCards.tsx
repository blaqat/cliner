import { type AutomationRun, type AutomationRunStep, type AutomationRunThread, isActiveRun, isLiveRun } from "@shared/automations"
import type { AutomationOutputRowPayload, AutomationStepRowPayload, ClineMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { CreateNoteRequest, NotebookActionRequest } from "@shared/proto/cline/task_group"
import { type ReactNode, useState } from "react"
import { MarkdownRow } from "@/components/chat/MarkdownRow"
import { LinkButton } from "@/components/common/LinkButton"
import Thumbnails from "@/components/common/Thumbnails"
import { openTask } from "@/components/inbox/sessionActions"
import { useThreadStatuses } from "@/components/inbox/useThreadStatuses"
import { useNavigationHistory } from "@/components/navigation/NavigationHistoryContext"
import { requestOpenNote } from "@/components/taskGroup/useTaskGroup"
import { Button } from "@/components/ui/button"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { useAutomations } from "@/hooks/useAutomations"
import { cn } from "@/lib/utils"
import { TaskGroupServiceClient } from "@/services/grpc-client"
import { RunEndLine, RunQuestionLine, StatusSquare, useOpenThread } from "./AutomationRunParts"
import {
	firstLine,
	itemThreadId,
	liveStepStatus,
	RUN_STATUS_WORDS,
	runQuestion,
	runStatusLine,
	STEP_KIND_ICONS,
	STEP_STATUS_WORDS,
} from "./automationRunView"
import { errorText, isTrimmedOutput, readFinalOutput } from "./automationThreadActions"
import { ReadyForReview } from "./ReadyForReview"
import { MissingOutputs, RunOutput } from "./RunThreadOutputs"
import { ProblemDetails, useRunActions } from "./runActions"
import { formatElapsed } from "./runFacts"

/** Parses a row's JSON payload; undefined when it isn't one. */
export function parseRowPayload<T extends { runId: string }>(text: string | undefined): T | undefined {
	try {
		const value = JSON.parse(text ?? "")
		return value && typeof value === "object" && typeof value.runId === "string" ? (value as T) : undefined
	} catch {
		return undefined
	}
}

const CARD_CLASS = "rounded-xs border border-editor-group-border bg-(--vscode-editorWidget-background)/40 px-2.5 py-2 text-xs"

const STATUS_TEXT: Record<string, string> = {
	done: "text-success",
	failed: "text-error",
	waiting: "text-warning",
	running: "text-[var(--vscode-charts-blue,var(--vscode-textLink-foreground))]",
}

function MissingRun({ what }: { what: string }) {
	return (
		<div className={cn(CARD_CLASS, "text-description")} data-testid="automation-card-missing">
			{what} isn’t available: its run isn’t loaded. It shows here again once the run is back.
		</div>
	)
}

function useRun(runId: string): { run?: AutomationRun; runs: readonly AutomationRun[] } {
	const runs = useAutomationRuns()
	return { run: runs.find((candidate) => candidate.id === runId), runs }
}

/** Text that shows its first lines and expands in place (capped height, like other long cards). */
function Expandable({ text, lines = 3, markdown }: { text: string; lines?: number; markdown?: boolean }) {
	const [open, setOpen] = useState(false)
	const long = text.split("\n").length > lines || text.length > lines * 90
	return (
		<div className="min-w-0">
			<div
				className={cn(
					"ph-no-capture min-w-0 break-words",
					!open && long && (markdown ? "max-h-48 overflow-hidden" : lines > 3 ? "line-clamp-4" : "line-clamp-3"),
					!markdown && "whitespace-pre-wrap text-description",
					open && markdown && "max-h-[60vh] overflow-y-auto",
				)}>
				{markdown ? <MarkdownRow markdown={text} /> : text}
			</div>
			{long && (
				<LinkButton aria-expanded={open} className="mt-0.5 text-[11px]" onClick={() => setOpen(!open)}>
					{open ? "Show less" : "Show all"}
				</LinkButton>
			)}
		</div>
	)
}

// ---------------------------------------------------------------------------
// The first row: the inputs
// ---------------------------------------------------------------------------

/**
 * The automation thread's first row: `/name`, the argument values as chips, the context the user added and
 * the attachments. Falls back to the row's own text when the run isn't loaded.
 */
export function AutomationInputsRow({ item, message }: { item: HistoryItem; message: ClineMessage }) {
	const { run } = useRun(item.automation?.runId ?? "")
	const { automations } = useAutomations()
	const name = run?.automation ?? item.automation?.name ?? ""
	const definition = automations.find((candidate) => candidate.name === name)?.definition
	const values = Object.entries(run?.values ?? {}).filter(([, value]) => value.trim())
	const label = (key: string) => definition?.arguments.find((arg) => arg.name === key)?.name ?? key
	const context = run?.context?.text?.trim()
	const parent = run?.parent
	return (
		<div className={CARD_CLASS} data-testid="automation-inputs">
			<div className="flex min-w-0 flex-wrap items-center gap-1">
				<span aria-hidden className="codicon codicon-run-all text-[12px]! text-description" />
				<span className="font-mono font-medium text-foreground">/{name}</span>
				{values.map(([key, value]) => (
					<span
						className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-xs border border-editor-group-border bg-input-background px-1.5 py-px text-[11px]"
						data-testid="automation-input-arg"
						key={key}
						title={value}>
						<span className="shrink-0 text-description">{label(key)}:</span>
						<span className="ph-no-capture min-w-0 truncate">{value}</span>
					</span>
				))}
			</div>
			{parent && (
				<div className="mt-1 text-[11px] text-description">
					Item {parent.index + 1} of {parent.total}:{" "}
					<span className="ph-no-capture">{firstLine(parent.item, 100)}</span>
				</div>
			)}
			{!run && message.text && (
				<div className="ph-no-capture mt-1 whitespace-pre-wrap break-words text-description">{message.text}</div>
			)}
			{context && (
				<div className="mt-1.5">
					<div className="text-[11px] text-description">Context from you</div>
					<Expandable lines={4} text={context} />
				</div>
			)}
			{(!!message.images?.length || !!message.files?.length) && (
				<Thumbnails className="mt-1.5" files={message.files ?? []} images={message.images ?? []} />
			)}
			{!message.images?.length && !message.files?.length && !!run?.context?.files?.length && (
				<div className="mt-1 truncate text-[11px] text-description">
					{run.context.files.map((file) => file.split(/[\\/]/).at(-1) ?? file).join(" · ")}
				</div>
			)}
		</div>
	)
}

// ---------------------------------------------------------------------------
// automation_step: one step's card
// ---------------------------------------------------------------------------

const modeWord = (thread: AutomationRunThread) => (thread.mode === "act" ? "Act" : "Ask")
const workspaceWord = (thread: AutomationRunThread) =>
	thread.worktreeScope === "task" ? "task worktree" : thread.worktree ? "worktree" : "workspace"

/** One step thread: title, model, mode and workspace with Open; its reply, outputs, question or error. */
function StepThread({
	run,
	step,
	thread,
	member,
	actions,
}: {
	run: AutomationRun
	step: AutomationRunStep
	thread: AutomationRunThread
	/** One of several (Threads together): its own status square and title. */
	member: boolean
	actions: ReturnType<typeof useRunActions>
}) {
	const openThread = useOpenThread()
	const { onOpenNote } = useCardNotes(run)
	const waiting = thread.status === "waiting"
	const meta = [thread.model || "Default model", modeWord(thread), workspaceWord(thread)].join(" · ")
	const question =
		waiting && thread.question && thread.threadId
			? ({
					kind: "thread",
					stepId: step.id,
					threadId: thread.threadId,
					text: thread.question.text,
					options: thread.question.options,
				} as const)
			: undefined
	return (
		<div
			className={cn("min-w-0", member && "border-l-2 border-editor-group-border pl-2")}
			data-testid={`automation-step-thread-${thread.id}`}>
			<div className="flex min-w-0 items-center gap-1.5">
				{member && <StatusSquare small status={thread.status} />}
				{(member || thread.title !== step.title) && (
					<span className="ph-no-capture min-w-0 shrink truncate text-foreground">{thread.title}</span>
				)}
				<span className="min-w-0 flex-1 truncate text-[11px] text-description" title={meta}>
					{meta}
				</span>
				{thread.threadId && (
					<LinkButton className="shrink-0" onClick={() => openThread(thread.threadId as string)}>
						Open
					</LinkButton>
				)}
			</div>
			{question && (
				<div className="mt-1 rounded-xs bg-warning/10 px-1.5 py-1">
					<div className="text-warning">
						<span className="font-medium">Asks:</span> <span className="ph-no-capture">{question.text}</span>
					</div>
					<RunQuestionLine compact onOpenThread={openThread} question={question} run={run} />
				</div>
			)}
			{waiting && !question && !!thread.missingOutputs?.length && thread.threadId && (
				<MissingOutputs
					names={thread.missingOutputs}
					onOpenThread={(id) => openThread(id)}
					runId={run.id}
					threadId={thread.threadId}
				/>
			)}
			{waiting && !question && !thread.missingOutputs?.length && (
				<div className="mt-1 flex min-w-0 items-baseline gap-1.5 rounded-xs bg-warning/10 px-1.5 py-0.5">
					<span className="min-w-0 flex-1 text-warning">
						Waiting for you: {thread.waitingOn ?? "it needs your answer in its thread"}
					</span>
					{thread.threadId && (
						<LinkButton className="shrink-0" onClick={() => openThread(thread.threadId as string)}>
							Go to it
						</LinkButton>
					)}
				</div>
			)}
			{thread.reply && thread.status === "done" && (
				<div className="mt-1">
					<Expandable text={thread.reply} />
				</div>
			)}
			{thread.error && !actions.problems && (
				<div className="mt-1 text-error">
					<ProblemDetails
						automation={run.automation}
						onRecheck={actions.onRecheck}
						problem={{ message: thread.error, fix: thread.fix }}
					/>
				</div>
			)}
			{!!thread.outputs?.length && (
				<ul className="m-0 list-none p-0">
					{thread.outputs.map((output) => (
						<RunOutput
							key={`${thread.threadId}:${output.name}`}
							onOpenNote={onOpenNote}
							output={output}
							runId={run.id}
							stepId={thread.id}
						/>
					))}
				</ul>
			)}
		</div>
	)
}

/** Opening a note from a card: the run's task notebook, at that note. */
function useCardNotes(run: AutomationRun) {
	const { navigateToTaskGroup } = useExtensionState()
	return {
		onOpenNote: run.taskGroupId
			? (slug: string) => {
					requestOpenNote(slug)
					navigateToTaskGroup(run.taskGroupId, "notebook")
				}
			: undefined,
	}
}

/**
 * The automation thread's card for one step: kind icon, title, status and time, then what the step did. A
 * retried step's card updates in place (it reads the run stream).
 */
export function AutomationStepCard({
	message,
	endTs,
	now = Date.now(),
}: {
	message: ClineMessage
	/** When the next step's card (or the output) came: this step's time ends there. */
	endTs?: number
	now?: number
}) {
	const payload = parseRowPayload<AutomationStepRowPayload>(message.text)
	const { run, runs } = useRun(payload?.runId ?? "")
	const step = run?.steps.find((candidate) => candidate.id === payload?.stepId)
	if (!payload) return null
	if (!run || !step) return <MissingRun what="This step" />
	return <StepCardBody endTs={endTs} now={now} run={run} runs={runs} startTs={message.ts} step={step} />
}

function StepCardBody({
	run,
	runs,
	step,
	startTs,
	endTs,
	now,
}: {
	run: AutomationRun
	runs: readonly AutomationRun[]
	step: AutomationRunStep
	startTs: number
	endTs?: number
	now: number
}) {
	const actions = useRunActions(run)
	const openThread = useOpenThread()
	const { taskGroups, navigateToTaskGroup } = useExtensionState()
	useThreadStatuses()
	const status = liveStepStatus(step)
	const finished = status === "done" || status === "failed" || status === "stopped" || status === "skipped"
	const elapsed = status === "pending" ? "" : formatElapsed((finished ? (endTs ?? run.endedAt ?? now) : now) - startTs)
	const showStepError = !!step.error && !actions.problems && step.threads.every((thread) => !thread.error)
	let body: ReactNode = null
	switch (step.kind) {
		case "thread":
		case "together":
			body = (
				<div className="flex flex-col gap-1.5">
					{step.threads.map((thread) => (
						<StepThread
							actions={actions}
							key={thread.id}
							member={step.kind === "together"}
							run={run}
							step={step}
							thread={thread}
						/>
					))}
				</div>
			)
			break
		case "checkpoint":
			body = (
				<div className="text-description">
					{(step.answers ?? []).length > 0 ? (
						<ul className="m-0 list-none p-0">
							{(step.answers ?? []).map((answer) => (
								<li className="ph-no-capture min-w-0 truncate" key={answer.ts} title={answer.text}>
									{answer.choice ? "You picked " : "You wrote: "}
									<span className="text-foreground">{firstLine(answer.text, 120)}</span>
								</li>
							))}
						</ul>
					) : step.choice ? (
						<span>
							You picked <span className="text-foreground">{step.choice}</span>
						</span>
					) : status === "waiting" ? (
						"The question is below."
					) : null}
				</div>
			)
			break
		case "each":
			body = (
				<ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-testid="automation-step-items">
					{(step.items ?? []).map((item) => {
						const threadId = itemThreadId(runs, item.runId)
						return (
							<li className="flex min-w-0 items-center gap-1.5" key={item.item}>
								<StatusSquare small status={item.status} />
								<span className="ph-no-capture min-w-0 shrink truncate" title={item.item}>
									{item.label}
								</span>
								<span
									className={cn(
										"min-w-0 flex-1 truncate text-[11px]",
										item.status === "waiting" ? "text-warning" : "text-description",
									)}>
									{item.status === "done"
										? "Done"
										: item.at
											? `${STEP_STATUS_WORDS[item.status]} · ${item.at}`
											: STEP_STATUS_WORDS[item.status]}
								</span>
								{threadId ? (
									<LinkButton className="shrink-0" onClick={() => openThread(threadId)}>
										Open
									</LinkButton>
								) : (
									item.taskGroupId && (
										<LinkButton
											className="shrink-0"
											onClick={() => navigateToTaskGroup(item.taskGroupId as string)}>
											Open task
										</LinkButton>
									)
								)}
							</li>
						)
					})}
					{!step.items?.length && <li className="text-description">The items show once the list is read.</li>}
				</ul>
			)
			break
		case "task": {
			const group = taskGroups?.find((candidate) => candidate.id === run.taskGroupId)
			body =
				status === "done" && run.taskGroupId ? (
					<div className="flex min-w-0 items-center gap-1.5">
						<span aria-hidden className="codicon codicon-tasklist text-[12px]! text-description" />
						<span className="min-w-0 flex-1 truncate">{group?.title ?? "The run's task"}</span>
						<LinkButton className="shrink-0" onClick={() => navigateToTaskGroup(run.taskGroupId)}>
							Open task
						</LinkButton>
					</div>
				) : null
			break
		}
	}
	return (
		<div
			className={cn(CARD_CLASS, status === "waiting" && "border-warning/50", status === "failed" && "border-error/40")}
			data-status={status}
			data-testid={`automation-step-card-${step.id}`}>
			<div className="flex min-w-0 items-center gap-1.5">
				<span
					aria-hidden
					className={`codicon codicon-${STEP_KIND_ICONS[step.kind]} shrink-0 text-[13px]! text-description`}
				/>
				<span className="min-w-0 flex-1 truncate font-medium text-foreground">{step.title}</span>
				<span className={cn("shrink-0 text-[11px]", STATUS_TEXT[status] ?? "text-description")}>
					{STEP_STATUS_WORDS[status]}
				</span>
				{elapsed && <span className="shrink-0 text-[11px] text-description tabular-nums">{elapsed}</span>}
			</div>
			{body && <div className="mt-1.5">{body}</div>}
			{showStepError && (
				<div className="mt-1 text-error">
					<ProblemDetails
						automation={run.automation}
						onRecheck={actions.onRecheck}
						problem={{ message: step.error as string, fix: step.fix }}
					/>
				</div>
			)}
			{status === "failed" && !isLiveRun(run) && (
				<div className="mt-1.5 flex flex-wrap items-center gap-2">
					<Button
						data-testid={`automation-step-retry-${step.id}`}
						disabled={actions.busy}
						onClick={() => void actions.retry()}
						size="xs">
						{actions.busy ? "Starting…" : "Retry"}
					</Button>
					{!!actions.problems?.length && (
						<span className="text-error">
							{actions.problems.map((problem) => (
								<span className="block" key={problem.message}>
									<ProblemDetails automation={run.automation} onRecheck={actions.onRecheck} problem={problem} />
								</span>
							))}
						</span>
					)}
				</div>
			)}
		</div>
	)
}

// ---------------------------------------------------------------------------
// The Ask you question's note when answers go back to an earlier thread
// ---------------------------------------------------------------------------

/** Under an Ask you question with `replyTo`: where a typed answer goes. Nothing otherwise. */
export function AutomationReplyToNote({ item }: { item: HistoryItem | undefined }) {
	const { run } = useRun(item?.automation?.runId ?? "")
	const { automations } = useAutomations()
	if (!run) return null
	const question = runQuestion(run)
	if (question?.kind !== "ask") return null
	const definition = automations.find((candidate) => candidate.name === run.automation)?.definition
	const ask = definition?.steps.find((step) => step.id === question.stepId)
	const replyTo = ask?.kind === "checkpoint" ? ask.replyTo : undefined
	if (!replyTo) return null
	const target = run.steps.find((step) => step.id === replyTo)?.title ?? replyTo
	return (
		<div className="mt-1.5 text-[11px] text-description" data-testid="automation-reply-to-note">
			Typing an answer sends it to {target}; pick an option to go on.
		</div>
	)
}

// ---------------------------------------------------------------------------
// automation_output: the run's final output
// ---------------------------------------------------------------------------

/** Older output rows (a resumed run ended again): one line. Hosts may add `status`/`stepTitle` to the payload. */
type OutputPayload = AutomationOutputRowPayload & { status?: string; stepTitle?: string }

export function AutomationOutputCard({ message, latest }: { message: ClineMessage; latest: boolean }) {
	const payload = parseRowPayload<OutputPayload>(message.text)
	const { run, runs } = useRun(payload?.runId ?? "")
	if (!payload) return null
	// The last output row of a run that was resumed (and is going again) is an earlier ending too.
	if (!latest || (run && isActiveRun(run))) {
		const what = payload.status ? `${payload.status}${payload.stepTitle ? ` at ${payload.stepTitle}` : ""}` : "here"
		return (
			<div className="px-1 text-[11px] text-description" data-testid="automation-output-earlier">
				Ended {what} · resumed
			</div>
		)
	}
	if (!run) return <MissingRun what="The output" />
	return <OutputCardBody run={run} runs={runs} />
}

function OutputCardBody({ run, runs }: { run: AutomationRun; runs: readonly AutomationRun[] }) {
	const { navigateToTaskGroup, navigateToWalkthrough } = useExtensionState()
	const navigation = useNavigationHistory()
	const { onOpenNote } = useCardNotes(run)
	const [full, setFull] = useState<string>()
	const [feedback, setFeedback] = useState("")
	const [savedSlug, setSavedSlug] = useState<string>()
	const [busy, setBusy] = useState(false)
	// A failed read of the full text, and the action to try again; nothing was copied or saved.
	const [readFailed, setReadFailed] = useState<{ message: string; retry: () => void }>()
	const output = full ?? run.output ?? ""
	/** The full text, cached once read; undefined (with a Try again) when the host couldn't read it. */
	const loadFull = async (retry: () => void): Promise<string | undefined> => {
		if (full !== undefined) return full
		setReadFailed(undefined)
		try {
			const text = await readFinalOutput(run.id, run.output)
			setFull(text)
			return text
		} catch (error) {
			setReadFailed({ message: errorText(error), retry })
			return undefined
		}
	}
	const openFull = () => void loadFull(openFull)
	const copy = async () => {
		setFeedback("")
		const text = await loadFull(() => void copy())
		if (text === undefined) return
		try {
			await navigator.clipboard.writeText(text)
			setFeedback("Copied")
		} catch (error) {
			setFeedback(`Couldn’t copy: ${errorText(error)}`)
		}
	}
	const saveToNotebook = async () => {
		setBusy(true)
		setFeedback("")
		try {
			const text = await loadFull(() => void saveToNotebook())
			if (text === undefined) return
			const { path } = await TaskGroupServiceClient.createNote(
				CreateNoteRequest.create({
					taskGroupId: run.taskGroupId,
					name: `${run.title} output`,
					description: `Final output of /${run.automation}`,
				}),
			)
			const slug = (path.split(/[\\/]/).at(-1) ?? "").replace(/\.md$/i, "")
			await TaskGroupServiceClient.notebookAction(
				NotebookActionRequest.create({ taskGroupId: run.taskGroupId, slug, action: "save", content: text }),
			)
			setSavedSlug(slug)
			setFeedback("Saved to the notebook")
		} catch (error) {
			setFeedback(`Couldn’t save: ${errorText(error)}`)
		} finally {
			setBusy(false)
		}
	}
	const stepsWithOutputs = run.steps
		.map((step) => ({ step, threads: step.threads.filter((thread) => thread.outputs?.length) }))
		.filter((entry) => entry.threads.length > 0)
	const ended = run.status !== "done"
	return (
		<div
			className={cn(CARD_CLASS, run.status === "failed" && "border-error/40", run.status === "done" && "border-success/40")}
			data-testid="automation-output-card">
			<div className="flex min-w-0 items-center gap-1.5">
				<span aria-hidden className="codicon codicon-output shrink-0 text-[13px]! text-description" />
				<span className="min-w-0 flex-1 truncate font-medium text-foreground">
					{ended ? `Ended · ${RUN_STATUS_WORDS[run.status]}` : "Final output"}
				</span>
			</div>
			{run.status === "failed" && (
				<div className="mt-1">
					<RunEndLine run={run} />
				</div>
			)}
			{run.status === "stopped" && <div className="mt-1 text-description">{runStatusLine(run)}</div>}
			{output ? (
				<div className="mt-1.5">
					<Expandable markdown text={output} />
					{full === undefined && isTrimmedOutput(output) && (
						<div className="mt-0.5 text-[11px] text-description" data-testid="automation-output-preview">
							A preview: the output is longer. Copy and Save to notebook use all of it.
						</div>
					)}
				</div>
			) : (
				!ended && (
					<div className="mt-1 text-description">
						No final output: the automation has no Output and no Prompt thread step replied.
					</div>
				)
			)}
			{output && (
				<div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
					<LinkButton onClick={() => void copy()}>Copy</LinkButton>
					<LinkButton
						aria-expanded={full !== undefined}
						onClick={() => (full === undefined ? openFull() : setFull(undefined))}
						title="The whole output, here">
						{full === undefined ? "Open full text" : "Show the short copy"}
					</LinkButton>
					{run.taskGroupId &&
						(savedSlug ? (
							<LinkButton onClick={() => onOpenNote?.(savedSlug)}>Open note</LinkButton>
						) : (
							<LinkButton disabled={busy} onClick={() => void saveToNotebook()}>
								{busy ? "Saving…" : "Save to notebook"}
							</LinkButton>
						))}
					{feedback && (
						<span className="text-description" role="status">
							{feedback}
						</span>
					)}
				</div>
			)}
			{readFailed && (
				<div className="mt-1 text-[11px] text-error" data-testid="automation-output-read-failed" role="alert">
					Couldn’t read the full output, so nothing was copied or saved: {readFailed.message}{" "}
					<LinkButton onClick={readFailed.retry}>Try again</LinkButton>
				</div>
			)}
			{stepsWithOutputs.length > 0 && (
				<div className="mt-2" data-testid="automation-output-items">
					<div className="text-[11px] font-medium text-description uppercase tracking-wider">Outputs by step</div>
					{stepsWithOutputs.map(({ step, threads }) => (
						<div className="mt-1" key={step.id}>
							<div className="text-[11px] text-description">{step.title}</div>
							<ul className="m-0 list-none p-0">
								{threads.flatMap((thread) =>
									(thread.outputs ?? []).map((item) => (
										<RunOutput
											key={`${thread.id}:${item.name}`}
											onOpenNote={onOpenNote}
											output={item}
											runId={run.id}
											stepId={thread.id}
										/>
									)),
								)}
							</ul>
						</div>
					))}
				</div>
			)}
			{run.status === "done" && (
				<ReadyForReview
					itemRuns={runs.filter((candidate) => candidate.parent?.runId === run.id)}
					onOpenNote={onOpenNote}
					onOpenTask={(id) => navigateToTaskGroup(id)}
					onWalkThrough={(threadId) => {
						if (navigation) navigation.navigate({ kind: "walkthrough", id: threadId })
						else void openTask(threadId).then(() => navigateToWalkthrough())
					}}
					run={run}
				/>
			)}
		</div>
	)
}
