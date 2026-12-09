import { ClineMessage } from "@shared/ExtensionMessage"
import React, { memo, useCallback } from "react"
import { UserMarkdownLine } from "@/components/chat/UserMarkdown"
import { userBubbleStyle } from "@/components/chat/userBubbleColors"
import { cn } from "@/lib/utils"

interface StickyUserMessageProps {
	readonly lastUserMessage: ClineMessage | null
	readonly onScrollToMessage?: () => void
	readonly isVisible: boolean
}

/** What the pinned prompt says: the message, or that it was only attachments. */
function promptText(message: ClineMessage | null): string {
	const text = message?.text?.trim()
	if (text) return text
	return message?.images?.length || message?.files?.length ? "(attachments)" : ""
}

/**
 * A sticky header component that displays the last user message
 * Shows when user scrolls down, allowing quick navigation back to their message
 */
export const StickyUserMessage: React.FC<StickyUserMessageProps> = memo(
	({ lastUserMessage, onScrollToMessage, isVisible }) => {
		const handleClick = useCallback(() => {
			if (onScrollToMessage) {
				onScrollToMessage()
			}
		}, [onScrollToMessage])

		const handleKeyDown = useCallback(
			(e: React.KeyboardEvent) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault()
					if (onScrollToMessage) {
						onScrollToMessage()
					}
				}
			},
			[onScrollToMessage],
		)

		const messageText = promptText(lastUserMessage)
		// Don't render if no user message or not visible
		if (!messageText || !isVisible) {
			return null
		}

		return (
			<div
				aria-label={`Scroll to your message: ${messageText}`}
				className={cn(
					"relative flex items-center px-2.5 pt-2 pb-2 cursor-pointer select-none",
					"backdrop-blur-sm",
					"hover:brightness-110",
				)}
				data-sent-mode={lastUserMessage?.sentMode === "plan" ? "plan" : undefined}
				data-testid="sticky-user-message"
				onClick={handleClick}
				onKeyDown={handleKeyDown}
				role="button"
				style={{ ...userBubbleStyle(lastUserMessage?.sentMode), borderRadius: "3px" }}
				tabIndex={0}
				title="Click to scroll to your message">
				{/* The prompt's rendered markdown on one line, cut off with an ellipsis like the bubble's text. */}
				<UserMarkdownLine className="flex-1 min-w-0 text-badge-foreground ph-no-capture" text={messageText} />
			</div>
		)
	},
	(prevProps, nextProps) => {
		return (
			prevProps.lastUserMessage?.ts === nextProps.lastUserMessage?.ts &&
			prevProps.lastUserMessage?.text === nextProps.lastUserMessage?.text &&
			prevProps.lastUserMessage?.sentMode === nextProps.lastUserMessage?.sentMode &&
			prevProps.isVisible === nextProps.isVisible &&
			prevProps.onScrollToMessage === nextProps.onScrollToMessage
		)
	},
)

StickyUserMessage.displayName = "StickyUserMessage"
