import type { ClineMessage } from "./ExtensionMessage"

export function isReportRow(message: ClineMessage): boolean {
	return (
		message.type === "say" &&
		(message.say === "text" || message.say === "completion_result" || message.say === "plan_completion_result")
	)
}

/** Keep complete Markdown, including code fences, when quoting a child's report. */
export function subagentReportText(messages: readonly ClineMessage[]): string {
	return messages
		.filter(isReportRow)
		.map((message) => message.text ?? "")
		.join("\n\n")
}
