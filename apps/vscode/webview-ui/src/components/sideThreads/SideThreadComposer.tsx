import { type KeyboardEvent, useState } from "react"
import { sendToSideThread } from "@/components/chat/chat-view/utils/asideUtils"
import { cn } from "@/lib/utils"

const SEND_BUTTON_CLASS =
	"flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description hover:bg-toolbar-hover hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"

/**
 * The small composer of a side thread shown away from its own view (beside Main, or in the
 * split): sends to it without focusing it. A failed send offers Retry and the full view.
 */
export const SideThreadComposer = ({
	sideId,
	onOpenFull,
	openFullLabel = "Open full width",
}: {
	sideId: string
	onOpenFull: () => void
	openFullLabel?: string
}) => {
	const [draft, setDraft] = useState("")
	const [sending, setSending] = useState(false)
	const [error, setError] = useState<string>()
	const send = async () => {
		const text = draft.trim()
		if (!text || sending) return
		setSending(true)
		setError(undefined)
		try {
			await sendToSideThread(sideId, text)
			setDraft("")
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure))
		} finally {
			setSending(false)
		}
	}
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
			event.preventDefault()
			void send()
		}
	}
	return (
		<div className="shrink-0 px-2 pt-1 pb-2">
			{error && (
				<div className="flex items-center gap-1.5 px-1 pb-1 text-[11px] text-error" role="alert">
					<span className="min-w-0 flex-1">Couldn't send: {error}</span>
					<button
						className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"
						onClick={() => void send()}
						type="button">
						Retry
					</button>
					<button
						className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-link hover:underline"
						onClick={onOpenFull}
						type="button">
						{openFullLabel}
					</button>
				</div>
			)}
			<div
				className={cn(
					"flex items-end gap-1 rounded-xs border border-input-border bg-input-background px-1.5 py-1 focus-within:border-(--vscode-focusBorder)",
				)}>
				<textarea
					aria-label="Message the side thread"
					className="max-h-32 min-h-5 flex-1 resize-none border-0 bg-transparent p-0 font-[inherit] text-[12px] text-input-foreground outline-none placeholder:text-input-placeholder"
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={onKeyDown}
					placeholder="Ask the side thread…"
					rows={1}
					value={draft}
				/>
				<button
					aria-label="Send to the side thread"
					className={SEND_BUTTON_CLASS}
					disabled={!draft.trim() || sending}
					onClick={() => void send()}
					title="Send (Enter)"
					type="button">
					<span aria-hidden className="codicon codicon-send text-[13px]" />
				</button>
			</div>
		</div>
	)
}
