import type { HistoryItem } from "@shared/HistoryItem"
import type { TaskGroupSummary } from "@shared/task-groups"
import { threadTitle } from "@/components/chat/chat-view/utils/threadUtils"
import type { PaneLocation } from "./paneStore"

/** A pane's name in its header, the switcher and menus. */
export function describePaneTitle(
	location: PaneLocation,
	history: readonly HistoryItem[] | undefined,
	groups: readonly TaskGroupSummary[] | undefined,
): string {
	if (location.kind === "home") return "New thread"
	if (location.kind === "task") {
		const title = groups?.find((group) => group.id === location.id)?.title ?? "Task"
		return location.page === "notebook" ? `Notebook · ${title}` : title
	}
	const item = history?.find((entry) => entry.id === location.id)
	return (item && threadTitle(item).replace(/\s+/g, " ").trim()) || "Thread"
}

export function paneIcon(location: PaneLocation, item: HistoryItem | undefined): string {
	if (location.kind === "home") return "add"
	if (location.kind === "task") return location.page === "notebook" ? "notebook" : "tasklist"
	return item?.isSubagent ? "hubot" : item?.parentTaskId ? "split-horizontal" : "comment-discussion"
}
