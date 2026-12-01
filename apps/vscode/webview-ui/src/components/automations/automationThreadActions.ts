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

/** Answers a run's Ask you step from outside its thread: a choice, or typed text. */
export function answerAsk(runId: string, stepId: string, text: string, choice: boolean): Promise<unknown> {
	return AutomationServiceClient.answerAutomationQuestion(
		AnswerAutomationQuestionRequest.create({ runId, stepId, text, choice }),
	)
}

/** Answers a step thread's pending question through the thread's own response path. */
export function answerThreadQuestion(runId: string, threadId: string, text: string): Promise<unknown> {
	return AutomationServiceClient.answerStepQuestion(AnswerStepQuestionRequest.create({ runId, threadId, text }))
}

/** The user opened the automation thread: a failure it had is seen. Best effort. */
export function markRunSeen(runId: string): void {
	AutomationServiceClient.markAutomationRunSeen(StringRequest.create({ value: runId })).catch((error) =>
		console.error("Couldn't mark the run seen:", error),
	)
}

/** The run's full final output; the trimmed wire copy when the host can't read it. */
export async function readFinalOutput(runId: string, fallback = ""): Promise<string> {
	try {
		const { value } = await AutomationServiceClient.readAutomationOutput(
			ReadAutomationOutputRequest.create({ runId, stepId: FINAL_OUTPUT_STEP, name: "" }),
		)
		return value || fallback
	} catch {
		return fallback
	}
}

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
