import { AnswerStepQuestionRequest } from "@shared/proto/cline/automation"
import { Empty } from "@shared/proto/cline/common"
import { Controller } from ".."

/** Answers a step thread's pending ask_followup_question through the thread's own response path. */
export async function answerStepQuestion(_controller: Controller, _request: AnswerStepQuestionRequest): Promise<Empty> {
	// Contract stub for fork.74; the host implements it.
	throw new Error("Answering a step's question from here isn't built yet.")
}
