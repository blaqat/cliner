import type { ClineMessage } from "@shared/ExtensionMessage"
import type { TurnFiles } from "@shared/turn-files"
import type React from "react"
import { memo } from "react"
import BrowserSessionRow from "@/components/chat/BrowserSessionRow"
import ChatRow from "@/components/chat/ChatRow"
import { EditedFilesStrip } from "@/components/chat/editedFiles/EditedFilesStrip"
import { responseEndedBy } from "@/components/chat/editedFiles/turnFilesStore"
import { usePaneDebugRender } from "@/components/panes/paneDebug"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import { findReasoningForApiReq, isToolGroup } from "../../utils/messageUtils"
import { ToolGroupRenderer } from "./ToolGroupRenderer"

/**
 * What every row of a list shares, all stable for as long as the list is mounted: a row's own props
 * are its message and what's derived for it, so it renders again only when those change.
 */
export interface RowHandlers {
	onToggleExpand: (ts: number, options?: { preserveAutoScroll?: boolean }) => void
	onHeightChange: (isTaller: boolean) => void
	onLastRowContentChange: () => void
	onSetQuote: (quote: string) => void
	onCancelCommand: () => void
	pickOption?: (option: string, decisionId?: string) => Promise<void>
	retryFailedRequest: () => Promise<boolean>
	sendMessage: (text: string, images: string[], files: string[]) => void
	isNewRow?: (ts: number) => boolean
}

interface MessageRendererProps {
	messageOrGroup: ClineMessage | ClineMessage[]
	isLast: boolean
	/** Tool groups: whether this is the last one, and the messages its current activity comes from. */
	isLastToolGroup?: boolean
	allMessages?: ClineMessage[]
	/** Only for rows that read it (the last row, subagent and provisioning rows, browser sessions). */
	lastModifiedMessage?: ClineMessage
	/** Browser sessions: every row's expanded state. Other rows: their own. */
	expandedRows?: Record<number, boolean>
	isExpanded?: boolean
	reasoningContent?: string
	responseStarted?: boolean
	/** Only for rows that answer with options (a question, an Ask-mode reply). */
	inputValue?: string
	footerActive: boolean
	animate: boolean
	/** The response this row ends, when its files show under it. */
	editedTurn?: TurnFiles
	handlers: RowHandlers
}

// Conversation rows that fade/slide in when inserted. Reasoning/loader rows are left out so
// the "Thinking..." placeholder can hand off to the real row without a visible flash.
const ANIMATED_SAY_TYPES = new Set(["user_feedback", "text", "completion_result", "plan_completion_result", "error"])
const ANIMATED_ASK_TYPES = new Set(["plan_mode_respond", "followup", "completion_result"])

function isAnimatedRow(message: ClineMessage): boolean {
	return message.type === "say" ? ANIMATED_SAY_TYPES.has(message.say ?? "") : ANIMATED_ASK_TYPES.has(message.ask ?? "")
}

/** Rows that read the last message even when they aren't last. */
function readsLastModified(message: ClineMessage): boolean {
	return (
		message.ask === "use_subagents" ||
		message.say === "use_subagents" ||
		message.say === "subagent" ||
		message.say === "cloud_provisioning"
	)
}

function answersWithOptions(message: ClineMessage): boolean {
	return message.type === "ask" && (message.ask === "followup" || message.ask === "plan_mode_respond")
}

/**
 * Specialized component for rendering different message types
 * Handles browser sessions, regular messages, and checkpoint logic
 */
const MessageRenderer: React.FC<MessageRendererProps> = memo(
	({
		messageOrGroup,
		isLast,
		isLastToolGroup,
		allMessages,
		lastModifiedMessage,
		expandedRows,
		isExpanded,
		reasoningContent,
		responseStarted,
		inputValue,
		footerActive,
		animate,
		editedTurn,
		handlers,
	}) => {
		usePaneDebugRender("MessageRenderer")
		const { mode, currentTaskItem } = useExtensionState()

		// The files a response changed, under its last row once it has finished.
		const editedFiles = !!currentTaskItem && !!editedTurn && (
			<div className="pr-4 pl-3">
				<EditedFilesStrip taskId={currentTaskItem.id} turn={editedTurn} />
			</div>
		)

		// The row keeps one shape whether or not the strip shows, so it never remounts when it appears.
		if (isToolGroup(messageOrGroup)) {
			return (
				<>
					<ToolGroupRenderer
						allMessages={allMessages ?? []}
						isLastGroup={!!isLastToolGroup}
						messages={messageOrGroup}
					/>
					{editedFiles}
				</>
			)
		}

		// Browser session group
		if (Array.isArray(messageOrGroup)) {
			return (
				<>
					<BrowserSessionRow
						expandedRows={expandedRows ?? {}}
						isLast={isLast}
						key={messageOrGroup[0]?.ts}
						lastModifiedMessage={lastModifiedMessage}
						messages={messageOrGroup}
						onHeightChange={handlers.onHeightChange}
						onSetQuote={handlers.onSetQuote}
						onToggleExpand={handlers.onToggleExpand}
					/>
					{editedFiles}
				</>
			)
		}

		// Regular message
		return (
			<div
				className={cn({
					"pb-2.5": isLast && !footerActive,
					"animate-row-in": animate,
				})}
				data-message-ts={messageOrGroup.ts}>
				<ChatRow
					inputValue={inputValue}
					isExpanded={!!isExpanded}
					isLast={isLast}
					key={messageOrGroup.ts}
					lastModifiedMessage={lastModifiedMessage}
					message={messageOrGroup}
					mode={mode}
					onCancelCommand={handlers.onCancelCommand}
					onHeightChange={handlers.onHeightChange}
					onLastRowContentChange={handlers.onLastRowContentChange}
					onSetQuote={handlers.onSetQuote}
					onToggleExpand={handlers.onToggleExpand}
					pickOption={handlers.pickOption}
					reasoningContent={reasoningContent}
					responseStarted={responseStarted}
					retryFailedRequest={handlers.retryFailedRequest}
					sendMessageFromChatRow={handlers.sendMessage}
				/>
				{editedFiles}
			</div>
		)
	},
)

/**
 * Factory function to create the itemContent callback for Virtuoso. Each row gets only what's its own
 * (derived here), so a row renders again only when that changes.
 */
export const createMessageRenderer = (
	groupedMessages: (ClineMessage | ClineMessage[])[],
	modifiedMessages: ClineMessage[],
	expandedRows: Record<number, boolean>,
	handlers: RowHandlers,
	inputValue: string,
	footerActive: boolean,
	turns: { files: TurnFiles[] | undefined; running: boolean },
) => {
	const lastIndex = groupedMessages.length - 1
	let lastToolGroup = -1
	for (let i = groupedMessages.length - 1; i >= 0; i--) {
		if (isToolGroup(groupedMessages[i])) {
			lastToolGroup = i
			break
		}
	}
	const lastModifiedMessage = modifiedMessages.at(-1)
	const firstTs = (row: ClineMessage | ClineMessage[] | undefined) => (Array.isArray(row) ? row[0]?.ts : row?.ts)
	return (index: number, messageOrGroup: ClineMessage | ClineMessage[]) => {
		const isLast = index === lastIndex
		const ended =
			turns.files && responseEndedBy(turns.files, firstTs(messageOrGroup) ?? 0, firstTs(groupedMessages[index + 1]))
		const editedTurn = ended?.turn.files.length && !(ended.last && turns.running) ? ended.turn : undefined
		if (isToolGroup(messageOrGroup)) {
			return (
				<MessageRenderer
					allMessages={modifiedMessages}
					animate={false}
					editedTurn={editedTurn}
					footerActive={footerActive}
					handlers={handlers}
					isLast={isLast}
					isLastToolGroup={index === lastToolGroup}
					messageOrGroup={messageOrGroup}
				/>
			)
		}
		if (Array.isArray(messageOrGroup)) {
			return (
				<MessageRenderer
					animate={false}
					editedTurn={editedTurn}
					expandedRows={expandedRows}
					footerActive={footerActive}
					handlers={handlers}
					isLast={isLast}
					lastModifiedMessage={lastModifiedMessage}
					messageOrGroup={messageOrGroup}
				/>
			)
		}
		const reasoning =
			messageOrGroup.say === "api_req_started" ? findReasoningForApiReq(messageOrGroup.ts, modifiedMessages) : undefined
		return (
			<MessageRenderer
				animate={isAnimatedRow(messageOrGroup) && !!handlers.isNewRow?.(messageOrGroup.ts)}
				editedTurn={editedTurn}
				footerActive={footerActive}
				handlers={handlers}
				inputValue={answersWithOptions(messageOrGroup) ? inputValue : undefined}
				isExpanded={expandedRows[messageOrGroup.ts] || false}
				isLast={isLast}
				lastModifiedMessage={isLast || readsLastModified(messageOrGroup) ? lastModifiedMessage : undefined}
				messageOrGroup={messageOrGroup}
				reasoningContent={reasoning?.reasoning}
				responseStarted={reasoning?.responseStarted ?? false}
			/>
		)
	}
}
