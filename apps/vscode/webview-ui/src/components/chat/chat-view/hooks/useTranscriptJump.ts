import type { ClineMessage } from "@shared/ExtensionMessage"
import { findOpenMessageIndex, type OpenMessageTarget } from "@shared/open-message-target"
import { LoadEarlierMessagesRequest } from "@shared/proto/cline/task"
import { useCallback, useEffect, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"
import type { ScrollBehavior } from "../types/chatTypes"

type Target = number | OpenMessageTarget

export function useTranscriptJump(messages: ClineMessage[], scroll: ScrollBehavior) {
	const { epoch, currentTaskItem, transcriptWindow } = useExtensionState()
	const threadId = currentTaskItem?.id
	const start = transcriptWindow?.start ?? 1
	const [pending, setPending] = useState<{ threadId?: string; epoch?: number; ts: number; flash: boolean; request: number }>()
	const generation = useRef(0)
	const focus = useRef({ threadId, epoch })
	focus.current = { threadId, epoch }
	const { scrollToMessage, scrollToIndex, scrollContainerRef, disableAutoScrollRef } = scroll

	/** False when the target isn't here yet and nothing was asked of the host; the caller can retry. */
	const jump = useCallback(
		(target: Target, flash = false): boolean => {
			const request = ++generation.current
			const isRowId = typeof target === "number"
			const index = isRowId ? messages.findIndex((row) => row.ts === target) : findOpenMessageIndex(messages, target)
			if (index >= 0 && (start === 1 || (isRowId && index > 0))) {
				setPending({ threadId, epoch, ts: messages[index].ts, flash, request })
				return true
			}
			if (isRowId && index === 0) {
				// The task row sits above the loaded window. Show the top of it rather than load everything.
				scrollToIndex(0)
				return true
			}
			if (!threadId || epoch === undefined || start === 1) return false
			disableAutoScrollRef.current = true
			void TaskServiceClient.loadEarlierMessages(
				LoadEarlierMessagesRequest.create({
					threadId,
					epoch,
					targetTs: isRowId ? target : undefined,
					link: isRowId ? undefined : { ...target, threadId },
					text: isRowId ? undefined : target.text,
				}),
			)
				.then(({ targetTs }) => {
					if (request !== generation.current || focus.current.threadId !== threadId || focus.current.epoch !== epoch)
						return
					if (targetTs !== undefined) setPending({ threadId, epoch, ts: targetTs, flash, request })
				})
				.catch((error) => console.error("Failed to load the linked message:", error))
			return true
		},
		[disableAutoScrollRef, epoch, messages, scrollToIndex, start, threadId],
	)

	useEffect(() => {
		if (!pending || pending.threadId !== threadId || pending.epoch !== epoch || pending.request !== generation.current) return
		const index = messages.findIndex((row) => row.ts === pending.ts)
		if (index < 0) return
		setPending(undefined)
		if (index === 0 && start > 1) {
			// A link to the task row while a window is loaded: the top of the window.
			scrollToIndex(0)
			return
		}
		scrollToMessage(index)
		if (!pending.flash) return
		// Virtuoso mounts the destination after the scroll.
		let tries = 0
		const timer = setInterval(() => {
			const container = focus.current.threadId === threadId && focus.current.epoch === epoch && scrollContainerRef.current
			const row = container && container.querySelector<HTMLElement>(`[data-message-ts="${pending.ts}"]`)
			if (row || ++tries > 20) {
				clearInterval(timer)
				if (row) {
					row.classList.add("message-link-flash")
					setTimeout(() => row.classList.remove("message-link-flash"), 1800)
				}
			}
		}, 100)
	}, [epoch, messages, pending, scrollContainerRef, scrollToIndex, scrollToMessage, start, threadId])

	return jump
}
