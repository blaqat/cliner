import type { ClineMessage } from "@shared/ExtensionMessage"
import type React from "react"
import { useMemo } from "react"
import BrowserSessionRow from "@/components/chat/BrowserSessionRow"
import ChatRow from "@/components/chat/ChatRow"
import { EditedFilesStrip } from "@/components/chat/editedFiles/EditedFilesStrip"
import { responseEndedBy, useTurnFiles } from "@/components/chat/editedFiles/turnFilesStore"
import { usePaneDebugRender } from "@/components/panes/paneDebug"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import type { MessageHandlers } from "../../types/chatTypes"
import { findReasoningForApiReq, isToolGroup } from "../../utils/messageUtils"
import { ToolGroupRenderer } from "./ToolGroupRenderer"

interface MessageRendererProps {
	index: number
	messageOrGroup: ClineMessage | ClineMessage[]
	groupedMessages: (ClineMessage | ClineMessage[])[]
	modifiedMessages: ClineMessage[]
	expandedRows: Record<number, boolean>
	onToggleExpand: (ts: number, options?: { preserveAutoScroll?: boolean }) => void
	onHeightChange: (isTaller: boolean) => void
	onLastRowContentChange: () => void
	onSetQuote: (quote: string) => void
	inputValue: string
	messageHandlers: MessageHandlers
	footerActive: boolean
	isNewRow?: (ts: number) => boolean
}

// Conversation rows that fade/slide in when inserted. Reasoning/loader rows are left out so
// the "Thinking..." placeholder can hand off to the real row without a visible flash.
const ANIMATED_SAY_TYPES = new Set(["user_feedback", "text", "completion_result", "plan_completion_result", "error"])
const ANIMATED_ASK_TYPES = new Set(["plan_mode_respond", "followup", "completion_result"])

function isAnimatedRow(message: ClineMessage): boolean {
	return message.type === "say" ? ANIMATED_SAY_TYPES.has(message.say ?? "") : ANIMATED_ASK_TYPES.has(message.ask ?? "")
}

/**
 * Specialized component for rendering different message types
 * Handles browser sessions, regular messages, and checkpoint logic
 */
const MessageRenderer: React.FC<MessageRendererProps> = ({
	index,
	messageOrGroup,
	groupedMessages,
	modifiedMessages,
	expandedRows,
	onToggleExpand,
	onHeightChange,
	onLastRowContentChange,
	onSetQuote,
	inputValue,
	messageHandlers,
	footerActive,
	isNewRow,
}) => {
	usePaneDebugRender("MessageRenderer")
	const { mode, currentTaskItem, turnState } = useExtensionState()

	const isLastMessage = useMemo(() => index === groupedMessages?.length - 1, [groupedMessages, index])

	// The files a response changed, under its last row once it has finished.
	const running = turnState?.phase === "streaming" || !!modifiedMessages.at(-1)?.partial
	const settledKey = running ? undefined : `${modifiedMessages.length}:${modifiedMessages.at(-1)?.ts}`
	const turnFiles = useTurnFiles(currentTaskItem?.id, settledKey)
	const firstTs = (row: ClineMessage | ClineMessage[] | undefined) => (Array.isArray(row) ? row[0]?.ts : row?.ts)
	const ended = turnFiles && responseEndedBy(turnFiles, firstTs(messageOrGroup) ?? 0, firstTs(groupedMessages[index + 1]))
	const editedFiles = !!currentTaskItem && !!ended?.turn.files.length && !(ended.last && running) && (
		<div className="pr-4 pl-3">
			<EditedFilesStrip taskId={currentTaskItem.id} turn={ended.turn} />
		</div>
	)

	// Get reasoning content and response status for api_req_started messages
	const reasoningData = useMemo(() => {
		if (!Array.isArray(messageOrGroup) && messageOrGroup.say === "api_req_started") {
			// Use the same message source-of-truth that `groupedMessages` is derived from.
			return findReasoningForApiReq(messageOrGroup.ts, modifiedMessages)
		}
		return { reasoning: undefined, responseStarted: false }
	}, [messageOrGroup, modifiedMessages])

	// Tool group (low-stakes tools grouped together)
	// Determine if this is the last tool group to show active items
	const isLastToolGroup = useMemo(() => {
		if (!isToolGroup(messageOrGroup)) {
			return false
		}
		// Find the last tool group in groupedMessages
		for (let i = groupedMessages.length - 1; i >= 0; i--) {
			if (isToolGroup(groupedMessages[i])) {
				return i === index
			}
		}
		return false
	}, [messageOrGroup, groupedMessages, index])

	// The row keeps one shape whether or not the strip shows, so it never remounts when it appears.
	if (isToolGroup(messageOrGroup)) {
		return (
			<>
				<ToolGroupRenderer allMessages={modifiedMessages} isLastGroup={isLastToolGroup} messages={messageOrGroup} />
				{editedFiles}
			</>
		)
	}

	// Browser session group
	if (Array.isArray(messageOrGroup)) {
		return (
			<>
				<BrowserSessionRow
					expandedRows={expandedRows}
					isLast={isLastMessage}
					key={messageOrGroup[0]?.ts}
					lastModifiedMessage={modifiedMessages.at(-1)}
					messages={messageOrGroup}
					onHeightChange={onHeightChange}
					onSetQuote={onSetQuote}
					onToggleExpand={onToggleExpand}
				/>
				{editedFiles}
			</>
		)
	}

	// Regular message
	return (
		<div
			className={cn({
				"pb-2.5": isLastMessage && !footerActive,
				"animate-row-in": isAnimatedRow(messageOrGroup) && isNewRow?.(messageOrGroup.ts),
			})}
			data-message-ts={messageOrGroup.ts}>
			<ChatRow
				inputValue={inputValue}
				isExpanded={expandedRows[messageOrGroup.ts] || false}
				isLast={isLastMessage}
				key={messageOrGroup.ts}
				lastModifiedMessage={modifiedMessages.at(-1)}
				message={messageOrGroup}
				mode={mode}
				onCancelCommand={() => messageHandlers.executeButtonAction({ type: "cancel" })}
				onHeightChange={onHeightChange}
				onLastRowContentChange={onLastRowContentChange}
				onSetQuote={onSetQuote}
				onToggleExpand={onToggleExpand}
				pickOption={messageHandlers.handlePickOption}
				reasoningContent={reasoningData.reasoning}
				responseStarted={reasoningData.responseStarted}
				retryFailedRequest={messageHandlers.retryFailedRequest}
				sendMessageFromChatRow={messageHandlers.handleSendMessage}
			/>
			{editedFiles}
		</div>
	)
}

/**
 * Factory function to create the itemContent callback for Virtuoso
 * This allows us to encapsulate the rendering logic while maintaining performance
 */
export const createMessageRenderer = (
	groupedMessages: (ClineMessage | ClineMessage[])[],
	modifiedMessages: ClineMessage[],
	expandedRows: Record<number, boolean>,
	onToggleExpand: (ts: number, options?: { preserveAutoScroll?: boolean }) => void,
	onHeightChange: (isTaller: boolean) => void,
	onLastRowContentChange: () => void,
	onSetQuote: (quote: string) => void,
	inputValue: string,
	messageHandlers: MessageHandlers,
	footerActive: boolean,
	isNewRow?: (ts: number) => boolean,
) => {
	return (index: number, messageOrGroup: ClineMessage | ClineMessage[]) => (
		<MessageRenderer
			expandedRows={expandedRows}
			footerActive={footerActive}
			groupedMessages={groupedMessages}
			index={index}
			inputValue={inputValue}
			isNewRow={isNewRow}
			messageHandlers={messageHandlers}
			messageOrGroup={messageOrGroup}
			modifiedMessages={modifiedMessages}
			onHeightChange={onHeightChange}
			onLastRowContentChange={onLastRowContentChange}
			onSetQuote={onSetQuote}
			onToggleExpand={onToggleExpand}
		/>
	)
}
