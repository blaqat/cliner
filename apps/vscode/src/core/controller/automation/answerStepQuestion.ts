import { AnswerStepQuestionRequest } from "@shared/proto/cline/automation"
import { Empty } from "@shared/proto/cline/common"
import { Controller } from ".."

/** Answers a step thread's pending ask_followup_question through the thread's own response path. */
export async function answerStepQuestion(controller: Controller, request: AnswerStepQuestionRequest): Promise<Empty> {
	await controller.automations.runner.answerStepQuestion(
		request.runId,
		request.threadId,
		request.text,
		request.decisionId || undefined,
	)
	return Empty.create({})
}
