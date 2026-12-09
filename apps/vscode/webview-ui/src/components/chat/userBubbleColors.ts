import type { ClineMessage } from "@shared/ExtensionMessage"
import type { CSSProperties } from "react"
import { PLAN_MODE_COLOR, PLAN_MODE_FOREGROUND } from "./composer/SendSplitButton"

/**
 * A user bubble's colors: Ask mode's yellow for a prompt sent in Ask, the badge blue otherwise
 * (Act, or an older message that never recorded its mode). The bubble and everything in it read
 * the badge variables, so Ask swaps those for the pair the Ask/Act switch already uses.
 */
export function userBubbleStyle(sentMode: ClineMessage["sentMode"]): CSSProperties {
	if (sentMode !== "plan") return { backgroundColor: "var(--vscode-badge-background)" }
	return {
		"--vscode-badge-background": PLAN_MODE_COLOR,
		"--vscode-badge-foreground": PLAN_MODE_FOREGROUND,
		// Tailwind's badge color resolves its variable at the root, so it's set here as well.
		"--color-badge-foreground": PLAN_MODE_FOREGROUND,
		backgroundColor: PLAN_MODE_COLOR,
		color: PLAN_MODE_FOREGROUND,
	} as CSSProperties
}
