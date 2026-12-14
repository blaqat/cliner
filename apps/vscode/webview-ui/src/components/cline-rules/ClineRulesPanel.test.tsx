import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setRulesPanelItem } from "@/components/topbar/topBarPanels"
import ClineRulesPanel from "./ClineRulesPanel"

const mocks = vi.hoisted(() => ({
	pickSkillset: vi.fn(),
}))

vi.mock("@/services/grpc-client", () => {
	const empty = () => Promise.resolve({})
	return {
		FileServiceClient: {
			refreshRules: empty,
			refreshHooks: () => Promise.resolve({ globalHooks: [], workspaceHooks: [] }),
			refreshSkills: () => Promise.resolve({ globalSkills: [], localSkills: [] }),
			openFile: empty,
		},
		SkillsetServiceClient: {
			listSkillsetLibrary: () => Promise.resolve({ json: JSON.stringify({ items: [], sets: [] }) }),
			pickSkillset: mocks.pickSkillset,
			exportSkillset: empty,
		},
	}
})
vi.mock("@/hooks/useRemoteConfigSettings", () => ({
	default: () => ({ settings: [], isLoading: false }),
}))
vi.mock("@/components/automations/AutomationsPanel", () => ({
	default: () => <div data-testid="automations-panel" />,
}))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		hooksEnabled: true,
		setGlobalClineRulesToggles: vi.fn(),
		setLocalClineRulesToggles: vi.fn(),
		setLocalCursorRulesToggles: vi.fn(),
		setLocalWindsurfRulesToggles: vi.fn(),
		setLocalAgentsRulesToggles: vi.fn(),
		setLocalWorkflowToggles: vi.fn(),
		setGlobalWorkflowToggles: vi.fn(),
		setGlobalSkillsToggles: vi.fn(),
		setLocalSkillsToggles: vi.fn(),
		setRemoteRulesToggles: vi.fn(),
	}),
}))

describe("Rules & workflows skillset action bar", () => {
	beforeEach(() => {
		mocks.pickSkillset.mockReset()
		mocks.pickSkillset.mockResolvedValue({ json: JSON.stringify({ fileName: "", cancelled: true }) })
	})
	afterEach(() => setRulesPanelItem(undefined))

	it("shows Import skillset and Export skillset once, at the bottom, on every tab", () => {
		render(<ClineRulesPanel />)
		for (const tab of ["Rules", "Hooks", "Skills", "Workflows", "Automations"]) {
			fireEvent.click(screen.getByRole("button", { name: tab }))
			const bars = screen.getAllByTestId("skillset-toolbar")
			expect(bars).toHaveLength(1)
			// Outside the scrolling list: the panel's last child.
			expect(screen.getByTestId("rules-panel").lastElementChild).toBe(bars[0])
			expect(within(bars[0]).getByRole("button", { name: "Import skillset" })).toBeTruthy()
			expect(within(bars[0]).getByRole("button", { name: "Export skillset" })).toBeTruthy()
		}
		expect(screen.queryByText(/Add skillset/)).toBeNull()
		expect(screen.queryByText(/Share/)).toBeNull()
	})

	it("Import skillset opens the picker; Export skillset opens the export page, which hides the bar", async () => {
		render(<ClineRulesPanel />)
		fireEvent.click(screen.getByRole("button", { name: "Hooks" }))
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Import skillset" }))
		})
		expect(mocks.pickSkillset).toHaveBeenCalledTimes(1)

		fireEvent.click(screen.getByRole("button", { name: "Export skillset" }))
		expect(await screen.findByText("Export skillset", { selector: "span" })).toBeTruthy()
		expect(screen.queryByTestId("skillset-toolbar")).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Back to Rules & workflows" }))
		expect(screen.getByTestId("skillset-toolbar")).toBeTruthy()
	})
})
