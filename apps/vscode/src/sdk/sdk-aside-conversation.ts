import type { ClineMessage } from "@shared/ExtensionMessage"
import { sanitizeInitialMessagesForSessionStart } from "./initial-message-sanitizer"
import { sdkMessagesToClineMessages } from "./message-translator"
import { sanitizeSdkUserMessagesForDisplay } from "./sdk-task-history"
import type { SdkInitialMessages } from "./session-host"

/**
 * Maps a rendered row (identified by its minted `ts`) back to the SDK
 * transcript index it came from. `sdkMessageIndex` covers rows rendered from
 * the persisted transcript; live rows mint ids per process, so they are
 * matched against a fresh projection by text + say type + occurrence ordinal —
 * the same fallback buildAsideConversation uses.
 */
export function findSdkMessageAnchor(
	messages: SdkInitialMessages,
	visibleMessages: ClineMessage[],
	messageTs: number,
	cwd?: string,
): { sourceIndex?: number; toolCallId?: string; targetIndex: number } {
	const targetIndex = visibleMessages.findIndex((message) => message.ts === messageTs)
	if (targetIndex < 0) return { targetIndex }
	const target = visibleMessages[targetIndex]
	if (target.sdkMessageIndex !== undefined) {
		return { sourceIndex: target.sdkMessageIndex, toolCallId: target.sdkToolCallId, targetIndex }
	}
	// Live rows have process-local ids. Match their occurrence in the persisted projection.
	const matches = (message: ClineMessage) =>
		(message.text === target.text || (target.partial && !!target.text && message.text?.startsWith(target.text))) &&
		((message.say ?? message.ask) === (target.say ?? target.ask) ||
			["text", "completion_result", "plan_completion_result", "plan_mode_respond"].includes(
				message.say ?? message.ask ?? "",
			))
	const ordinal = visibleMessages.slice(0, targetIndex + 1).filter(matches).length - 1
	const projected = sdkMessagesToClineMessages(sanitizeSdkUserMessagesForDisplay(messages), undefined, { cwd })
	const projectedTarget = projected.filter(matches)[Math.max(0, ordinal)]
	return { sourceIndex: projectedTarget?.sdkMessageIndex, toolCallId: projectedTarget?.sdkToolCallId, targetIndex }
}

/**
 * The latest finished row before `index` that the transcript has a place for. While a reply streams, the rows
 * after the last saved message (a request starting, a tool row) can have none yet.
 */
function previousAnchoredTs(
	messages: SdkInitialMessages,
	visibleMessages: ClineMessage[],
	index: number,
	cwd?: string,
): number | undefined {
	for (let i = index - 1; i >= 0; i--) {
		const row = visibleMessages[i]
		if (!row.text || row.partial) continue
		const { sourceIndex } = findSdkMessageAnchor(messages, visibleMessages, row.ts, cwd)
		if (sourceIndex !== undefined && sourceIndex < messages.length) return row.ts
	}
	return undefined
}

/** Copies the native transcript, preserving tool pairs and attachment blocks. */
export function buildAsideConversation(
	messages: SdkInitialMessages,
	visibleMessages: ClineMessage[],
	messageTs: number,
	cwd?: string,
): SdkInitialMessages {
	const { sourceIndex, toolCallId, targetIndex } = findSdkMessageAnchor(messages, visibleMessages, messageTs, cwd)
	if (targetIndex < 0) throw new Error("Aside message not found")
	const target = visibleMessages[targetIndex]
	if (sourceIndex === undefined && target.partial && target.text && target.say !== "api_req_started") {
		const previous = previousAnchoredTs(messages, visibleMessages, targetIndex, cwd)
		const prefix = previous !== undefined ? buildAsideConversation(messages, visibleMessages, previous, cwd) : []
		return sanitizeInitialMessagesForSessionStart([...prefix, { role: "assistant", content: target.text }])
	}
	if (sourceIndex === undefined || sourceIndex >= messages.length) {
		// A row the transcript has no place for yet (no text, a request starting, a tool still running): fork
		// from the latest row before it that has one.
		const previous = previousAnchoredTs(messages, visibleMessages, targetIndex, cwd)
		if (previous !== undefined) return buildAsideConversation(messages, visibleMessages, previous, cwd)
		throw new Error("Aside message has no SDK transcript position")
	}
	const copied = structuredClone(messages.slice(0, sourceIndex + 1))
	// An assistant message can contain several rendered blocks. Cut after the selected block.
	if (toolCallId) {
		for (const message of copied) {
			if (!Array.isArray(message.content)) continue
			const index = message.content.findIndex(
				(block) =>
					(block.type === "tool_use" && block.id === toolCallId) ||
					(block.type === "tool_result" && block.tool_use_id === toolCallId),
			)
			if (index >= 0) message.content = message.content.slice(0, index + 1)
		}
	}
	const last = copied.at(-1)
	if (last?.role === "assistant" && Array.isArray(last.content) && target.text) {
		const blockIndex = last.content.findIndex(
			(block) =>
				(block.type === "text" &&
					(block.text.trim() === target.text?.trim() ||
						(target.partial && block.text.startsWith(target.text ?? "")))) ||
				(block.type === "thinking" && block.thinking.trim() === target.text?.trim()),
		)
		if (blockIndex >= 0) {
			last.content = last.content.slice(0, blockIndex + 1)
			const block = last.content[blockIndex]
			if (target.partial && block.type === "text") block.text = target.text
		}
	}
	return sanitizeInitialMessagesForSessionStart(copied)
}
