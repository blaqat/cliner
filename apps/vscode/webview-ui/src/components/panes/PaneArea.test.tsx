import type { ClineMessage, PaneThreadView } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { type ReactNode, useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
	type NavigationHistory,
	NavigationHistoryContext,
	useNavigationHistory,
} from "@/components/navigation/NavigationHistoryContext"
import type { NavLocation } from "@/components/navigation/navHistory"
import { OneViewContext, useOneView } from "@/components/oneView/OneViewContext"
import { ExtensionStateContext, type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { HELD_FAILED, HELD_SUPERSEDED, PaneArea } from "./PaneArea"
import { forgetLiveThreads, paneState, rememberLiveThread, threadSnapshot } from "./PaneScope"
import { useIsActivePane, usePaneScope } from "./paneScopeContext"
import {
	dropPane,
	expirePendingFocus,
	FOCUS_PENDING_MS,
	focusPane,
	getPanesState,
	openInNewPane,
	registerPaneNavigator,
	resetPanesState,
	setPaneRoom,
	setPaneStack,
	splitPaneAt,
	syncFocusedPane,
} from "./paneStore"
import { focusedPaneLocation, setUpPanes } from "./paneTestUtils"

vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: ({ children }: { children: ReactNode }) => children,
	TooltipTrigger: ({ children }: { children: ReactNode }) => children,
	TooltipContent: () => null,
}))

const item = (id: string, title = id): HistoryItem => ({ id, task: title, ts: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 })
const row = (ts: number, text: string): ClineMessage => ({ ts, type: "say", say: "text", text })
const view = (id: string, text: string, phase?: "awaiting_approval"): PaneThreadView => ({
	id,
	key: `${id}:${text}`,
	clineMessages: [row(1, text)],
	turnState: phase ? { phase, seq: 1 } : undefined,
})

/** What the probe saw when its Act button ran. */
let acted: string[] = []
let sent: string[] = []

/** Stands in for ChatView: it shows the state it's given, keeps a draft, and acts. */
const Probe = () => {
	const state = useExtensionState()
	const navigation = useNavigationHistory()
	const active = useIsActivePane()
	const blocked = usePaneScope()?.blocked
	const [draft, setDraft] = useState("")
	const threadId = state.currentTaskItem?.id ?? "none"
	const { listToggle } = useOneView()
	return (
		<div>
			{listToggle}
			<span data-testid="probe-thread">{threadId}</span>
			<span data-testid="probe-rows">{state.clineMessages.map((message) => message.text).join("|")}</span>
			<span data-testid="probe-back">{navigation?.backTarget?.kind ?? ""}</span>
			<span data-testid="probe-active">{String(active)}</span>
			<span data-testid="probe-blocked">{blocked ?? ""}</span>
			<span data-testid="probe-mode">{state.mode}</span>
			<span data-testid="probe-decisions">
				{(state.pendingSubagentDecisions ?? []).map((entry) => entry.taskId).join(",")}
			</span>
			<input
				data-testid="probe-draft"
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter") sent.push(`${threadId}:${draft}`)
				}}
				value={draft}
			/>
			<button data-testid="probe-act" onClick={() => acted.push(threadId)} type="button">
				Act
			</button>
		</div>
	)
}

let real: ExtensionStateContextType
let navStack: NavLocation[]

function makeState(overrides: Partial<ExtensionStateContextType> = {}): ExtensionStateContextType {
	return {
		didHydrateState: true,
		mode: "act",
		pendingSubagentDecisions: [],
		taskHistory: [item("a", "Thread A"), item("b", "Thread B"), item("c", "Thread C")],
		taskGroups: [],
		sessionStatuses: {},
		clineMessages: [row(1, "live a")],
		currentTaskItem: item("a", "Thread A"),
		taskGroupView: null,
		paneThreadViews: [],
		navigateToTaskGroup: vi.fn(),
		navigateToChat: vi.fn(),
		navigateHome: vi.fn(),
		hideTaskGroupView: vi.fn(),
		navigateToWalkthrough: vi.fn(),
		hideWalkthrough: vi.fn(),
		clearOpenMessageTarget: vi.fn(),
		...overrides,
	} as unknown as ExtensionStateContextType
}

const navigation = (): NavigationHistory => ({
	entries: navStack,
	current: navStack[navStack.length - 1],
	backTarget: navStack.length > 1 ? navStack[navStack.length - 2] : undefined,
	back: vi.fn(),
	jumpTo: vi.fn(),
	navigate: vi.fn(),
	describe: () => ({ label: "", icon: "home" }),
	registerChat: () => () => {},
	reportSearch: vi.fn(),
	reportSettingsSection: vi.fn(),
})

/** As OneViewPanes does: the live state is remembered for the pane that loses focus. */
const Harness = () => {
	rememberLiveThread(real)
	return <HarnessBody />
}

const LIST_TOGGLE = { enabled: true, listToggle: <button data-testid="list-toggle" type="button" /> }

const HarnessBody = () => (
	<ExtensionStateContext.Provider value={real}>
		<NavigationHistoryContext.Provider value={navigation()}>
			<OneViewContext.Provider value={LIST_TOGGLE}>
				<PaneArea renderPane={() => <Probe />} />
			</OneViewContext.Provider>
		</NavigationHistoryContext.Provider>
	</ExtensionStateContext.Provider>
)

function renderPanes() {
	return render(<Harness />)
}

/** The host switched to `threadId` and the view shows it. */
function hostShows(threadId: string, rerender: (ui: ReactNode) => void) {
	real = makeState({
		currentTaskItem: item(threadId),
		clineMessages: [row(1, `live ${threadId}`)],
		paneThreadViews: real.paneThreadViews,
	})
	navStack = [{ kind: "thread", id: threadId }]
	act(() => {
		rerender(<Harness />)
		syncFocusedPane(navStack, navStack[0])
	})
}

const paneEl = (id: string) => document.querySelector(`[data-pane-id="${id}"]`) as HTMLElement

beforeEach(() => {
	vi.useRealTimers()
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
	acted = []
	sent = []
	navStack = [{ kind: "thread", id: "a" }]
	registerPaneNavigator({
		swapStack: (stack) => {
			const previous = navStack
			navStack = stack
			return previous
		},
	})
	real = makeState()
	syncFocusedPane(navStack, navStack[0])
})

describe("panes: state per pane", () => {
	it("one pane: no header and no focus border, and it gets the real state", () => {
		renderPanes()
		expect(screen.queryByTestId("pane-header")).toBeNull()
		expect(screen.queryByTestId("pane-focus-border")).toBeNull()
		expect(screen.getByTestId("probe-thread")).toHaveTextContent("a")
	})

	it("an unfocused pane renders its own thread from the host's view; the focused one the real state, with the border", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		renderPanes()
		const focused = paneEl("p1")
		const other = paneEl("p2")
		expect(within(focused).getByTestId("probe-thread")).toHaveTextContent("a")
		expect(within(focused).getByTestId("probe-rows")).toHaveTextContent("live a")
		expect(within(other).getByTestId("probe-thread")).toHaveTextContent("b")
		expect(within(other).getByTestId("probe-rows")).toHaveTextContent("view b")
		expect(within(focused).getByTestId("pane-focus-border")).toBeInTheDocument()
		expect(within(other).queryByTestId("pane-focus-border")).toBeNull()
		expect(within(other).getByTestId("probe-active")).toHaveTextContent("false")
		expect(within(other).getByTestId("pane-title")).toHaveTextContent("Thread B")
	})

	it("an unfocused pane whose thread hasn't arrived yet says it's loading", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		renderPanes()
		expect(within(paneEl("p2")).getByTestId("pane-loading")).toHaveTextContent("Loading…")
	})

	it("a pane waiting on you says so in its header, even unfocused", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "approve?", "awaiting_approval")] })
		renderPanes()
		expect(within(paneEl("p2")).getByTestId("pane-needs-you")).toHaveTextContent("Needs you")
		expect(within(paneEl("p1")).queryByTestId("pane-needs-you")).toBeNull()
	})

	it("two panes on one thread both show it, the unfocused one from the live state", () => {
		openInNewPane({ kind: "thread", id: "a" }, { focus: false })
		renderPanes()
		expect(within(paneEl("p2")).getByTestId("probe-rows")).toHaveTextContent("live a")
	})

	it("each pane keeps its own Back history", () => {
		const id = openInNewPane({ kind: "thread", id: "b" }, { focus: false })!
		setPaneStack(id, [{ kind: "home" }, { kind: "task", id: "g1", page: "home" }, { kind: "thread", id: "b" }])
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		renderPanes()
		expect(within(paneEl("p1")).getByTestId("probe-back")).toHaveTextContent("")
		expect(within(paneEl(id)).getByTestId("probe-back")).toHaveTextContent("task")
	})
})

describe("panes: focus", () => {
	it("an action in an unfocused pane focuses it first, then runs once the host shows its thread", async () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		const { rerender } = renderPanes()
		fireEvent.pointerDown(within(paneEl("p2")).getByTestId("probe-act"))
		fireEvent.click(within(paneEl("p2")).getByTestId("probe-act"))
		expect(getPanesState().focusedId).toBe("p2")
		// Held: the host still has thread a.
		expect(acted).toEqual([])
		hostShows("b", rerender)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5))
		})
		expect(acted).toEqual(["b"])
		expect(within(paneEl("p2")).getByTestId("probe-rows")).toHaveTextContent("live b")
		// The pane that lost focus shows its thread's last live state.
		expect(within(paneEl("p1")).getByTestId("probe-rows")).toHaveTextContent("live a")
	})

	it("Enter in an unfocused pane's composer sends after the switch, with the pane's own draft", async () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		const { rerender } = renderPanes()
		fireEvent.change(within(paneEl("p1")).getByTestId("probe-draft"), { target: { value: "for a" } })
		const draftB = within(paneEl("p2")).getByTestId("probe-draft")
		fireEvent.change(draftB, { target: { value: "for b" } })
		fireEvent.keyDown(draftB, { key: "Enter" })
		expect(sent).toEqual([])
		expect(getPanesState().focusedId).toBe("p2")
		hostShows("b", rerender)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5))
		})
		expect(sent).toEqual(["b:for b"])
		// Each pane kept its own draft through the switch.
		expect(within(paneEl("p1")).getByTestId("probe-draft")).toHaveValue("for a")
	})

	it("actions in the focused, live pane run at once", () => {
		renderPanes()
		fireEvent.click(screen.getByTestId("probe-act"))
		expect(acted).toEqual(["a"])
	})
})

describe("panes: header and narrow views", () => {
	it("at 4 panes the split buttons say why they can't split, and do nothing", () => {
		splitPaneAt("right")
		splitPaneAt("right")
		splitPaneAt("right")
		renderPanes()
		const split = within(paneEl("p1")).getByTestId("pane-split-right")
		expect(split).toHaveAttribute("aria-disabled", "true")
		fireEvent.click(split)
		expect(Object.keys(getPanesState().panes)).toHaveLength(4)
	})

	it("Close in the header closes that pane", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		renderPanes()
		fireEvent.click(within(paneEl("p2")).getByTestId("pane-close"))
		expect(document.querySelectorAll("[data-pane-id]")).toHaveLength(1)
	})

	it("the list's show/hide button is on the top-left pane only; narrow, on the one pane shown (round 17)", () => {
		const withToggle = () =>
			[...document.querySelectorAll("[data-pane-id]")]
				.filter((pane) => pane.querySelector('[data-testid="list-toggle"]'))
				.map((pane) => pane.getAttribute("data-pane-id"))
		const { rerender } = renderPanes()
		expect(withToggle()).toEqual(["p1"])
		act(() => {
			splitPaneAt("right")
			splitPaneAt("bottom")
		})
		rerender(<Harness />)
		expect(document.querySelectorAll("[data-pane-id]")).toHaveLength(3)
		expect(withToggle()).toEqual(["p1"])
		// Another pane moved to the top left takes it.
		act(() => dropPane("p3", "p1", "left"))
		rerender(<Harness />)
		expect(withToggle()).toEqual(["p3"])
		// Too narrow, only the focused pane shows: it has the button, so the list can always come back.
		act(() => {
			focusPane("p2")
			setPaneRoom(340, 900)
		})
		rerender(<Harness />)
		expect(withToggle()).toEqual(["p2"])
	})

	it("too narrow: only the focused pane shows, with a chip per pane to switch", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		setPaneRoom(340, 900)
		renderPanes()
		const chips = within(screen.getByTestId("pane-switcher")).getAllByTestId("pane-switcher-chip")
		expect(chips.map((chip) => chip.textContent)).toEqual(["Thread A", "Thread B"])
		expect(chips[0]).toHaveAttribute("aria-pressed", "true")
		expect(paneEl("p2")).toHaveClass("hidden")
		expect(paneEl("p1")).not.toHaveClass("hidden")
		// Nothing is stuck: the chip reaches the hidden pane.
		fireEvent.click(chips[1])
		expect(getPanesState().focusedId).toBe("p2")
		expect(focusedPaneLocation()).toEqual({ kind: "thread", id: "b" })
		// Room again: the layout is back.
		act(() => setPaneRoom(1400, 900))
		expect(screen.queryByTestId("pane-switcher")).toBeNull()
		expect(paneEl("p1")).not.toHaveClass("hidden")
	})
})

describe("pane-scoped state", () => {
	it("an unfocused pane's state is its place on top of the real state; navigation moves only the pane", () => {
		const navigate = vi.fn()
		const thread = paneState(
			makeState(),
			{ kind: "thread", id: "b" },
			threadSnapshot(makeState({ paneThreadViews: [view("b", "x")] }), "b"),
			item("b"),
			navigate,
			vi.fn(),
		)
		expect(thread.currentTaskItem?.id).toBe("b")
		expect(thread.clineMessages.map((message) => message.text)).toEqual(["x"])
		expect(thread.taskGroupView).toBeNull()
		expect(thread.showWalkthrough).toBe(false)
		thread.navigateToTaskGroup("g1", "notebook")
		expect(navigate).toHaveBeenCalledWith({ kind: "task", id: "g1", page: "notebook" })

		const task = paneState(makeState(), { kind: "task", id: "g1", page: "home" }, undefined, undefined, navigate, vi.fn())
		expect(task.currentTaskItem).toBeUndefined()
		expect(task.clineMessages).toEqual([])
		expect(task.taskGroupView).toEqual({ id: "g1", page: "home" })
		task.hideTaskGroupView()
		expect(navigate).toHaveBeenLastCalledWith({ kind: "home" })
	})

	it("a thread's snapshot: the live state when focused there, else the host's view, else its last live state", () => {
		const live = makeState()
		expect(threadSnapshot(live, "a")?.clineMessages[0].text).toBe("live a")
		rememberLiveThread(live)
		const elsewhere = makeState({ currentTaskItem: item("b") })
		expect(threadSnapshot(elsewhere, "a")?.clineMessages[0].text).toBe("live a")
		const withView = makeState({ currentTaskItem: item("b"), paneThreadViews: [view("a", "from host")] })
		expect(threadSnapshot(withView, "a")?.clineMessages[0].text).toBe("from host")
	})
})

describe("panes: held actions belong to one switch (finding 2)", () => {
	const settle = () =>
		act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5))
		})

	it("race: Send in B, then C takes focus before B opens: B's click is dropped (and said), and never replays later", async () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		openInNewPane({ kind: "thread", id: "c" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b"), view("c", "view c")] })
		const { rerender } = renderPanes()
		fireEvent.pointerDown(within(paneEl("p2")).getByTestId("probe-act"))
		fireEvent.click(within(paneEl("p2")).getByTestId("probe-act"))
		expect(getPanesState().focusedId).toBe("p2")
		// C takes focus before B's thread opens.
		act(() => focusPane("p3"))
		expect(within(paneEl("p2")).getByTestId("pane-notice")).toHaveTextContent(HELD_SUPERSEDED)
		hostShows("c", rerender)
		await settle()
		expect(acted).toEqual([])
		// Minutes later, back to B by its header: still nothing replays.
		act(() => focusPane("p2"))
		hostShows("b", rerender)
		await settle()
		expect(acted).toEqual([])
	})

	it("a held action whose switch fails is dropped, and the pane says so", async () => {
		resetPanesState({ clock: () => clockNow })
		setPaneRoom(1400, 900)
		registerPaneNavigator({
			swapStack: (stack) => {
				const previous = navStack
				navStack = stack
				return previous
			},
		})
		syncFocusedPane(navStack, navStack[0])
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		renderPanes()
		fireEvent.pointerDown(within(paneEl("p2")).getByTestId("probe-act"))
		fireEvent.click(within(paneEl("p2")).getByTestId("probe-act"))
		clockNow += FOCUS_PENDING_MS + 1
		act(() => expirePendingFocus())
		expect(within(paneEl("p2")).getByTestId("pane-notice")).toHaveTextContent(HELD_FAILED)
		await settle()
		expect(acted).toEqual([])
	})
})

let clockNow = 1000

describe("panes: a failed switch (finding 4)", () => {
	function failSwitchToB() {
		resetPanesState({ clock: () => clockNow })
		setPaneRoom(1400, 900)
		registerPaneNavigator({
			swapStack: (stack) => {
				const previous = navStack
				navStack = stack
				return previous
			},
		})
		syncFocusedPane(navStack, navStack[0])
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ paneThreadViews: [view("b", "view b")] })
		const rendered = renderPanes()
		act(() => focusPane("p2"))
		clockNow += FOCUS_PENDING_MS + 1
		act(() => expirePendingFocus())
		return rendered
	}

	it("leaves the pane on its own thread with its composer blocked, a reason and a Retry, never the host's thread", () => {
		failSwitchToB()
		const pane = paneEl("p2")
		// The host still shows A; the pane shows B's own snapshot and says it couldn't open.
		expect(within(pane).getByTestId("probe-thread")).toHaveTextContent("b")
		expect(within(pane).getByTestId("probe-rows")).toHaveTextContent("view b")
		expect(within(pane).getByTestId("pane-switch-failed")).toHaveTextContent("Couldn't open Thread B")
		expect(within(pane).getByTestId("probe-blocked")).not.toBeEmptyDOMElement()
		expect(within(pane).getByTestId("pane-title")).toHaveTextContent("Thread B")
	})

	it("race: Enter and clicks in the failed pane send nothing anywhere", async () => {
		failSwitchToB()
		const pane = paneEl("p2")
		const draft = within(pane).getByTestId("probe-draft")
		fireEvent.change(draft, { target: { value: "for b" } })
		fireEvent.keyDown(draft, { key: "Enter" })
		fireEvent.click(within(pane).getByTestId("probe-act"))
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5))
		})
		expect(sent).toEqual([])
		expect(acted).toEqual([])
		expect(within(pane).getByTestId("pane-notice")).toBeInTheDocument()
	})

	it("Retry asks for the thread again; once it opens the pane is live", async () => {
		const { rerender } = failSwitchToB()
		const swaps: NavLocation[][] = []
		registerPaneNavigator({
			swapStack: (stack) => {
				swaps.push(stack)
				const previous = navStack
				navStack = stack
				return previous
			},
		})
		fireEvent.click(within(paneEl("p2")).getByTestId("pane-switch-retry"))
		expect(swaps).toEqual([[{ kind: "thread", id: "b" }]])
		hostShows("b", rerender)
		expect(within(paneEl("p2")).queryByTestId("pane-switch-failed")).toBeNull()
		expect(within(paneEl("p2")).getByTestId("probe-blocked")).toBeEmptyDOMElement()
		expect(within(paneEl("p2")).getByTestId("probe-rows")).toHaveTextContent("live b")
	})
})

describe("panes: an unfocused thread's own composer and decisions (findings 7, 8)", () => {
	it("an unfocused pane shows its thread's mode and its subagents' pending decisions, not the focused thread's", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		const question = { ts: 9, type: "ask", ask: "followup", text: "Which?" } as ClineMessage
		real = makeState({
			mode: "act",
			paneThreadViews: [
				{
					...view("b", "view b"),
					composer: { mode: "plan" },
					pendingSubagentDecisions: [{ taskId: "child-b", name: "Look", kind: "question", message: question }],
				},
			],
		})
		renderPanes()
		expect(within(paneEl("p2")).getByTestId("probe-mode")).toHaveTextContent("plan")
		expect(within(paneEl("p2")).getByTestId("probe-decisions")).toHaveTextContent("child-b")
		expect(within(paneEl("p1")).getByTestId("probe-mode")).toHaveTextContent("act")
	})
})

describe("panes: a thread gone from history (finding 10)", () => {
	it("an unfocused pane whose thread is gone says so even when history is empty, instead of loading forever", () => {
		openInNewPane({ kind: "thread", id: "b" }, { focus: false })
		real = makeState({ taskHistory: [] })
		renderPanes()
		expect(within(paneEl("p2")).getByTestId("pane-loading")).toHaveTextContent("isn't in your history")
	})
})
