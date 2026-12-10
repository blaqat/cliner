import type { ClineMessage } from "@shared/ExtensionMessage"
import type { Mode } from "@shared/storage/types"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import type React from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { APPROVE_OUTSIDE_EDITS_LABEL, approveOutsideEditsForSession } from "@/components/chat/OutsideEditsApproval"
import { useExtensionState } from "../../../../../context/ExtensionStateContext"
import { type ButtonActionType, getButtonConfigFromState, getTurnStateMessage } from "../../shared/buttonConfig"
import type { ButtonActionInvocation, ChatState, DraftSnapshot, MessageHandlers } from "../../types/chatTypes"

function createActionInvocation(action: ButtonActionType, getDraftSnapshot: () => DraftSnapshot): ButtonActionInvocation {
	switch (action) {
		case "approve":
		case "reject":
		case "proceed":
			return { type: action, draft: getDraftSnapshot() }
		default:
			return { type: action }
	}
}

interface ActionButtonsProps {
	task?: ClineMessage
	messages: ClineMessage[]
	chatState: ChatState
	messageHandlers: MessageHandlers
	mode: Mode
	/** No footer buttons (an automation thread never talks to a model, so Start New Task and the like don't apply). */
	hideButtons?: boolean
}

/**
 * Action buttons area including approve/reject buttons
 */
export const ActionButtons: React.FC<ActionButtonsProps> = ({
	task,
	messages,
	chatState,
	mode,
	messageHandlers,
	hideButtons,
}) => {
	const { getDraftSnapshot, setSendingDisabled } = chatState
	const { turnState, foregroundCommandRunning, oneViewEnabled, currentTaskItem } = useExtensionState()
	const [failedOutsideApproval, setFailedOutsideApproval] = useState<string>()

	// Tracks the ask the user last acted on. Clicking a footer button latches this so the
	// buttons disable immediately (and survive the trailing bookkeeping re-renders before the
	// backend advances the turn). It is a ref, not state, so it can be compared against the
	// current ask during render without scheduling an extra update.
	const processedAskRef = useRef<string | undefined>(undefined)
	// Forces a re-render when the latch flips; the counter value itself is unused.
	const [, bumpRender] = useState(0)

	// Memoize the last message to avoid unnecessary recalculation
	const lastMessage = useMemo(() => messages.at(-1), [messages])

	// Button configuration is driven by the authoritative backend TurnState when present (SDK
	// path); otherwise it falls back to the legacy tail-walking heuristic. This makes the footer
	// buttons immune to trailing bookkeeping messages and never disagree with the thinking
	// indicator (RC1).
	const buttonConfig = useMemo(() => {
		return getButtonConfigFromState(messages, turnState, mode, foregroundCommandRunning)
	}, [messages, turnState, mode, foregroundCommandRunning])

	// Identity of the ask that currently owns the footer buttons. The button config objects are
	// shared singletons (e.g. BUTTON_CONFIGS.tool_approve), so two consecutive identical asks
	// (approve → approve) return the same reference. The anchored turn timestamp (or the last
	// message) changes on every new ask, making it the reliable signal that a fresh decision is
	// due even when the config object is identical. Folding the config's button text in also
	// covers a same-anchor transition between different button sets.
	const askIdentity = `${turnState?.seq ?? ""}:${turnState?.anchorTs ?? lastMessage?.ts ?? ""}:${buttonConfig.primaryText ?? ""}:${buttonConfig.secondaryText ?? ""}`

	// The buttons are "processing" only while the user's click is being handled for the current
	// ask. Because the latch is keyed on the ask identity, a new ask (even one reusing the same
	// shared config object) is never seen as already-processed, so its buttons are interactive
	// again.
	const isProcessing = processedAskRef.current === askIdentity

	// Mirror the config's sending-disabled flag into chat state whenever the active button set
	// changes, or the turn moves on: a turn over before its streaming state rendered goes from
	// one shared config back to the same one, and still has to release the lock a send took.
	// biome-ignore lint/correctness/useExhaustiveDependencies: askIdentity is the trigger, not a value read.
	useEffect(() => {
		setSendingDisabled(buttonConfig.sendingDisabled)
	}, [buttonConfig, askIdentity, setSendingDisabled])

	const handleActionClick = useCallback(
		(run: () => Promise<boolean>) => {
			if (processedAskRef.current === askIdentity) {
				return
			}
			// Latch this ask as processed and force a render so the buttons disable immediately.
			processedAskRef.current = askIdentity
			bumpRender((n) => n + 1)

			const releaseLatch = () => {
				if (processedAskRef.current === askIdentity) {
					processedAskRef.current = undefined
					bumpRender((n) => n + 1)
				}
			}
			void run()
				.then((started) => {
					if (!started) {
						releaseLatch()
					}
				})
				.catch(releaseLatch)
		},
		[askIdentity],
	)

	if (!task) {
		return null
	}

	const { primaryText, secondaryText, primaryAction, secondaryAction, enableButtons } = buttonConfig
	// One view's list already has ✎ New: a lone "Start New Task" after a finished thread would repeat it.
	const onlyStartsNewTask = primaryAction === "new_task" && !secondaryText && primaryText === "Start New Task"
	const decision = turnState?.phase === "awaiting_approval" ? getTurnStateMessage(messages, turnState) : undefined
	const outsideDecisionId = decision?.canApproveOutsideEditsForSession ? decision.decisionId : undefined
	const taskId = currentTaskItem?.id
	const showOutsideApproval = !!(taskId && outsideDecisionId)
	const hasButtons =
		((primaryText || secondaryText) && !(oneViewEnabled && onlyStartsNewTask) && !hideButtons) || showOutsideApproval
	const isStreaming = task.partial === true
	const canInteract = enableButtons && !isProcessing && !messageHandlers.recoveryActionInFlight

	if (!hasButtons) {
		return null
	}

	const opacity = canInteract || isStreaming ? 1 : 0.5

	return (
		<div className="flex flex-wrap gap-y-1 px-3.5" style={{ opacity }}>
			{primaryText && primaryAction && (
				<VSCodeButton
					appearance="primary"
					className={secondaryText ? "flex-1 mr-[6px]" : "flex-2"}
					disabled={!canInteract}
					onClick={() =>
						handleActionClick(() =>
							messageHandlers.executeButtonAction(createActionInvocation(primaryAction, getDraftSnapshot)),
						)
					}>
					{primaryText}
				</VSCodeButton>
			)}
			{secondaryText && secondaryAction && (
				<VSCodeButton
					appearance="secondary"
					className={primaryText ? "flex-1" : "flex-2"}
					disabled={!canInteract}
					onClick={() =>
						handleActionClick(() =>
							messageHandlers.executeButtonAction(createActionInvocation(secondaryAction, getDraftSnapshot)),
						)
					}>
					{secondaryText}
				</VSCodeButton>
			)}
			{taskId && outsideDecisionId && (
				<button
					className="w-full cursor-pointer rounded-xs border-0 bg-button-secondary-background px-2 py-1 text-button-secondary-foreground hover:bg-button-secondary-background-hover disabled:cursor-default"
					disabled={!canInteract}
					onClick={() =>
						handleActionClick(async () => {
							setFailedOutsideApproval(undefined)
							try {
								await approveOutsideEditsForSession(taskId, outsideDecisionId)
								return true
							} catch {
								setFailedOutsideApproval(outsideDecisionId)
								return false
							}
						})
					}
					type="button">
					{APPROVE_OUTSIDE_EDITS_LABEL}
				</button>
			)}
			{outsideDecisionId && failedOutsideApproval === outsideDecisionId && (
				<span className="w-full text-[11px] text-error" role="alert">
					Couldn't approve for this session. Try again or approve once.
				</span>
			)}
		</div>
	)
}
