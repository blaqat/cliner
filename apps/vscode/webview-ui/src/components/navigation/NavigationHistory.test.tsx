import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { BACK_LABEL_MAX_WIDTH, BackButton } from "./BackButton"
import { NavigationHistoryProvider, useNavigationHistory } from "./NavigationHistoryContext"
import { locationKey, type NavLocation } from "./navHistory"

const openTask = vi.hoisted(() => vi.fn(() => Promise.resolve()))
vi.mock("@/components/inbox/sessionActions", () => ({ openTask }))
const clearTask = vi.hoisted(() => vi.fn(() => Promise.resolve({})))
vi.mock("@/services/grpc-client", () => ({ TaskServiceClient: { clearTask } }))

const actions = {
	navigateToSettings: vi.fn(),
	navigateToHistory: vi.fn(),
	navigateToAccount: vi.fn(),
	navigateToWorktrees: vi.fn(),
	navigateToMarketplace: vi.fn(),
	navigateToTaskGroup: vi.fn(),
	navigateToChat: vi.fn(),
	navigateToWalkthrough: vi.fn(),
	setShowMcp: vi.fn(),
}
const baseState = () => ({
	...actions,
	showSettings: false,
	settingsNavigationRequest: undefined,
	showHistory: false,
	showMarketplace: false,
	showMcp: false,
	showAccount: false,
	showWorktrees: false,
	showWalkthrough: false,
	walkthroughAuthoredId: undefined as string | undefined,
	taskGroupView: null as { id: string; page: "home" | "notebook" } | null,
	currentTaskItem: undefined as { id: string } | undefined,
	taskHistory: [
		{ id: "a", ts: 1, task: "Thread A", taskGroupId: "t" },
		{ id: "b", ts: 2, task: "Thread B" },
	],
	taskGroups: [{ id: "t", title: "Task T", tags: [], createdAt: 0, updatedAt: 0, noteCount: 0 }],
})
let state = baseState()
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))

const chat = { closeThread: vi.fn(), openSearch: vi.fn(), closeSearch: vi.fn() }
let nextStack: NavLocation[] = []
let swapped: NavLocation[] = []

const Probe = ({ crumbIds }: { crumbIds: string[] }) => {
	const nav = useNavigationHistory()
	return (
		<div>
			<span data-testid="entries">{nav?.entries.map(locationKey).join(" > ")}</span>
			<button onClick={() => nav?.registerChat(chat)} type="button">
				register
			</button>
			<button onClick={() => nav?.reportSearch(true, "export")} type="button">
				open-search
			</button>
			<button
				onClick={() => {
					swapped = nav?.swapStack?.(nextStack) ?? []
				}}
				type="button">
				swap
			</button>
			<BackButton crumbIds={crumbIds} />
		</div>
	)
}

function setup() {
	state = baseState()
	const view = render(
		<NavigationHistoryProvider>
			<Probe crumbIds={[]} />
		</NavigationHistoryProvider>,
	)
	fireEvent.click(screen.getByText("register"))
	const go = (patch: Partial<ReturnType<typeof baseState>>, crumbIds: string[] = []) => {
		state = { ...state, ...patch }
		act(() =>
			view.rerender(
				<NavigationHistoryProvider>
					<Probe crumbIds={crumbIds} />
				</NavigationHistoryProvider>,
			),
		)
	}
	return { go }
}

const entries = () => screen.getByTestId("entries").textContent

describe("navigation history", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		for (const fn of [...Object.values(actions), ...Object.values(chat), openTask, clearTask]) fn.mockClear()
	})

	it("records where you go and has no Back on the first page", () => {
		const { go } = setup()
		expect(screen.queryByTestId("crumb-back")).toBeNull()
		go({ taskGroupView: { id: "t", page: "home" } })
		go({ taskGroupView: null, currentTaskItem: { id: "a" } })
		expect(entries()).toBe("home > task:t:home > thread:a")
	})

	it("names Settings by its page", () => {
		const { go } = setup()
		go({ showSettings: true } as never)
		expect(entries()).toBe("home > settings:models")
	})

	it("reads a deep link as the page it opens", () => {
		const { go } = setup()
		go({ showSettings: true, settingsNavigationRequest: { target: "worktrees", requestId: 1 } } as never)
		expect(entries()).toBe("home > settings:tools")
	})

	it("switching Settings pages adds no Back to Settings; Done and Back leave for where you were", () => {
		const { go } = setup()
		go({ showSettings: true, settingsNavigationRequest: { target: "models", requestId: 1 } } as never)
		expect(screen.getByTestId("crumb-back")).toHaveAttribute("title", expect.stringContaining("Back to Home"))
		go({ settingsNavigationRequest: { target: "agent", requestId: 2 } } as never)
		expect(entries()).toBe("home > settings:agent")
		expect(screen.getByTestId("crumb-back")).toHaveAttribute("title", expect.stringContaining("Back to Home"))
		expect(screen.queryByTestId("crumb-back-label")).toBeNull()

		go({ showSettings: false, currentTaskItem: { id: "a" }, settingsNavigationRequest: undefined } as never)
		go({ showSettings: true, settingsNavigationRequest: { target: "models", requestId: 3 } } as never)
		go({ settingsNavigationRequest: { target: "agent", requestId: 4 } } as never)
		expect(entries()).toBe("home > settings:agent > thread:a > settings:agent")
		expect(screen.getByTestId("crumb-back-label")).toHaveTextContent("Thread A")
		fireEvent.click(screen.getByTestId("crumb-back"))
		expect(openTask).not.toHaveBeenCalled()
		expect(entries()).toBe("home > settings:agent > thread:a")
	})

	it("a retried failed thread has no Back to the thread Retry replaced", () => {
		const { go } = setup()
		const original = state.taskHistory
		const failed = { id: "failed", ts: 3, task: "Hello" }
		go({ currentTaskItem: { id: "failed" }, taskHistory: [...original, failed] })
		expect(entries()).toBe("home > thread:failed")
		// Retry starts a new session straight from the failed one, which then has no record to open.
		go({ currentTaskItem: { id: "b" }, taskHistory: original })
		expect(entries()).toBe("home > thread:b")
		expect(screen.queryByTestId("crumb-back-label")).toBeNull()
		fireEvent.click(screen.getByTestId("crumb-back"))
		expect(openTask).not.toHaveBeenCalled()
		expect(entries()).toBe("home")
	})

	it("Back to an entry reached by an old target opens the page it became", () => {
		const { go } = setup()
		go({ showSettings: true, settingsNavigationRequest: { target: "terminal", requestId: 1 } } as never)
		go({ showSettings: false, currentTaskItem: { id: "a" }, settingsNavigationRequest: undefined } as never)
		expect(entries()).toBe("home > settings:tools > thread:a")

		fireEvent.click(screen.getByTestId("crumb-back"))
		expect(actions.navigateToSettings).toHaveBeenCalledWith("tools")
		expect(entries()).toBe("home > settings:tools")
	})

	it("Back restores the previous place and ignores screens on the way", () => {
		const { go } = setup()
		go({ currentTaskItem: { id: "a" } })
		go({ showSettings: true })
		go({ showSettings: false })
		// Done returns to A: A → settings → A collapses
		expect(entries()).toBe("home > thread:a")
		go({ currentTaskItem: { id: "b" } })
		expect(entries()).toBe("home > thread:a > thread:b")

		fireEvent.click(screen.getByTestId("crumb-back"))
		expect(actions.navigateToChat).toHaveBeenCalled()
		expect(openTask).toHaveBeenCalledWith("a")
		expect(entries()).toBe("home > thread:a")
		// home flashes before the thread arrives; it isn't a visit
		go({ currentTaskItem: undefined })
		go({ currentTaskItem: { id: "a" } })
		expect(entries()).toBe("home > thread:a")
	})

	it("going Home clears the Back stack: nothing reappears via Back", () => {
		const { go } = setup()
		go({ currentTaskItem: { id: "a" } })
		go({ showSettings: true })
		expect(entries()).toBe("home > thread:a > settings:models")
		expect(screen.getByTestId("crumb-back")).toBeInTheDocument()

		// Settings' close (or a Home crumb) lands on Home with no thread open.
		go({ showSettings: false, currentTaskItem: undefined })
		expect(entries()).toBe("home")
		expect(screen.queryByTestId("crumb-back")).toBeNull()
		expect(actions.navigateToSettings).not.toHaveBeenCalled()
	})

	it("a pane focus swaps in its Back history, shows its place and hands back the one it replaced", () => {
		const { go } = setup()
		go({ currentTaskItem: { id: "a" } })
		nextStack = [{ kind: "home" }, { kind: "thread", id: "b" }]
		fireEvent.click(screen.getByText("swap"))
		expect(swapped.map(locationKey)).toEqual(["home", "thread:a"])
		expect(entries()).toBe("home > thread:b")
		expect(openTask).toHaveBeenCalledWith("b")
		// Screens on the way aren't visits; the thread arriving is where the pane is.
		go({ currentTaskItem: undefined })
		go({ currentTaskItem: { id: "b" } })
		expect(entries()).toBe("home > thread:b")
	})

	it("focusing a pane on a task page lets go of the last pane's thread on the host, without closing its chat or going Home", () => {
		const { go } = setup()
		go({ currentTaskItem: { id: "a" } })
		nextStack = [{ kind: "task", id: "t", page: "home" }]
		fireEvent.click(screen.getByText("swap"))
		expect(actions.navigateToTaskGroup).toHaveBeenCalledWith("t", "home")
		expect(clearTask).toHaveBeenCalledTimes(1)
		// Closing the chat would go Home (clearing the task page) and drop the outgoing pane's quotes and tags.
		expect(chat.closeThread).not.toHaveBeenCalled()
		expect(actions.navigateToChat).not.toHaveBeenCalled()
		go({ currentTaskItem: undefined, taskGroupView: { id: "t", page: "home" } })
		expect(entries()).toBe("task:t:home")
	})

	it("a pane focus asks the host for its thread even when the view seems to show it already (an earlier switch can't land after it)", () => {
		const { go } = setup()
		// A on screen; a switch to B is on its way, but the view still shows A.
		go({ currentTaskItem: { id: "a" } })
		nextStack = [{ kind: "thread", id: "b" }]
		fireEvent.click(screen.getByText("swap"))
		// Straight back to A before B arrives: A is asked for again, superseding B on the host.
		nextStack = [{ kind: "thread", id: "a" }]
		fireEvent.click(screen.getByText("swap"))
		expect(openTask.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["b", "a"])
	})

	it("a pane focus on Home lets go of the host's thread even before the view shows it", () => {
		const { go } = setup()
		go({ currentTaskItem: undefined })
		nextStack = [{ kind: "home" }]
		fireEvent.click(screen.getByText("swap"))
		expect(clearTask).toHaveBeenCalledTimes(1)
		expect(chat.closeThread).not.toHaveBeenCalled()
	})

	it("Home from a task page and a thread both reset", () => {
		const { go } = setup()
		go({ taskGroupView: { id: "t", page: "home" } })
		go({ taskGroupView: null, currentTaskItem: { id: "a" } })
		go({ currentTaskItem: undefined })
		expect(entries()).toBe("home")
		expect(screen.queryByTestId("crumb-back")).toBeNull()
		// New visits build a fresh stack from Home.
		go({ taskGroupView: { id: "t", page: "home" } })
		expect(entries()).toBe("home > task:t:home")
	})

	it("returns to search with its last query", () => {
		const { go } = setup()
		fireEvent.click(screen.getByText("open-search"))
		go({ currentTaskItem: { id: "a" } })
		expect(entries()).toBe("home > search > thread:a")
		fireEvent.click(screen.getByTestId("crumb-back"))
		expect(chat.closeThread).toHaveBeenCalled()
		expect(chat.openSearch).toHaveBeenCalledWith("export")
	})

	it("names Back only when the target is neither Home nor a breadcrumb", () => {
		const { go } = setup()
		go({ taskGroupView: { id: "t", page: "home" } }, ["home", "task:t"])
		// Back is Home
		expect(screen.getByTestId("crumb-back")).toBeInTheDocument()
		expect(screen.queryByTestId("crumb-back-label")).toBeNull()

		go({ taskGroupView: null, currentTaskItem: { id: "a" } }, ["home", "task:t", "a"])
		// came from a task page that is in the thread's crumbs: arrow only
		expect(entries()).toBe("home > task:t:home > thread:a")
		expect(screen.queryByTestId("crumb-back-label")).toBeNull()
		expect(screen.queryByTestId("crumb-back-bar")).toBeNull()

		go({ currentTaskItem: { id: "b" } }, ["home", "b"])
		// came from thread A, which isn't in B's crumbs
		expect(screen.getByTestId("crumb-back-label")).toHaveTextContent("Thread A")
		expect(screen.getByTestId("crumb-back-bar")).toBeInTheDocument()
		// A long name ellipsizes early (about 14 characters) instead of taking half the header; the tooltip has it all.
		const label = screen.getByTestId("crumb-back-label")
		expect(label).toHaveClass("truncate")
		expect(label.style.maxWidth).toBe(BACK_LABEL_MAX_WIDTH)
		expect(BACK_LABEL_MAX_WIDTH).toBe("min(14ch, 110px)")
		expect(screen.getByTestId("crumb-back")).toHaveAttribute("title", expect.stringContaining("Back to Thread A"))
		expect(screen.getByTestId("crumb-back").className).not.toContain("max-w-[45%]")
	})

	it("Back between authored walkthroughs of one thread restores the authoredId", () => {
		const { go } = setup()
		go({ currentTaskItem: { id: "a" } })
		go({ showWalkthrough: true, walkthroughAuthoredId: "w1" })
		go({ walkthroughAuthoredId: "w2" })
		expect(entries()).toBe("home > thread:a > walkthrough:a:w1 > walkthrough:a:w2")

		fireEvent.click(screen.getByTestId("crumb-back"))
		expect(actions.navigateToWalkthrough).toHaveBeenCalledWith("w1")
		expect(entries()).toBe("home > thread:a > walkthrough:a:w1")

		// The restore lands; the thread's own diff walkthrough is a different place than an authored one.
		go({ walkthroughAuthoredId: "w1" })
		go({ walkthroughAuthoredId: undefined })
		expect(entries()).toBe("home > thread:a > walkthrough:a:w1 > walkthrough:a")
	})

	it("right-click lists history; picking an entry jumps there", () => {
		const { go } = setup()
		go({ currentTaskItem: { id: "a" } })
		go({ currentTaskItem: { id: "b" } })
		go({ currentTaskItem: undefined, showSettings: true })
		fireEvent.contextMenu(screen.getByTestId("crumb-back"))
		const items = screen.getAllByTestId("back-history-item").map((item) => item.textContent)
		expect(items).toEqual(["Thread B", "Thread ATask T", "Home"])
		fireEvent.click(screen.getAllByTestId("back-history-item")[1])
		expect(entries()).toBe("home > thread:a")
		expect(openTask).toHaveBeenCalledWith("a")
	})

	it("long-press opens the list without going back", () => {
		vi.useFakeTimers()
		try {
			const { go } = setup()
			go({ currentTaskItem: { id: "a" } })
			const back = screen.getByTestId("crumb-back")
			fireEvent.pointerDown(back, { button: 0 })
			act(() => vi.advanceTimersByTime(500))
			fireEvent.pointerUp(back)
			fireEvent.click(back)
			expect(screen.getByTestId("back-history-menu")).toBeInTheDocument()
			expect(entries()).toBe("home > thread:a")
		} finally {
			vi.useRealTimers()
		}
	})
})
