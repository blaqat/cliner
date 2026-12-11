import { act, render } from "@testing-library/react"
import { useState } from "react"
import { expect, it, vi } from "vitest"
import ClineRulesPanel from "./ClineRulesPanel"

const mocks = vi.hoisted(() => ({
	refreshRules: vi.fn(),
}))

vi.mock("@/services/grpc-client", () => {
	const empty = () => Promise.resolve({})
	return {
		FileServiceClient: {
			refreshRules: mocks.refreshRules,
			refreshHooks: () => Promise.resolve({ globalHooks: [], workspaceHooks: [] }),
			refreshSkills: () => Promise.resolve({ globalSkills: [], localSkills: [] }),
			openFile: empty,
		},
		SkillsetServiceClient: {
			listSkillsetLibrary: () => Promise.resolve({ json: JSON.stringify({ items: [], sets: [] }) }),
			pickSkillset: empty,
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
// Setters that are new functions on every render and re-render when called, as the provider's were.
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => {
		const [, rerender] = useState(0)
		const set = () => rerender((count) => count + 1)
		return {
			hooksEnabled: true,
			setGlobalClineRulesToggles: set,
			setLocalClineRulesToggles: set,
			setLocalCursorRulesToggles: set,
			setLocalWindsurfRulesToggles: set,
			setLocalAgentsRulesToggles: set,
			setLocalWorkflowToggles: set,
			setGlobalWorkflowToggles: set,
			setGlobalSkillsToggles: set,
			setLocalSkillsToggles: set,
			setRemoteRulesToggles: set,
		}
	},
}))

it("reads the rules from disk once per opening, not again after each answer (round 18: a request loop re-rendered every pane)", async () => {
	mocks.refreshRules.mockImplementation(() =>
		Promise.resolve({ globalClineRulesToggles: { toggles: { "/rules/a.md": true } } }),
	)
	const view = render(<ClineRulesPanel />)
	await act(async () => {
		for (let tick = 0; tick < 20; tick++) await Promise.resolve()
	})
	expect(mocks.refreshRules).toHaveBeenCalledTimes(1)
	view.unmount()
	render(<ClineRulesPanel />)
	await act(async () => {
		for (let tick = 0; tick < 20; tick++) await Promise.resolve()
	})
	expect(mocks.refreshRules).toHaveBeenCalledTimes(2)
})
