import { useEffect, useRef, useSyncExternalStore } from "react"
import { usePaneScope } from "@/components/panes/paneScopeContext"

// The task group picked with the composer's task pill before the first message
// of a new thread. The send path reads it into NewTaskRequest.task_group_id and
// clears it once the thread starts. Existing threads don't use this: picking
// there files the thread right away (setThreadTaskGroup).
//
// Each composer has its own: with panes, every pane's composer is a separate draft, so a pick
// in one never files another pane's next thread. The scope is the pane's id ("" outside panes).

const pendingTaskGroupIds = new Map<string, string>()
const listeners = new Set<() => void>()

/** The scope of a composer's task pick: its pane, or "" outside panes. */
export function composerScope(paneId: string | undefined): string {
	return paneId ?? ""
}

/** This component's composer scope. */
export function useComposerScope(): string {
	return composerScope(usePaneScope()?.paneId)
}

function emit(): void {
	for (const listener of listeners) listener()
}

export function getComposerTaskGroup(scope = ""): string | undefined {
	return pendingTaskGroupIds.get(scope)
}

export function setComposerTaskGroup(id: string | undefined, scope = ""): void {
	if (pendingTaskGroupIds.get(scope) === id) return
	if (id === undefined) pendingTaskGroupIds.delete(scope)
	else pendingTaskGroupIds.set(scope, id)
	emit()
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

export function useComposerTaskGroup(): string | undefined {
	const scope = useComposerScope()
	return useSyncExternalStore(subscribe, () => getComposerTaskGroup(scope))
}

/**
 * Leaving a task (its page, or one of its threads) for home drops the composer's task pick, so
 * home starts without a task. `inTask` is the task on screen, if any.
 */
export function useClearComposerTaskOnLeavingTask(inTask: string | undefined, enabled = true): void {
	const scope = useComposerScope()
	const previous = useRef(inTask)
	useEffect(() => {
		if (enabled && previous.current && !inTask) setComposerTaskGroup(undefined, scope)
		previous.current = inTask
	}, [inTask, enabled, scope])
}

// The task page whose composer is showing. While set, every new thread from the
// composer (foreground or background) is filed into it and the pill is fixed to
// it. Unlike the pending pick it isn't cleared by sends, only when the page closes.
const pageTaskGroupIds = new Map<string, string>()

export function getComposerPageTaskGroup(scope = ""): string | undefined {
	return pageTaskGroupIds.get(scope)
}

export function setComposerPageTaskGroup(id: string | undefined, scope = ""): void {
	if (pageTaskGroupIds.get(scope) === id) return
	if (id === undefined) pageTaskGroupIds.delete(scope)
	else pageTaskGroupIds.set(scope, id)
	emit()
}

export function useComposerPageTaskGroup(): string | undefined {
	const scope = useComposerScope()
	return useSyncExternalStore(subscribe, () => getComposerPageTaskGroup(scope))
}

/** A closed pane's composer picks go with it. */
export function forgetComposerScope(scope: string): void {
	if (pendingTaskGroupIds.delete(scope) || pageTaskGroupIds.delete(scope)) emit()
}

/**
 * One precedence for "which task does this composer belong to": the task page,
 * then the pill's pending pick, then the open thread's own task (if any).
 */
export function resolveComposerTaskGroup(threadTaskGroupId?: string, scope = ""): string | undefined {
	return getComposerPageTaskGroup(scope) ?? getComposerTaskGroup(scope) ?? threadTaskGroupId
}

/** The task a new thread sent from the composer is filed into. */
export function getComposerSendTaskGroup(scope = ""): string | undefined {
	return resolveComposerTaskGroup(undefined, scope)
}

/** Reactive {@link resolveComposerTaskGroup}. */
export function useResolvedComposerTaskGroup(threadTaskGroupId?: string): string | undefined {
	const page = useComposerPageTaskGroup()
	const pending = useComposerTaskGroup()
	return page ?? pending ?? threadTaskGroupId
}

// The task pill's new-task sheet. Kept outside the pill so the sheet survives
// the pill unmounting (it moves into the composer's "…" menu when narrow).
let sheetOpen = false
const sheetListeners = new Set<() => void>()

export function setComposerTaskSheetOpen(open: boolean): void {
	if (sheetOpen === open) return
	sheetOpen = open
	for (const listener of sheetListeners) listener()
}

function subscribeSheet(listener: () => void): () => void {
	sheetListeners.add(listener)
	return () => sheetListeners.delete(listener)
}

export function useComposerTaskSheetOpen(): boolean {
	return useSyncExternalStore(subscribeSheet, () => sheetOpen)
}
