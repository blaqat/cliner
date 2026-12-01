import { AnswerAutomationQuestionRequest } from "@shared/proto/cline/automation"
import { Empty } from "@shared/proto/cline/common"
import { Controller } from ".."

/** Answers a run's Ask you step from outside its automation thread: a choice, or typed text. */
export async function answerAutomationQuestion(
	_controller: Controller,
	_request: AnswerAutomationQuestionRequest,
): Promise<Empty> {
	// Contract stub for fork.74; the runner implements it.
	throw new Error("Answering automations from here isn't built yet.")
}
