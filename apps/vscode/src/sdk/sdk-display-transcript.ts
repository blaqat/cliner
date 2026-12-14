import type { MessageWithMetadata as SdkMessage } from "@cline/llms"
import { formatDisplayUserInput, parseUserInputMode } from "@cline/shared"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { type MessageReferenceInfo, parseMessageReferences } from "@shared/message-references"
import { collapseBuiltinSlashCommands } from "./builtin-slash-commands"
import type { MessageIdMinter } from "./message-id-minter"
import { sdkMessagesToClineMessages } from "./message-translator"

/** SdkMessage plus the plan/act mode recovered from its <user_input mode="..."> wrapper. */
type SdkDisplayMessage = SdkMessage & { uiMode?: "plan" | "act" | "yolo"; messageReferences?: MessageReferenceInfo[] }

function parseUserMessageMode(content: SdkMessage["content"]): "plan" | "act" | "yolo" | undefined {
	if (typeof content === "string") {
		return parseUserInputMode(content)
	}
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") {
			const mode = parseUserInputMode(block.text)
			if (mode) {
				return mode
			}
		}
	}
	return undefined
}

/** Renders a persisted SDK transcript as chat rows, the same way History does for local tasks. */
export function sdkMessagesToDisplayClineMessages(
	messages: SdkMessage[],
	minter: MessageIdMinter | undefined,
	options: { finalTurnCompleted: boolean; cwd?: string },
): ClineMessage[] {
	return sdkMessagesToClineMessages(sanitizeSdkUserMessagesForDisplay(messages), minter, options)
}

export function sanitizeSdkUserMessagesForDisplay(messages: SdkMessage[]): SdkDisplayMessage[] {
	return messages.map((message): SdkDisplayMessage => {
		if (message.role !== "user") {
			return message
		}
		// Recover the mode BEFORE display sanitization strips the <user_input mode="..."> wrapper;
		// history rendering uses it to style each turn's inferred completion row.
		const uiMode = parseUserMessageMode(message.content)
		// Message tags are persisted as <message_reference> blocks in the user text. Pull them out
		// before display formatting so the bubble can render them as chips instead of raw markup.
		const messageReferences: MessageReferenceInfo[] = []
		const display = (text: string) => {
			const parsed = parseMessageReferences(text)
			messageReferences.push(...parsed.references)
			return collapseBuiltinSlashCommands(formatDisplayUserInput(parsed.text))
		}
		const withReferences = () => (messageReferences.length > 0 ? { messageReferences } : {})
		if (typeof message.content === "string") {
			return { ...message, content: display(message.content), uiMode, ...withReferences() }
		}
		if (Array.isArray(message.content)) {
			return {
				...message,
				content: message.content.map((block) =>
					block.type === "text" && typeof block.text === "string" ? { ...block, text: display(block.text) } : block,
				),
				uiMode,
				...withReferences(),
			}
		}
		return message
	})
}
