import { ClineMessage } from "@shared/ExtensionMessage"
import React, { memo, useCallback, useLayoutEffect, useRef, useState } from "react"
import { UserMarkdownLine } from "@/components/chat/UserMarkdown"
import { cn } from "@/lib/utils"

interface StickyUserMessageProps {
	readonly lastUserMessage: ClineMessage | null
	readonly onScrollToMessage?: () => void
	readonly isVisible: boolean
}

/**
 * The tallest the pinned prompt gets: three lines, and never more than 30% of the view. It's one
 * line by design, so this only catches content that escapes the line (a long automation step
 * prompt with an odd block in it), which is clipped with a fade.
 */
export const STICKY_PROMPT_MAX_HEIGHT = "min(4.5em, 30vh)"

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
		const clipRef = useRef<HTMLDivElement>(null)
		const [clipped, setClipped] = useState(false)
		// Fade the bottom edge only when something is actually cut off, so a normal line stays crisp.
		useLayoutEffect(() => {
			const box = clipRef.current
			if (!box) return
			const measure = () => setClipped(box.scrollHeight > box.clientHeight + 1)
			measure()
			if (typeof ResizeObserver === "undefined") return
			const observer = new ResizeObserver(measure)
			observer.observe(box)
			if (box.firstElementChild) observer.observe(box.firstElementChild)
			return () => observer.disconnect()
		}, [messageText, isVisible])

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
				data-testid="sticky-user-message"
				onClick={handleClick}
				onKeyDown={handleKeyDown}
				role="button"
				style={{ backgroundColor: "var(--vscode-badge-background)", borderRadius: "3px" }}
				tabIndex={0}
				title="Click to scroll to your message">
				{/* The prompt's rendered markdown on one line, cut off with an ellipsis like the bubble's text.
				    The box caps the height in case anything escapes the line. */}
				<div
					className={cn(
						"flex-1 min-w-0 overflow-hidden",
						clipped && "[mask-image:linear-gradient(to_bottom,black_calc(100%-1.25em),transparent)]",
					)}
					data-clipped={clipped || undefined}
					data-testid="sticky-user-message-clip"
					ref={clipRef}
					style={{ maxHeight: STICKY_PROMPT_MAX_HEIGHT }}>
					<UserMarkdownLine className="min-w-0 text-badge-foreground ph-no-capture" text={messageText} />
				</div>
			</div>
		)
	},
	(prevProps, nextProps) => {
		return (
			prevProps.lastUserMessage?.ts === nextProps.lastUserMessage?.ts &&
			prevProps.lastUserMessage?.text === nextProps.lastUserMessage?.text &&
			prevProps.isVisible === nextProps.isVisible &&
			prevProps.onScrollToMessage === nextProps.onScrollToMessage
		)
	},
)

StickyUserMessage.displayName = "StickyUserMessage"
