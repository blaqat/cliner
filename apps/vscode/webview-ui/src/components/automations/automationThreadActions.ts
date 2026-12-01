import {
	AnswerAutomationQuestionRequest,
	AnswerStepQuestionRequest,
	ReadAutomationOutputRequest,
} from "@shared/proto/cline/automation"
import { StringRequest } from "@shared/proto/cline/common"
import { AutomationServiceClient } from "@/services/grpc-client"

/** Step id readAutomationOutput takes for the run's final output. */
export const FINAL_OUTPUT_STEP = "@output"

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function pauseRun(runId: string): Promise<unknown> {
	return AutomationServiceClient.pauseAutomationRun(StringRequest.create({ value: runId }))
}

/**
 * Answers a run's Ask you step from outside its thread: a choice, or typed text. `decisionId` is the round
 * the button showed, so a stale button can't answer a later round.
 */
export function answerAsk(runId: string, stepId: string, text: string, choice: boolean, decisionId?: string): Promise<unknown> {
	return AutomationServiceClient.answerAutomationQuestion(
		AnswerAutomationQuestionRequest.create({ runId, stepId, text, choice, decisionId }),
	)
}

/**
 * Answers a step thread's pending question through the thread's own response path. `decisionId` is the
 * question the button showed, so a stale button can't answer the thread's next question.
 */
export function answerThreadQuestion(runId: string, threadId: string, text: string, decisionId?: string): Promise<unknown> {
	return AutomationServiceClient.answerStepQuestion(AnswerStepQuestionRequest.create({ runId, threadId, text, decisionId }))
}

/** The user opened the automation thread: a failure it had is seen. Best effort. */
export function markRunSeen(runId: string): void {
	AutomationServiceClient.markAutomationRunSeen(StringRequest.create({ value: runId })).catch((error) =>
		console.error("Couldn't mark the run seen:", error),
	)
}

/**
 * The run's full final output. When the host can't read it, the wire copy stands in only if it wasn't
 * trimmed (the host ends a trimmed copy with "…"); otherwise this throws, so a cut-off text is never
 * copied or saved as the whole output.
 */
export async function readFinalOutput(runId: string, wireCopy?: string): Promise<string> {
	try {
		const { value } = await AutomationServiceClient.readAutomationOutput(
			ReadAutomationOutputRequest.create({ runId, stepId: FINAL_OUTPUT_STEP, name: "" }),
		)
		return value
	} catch (error) {
		if (wireCopy && !isTrimmedOutput(wireCopy)) return wireCopy
		throw error
	}
}

/** Whether a wire copy of an output is the host's trimmed preview rather than the whole text. */
export const isTrimmedOutput = (text: string) => text.endsWith("…")

// ---------------------------------------------------------------------------
// Where to land when an automation thread opens (the row's Output chip, Answer…, Inputs & outputs)
// ---------------------------------------------------------------------------

export type AutomationJump = "output" | "inputs" | "composer"

const pendingJumps = new Map<string, AutomationJump>()
const jumpListeners = new Set<() => void>()

/** Asks the automation thread's view to scroll to its output or inputs, or focus its composer, once it shows. */
export function requestAutomationJump(threadId: string, jump: AutomationJump): void {
	pendingJumps.set(threadId, jump)
	for (const listener of jumpListeners) listener()
}

/** The jump waiting for this thread, removed. */
export function takeAutomationJump(threadId: string | undefined): AutomationJump | undefined {
	if (!threadId) return undefined
	const jump = pendingJumps.get(threadId)
	pendingJumps.delete(threadId)
	return jump
}

export function peekAutomationJump(threadId: string | undefined): AutomationJump | undefined {
	return threadId ? pendingJumps.get(threadId) : undefined
}

export function subscribeAutomationJumps(listener: () => void): () => void {
	jumpListeners.add(listener)
	return () => {
		jumpListeners.delete(listener)
	}
}
