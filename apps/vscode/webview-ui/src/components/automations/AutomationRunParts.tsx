import { type AutomationRun, type AutomationRunStepStatus, isLiveRun } from "@shared/automations"
import type { HistoryItem } from "@shared/HistoryItem"
import { type ReactNode, useMemo, useState } from "react"
import { LinkButton } from "@/components/common/LinkButton"
import { usePaneEntry, useRowContextMenu } from "@/components/common/RowContextMenu"
import { openTask } from "@/components/inbox/sessionActions"
import { useNavigationHistory } from "@/components/navigation/NavigationHistoryContext"
import { ACTIVE_ROW, OPEN_IN_PANE_HINT, OPEN_IN_PANE_ROW } from "@/components/panes/paneHighlight"
import { useOtherPaneThreadIds } from "@/components/panes/paneStore"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { cn } from "@/lib/utils"
import {
	AUTOMATION_GLYPH,
	firstLine,
	INLINE_OPTIONS,
	itemThreadId,
	liveStepStatus,
	PILL_TONE,
	pausedLine,
	RUN_DOT_TONE,
	RUN_STATUS_WORDS,
	type RunQuestion,
	readableFailure,
	runPills,
	STEP_STATUS_WORDS,
	stepOn,
	subagentsOf,
	togetherLine,
} from "./automationRunView"
import {
	type AutomationJump,
	answerAsk,
	answerThreadQuestion,
	errorText,
	readFinalOutput,
	requestAutomationJump,
} from "./automationThreadActions"
import { ProblemDetails, useRunActions } from "./runActions"
import { runFailure } from "./runFacts"

/** Opens a thread through the history layer (so Back returns), optionally landing somewhere in it. */
export function useOpenThread(onOpenThread?: (threadId: string) => void) {
	const navigation = useNavigationHistory()
	return (threadId: string, jump?: AutomationJump) => {
		if (jump) requestAutomationJump(threadId, jump)
		if (onOpenThread) onOpenThread(threadId)
		else if (navigation) navigation.navigate({ kind: "thread", id: threadId })
		else void openTask(threadId)
	}
}

/** The automation glyph (list rows, strip tabs, the thread header). */
export function AutomationGlyph({ className }: { className?: string }) {
	return (
		<span
			aria-label="Automation"
			className={cn(`codicon codicon-${AUTOMATION_GLYPH} shrink-0 text-[12px]! text-description`, className)}
			role="img"
			title="Automation"
		/>
	)
}

/** The run's status dot: blue running (a subtle pulse), yellow waiting, green done, red failed, muted otherwise. */
export function RunDot({ run, className }: { run: Pick<AutomationRun, "status">; className?: string }) {
	return (
		<span className={cn("flex size-3 shrink-0 items-center justify-center", className)}>
			<span
				aria-label={RUN_STATUS_WORDS[run.status]}
				className={cn("inline-block size-2 rounded-full", RUN_DOT_TONE[run.status])}
				data-status={run.status}
				data-testid="automation-run-dot"
				role="img"
				title={RUN_STATUS_WORDS[run.status]}
			/>
		</span>
	)
}

/** A status square for a step or a thread in the unfolded list; dashed when not started. */
export function StatusSquare({ status, small }: { status: AutomationRunStepStatus; small?: boolean }) {
	return (
		<span
			aria-label={STEP_STATUS_WORDS[status]}
			className={cn(
				"inline-block shrink-0 rounded-[2px] border",
				small ? "size-2" : "size-2.5",
				PILL_TONE[status],
				status === "running" && "animate-pulse motion-reduce:animate-none",
			)}
			role="img"
			title={STEP_STATUS_WORDS[status]}
		/>
	)
}

/**
 * One pill per step in run order: Threads together splits into member segments, For each says "2/5". Each
 * pill has a tooltip; the row around them is the tab stop, so the pills aren't.
 */
export function RunPills({ run, className }: { run: AutomationRun; className?: string }) {
	const pills = runPills(run)
	return (
		<div
			aria-label={pills.map((pill) => pill.tooltip.split("\n")[0]).join(", ")}
			className={cn("flex min-w-0 items-center gap-1", className)}
			data-testid="automation-run-pills"
			role="img">
			{pills.map((pill) => (
				<span
					className={cn(
						"flex h-2 min-w-3 max-w-12 flex-1 overflow-hidden rounded-full",
						!pill.segments && cn("border", PILL_TONE[pill.status]),
						pill.count && "h-3 min-w-7 flex-none items-center justify-center px-1",
					)}
					data-status={pill.status}
					data-testid={`automation-pill-${pill.stepId}`}
					key={pill.stepId}
					title={pill.tooltip}>
					{pill.segments?.map((segment, index) => (
						<span
							className={cn("h-full min-w-0 flex-1 border", PILL_TONE[segment.status], index > 0 && "ml-px")}
							// biome-ignore lint/suspicious/noArrayIndexKey: members keep their order
							key={index}
						/>
					))}
					{pill.count && (
						<span
							className={cn(
								"text-[9px] leading-none tabular-nums",
								pill.status === "pending" ? "text-description" : "text-(--vscode-editor-background)",
							)}>
							{pill.count}
						</span>
					)}
				</span>
			))}
		</div>
	)
}

const OPTION_CLASS =
	"max-w-full cursor-pointer truncate rounded-xs border border-warning/50 bg-warning/15 px-1.5 py-0.5 text-left text-[11px] text-foreground hover:bg-warning/25 focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder) disabled:cursor-default disabled:opacity-60"

/**
 * What a run waits on, with its options inline: "Needs you: <question>" (two lines at most) and up to four
 * option buttons, then More… (opens the thread) and Answer… (opens it with the composer focused). A tool
 * approval only offers Go to it; it's never answered from outside its thread.
 */
export function RunQuestionLine({
	run,
	question,
	onOpenThread,
	compact,
}: {
	run: AutomationRun
	question: RunQuestion
	onOpenThread: (threadId: string, jump?: AutomationJump) => void
	/** Inside a card that already says what it waits on: options only. */
	compact?: boolean
}) {
	const runs = useAutomationRuns()
	const [sending, setSending] = useState<string>()
	const [error, setError] = useState("")
	const answer = (option: string) => {
		if (question.kind !== "ask" && question.kind !== "thread") return
		setSending(option)
		setError("")
		const sent =
			question.kind === "ask"
				? answerAsk(run.id, question.stepId, option, true, question.decisionId)
				: answerThreadQuestion(run.id, question.threadId, option, question.decisionId)
		sent.catch((err) => setError(errorText(err))).finally(() => setSending(undefined))
	}
	const options = question.kind === "ask" || question.kind === "thread" ? question.options : []
	const shown = options.slice(0, INLINE_OPTIONS)
	const more = options.length > shown.length
	// Answer… goes where typing reaches the question: the automation thread for Ask you, the step's thread otherwise.
	const answerIn = question.kind === "ask" ? run.threadId : question.kind === "thread" ? question.threadId : undefined
	const goTo =
		question.kind === "approval"
			? question.threadId
			: question.kind === "item"
				? itemThreadId(runs, question.runId)
				: undefined
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: keeps clicks on the options from opening the row
		<div
			className="min-w-0"
			data-testid="automation-run-question"
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}>
			{!compact && (
				<div className="line-clamp-2 text-[11px] leading-4 text-warning" title={question.text}>
					<span className="font-medium">Needs you:</span> <span className="ph-no-capture">{question.text}</span>
				</div>
			)}
			{(shown.length > 0 || answerIn || goTo) && (
				<div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
					{shown.map((option) => (
						<button
							className={OPTION_CLASS}
							data-testid="automation-run-option"
							disabled={sending !== undefined}
							key={option}
							onClick={() => answer(option)}
							title={option}
							type="button">
							<span className="ph-no-capture">{sending === option ? "Sending…" : option}</span>
						</button>
					))}
					{more && answerIn && (
						<LinkButton className="text-[11px]" onClick={() => onOpenThread(answerIn)}>
							More…
						</LinkButton>
					)}
					{answerIn && (
						<LinkButton
							className="text-[11px]"
							data-testid="automation-run-answer"
							onClick={() => onOpenThread(answerIn, "composer")}
							title={
								question.kind === "ask"
									? "Open the automation and type an answer (images and files too)"
									: "Open the step's thread and answer there"
							}>
							Answer…
						</LinkButton>
					)}
					{goTo && (
						<LinkButton className="text-[11px]" data-testid="automation-run-go" onClick={() => onOpenThread(goTo)}>
							Go to it
						</LinkButton>
					)}
				</div>
			)}
			{error && (
				<div className="mt-0.5 text-[11px] text-error" role="alert">
					Couldn’t answer: {error}
				</div>
			)}
		</div>
	)
}

/**
 * A failure's reason in plain words, with Details to show all of it (the raw text, selectable) when the
 * summary leaves some out. `actions` (the fix link, Retry or Resume) share Details' line.
 */
export function FailureText({
	message,
	prefix,
	clamp,
	actions,
}: {
	message: string
	prefix?: string
	clamp?: boolean
	actions?: ReactNode
}) {
	const [open, setOpen] = useState(false)
	const { summary, detail } = readableFailure(message)
	return (
		<span className="block min-w-0" data-testid="automation-failure-text">
			<span className={cn("ph-no-capture block break-words", clamp && !open && "line-clamp-2")}>
				{prefix}
				{summary}
			</span>
			{detail && open && (
				<span className="ph-no-capture mt-0.5 block max-h-40 cursor-text select-text overflow-y-auto whitespace-pre-wrap break-all rounded-xs bg-(--vscode-textCodeBlock-background) px-1.5 py-1 font-mono text-[11px] text-foreground">
					{detail}
				</span>
			)}
			{(detail || actions) && (
				<span className="flex flex-wrap items-center gap-x-2">
					{detail && (
						<LinkButton
							aria-expanded={open}
							className="whitespace-nowrap"
							data-testid="automation-failure-details"
							onClick={(event) => {
								event.stopPropagation()
								setOpen(!open)
							}}
							title={open ? "Hide the full message" : "Show the full message"}>
							{open ? "Hide details" : "Details"}
						</LinkButton>
					)}
					{actions}
				</span>
			)}
		</span>
	)
}

/**
 * "Failed at <step>: <reason>" with Retry and the fix link; "Paused after <step>" with Resume; "Stopped at
 * <step>: <why>" with Resume. The reason expands to the full text.
 */
export function RunEndLine({ run }: { run: AutomationRun }) {
	const actions = useRunActions(run)
	if (run.status !== "failed" && run.status !== "paused" && run.status !== "stopped") return null
	const failure = run.status === "failed" ? runFailure(run) : undefined
	const step = failure?.stepId ? run.steps.find((candidate) => candidate.id === failure.stepId) : undefined
	const stoppedAt = run.status === "stopped" ? stepOn(run) : undefined
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: keeps clicks on Retry or Resume from opening the row
		<div
			className={cn("min-w-0 text-[11px] leading-4", failure ? "text-error" : "text-description")}
			data-testid={
				failure ? "automation-run-failed" : run.status === "stopped" ? "automation-run-stopped" : "automation-run-paused"
			}
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}>
			{run.status === "failed" ? (
				<>
					<FailureText
						actions={
							<>
								{failure?.fix && !actions.problems && (
									<ProblemDetails
										automation={run.automation}
										onRecheck={actions.onRecheck}
										problem={{ message: "", fix: failure.fix }}
									/>
								)}
								<RunEndButton actions={actions} run={run} />
							</>
						}
						clamp
						message={failure && !actions.problems ? failure.message : ""}
						prefix={`Failed${step ? ` at ${step.title}` : ""}${failure && !actions.problems ? ": " : ""}`}
					/>
				</>
			) : run.status === "stopped" ? (
				<>
					<FailureText
						actions={
							<>
								{run.fix && !actions.problems && (
									<ProblemDetails
										automation={run.automation}
										onRecheck={actions.onRecheck}
										problem={{ message: "", fix: run.fix }}
									/>
								)}
								<RunEndButton actions={actions} run={run} />
							</>
						}
						clamp
						message={run.error ?? ""}
						prefix={`${stoppedAt ? `Stopped at ${stoppedAt.title}` : "Stopped"}${run.error ? ": " : ""}`}
					/>
				</>
			) : (
				<span>
					{pausedLine(run)} <RunEndButton actions={actions} run={run} />
				</span>
			)}
			{!!actions.problems?.length && (
				<span className="block text-error">
					{actions.problems.map((problem) => (
						<span className="block" key={problem.message}>
							<ProblemDetails automation={run.automation} onRecheck={actions.onRecheck} problem={problem} />
						</span>
					))}
				</span>
			)}
		</div>
	)
}

function RunEndButton({ run, actions }: { run: AutomationRun; actions: ReturnType<typeof useRunActions> }) {
	const label = run.status === "failed" ? "Retry" : "Resume"
	return (
		<LinkButton
			className="whitespace-nowrap"
			data-testid={run.status === "failed" ? "automation-run-retry" : "automation-run-resume"}
			disabled={actions.busy}
			onClick={() => void actions.retry()}
			title={
				run.status === "stopped"
					? "Go on from the step it stopped at, in this automation thread"
					: run.status === "failed"
						? "Run the failed step again and go on, in this automation thread"
						: "Go on from the next step"
			}>
			{actions.busy ? "Starting…" : label}
		</LinkButton>
	)
}

/** The done row's Output chip: opens the automation thread at the output card; the copy button copies it. */
export function OutputChip({
	run,
	onOpenThread,
}: {
	run: AutomationRun
	onOpenThread: (threadId: string, jump?: AutomationJump) => void
}) {
	const [copied, setCopied] = useState<"yes" | "empty" | "failed">()
	const copy = async () => {
		let result: "yes" | "empty" | "failed"
		try {
			// The full text, never the trimmed wire copy: a failed read copies nothing and says so.
			const text = await readFinalOutput(run.id, run.output)
			if (text) await navigator.clipboard.writeText(text)
			result = text ? "yes" : "empty"
		} catch {
			result = "failed"
		}
		setCopied(result)
		setTimeout(() => setCopied(undefined), result === "failed" ? 4000 : 1500)
	}
	const copyLabel =
		copied === "yes"
			? "Copied"
			: copied === "empty"
				? "Nothing to copy"
				: copied === "failed"
					? "Couldn't read the full output; nothing was copied. Click to try again"
					: "Copy the final output"
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: keeps clicks on the chip from opening the row too
		<span
			className="inline-flex h-5 max-w-full items-stretch overflow-hidden rounded-xs border border-editor-group-border bg-input-background/50 text-[11px]"
			data-testid="automation-output-chip"
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}>
			<button
				className="flex min-w-0 cursor-pointer items-center gap-1 border-0 bg-transparent px-1.5 text-foreground hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
				disabled={!run.threadId}
				onClick={() => run.threadId && onOpenThread(run.threadId, "output")}
				title={run.output ? firstLine(run.output, 200) : "Open the final output"}
				type="button">
				<span aria-hidden className="codicon codicon-output text-[11px]!" />
				Output
			</button>
			<button
				aria-label={copyLabel}
				className="flex w-5 cursor-pointer items-center justify-center border-0 border-l border-editor-group-border bg-transparent text-description hover:bg-list-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
				onClick={() => void copy()}
				title={copyLabel}
				type="button">
				<span
					aria-hidden
					className={cn(
						"codicon text-[11px]!",
						copied === "yes" ? "codicon-check" : copied === "failed" ? "codicon-warning text-error" : "codicon-copy",
					)}
				/>
			</button>
		</span>
	)
}

/** A thread under a step: click opens it; right-click offers Open in new pane, like any thread row. */
function StepThreadButton({
	threadId,
	activeThreadId,
	className,
	title,
	onOpen,
	children,
}: {
	threadId: string
	/** The thread the focused pane shows: its button gets the active mark. */
	activeThreadId?: string
	className: string
	title: string
	onOpen: () => void
	children: ReactNode
}) {
	const paneEntry = usePaneEntry(useMemo(() => ({ kind: "thread" as const, id: threadId }), [threadId]))
	const { onContextMenu, menu } = useRowContextMenu([paneEntry])
	const otherPaneIds = useOtherPaneThreadIds()
	const active = !!activeThreadId && activeThreadId === threadId
	const inOtherPane = !active && otherPaneIds.has(threadId)
	return (
		<>
			<button
				aria-current={active ? "true" : undefined}
				className={cn(className, active && ACTIVE_ROW, inOtherPane && OPEN_IN_PANE_ROW)}
				data-current={active || undefined}
				data-in-other-pane={inOtherPane || undefined}
				data-testid="automation-step-thread"
				onClick={onOpen}
				onContextMenu={onContextMenu}
				title={inOtherPane ? `${title} · ${OPEN_IN_PANE_HINT}` : title}
				type="button">
				{children}
			</button>
			{menu}
		</>
	)
}

/**
 * The unfolded row: each step with a status square, its title and its threads nested (click to open). The
 * running step also shows its live subthreads (Together members and the step thread's subagents). A For each
 * step lists its items with the step each is on, or where each ended. Steps not started have a dashed square.
 */
export function RunStepList({
	run,
	runs,
	history,
	onOpenThread,
}: {
	run: AutomationRun
	runs: readonly AutomationRun[]
	history: readonly HistoryItem[]
	onOpenThread: (threadId: string, jump?: AutomationJump) => void
}) {
	const { navigateToTaskGroup, currentTaskItem } = useExtensionState()
	// The thread on screen in the focused pane, as the thread list marks it.
	const activeThreadId = currentTaskItem?.id
	const live = isLiveRun(run)
	const nestedClass =
		"flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-1 py-px text-left text-[11px] text-description hover:bg-list-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--vscode-focusBorder)"
	return (
		<ol
			className="m-0 mt-1 flex list-none flex-col gap-px p-0"
			data-testid="automation-run-steps"
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}>
			{run.steps.map((step) => {
				const status = liveStepStatus(step)
				const started = status !== "pending" && status !== "skipped"
				const running = live && (status === "running" || status === "waiting")
				const threads = started ? step.threads.filter((thread) => thread.threadId) : []
				// A Threads together step's threads hang off one bracket under it, so they read as one group.
				const together = step.kind === "together" && threads.length > 0
				return (
					<li className="min-w-0" data-testid={`automation-run-step-${step.id}`} key={step.id}>
						<div className="flex min-w-0 items-center gap-1.5 px-1 py-px text-[12px]">
							<StatusSquare status={status} />
							<span className={cn("min-w-0 flex-1 truncate", started ? "text-foreground" : "text-description")}>
								{step.title}
							</span>
							{step.kind === "together" && (
								<span className="min-w-0 max-w-[50%] shrink truncate text-[11px] text-description">
									{togetherLine(step)}
								</span>
							)}
							{step.kind === "checkpoint" && step.choice && (
								<span className="min-w-0 max-w-[45%] shrink truncate text-[11px] text-description">
									{step.choice}
								</span>
							)}
						</div>
						{(threads.length > 0 || (started && !!step.items?.length)) && (
							<ul
								className={cn(
									"m-0 list-none py-0 pr-0",
									together
										? "ml-[11px] border-y-0 border-r-0 border-l border-solid border-editor-group-border pl-1"
										: "pl-4",
								)}
								data-testid={together ? `automation-run-together-${step.id}` : undefined}>
								{threads.map((thread) => {
									const agents = running ? subagentsOf(history, thread.threadId as string) : []
									return (
										<li key={thread.id}>
											{(step.threads.length > 1 || step.kind !== "thread") && (
												<StepThreadButton
													activeThreadId={activeThreadId}
													className={nestedClass}
													onOpen={() => onOpenThread(thread.threadId as string)}
													threadId={thread.threadId as string}
													title={`Open ${thread.title}`}>
													<StatusSquare small status={thread.status} />
													<span className="ph-no-capture min-w-0 truncate">{thread.title}</span>
												</StepThreadButton>
											)}
											{step.kind === "thread" && step.threads.length === 1 && (
												<StepThreadButton
													activeThreadId={activeThreadId}
													className={nestedClass}
													onOpen={() => onOpenThread(thread.threadId as string)}
													threadId={thread.threadId as string}
													title={`Open ${thread.title}`}>
													<span aria-hidden className="codicon codicon-comment text-[10px]!" />
													<span className="min-w-0 truncate">
														{thread.status === "waiting" && thread.question
															? `Asks: ${thread.question.text}`
															: "Open its thread"}
													</span>
												</StepThreadButton>
											)}
											{agents.length > 0 && (
												<ul className="m-0 list-none py-0 pr-0 pl-4">
													{agents.map((agent) => (
														<li key={agent.id}>
															<StepThreadButton
																activeThreadId={activeThreadId}
																className={nestedClass}
																onOpen={() => onOpenThread(agent.id)}
																threadId={agent.id}
																title={`Open ${agent.title || agent.task}`}>
																<span
																	aria-hidden
																	className="codicon codicon-hubot text-[10px]!"
																/>
																<span className="ph-no-capture min-w-0 truncate">
																	{agent.title?.trim() || firstLine(agent.task, 80)}
																</span>
															</StepThreadButton>
														</li>
													))}
												</ul>
											)}
										</li>
									)
								})}
								{started &&
									step.items?.map((item) => {
										const threadId = itemThreadId(runs, item.runId)
										return (
											<li key={item.item}>
												<button
													className={nestedClass}
													disabled={!threadId && !item.taskGroupId}
													onClick={() =>
														threadId
															? onOpenThread(threadId)
															: item.taskGroupId && navigateToTaskGroup(item.taskGroupId)
													}
													title={item.item}
													type="button">
													<StatusSquare small status={item.status} />
													<span className="ph-no-capture min-w-0 shrink truncate">{item.label}</span>
													{item.at && item.status !== "done" && (
														<span className="min-w-0 flex-1 truncate opacity-80">· {item.at}</span>
													)}
												</button>
											</li>
										)
									})}
							</ul>
						)}
					</li>
				)
			})}
		</ol>
	)
}
