import { EmptyRequest } from "@shared/proto/cline/common"
import { GitCompareIcon } from "lucide-react"
import { MouseEvent, memo, RefObject, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { CheckpointsServiceClient } from "@/services/grpc-client"
import { replyCopyText } from "@/utils/copyText"
import { CopyButton } from "../common/CopyButton"
import SuccessButton from "../common/SuccessButton"
import AsideButton from "./AsideButton"
import { QuoteButtonState } from "./ChatRow"
import { MarkdownRow } from "./MarkdownRow"
import MessageLinkButton from "./MessageLinkButton"
import QuoteButton from "./QuoteButton"

interface CompletionOutputRowProps {
	text: string
	quoteButtonState: QuoteButtonState
	handleQuoteClick: () => void
	/** Selection handler + ref for the content area (the Quote button is scoped to it, not the header/actions). */
	onMouseUp?: (event: MouseEvent<HTMLDivElement>) => void
	contentRef?: RefObject<HTMLDivElement>
	/**
	 * Allows the "View Changes" action inside the card, which opens a
	 * multi-file diff of everything that changed between the latest checkpoint
	 * (taken when the user's last message started the run) and the current
	 * working tree. Only meaningful on the latest, finalized completion row.
	 * The button stays hidden until the host confirms there are changes to
	 * show — no changes (or no checkpoint at all, e.g. a non-git workspace)
	 * simply renders no button.
	 */
	showViewChanges?: boolean
	/** Shows the Aside action, branching the conversation at this message. */
	asideFromTs?: number
	/**
	 * Adds "Open walkthrough" beside View Changes: the thread's changes as a review page.
	 * Shares View Changes' gate, so it only shows when this turn changed files; the caller
	 * leaves it unset for subagent threads.
	 */
	onOpenWalkthrough?: () => void
}

/**
 * Quiet visual cue that the agent's turn ended on this response (act mode):
 * a green-tinted container with a small, muted "Completed" label and a copy
 * button. Deliberately less prominent than the legacy bold "Task Completed"
 * header, since the response might be a question or an interim summary
 * rather than a definitive task completion.
 */
export const CompletionOutputRow = memo(
	({
		text,
		quoteButtonState,
		handleQuoteClick,
		onMouseUp,
		contentRef,
		showViewChanges,
		asideFromTs,
		onOpenWalkthrough,
	}: CompletionOutputRowProps) => {
		const [viewChangesPending, setViewChangesPending] = useState(false)
		// undefined = still checking; the button stays hidden until the host
		// confirms the latest run actually changed files. A count of 0 also
		// covers "no checkpoint to compare against" (non-git workspace, no
		// commits yet, or a comparison failure) — in all of those cases there
		// is nothing to view, so no button is rendered.
		const [hasChanges, setHasChanges] = useState<boolean | undefined>(undefined)

		useEffect(() => {
			// Reset on every re-check so a stale positive answer from a previous
			// evaluation can't flash the button before the host confirms the new
			// comparison.
			setHasChanges(undefined)
			if (!showViewChanges) {
				return
			}
			let cancelled = false
			CheckpointsServiceClient.checkpointLatestChangesCount(EmptyRequest.create({}))
				.then((count) => {
					if (!cancelled) {
						setHasChanges((count.value ?? 0) > 0)
					}
				})
				.catch((err) => {
					console.error("Failed to check for latest changes:", err)
					if (!cancelled) {
						setHasChanges(false)
					}
				})
			return () => {
				cancelled = true
			}
		}, [showViewChanges])

		return (
			<div className="rounded-sm border border-success/20 overflow-visible bg-success/10">
				<div className="flex items-center justify-between gap-2 pl-2 pr-1 pt-1 -mb-1.5">
					<span className="text-xs font-medium uppercase tracking-wider text-success/70">Completed</span>
					<div className="flex items-center">
						{asideFromTs !== undefined && <AsideButton className="text-success/70" messageTs={asideFromTs} />}
						{asideFromTs !== undefined && <MessageLinkButton className="text-success/70" messageTs={asideFromTs} />}
						<CopyButton ariaLabel="Copy response" className="text-success/70" textToCopy={replyCopyText(text)} />
					</div>
				</div>
				<div
					className="completion-output-content relative p-2 w-full [&_hr]:opacity-20 [&_p:last-child]:mb-0 rounded-sm"
					onMouseUp={onMouseUp}
					ref={contentRef}>
					<MarkdownRow markdown={text} />
					{quoteButtonState.visible && (
						<QuoteButton left={quoteButtonState.left} onClick={handleQuoteClick} top={quoteButtonState.top} />
					)}
				</div>
				{showViewChanges && hasChanges === true && (
					<div className="flex gap-1.5 px-2 pb-2">
						<SuccessButton
							className="flex-1"
							disabled={viewChangesPending}
							onClick={() => {
								setViewChangesPending(true)
								CheckpointsServiceClient.checkpointViewLatestChanges(EmptyRequest.create({}))
									.catch((err) => console.error("Failed to view latest changes:", err))
									.finally(() => setViewChangesPending(false))
							}}
							style={{ cursor: viewChangesPending ? "wait" : "pointer" }}>
							<GitCompareIcon className="size-3 mr-1.5" />
							View Changes
						</SuccessButton>
						{onOpenWalkthrough && (
							<Button
								className="h-auto min-h-6.5 flex-1 gap-1.5 px-2 text-(length:--vscode-font-size)"
								data-testid="completion-open-walkthrough"
								// Not onClick={onOpenWalkthrough}: the click event would arrive as the authored id.
								onClick={() => onOpenWalkthrough()}
								size="xs"
								title="Review this thread's changes stop by stop"
								variant="secondary">
								<span aria-hidden className="codicon codicon-diff text-[14px]!" />
								Open walkthrough
							</Button>
						)}
					</div>
				)}
			</div>
		)
	},
)

CompletionOutputRow.displayName = "CompletionOutputRow"
