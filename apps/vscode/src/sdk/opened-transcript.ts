import type { ClineMessage, TurnPhase } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"

/** What a saved thread shows once it's open: its rows and the turn phase they imply. */
export interface OpenedTranscript {
	rows: ClineMessage[]
	phase: TurnPhase
	/** The resume ask the phase is about, if any. */
	anchorTs?: number
}

export interface OpenedTranscriptInput {
	rawMessages: ClineMessage[]
	isLegacyTask: boolean
	sessionStatus?: string
	historyItem: Pick<HistoryItem, "isSubagent" | "automation">
	/** Strips `partial` and settles the last request row (SdkMessageCoordinator.finalizeMessagesForSave). */
	finalize: (messages: ClineMessage[]) => ClineMessage[]
	now?: () => number
}

/**
 * A saved thread's transcript as opening it shows it. The focused view and a pane showing the
 * thread unfocused both use this, so focusing a pane never swaps its rows for different ones
 * (a thread's subagent status rows share one ts; only the last of them is the row).
 */
export function openedTranscript({
	rawMessages,
	isLegacyTask,
	sessionStatus,
	historyItem,
	finalize,
	now = Date.now,
}: OpenedTranscriptInput): OpenedTranscript {
	const messages = finalize(rawMessages)
	const cleaned = isLegacyTask
		? appendLegacyTaskWarningAndResumeMessage(messages, now())
		: historyItem.isSubagent || historyItem.automation
			? messages
			: messages.length > 0
				? appendFreshResumeMessage(messages, sessionStatus, now())
				: []
	// Keep the last row per id, as addMessages does, without scanning the growing list once per row.
	const rows = [...new Map(cleaned.map((row) => [row.ts, row])).values()]
	// The webview renders footer buttons from the turn phase: an interrupted thread shows Resume.
	const last = cleaned.at(-1)
	if (last?.type === "ask" && last.ask === "resume_completed_task") return { rows, phase: "completed", anchorTs: last.ts }
	if (last?.type === "ask" && last.ask === "resume_task") return { rows, phase: "resumable", anchorTs: last.ts }
	return { rows, phase: "idle" }
}

function appendFreshResumeMessage(messages: ClineMessage[], sessionStatus: string | undefined, ts: number): ClineMessage[] {
	// The persisted session status is the only reliable completion signal:
	// SDK conversations do not record a completion tool call in the
	// transcript (a completed turn and a turn interrupted mid-stream both
	// end with plain assistant text), and history rendering appends a
	// synthetic trailing ask:"completion_result" either way, so the message
	// tail cannot be used. When the status is unknown (e.g. a transient
	// read failure), default to the Resume affordance: resuming a completed
	// task is harmless, while hiding Resume on an interrupted one is the
	// data-loss illusion this exists to prevent.
	const resumeAsk = sessionStatus === "completed" ? "resume_completed_task" : "resume_task"
	const cleanedMessages = messages.filter((m) => m.ask !== "resume_task" && m.ask !== "resume_completed_task")
	cleanedMessages.push({ ts, type: "ask", ask: resumeAsk, text: "" })
	return cleanedMessages
}

function appendLegacyTaskWarningAndResumeMessage(messages: ClineMessage[], now: number): ClineMessage[] {
	const cleanedMessages = messages.filter((m) => m.ask !== "resume_task" && m.ask !== "resume_completed_task")
	cleanedMessages.push(
		{
			ts: now,
			type: "say",
			say: "text",
			text: "⚠️ This is a legacy task. It may not work as well because tool names may have changed.",
		},
		{ ts: now + 1, type: "ask", ask: "resume_task", text: "" },
	)
	return cleanedMessages
}
