import type { ClineMessage } from "@shared/ExtensionMessage"
import type { CSSProperties } from "react"

/**
 * A user bubble's colors: the badge blue for every prompt. (fork.84 to fork.86 colored Ask prompts
 * yellow; that was reverted. Messages still record `sentMode`, so the mode stays available.)
 */
export function userBubbleStyle(_sentMode: ClineMessage["sentMode"]): CSSProperties {
	return { backgroundColor: "var(--vscode-badge-background)" }
}
