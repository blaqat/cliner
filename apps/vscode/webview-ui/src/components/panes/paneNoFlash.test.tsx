import type { ClineMessage, PaneThreadView } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { act, render } from "@testing-library/react"
import { type ReactNode, useEffect, useRef } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { type ChatListPosition, nextChatListPosition } from "@/components/chat/chat-view/utils/transcriptWindow"
import { type NavigationHistory, NavigationHistoryContext } from "@/components/navigation/NavigationHistoryContext"
import type { NavLocation } from "@/components/navigation/navHistory"
import { OneViewContext } from "@/components/oneView/OneViewContext"
import { ExtensionStateContext, type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { PaneArea } from "./PaneArea"
import { forgetLiveThreads, rememberLiveThread } from "./PaneScope"
import { focusPane, getPanesState, registerPaneNavigator, splitPaneAt, syncFocusedPane } from "./paneStore"
import { setUpPanes } from "./paneTestUtils"

vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: ({ children }: { children: ReactNode }) => children,
	TooltipTrigger: ({ children }: { children: ReactNode }) => children,
	TooltipContent: () => null,
}))

/**
 * Round 18: panes must never remount or re-place their chat list on a focus switch or on a state post
 * with the same content. The probe keys its list exactly as MessagesArea keys Virtuoso (thread + list
 * generation from {@link nextChatListPosition}); a new key remounts ChatList, which hides the list
 * while it places itself: the flash.
 */

const item = (id: string): HistoryItem => ({ id, task: id, ts: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 })
const task = (id: string): ClineMessage => ({ ts: 1, type: "say", say: "task", text: `task ${id}` })

/** A thread still waiting on its first reply: only its task row, nothing to line a new epoch up by. */
const waitingView = (id: string): PaneThreadView => ({
	id,
	key: `${id}:waiting`,
	clineMessages: [task(id)],
	transcriptWindow: { threadId: id, start: 1, total: 1, nextCount: 0 } as PaneThreadView["transcriptWindow"],
	turnState: { phase: "streaming", seq: 1 },
})

const mounts: Record<string, number> = {}

/** Mounts once per list instance, as ChatList does under Virtuoso's key. */
const ListInstance = ({ threadId }: { threadId: string }) => {
	const mountedFor = useRef(threadId)
	useEffect(() => {
		mounts[mountedFor.current] = (mounts[mountedFor.current] ?? 0) + 1
	}, [])
	return null
}

/** Stands in for MessagesArea: the same list position and key from the same state. */
const ListProbe = () => {
	const { clineMessages, transcriptWindow, epoch } = useExtensionState()
	const position = useRef<ChatListPosition>()
	const head = clineMessages[0]
	if (!head) return null
	const next = nextChatListPosition(position.current, {
		taskTs: head.ts,
		epoch,
		start: transcriptWindow?.start ?? 1,
		rows: clineMessages,
	})
	position.current = next
	return (
		<span data-probe-thread={transcriptWindow?.threadId}>
			<ListInstance key={`${head.ts}:${next.generation}`} threadId={transcriptWindow?.threadId ?? "?"} />
		</span>
	)
}

let real: ExtensionStateContextType
let navStack: NavLocation[]

/** The real state with thread `id` focused at `epoch`; the other threads come from the host's views. */
function focused(id: string, epoch: number, threads: string[]): ExtensionStateContextType {
	const live = waitingView(id)
	return {
		didHydrateState: true,
		mode: "act",
		pendingSubagentDecisions: [],
		taskHistory: threads.map(item),
		taskGroups: [],
		sessionStatuses: {},
		currentTaskItem: item(id),
		// A new array each post, with the same content.
		clineMessages: live.clineMessages.map((message) => ({ ...message })),
		transcriptWindow: live.transcriptWindow,
		turnState: live.turnState,
		epoch,
		taskGroupView: null,
		paneThreadViews: threads.filter((thread) => thread !== id).map(waitingView),
		navigateToTaskGroup: vi.fn(),
		navigateToChat: vi.fn(),
		navigateHome: vi.fn(),
		hideTaskGroupView: vi.fn(),
		navigateToWalkthrough: vi.fn(),
		hideWalkthrough: vi.fn(),
		clearOpenMessageTarget: vi.fn(),
	} as unknown as ExtensionStateContextType
}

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

const Harness = () => {
	rememberLiveThread(real)
	return (
		<ExtensionStateContext.Provider value={real}>
			<NavigationHistoryContext.Provider value={navigation()}>
				<OneViewContext.Provider value={{ enabled: true, listToggle: null }}>
					<PaneArea renderPane={() => <ListProbe />} />
				</OneViewContext.Provider>
			</NavigationHistoryContext.Provider>
		</ExtensionStateContext.Provider>
	)
}

const THREADS = ["a", "b", "c"]
let epoch = 10

/** The host shows `id` (each focus bumps the thread's epoch, as showTaskWithId does). */
function hostShows(id: string, rerender: (ui: ReactNode) => void) {
	real = focused(id, ++epoch, THREADS)
	navStack = [{ kind: "thread", id }]
	act(() => {
		rerender(<Harness />)
		syncFocusedPane(navStack, navStack[0])
	})
}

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
	for (const key of Object.keys(mounts)) delete mounts[key]
	navStack = [{ kind: "thread", id: "a" }]
	registerPaneNavigator({
		swapStack: (stack) => {
			const previous = navStack
			navStack = stack
			return previous
		},
	})
	real = focused("a", epoch, THREADS)
	syncFocusedPane(navStack, navStack[0])
})

/** Three panes on threads a, b and c (a focused), each list mounted once. */
function threePanes() {
	const view = render(<Harness />)
	act(() => {
		splitPaneAt("right")
		splitPaneAt("right")
	})
	const ids = Object.keys(getPanesState().panes)
	// The two new panes show b and c (each focus switch lands on its thread).
	for (const [index, paneId] of ids.slice(1).entries()) {
		act(() => focusPane(paneId))
		navStack = [{ kind: "thread", id: THREADS[index + 1] }]
		hostShows(THREADS[index + 1], view.rerender)
	}
	act(() => focusPane(ids[0]))
	hostShows("a", view.rerender)
	for (const key of Object.keys(mounts)) delete mounts[key]
	return { ...view, ids }
}

describe("panes don't flash (round 18)", () => {
	it("switching focus among three panes never remounts any pane's list", () => {
		const { ids, rerender } = threePanes()
		expect(document.querySelectorAll("[data-probe-thread]")).toHaveLength(3)
		for (let i = 0; i < 20; i++) {
			const paneId = ids[(i + 1) % ids.length]
			act(() => focusPane(paneId))
			const thread = getPanesState().panes[paneId].stack.at(-1)
			hostShows(thread?.kind === "thread" ? thread.id : "a", rerender)
		}
		expect(mounts).toEqual({})
	})

	it("a new state post with the same content (new arrays, a new epoch) doesn't remount or re-place a pane's list", () => {
		const { rerender } = threePanes()
		for (let i = 0; i < 5; i++) {
			real = focused("a", ++epoch, THREADS)
			act(() => rerender(<Harness />))
		}
		expect(mounts).toEqual({})
	})
})
