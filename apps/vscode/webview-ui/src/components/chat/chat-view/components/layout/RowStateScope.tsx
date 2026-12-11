import type { ClineMessage } from "@shared/ExtensionMessage"
import deepEqual from "fast-deep-equal"
import type React from "react"
import { type ReactNode, useContext, useRef } from "react"
import { PaneIdContext, paneDebug, paneDebugOn } from "@/components/panes/paneDebug"
import { ExtensionStateContext, type ExtensionStateContextType } from "@/context/ExtensionStateContext"

/**
 * Keys the chat's rows never read: the focused transcript's numbering, the other panes' views and the
 * history's version. They change on focus switches and history posts without changing what a row shows.
 */
const NOT_FOR_ROWS = [
	"epoch",
	"stateVersion",
	"transcriptOrder",
	"paneThreadViews",
	"paneThreadIds",
	"taskHistoryVersion",
] as const

type Values = Record<string, unknown>

/**
 * The resume prompt the host adds at the end of a saved thread it opens. Each opening gives it a new
 * ts (the pane's view and the focused thread are two openings), and no row shows it.
 */
function isResumeAsk(row: unknown): row is ClineMessage {
	const message = row as ClineMessage | undefined
	return message?.type === "ask" && (message.ask === "resume_task" || message.ask === "resume_completed_task")
}

/** The same rows in the same order (a resume prompt at the end with a new ts is the same one). */
function sameRows(a: unknown[], b: unknown[]): boolean {
	if (a.length !== b.length) return false
	const last = a.length - 1
	return a.every(
		(row, index) =>
			row === b[index] ||
			(index === last && isResumeAsk(row) && isResumeAsk(b[index]) && row.ask === (b[index] as ClineMessage).ask),
	)
}

/** The same turn, as rows read it: its seq only orders posts, and an anchor on the resume prompt is that prompt. */
function sameTurn(a: Values, b: Values, before: Values, after: Values): boolean {
	const { seq: _seqA, anchorTs: anchorA, ...restA } = a
	const { seq: _seqB, anchorTs: anchorB, ...restB } = b
	if (!deepEqual(restA, restB)) return false
	if (anchorA === anchorB) return true
	const lastBefore = (before.clineMessages as unknown[] | undefined)?.at(-1)
	const lastAfter = (after.clineMessages as unknown[] | undefined)?.at(-1)
	return isResumeAsk(lastBefore) && isResumeAsk(lastAfter) && anchorA === lastBefore.ts && anchorB === lastAfter.ts
}

/** Whether a value shows the same thing to rows: the same object, the same rows, or (small values) the same content. */
function sameValue(key: string, before: Values, after: Values): boolean {
	const a = before[key]
	const b = after[key]
	if (a === b) return true
	if (typeof a === "function" || typeof b === "function") return false
	if (Array.isArray(a) && Array.isArray(b)) {
		// Rows and history: the same items in the same order (comparing each row's content would cost a pass
		// over the transcript on every render).
		if (key === "clineMessages") return sameRows(a, b)
		if (key === "taskHistory") return a.length === b.length && a.every((item, i) => item === b[i])
		return deepEqual(a, b)
	}
	if (key === "turnState" && a && b && typeof a === "object" && typeof b === "object") {
		return sameTurn(a as Values, b as Values, before, after)
	}
	return typeof a === "object" && typeof b === "object" && deepEqual(a, b)
}

/**
 * The state the chat's rows read: the pane's, kept as the same object while nothing a row shows
 * changes. A focus switch changes a pane's state (it moves between the focused view and its own
 * snapshot of the same thread) without changing what its rows show, so they don't render again.
 * Its functions call the pane's current ones.
 */
export const RowStateScope = ({ state, children }: { state: ExtensionStateContextType; children: ReactNode }) => {
	const paneId = useContext(PaneIdContext)
	const latest = useRef(state)
	latest.current = state
	const functions = useRef(new Map<string, (...args: unknown[]) => unknown>())
	const value = useRef<ExtensionStateContextType>()
	const next: Record<string, unknown> = { ...state }
	for (const key of NOT_FOR_ROWS) next[key] = undefined
	for (const [key, item] of Object.entries(next)) {
		if (typeof item !== "function") continue
		let wrapper = functions.current.get(key)
		if (!wrapper) {
			wrapper = (...args: unknown[]) =>
				(latest.current as unknown as Record<string, (...args: unknown[]) => unknown>)[key]?.(...args)
			functions.current.set(key, wrapper)
		}
		next[key] = wrapper
	}
	const previous = value.current as unknown as Values | undefined
	// A key that's missing reads as undefined, as one set to undefined does.
	const same =
		!!previous &&
		Object.keys(next).every((key) => sameValue(key, previous, next)) &&
		Object.keys(previous).every((key) => key in next || previous[key] === undefined)
	// Diagnostics (off unless enabled): which values made the rows render again.
	if (!same && previous && paneDebugOn()) {
		for (const key of Object.keys(next)) if (!sameValue(key, previous, next)) paneDebug(`RowState.${key}`, paneId ?? "-")
	}
	if (!same) value.current = next as unknown as ExtensionStateContextType
	return <StateProvider value={value.current}>{children}</StateProvider>
}

/** Component tests that stub `useExtensionState` alone have no context: rows read the stub. */
function stateProvider(): React.Provider<ExtensionStateContextType | undefined> | undefined {
	try {
		return ExtensionStateContext.Provider
	} catch {
		return undefined
	}
}
const PassThrough = ({ children }: { value: unknown; children: ReactNode }) => children
const StateProvider = (stateProvider() ?? PassThrough) as React.Provider<ExtensionStateContextType | undefined>
