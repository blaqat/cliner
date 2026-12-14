import { AnswerAutomationQuestionRequest } from "@shared/proto/cline/automation"
import { Empty } from "@shared/proto/cline/common"
import { Controller } from ".."

/** Answers a run's Ask you step from outside its automation thread: a choice, or typed text. */
export async function answerAutomationQuestion(controller: Controller, request: AnswerAutomationQuestionRequest): Promise<Empty> {
	await controller.automations.runner.answerQuestion(
		request.runId,
		request.stepId,
		{
			text: request.text,
			choice: request.choice,
			images: request.images,
			files: request.files,
		},
		request.decisionId || undefined,
	)
	return Empty.create({})
}
