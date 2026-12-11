import type { ClineMessage, PaneThreadView } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { act, render } from "@testing-library/react"
import { memo, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RowStateScope } from "@/components/chat/chat-view/components/layout/RowStateScope"
import { type NavigationHistory, NavigationHistoryContext } from "@/components/navigation/NavigationHistoryContext"
import type { NavLocation } from "@/components/navigation/navHistory"
import { OneViewContext } from "@/components/oneView/OneViewContext"
import { ExtensionStateContext, type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { PaneArea } from "./PaneArea"
import { forgetLiveThreads, rememberLiveThread } from "./PaneScope"
import { usePaneDebugRender } from "./paneDebug"
import { focusPane, getPanesState, registerPaneNavigator, splitPaneAt, syncFocusedPane } from "./paneStore"
import { setUpPanes } from "./paneTestUtils"

vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: ({ children }: { children: ReactNode }) => children,
	TooltipTrigger: ({ children }: { children: ReactNode }) => children,
	TooltipContent: () => null,
}))

/**
 * A focus switch costs only the two panes in it, and no chat row anywhere renders again: rows render
 * only when their own message changes. Counted with the pane diagnostics (window.__paneDebug).
 */

const THREADS = ["a", "b", "c", "d"]
const item = (id: string): HistoryItem => ({ id, task: id, ts: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 })
const HISTORY = THREADS.map(item)

/** Each thread's rows: the same row objects wherever they show (the host sends known rows as references). */
const ROWS: Record<string, ClineMessage[]> = Object.fromEntries(
	THREADS.map((id) => [
		id,
		Array.from(
			{ length: 12 },
			(_, index): ClineMessage => ({
				ts: index + 1,
				type: "say",
				say: index === 0 ? "task" : "text",
				text: `${id} row ${index}`,
			}),
		),
	]),
)
/** Each opening of a saved thread ends it with a resume prompt with a new ts (no row shows it). */
let opened = 1_000
const resumeAsk = (): ClineMessage => ({ ts: ++opened, type: "ask", ask: "resume_completed_task", text: "" })
const windowOf = (id: string) => ({ threadId: id, start: 1, nextCount: 0 }) as PaneThreadView["transcriptWindow"]

/** The views the webview holds: a view that didn't change keeps its object (see mergePaneThreadViews). */
const views = new Map<string, PaneThreadView>()
function viewOf(id: string, fresh: boolean): PaneThreadView {
	const existing = views.get(id)
	if (existing && !fresh) return existing
	const resume = resumeAsk()
	const view: PaneThreadView = {
		id,
		key: `${id}:${Math.random()}`,
		clineMessages: [...ROWS[id], resume],
		transcriptWindow: windowOf(id),
		turnState: { phase: "completed", anchorTs: resume.ts, seq: 0 },
		queuedPrompts: [],
		subagentView: null,
		composer: { mode: "act" },
		pendingSubagentDecisions: [],
	}
	views.set(id, view)
	return view
}

const functions = {
	navigateToTaskGroup: vi.fn(),
	navigateToChat: vi.fn(),
	navigateHome: vi.fn(),
	hideTaskGroupView: vi.fn(),
	navigateToWalkthrough: vi.fn(),
	hideWalkthrough: vi.fn(),
	clearOpenMessageTarget: vi.fn(),
}
const STATUSES = {}
const GROUPS: never[] = []

let real: ExtensionStateContextType
let epoch = 10

/** The real state with thread `id` focused: a new post (new arrays and objects) with the same content. */
function focused(id: string, left?: string): ExtensionStateContextType {
	const resume = resumeAsk()
	return {
		didHydrateState: true,
		showWalkthrough: false,
		mode: "act",
		pendingSubagentDecisions: [],
		queuedPrompts: [],
		subagentView: null,
		taskHistory: HISTORY,
		taskGroups: GROUPS,
		sessionStatuses: STATUSES,
		currentTaskItem: { ...item(id) },
		clineMessages: [...ROWS[id], resume],
		transcriptWindow: windowOf(id),
		turnState: { phase: "completed", anchorTs: resume.ts, seq: ++epoch },
		epoch: ++epoch,
		stateVersion: epoch,
		taskGroupView: null,
		// The thread that just lost focus gets a new view; the others keep theirs.
		paneThreadViews: THREADS.filter((thread) => thread !== id).map((thread) => viewOf(thread, thread === left)),
		paneThreadIds: THREADS.filter((thread) => thread !== id),
		...functions,
	} as unknown as ExtensionStateContextType
}

let navStack: NavLocation[]
const navigation = (): NavigationHistory => ({
	entries: navStack,
	current: navStack[navStack.length - 1],
	backTarget: undefined,
	back: vi.fn(),
	jumpTo: vi.fn(),
	navigate: vi.fn(),
	describe: () => ({ label: "", icon: "home" }),
	registerChat: () => () => {},
	reportSearch: vi.fn(),
	reportSettingsSection: vi.fn(),
})

/** A chat row: renders again only when its message (or the state rows read) changes. */
const Row = memo(({ message }: { message: ClineMessage }) => {
	useExtensionState()
	usePaneDebugRender("ChatRowContent")
	return <div>{message.text}</div>
})

/** Stands in for ChatPane and MessagesArea: memoized, rows under the row state. */
const Chat = memo(() => {
	const state = useExtensionState()
	usePaneDebugRender("ChatPane")
	return (
		<RowStateScope state={state}>
			{state.clineMessages
				.filter((message) => message.type === "say")
				.map((message) => (
					<Row key={message.ts} message={message} />
				))}
		</RowStateScope>
	)
})

// The layout's value is memoized (it changes only when its list button does).
const ONE_VIEW = { enabled: true, listToggle: null }

const Harness = () => {
	rememberLiveThread(real)
	return (
		<ExtensionStateContext.Provider value={real}>
			<NavigationHistoryContext.Provider value={navigation()}>
				<OneViewContext.Provider value={ONE_VIEW}>
					<PaneArea renderPane={() => <Chat />} />
				</OneViewContext.Provider>
			</NavigationHistoryContext.Provider>
		</ExtensionStateContext.Provider>
	)
}

let counts: Record<string, number>
beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
	setUpPanes()
	forgetLiveThreads()
	views.clear()
	navStack = [{ kind: "thread", id: "a" }]
	registerPaneNavigator({
		swapStack: (stack) => {
			const previous = navStack
			navStack = stack
			return previous
		},
	})
	real = focused("a")
	syncFocusedPane(navStack, navStack[0])
	counts = {}
	;(window as unknown as { __paneDebug?: unknown }).__paneDebug = { counts }
})
afterEach(() => {
	delete (window as unknown as { __paneDebug?: unknown }).__paneDebug
})

/** The host shows `id` after the user focused its pane; then the pane's switch lands (as usePaneFocusSync does). */
function hostShows(id: string, left: string | undefined, rerender: (ui: ReactNode) => void) {
	real = focused(id, left)
	navStack = [{ kind: "thread", id }]
	act(() => rerender(<Harness />))
	act(() => syncFocusedPane(navStack, navStack[0]))
}

function fourPanes() {
	const view = render(<Harness />)
	act(() => {
		splitPaneAt("right")
		splitPaneAt("right")
		splitPaneAt("right")
	})
	const ids = Object.keys(getPanesState().panes)
	let current = "a"
	for (const [index, paneId] of ids.slice(1).entries()) {
		act(() => focusPane(paneId))
		hostShows(THREADS[index + 1], current, view.rerender)
		current = THREADS[index + 1]
	}
	act(() => focusPane(ids[0]))
	hostShows("a", current, view.rerender)
	for (const key of Object.keys(counts)) delete counts[key]
	return { ...view, ids }
}

const renders = (pane: string, part: string) => counts[`${pane}:${part}.render`] ?? 0

describe("pane renders on a focus switch", () => {
	it("only the two panes in a switch render again, and no chat row anywhere does", () => {
		const { ids, rerender } = fourPanes()
		expect(document.querySelectorAll("[data-pane-id]")).toHaveLength(4)
		let focusedPane = ids[0]
		const threadOf = (paneId: string) => {
			const location = getPanesState().panes[paneId].stack.at(-1)
			return location?.kind === "thread" ? location.id : "a"
		}
		for (let i = 0; i < 20; i++) {
			const to =
				ids[(i * 3 + 1) % ids.length] === focusedPane ? ids[(i * 3 + 2) % ids.length] : ids[(i * 3 + 1) % ids.length]
			const from = focusedPane
			for (const key of Object.keys(counts)) delete counts[key]
			act(() => focusPane(to))
			hostShows(threadOf(to), threadOf(from), rerender)
			for (const paneId of ids) {
				// No row renders again: every row shows the same message.
				expect(renders(paneId, "ChatRowContent"), `switch ${i} rows in ${paneId}`).toBe(0)
				if (paneId === to || paneId === from) continue
				// A pane not in the switch doesn't render: not its frame, its header or its chat.
				expect(renders(paneId, "PaneFrame"), `switch ${i} frame of ${paneId}`).toBe(0)
				expect(renders(paneId, "PaneHeader"), `switch ${i} header of ${paneId}`).toBe(0)
				expect(renders(paneId, "PaneTop"), `switch ${i} top of ${paneId}`).toBe(0)
				expect(renders(paneId, "PaneLoading"), `switch ${i} loading overlay of ${paneId}`).toBe(0)
				expect(renders(paneId, "ChatPane"), `switch ${i} chat in ${paneId}`).toBe(0)
			}
			// The two panes in it render their chat a few times (focus, then the host's state).
			expect(renders(to, "ChatPane") + renders(from, "ChatPane")).toBeLessThanOrEqual(6)
			focusedPane = to
		}
	})

	it("a state post with the same content renders no pane and no row", () => {
		const { ids, rerender } = fourPanes()
		for (let i = 0; i < 5; i++) {
			real = focused("a")
			act(() => rerender(<Harness />))
		}
		for (const paneId of ids) expect(renders(paneId, "ChatRowContent")).toBe(0)
		for (const paneId of ids.slice(1)) expect(renders(paneId, "ChatPane")).toBe(0)
	})

	it("a changed message renders its row, and nothing in the other panes", () => {
		const { ids, rerender } = fourPanes()
		const rows = [...ROWS.a]
		rows[5] = { ...rows[5], text: "a row 5, edited" }
		real = { ...focused("a"), clineMessages: rows }
		act(() => rerender(<Harness />))
		expect(renders(ids[0], "ChatRowContent")).toBeGreaterThanOrEqual(1)
		for (const paneId of ids.slice(1)) {
			expect(renders(paneId, "ChatRowContent")).toBe(0)
			expect(renders(paneId, "ChatPane")).toBe(0)
		}
	})
})
