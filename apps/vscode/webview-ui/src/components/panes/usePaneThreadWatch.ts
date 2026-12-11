import { StringArrayRequest } from "@shared/proto/cline/common"
import { useEffect, useRef } from "react"
import { useSideThreadSlots } from "@/components/sideThreads/sideThreadStore"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { SideThreadServiceClient } from "@/services/grpc-client"
import { usePanesState, visiblePaneThreadIds } from "./paneStore"

export function PaneThreadWatch({ panesEnabled }: { panesEnabled: boolean }) {
	usePaneThreadWatch(panesEnabled)
	return null
}

/**
 * Watch visible pane threads and the focused chat's side question in one subscription.
 */
export function usePaneThreadWatch(panesEnabled: boolean): void {
	const panes = usePanesState()
	const { currentTaskItem } = useExtensionState()
	const { question } = useSideThreadSlots()
	const threadId = currentTaskItem?.id
	const ids = new Set(panesEnabled ? visiblePaneThreadIds(panes) : [])
	if (threadId) {
		if (panesEnabled) ids.add(threadId)
		const questionId = question[threadId]
		if (questionId) ids.add(questionId)
	}
	const key = [...ids].sort().join("\n")
	const watched = useRef<string>()
	useEffect(() => {
		if (watched.current === key) return
		// Nothing was ever watched: no need to tell the host.
		if (watched.current === undefined && !key) {
			watched.current = key
			return
		}
		watched.current = key
		SideThreadServiceClient.watchPaneThreads(StringArrayRequest.create({ value: key ? key.split("\n") : [] })).catch(
			(error) => console.error("Failed to watch pane threads:", error),
		)
	}, [key])
	useEffect(
		() => () => {
			if (!watched.current) return
			watched.current = undefined
			SideThreadServiceClient.watchPaneThreads(StringArrayRequest.create({ value: [] })).catch((error) =>
				console.error("Failed to stop watching pane threads:", error),
			)
		},
		[],
	)
}
