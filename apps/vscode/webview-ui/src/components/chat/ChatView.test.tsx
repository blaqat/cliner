import { readFile } from "node:fs/promises"
import path from "node:path"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { forwardRef, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ChatView from "./ChatView"

const mocks = vi.hoisted(() => ({
	state: {} as Record<string, unknown>,
	viewportRows: undefined as number | undefined,
	virtuosoProps: vi.fn(),
	rangeChanged: undefined as ((range: { startIndex: number; endIndex: number }) => void) | undefined,
}))

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
// The thread panel has its own tests; here it only passes the chat through.
vi.mock("@/components/threadPanel/ThreadPanelHost", () => ({
	ThreadPanelHost: ({ children }: { children: ReactNode }) => children,
	ThreadPanelFrame: ({ children }: { children: ReactNode }) => children,
	ThreadPanelToggle: () => null,
}))
vi.mock("@/context/PlatformContext", () => ({
	usePlatform: () => ({ showNavbar: false }),
	useShowNavbar: () => false,
}))
// Every RPC resolves empty; streaming subscriptions just hand back an unsubscribe.
vi.mock("@/services/grpc-client", async (importOriginal) => {
	const client = new Proxy(
		{},
		{ get: (_, method) => (String(method).startsWith("subscribe") ? () => () => {} : vi.fn(async () => ({}))) },
	)
	const actual = await importOriginal<Record<string, unknown>>()
	return Object.fromEntries(Object.keys(actual).map((name) => [name, client]))
})
// jsdom has no layout, so Virtuoso would render nothing: render every row.
vi.mock("react-virtuoso", () => ({
	Virtuoso: forwardRef(
		(
			{
				data,
				itemContent,
				rangeChanged,
				...props
			}: {
				data: unknown[]
				itemContent: (index: number, item: unknown) => ReactNode
				rangeChanged: typeof mocks.rangeChanged
			},
			_ref,
		) => {
			mocks.virtuosoProps(props)
			mocks.rangeChanged = rangeChanged
			return (
				<div data-testid="chat-list">
					{data.slice(mocks.viewportRows ? -mocks.viewportRows : 0).map((item, index, viewport) => {
						const rowIndex = index + data.length - viewport.length
						return (
							<div data-index={rowIndex} key={rowIndex}>
								{itemContent(rowIndex, item)}
							</div>
						)
					})}
				</div>
			)
		},
	),
}))
vi.mock("./chat-view", async (importOriginal) => ({
	...(await importOriginal<typeof import("./chat-view")>()),
	ActionButtons: () => null,
	InputSection: () => null,
	QueuedPrompts: () => null,
	ThreadStrip: () => null,
}))

const firstMessage = "Refactor the auth middleware so tokens refresh in the background"
const say = (ts: number, sayType: ClineMessage["say"], extra: Partial<ClineMessage> = {}): ClineMessage => ({
	ts,
	type: "say",
	say: sayType,
	...extra,
})
const messages: ClineMessage[] = [
	say(1, "task", { text: firstMessage, images: ["data:image/png;base64,a"], files: ["/repo/auth.ts"] }),
	say(2, "text", { text: "On it." }),
	say(3, "user_feedback", { text: "Also cover expiry" }),
	say(4, "text", { text: "Done." }),
]
const item = (extra: Partial<HistoryItem> = {}): HistoryItem => ({
	id: "t1",
	ts: 1,
	task: firstMessage,
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
	...extra,
})

// Renders, then lets the mount-time RPCs settle.
const renderChat = async () => {
	render(<ChatView hideAnnouncement={vi.fn()} isHidden={false} showAnnouncement={false} showHistoryView={vi.fn()} />)
	await act(async () => {})
}

// The bubble of each user message, in list order.
const userBubbles = () => within(screen.getByTestId("chat-list")).getAllByTitle("Edit and regenerate from here")

describe("ChatView first message", () => {
	beforeEach(() => {
		mocks.virtuosoProps.mockClear()
		vi.useFakeTimers()
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		mocks.state = {
			clineMessages: messages,
			currentTaskItem: item(),
			taskHistory: [item()],
			taskGroups: [],
			sessionStatuses: {},
			workspaceRoots: [],
			platform: "darwin",
			mode: "act",
			hooksEnabled: false,
			enableCheckpointsSetting: true,
			turnState: { phase: "completed", seq: 1 },
			apiConfiguration: {},
			navigateToSettings: vi.fn(),
		}
	})

	afterEach(() => {
		// ChatRow's react-use/useSize leaves a 35ms measurement timer after unmount.
		// Flush it while jsdom still exists, before restoring real timers.
		cleanup()
		act(() => {
			vi.runOnlyPendingTimers()
		})
		vi.useRealTimers()
	})

	const benchDir = process.env.CLINE_OPEN_BENCH_DIR
	it.skipIf(!benchDir)("measures state receipt through the first visible chat rows", async () => {
		vi.useRealTimers()
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
		mocks.viewportRows = 8
		try {
			for (const turns of [25, 125, 500]) {
				const json = await readFile(path.join(benchDir!, `${turns}.json`), "utf8")
				for (let attempt = 0; attempt < 6; attempt++) {
					const start = Number(process.hrtime.bigint()) / 1e6
					const state = JSON.parse(json)
					const received = Number(process.hrtime.bigint()) / 1e6
					mocks.state = { ...mocks.state, ...state }
					const view = render(
						<ChatView
							hideAnnouncement={vi.fn()}
							isHidden={false}
							showAnnouncement={false}
							showHistoryView={vi.fn()}
						/>,
					)
					expect(view.getByTestId("chat-list").children.length).toBeGreaterThan(0)
					const rendered = Number(process.hrtime.bigint()) / 1e6
					console.log(
						JSON.stringify({
							turns,
							attempt,
							parse: Number((received - start).toFixed(2)),
							firstRows: Number((rendered - received).toFixed(2)),
							total: Number((rendered - start).toFixed(2)),
						}),
					)
					await act(async () => {})
					view.unmount()
					act(() => vi.runOnlyPendingTimers())
				}
			}
		} finally {
			mocks.viewportRows = undefined
		}
	})

	it("paints a long transcript before mounting the minimap", () => {
		mocks.viewportRows = 8
		mocks.state = {
			...mocks.state,
			clineMessages: [
				...messages,
				...Array.from({ length: 1_000 }, (_, index) => say(index + 5, "text", { text: "An earlier reply." })),
			],
		}
		try {
			const view = render(
				<ChatView hideAnnouncement={vi.fn()} isHidden={false} showAnnouncement={false} showHistoryView={vi.fn()} />,
			)
			expect(view.getByTestId("chat-list").children).toHaveLength(8)
			expect(view.queryByTestId("chat-minimap")).toBeNull()
			act(() => vi.advanceTimersByTime(40))
			expect(view.getByTestId("chat-minimap")).toBeInTheDocument()
		} finally {
			mocks.viewportRows = undefined
		}
	})

	it.each([
		["without a title", undefined, firstMessage],
		["with a custom title", "Token refresh", "Token refresh"],
	])("renders the first message as the first user bubble %s", async (_, title, headerText) => {
		mocks.state = { ...mocks.state, currentTaskItem: item({ title }) }
		await renderChat()

		expect(screen.getByTestId("task-header-title-text")).toHaveTextContent(headerText)
		const bubbles = userBubbles()
		expect(bubbles.map((bubble) => bubble.textContent)).toEqual([
			expect.stringContaining(firstMessage),
			expect.stringContaining("Also cover expiry"),
		])
		// Same bubble as later messages, attachments included, and it's the list's first row.
		expect(within(bubbles[0]).getByAltText("Thumbnail image-1")).toBeInTheDocument()
		expect(within(bubbles[0]).getByText("auth.ts")).toBeInTheDocument()
		expect(bubbles[0].closest("[data-index]")).toHaveAttribute("data-index", "0")
		expect(bubbles[0].closest("[data-message-ts]")).toHaveAttribute("data-message-ts", "1")
	})

	it("counts the first message as the minimap's first user turn", async () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(private callback: ResizeObserverCallback) {}
				observe() {
					this.callback([{ contentRect: { width: 400 } } as ResizeObserverEntry], this as unknown as ResizeObserver)
				}
				unobserve() {}
				disconnect() {}
			},
		)
		await renderChat()

		// One strip per turn: the first message's, then the follow-up's.
		expect(within(screen.getByTestId("chat-minimap")).getAllByTestId("chat-minimap-strip")).toHaveLength(2)
		act(() => screen.getByTestId("chat-minimap-rail").focus())
		fireEvent.keyDown(screen.getByTestId("chat-minimap-rail"), { key: "Home" })
		expect(screen.getByTestId("chat-minimap-preview")).toHaveTextContent(firstMessage)
	})

	it("opens settled history at the tail and keeps the stream tail mounted when a turn starts", async () => {
		const props = { hideAnnouncement: vi.fn(), isHidden: false, showAnnouncement: false, showHistoryView: vi.fn() }
		const { rerender } = render(<ChatView {...props} />)
		await act(async () => {})
		expect(mocks.virtuosoProps).toHaveBeenLastCalledWith(
			expect.objectContaining({
				increaseViewportBy: { top: expect.any(Number), bottom: 0 },
				context: expect.objectContaining({ rowCount: 4 }),
			}),
		)
		expect(mocks.virtuosoProps.mock.lastCall?.[0]).not.toHaveProperty("initialTopMostItemIndex")
		act(() => mocks.rangeChanged?.({ startIndex: 0, endIndex: 3 }))

		mocks.state = {
			...mocks.state,
			turnState: { phase: "streaming", seq: 2 },
			clineMessages: [...messages, say(5, "text", { text: "Streaming reply", partial: true })],
		}
		// The chat is memoized and this test's state isn't a context: a new prop renders it with the new state.
		rerender(<ChatView {...props} hideAnnouncement={vi.fn()} />)
		expect(screen.getByText("Streaming reply")).toBeInTheDocument()
		expect(mocks.virtuosoProps).toHaveBeenLastCalledWith(
			expect.objectContaining({
				increaseViewportBy: { top: expect.any(Number), bottom: Number.MAX_SAFE_INTEGER },
			}),
		)
	})

	it("shows a subagent's prompt as its first bubble under the prompt header, without edit", async () => {
		mocks.state = {
			...mocks.state,
			currentTaskItem: item({ id: "t1__a", isSubagent: true, parentTaskId: "t1", task: firstMessage }),
			subagentView: { parentTaskId: "t1", agentId: "a", status: "done" },
		}
		await renderChat()

		expect(screen.getByTestId("subagent-thread-header")).toHaveTextContent(firstMessage)
		const list = screen.getByTestId("chat-list")
		expect(within(list).getByText(firstMessage).closest("[data-index]")).toHaveAttribute("data-index", "0")
		expect(within(list).queryByTitle("Edit and regenerate from here")).toBeNull()
	})
})
