import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NavigationHistoryProvider, useNavigationHistory } from "@/components/navigation/NavigationHistoryContext"
import { locationKey } from "@/components/navigation/navHistory"
import { TopBarPanelOverlay } from "./TopBarPanelOverlay"
import { TopBarPanelPage } from "./TopBarPanelPage"
import {
	getTopBarPage,
	openTopBarPanel,
	resetTopBarPanelsForTest,
	setRulesPanelItem,
	useRulesPanelItem,
	useTopBarPage,
} from "./topBarPanels"

vi.mock("@/components/inbox/sessionActions", () => ({ openTask: vi.fn(() => Promise.resolve()) }))
vi.mock("@/components/chat/composer/McpServersPanel", () => ({
	default: () => <div data-testid="mcp-servers-panel" />,
}))

// Stands in for the Rules panel: tabs and a draft in its own state (lost if it remounts), and an
// item editor opened through the shared store, as ClineRulesPanel does.
vi.mock("@/components/cline-rules/ClineRulesPanel", () => ({
	default: function RulesPanelStub({
		presentation,
		onOpenFullPage,
	}: {
		presentation: "overlay" | "page"
		onOpenFullPage?: () => void
	}) {
		const [tab, setTab] = useState("rules")
		const [draft, setDraft] = useState("")
		const item = useRulesPanelItem()
		return (
			<div data-presentation={presentation} data-testid="rules-panel">
				{!(presentation === "page" && item) && (
					<div>
						<button aria-pressed={tab === "rules"} onClick={() => setTab("rules")} type="button">
							Rules
						</button>
						<button aria-pressed={tab === "workflows"} onClick={() => setTab("workflows")} type="button">
							Workflows
						</button>
					</div>
				)}
				{item?.kind === "doc" ? (
					<div data-testid="doc-file-editor">
						<span>Editing {item.target.path}</span>
						<textarea aria-label="Body" onChange={(event) => setDraft(event.target.value)} value={draft} />
						{onOpenFullPage && (
							<button onClick={onOpenFullPage} type="button">
								Open item as a full page
							</button>
						)}
						<button onClick={() => setRulesPanelItem(undefined)} type="button">
							Item back
						</button>
					</div>
				) : (
					<div data-testid="rules-list">
						{tab} list
						<button
							onClick={() =>
								setRulesPanelItem({
									kind: "doc",
									target: { path: "/w/.clinerules/workflows/deploy.md", kind: "workflow", isGlobal: false },
								})
							}
							type="button">
							Open deploy
						</button>
					</div>
				)}
			</div>
		)
	},
}))

const baseState = () => ({
	navigateToSettings: vi.fn(),
	navigateToHistory: vi.fn(),
	navigateToAccount: vi.fn(),
	navigateToWorktrees: vi.fn(),
	navigateToMarketplace: vi.fn(),
	navigateToTaskGroup: vi.fn(),
	navigateToChat: vi.fn(),
	navigateToWalkthrough: vi.fn(),
	setShowMcp: vi.fn(),
	showSettings: false,
	settingsNavigationRequest: undefined,
	showHistory: false,
	showMarketplace: false,
	showMcp: false,
	showAccount: false,
	showWorktrees: false,
	showWalkthrough: false,
	walkthroughAuthoredId: undefined,
	taskGroupView: null,
	currentTaskItem: { id: "a" } as { id: string } | undefined,
	taskHistory: [{ id: "a", ts: 1, task: "Thread A" }],
	taskGroups: [],
})
let state = baseState()
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))

const Entries = () => {
	const nav = useNavigationHistory()
	return <span data-testid="entries">{nav?.entries.map(locationKey).join(" > ")}</span>
}

// What App renders: the overlay always, the page while one is open, the chat underneath.
const Harness = () => {
	const page = useTopBarPage()
	return (
		<NavigationHistoryProvider>
			<Entries />
			<TopBarPanelOverlay />
			{page && <TopBarPanelPage key={page} panel={page} />}
			<button type="button">composer</button>
		</NavigationHistoryProvider>
	)
}

const entries = () => screen.getByTestId("entries").textContent
const back = () => fireEvent.click(within(screen.getByTestId("top-bar-page")).getByTestId("crumb-back"))

describe("TopBarPanelPage", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		state = baseState()
		act(() => resetTopBarPanelsForTest())
	})
	afterEach(() => act(() => resetTopBarPanelsForTest()))

	it("overlay → full page → item → back → back, keeping the tab and returning to the thread", async () => {
		render(<Harness />)
		const composer = screen.getByRole("button", { name: "composer" })
		composer.focus()
		act(() => openTopBarPanel("rules"))
		fireEvent.click(screen.getByRole("button", { name: "Workflows" }))

		fireEvent.click(screen.getByTestId("top-bar-panel-full-page"))
		expect(screen.queryByRole("dialog")).toBeNull()
		const page = screen.getByTestId("top-bar-page")
		expect(page).toHaveAccessibleName("Rules & workflows")
		// Same panel, moved: still on Workflows.
		expect(within(page).getByTestId("rules-panel")).toHaveAttribute("data-presentation", "page")
		expect(within(page).getByTestId("rules-list")).toHaveTextContent("workflows list")
		expect(entries()).toBe("thread:a > panel:rules")
		// Back is where focus starts, and reachable from the keyboard.
		await waitFor(() => expect(within(page).getByTestId("crumb-back")).toHaveFocus())

		fireEvent.click(within(page).getByRole("button", { name: "Open deploy" }))
		expect(within(page).getByTestId("doc-file-editor")).toBeInTheDocument()
		// The item is the page: no tabs.
		expect(within(page).queryByRole("button", { name: "Workflows" })).toBeNull()
		expect(entries()).toBe("thread:a > panel:rules > panel:rules:doc:/w/.clinerules/workflows/deploy.md")

		back()
		expect(within(screen.getByTestId("top-bar-page")).getByTestId("rules-list")).toHaveTextContent("workflows list")
		expect(entries()).toBe("thread:a > panel:rules")

		back()
		expect(screen.queryByTestId("top-bar-page")).toBeNull()
		expect(getTopBarPage()).toBeNull()
		expect(entries()).toBe("thread:a")
		// Focus goes back to where it was before the overlay opened.
		await waitFor(() => expect(composer).toHaveFocus())
	})

	it("opens an item straight from the overlay as a full page, unsaved edits and all; Back reaches its panel", () => {
		render(<Harness />)
		act(() => openTopBarPanel("rules"))
		fireEvent.click(screen.getByRole("button", { name: "Workflows" }))
		fireEvent.click(screen.getByRole("button", { name: "Open deploy" }))
		fireEvent.change(screen.getByRole("textbox", { name: "Body" }), { target: { value: "unsaved words" } })

		fireEvent.click(screen.getByRole("button", { name: "Open item as a full page" }))
		const page = screen.getByTestId("top-bar-page")
		expect(within(page).getByRole("textbox", { name: "Body" })).toHaveValue("unsaved words")
		// On the page, the item has no full-page button of its own.
		expect(within(page).queryByRole("button", { name: "Open item as a full page" })).toBeNull()
		expect(entries()).toBe("thread:a > panel:rules > panel:rules:doc:/w/.clinerules/workflows/deploy.md")

		back()
		expect(within(screen.getByTestId("top-bar-page")).getByTestId("rules-list")).toHaveTextContent("workflows list")
		back()
		expect(screen.queryByTestId("top-bar-page")).toBeNull()
	})

	it("names the open item on the overlay's full-screen button", () => {
		render(<Harness />)
		act(() => openTopBarPanel("rules"))
		expect(screen.getByTestId("top-bar-panel-full-page")).toHaveAccessibleName("Open as a full page")
		fireEvent.click(screen.getByRole("button", { name: "Open deploy" }))
		expect(screen.getByTestId("top-bar-panel-full-page")).toHaveAccessibleName("Open /deploy as a full page")
	})

	it("closing the item from inside it on the page goes back to the panel, not forward", () => {
		render(<Harness />)
		act(() => openTopBarPanel("rules"))
		fireEvent.click(screen.getByTestId("top-bar-panel-full-page"))
		fireEvent.click(screen.getByRole("button", { name: "Open deploy" }))
		fireEvent.click(screen.getByRole("button", { name: "Item back" }))
		expect(entries()).toBe("thread:a > panel:rules")
	})

	it("Escape on the page does nothing; Escape in the overlay still closes it", () => {
		render(<Harness />)
		act(() => openTopBarPanel("rules"))
		fireEvent.click(screen.getByTestId("top-bar-panel-full-page"))
		fireEvent.keyDown(screen.getByTestId("top-bar-page"), { key: "Escape" })
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
		expect(screen.getByTestId("top-bar-page")).toBeInTheDocument()

		act(() => openTopBarPanel("mcp"))
		expect(screen.getByRole("dialog", { name: "MCP servers" })).toBeInTheDocument()
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(screen.getByTestId("top-bar-page")).toBeInTheDocument()
	})

	it("the title bar button for the panel on the page doesn't open it again over itself", () => {
		render(<Harness />)
		act(() => openTopBarPanel("rules"))
		fireEvent.click(screen.getByTestId("top-bar-panel-full-page"))
		act(() => openTopBarPanel("rules"))
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(screen.getAllByTestId("rules-panel")).toHaveLength(1)
	})

	it("going home or somewhere else leaves the page", () => {
		const view = render(<Harness />)
		act(() => openTopBarPanel("mcp"))
		fireEvent.click(screen.getByTestId("top-bar-panel-full-page"))
		expect(within(screen.getByTestId("top-bar-page")).getByTestId("mcp-servers-panel")).toBeInTheDocument()
		act(() => document.dispatchEvent(new Event("cline:home")))
		expect(screen.queryByTestId("top-bar-page")).toBeNull()

		act(() => openTopBarPanel("mcp"))
		fireEvent.click(screen.getByTestId("top-bar-panel-full-page"))
		state = { ...state, showSettings: true }
		view.rerender(<Harness />)
		expect(screen.queryByTestId("top-bar-page")).toBeNull()
	})
})
