import { UpdateSettingsRequest } from "@shared/proto/cline/state"
import { DEFAULT_HIDDEN_TOP_BAR_BUTTONS, normalizeHiddenTopBarButtons } from "@shared/topBarButtons"
import { readFileSync } from "fs"
import path from "path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getStateToPostToWebview } from "./getStateToPostToWebview"
import { applyTopBarButtons, registerTopBarContextSetter, resetTopBarButtonsContext } from "./topBarButtonsContext"
import { updateSettings } from "./updateSettings"

vi.mock("@/config", () => ({ ClineEnv: { config: () => ({ environment: "test" }) } }))
vi.mock("@/registry", () => ({
	ExtensionRegistryInfo: { version: "test" },
	HostRegistryInfo: { get: () => undefined },
}))
vi.mock("@/services/banner/BannerService", () => ({
	BannerService: { get: () => ({ getActiveBanners: () => [], getWelcomeBanners: () => [] }) },
}))
vi.mock("@/services/feature-flags", () => ({ featureFlagsService: { getWorktreesEnabled: () => false } }))
vi.mock("@/services/logging/distinctId", () => ({ getDistinctId: () => "test" }))
vi.mock("@/services/telemetry/rollout-metadata", () => ({ getExtensionVariant: () => "test" }))
vi.mock("@/utils/announcements", () => ({ getLatestAnnouncementId: () => "test" }))
vi.mock("@core/hooks/hooks-utils", () => ({ getHooksEnabledSafe: () => false }))
vi.mock("../models/getClineOnboardingModels", () => ({ getClineOnboardingModels: () => [] }))
vi.mock("@/integrations/openai-codex/oauth", () => ({ openAiCodexOAuthManager: { isAuthenticated: async () => false } }))

function makeController(initial: Record<string, unknown> = {}) {
	const settings: Record<string, unknown> = { topBarHiddenButtons: DEFAULT_HIDDEN_TOP_BAR_BUTTONS, ...initial }
	const stateManager = {
		getRemoteConfigSettings: () => ({}),
		getApiConfiguration: () => ({}),
		getGlobalStateKey: () => undefined,
		getModelSettingsMigrationStatus: () => ({ status: "pending", retryable: false }),
		getGlobalSettingsKey: (key: string) => settings[key],
		getWorkspaceStateKey: () => undefined,
		setGlobalState: vi.fn((key: string, value: unknown) => {
			settings[key] = value
		}),
	}
	return { stateManager, postStateToWebview: vi.fn().mockResolvedValue(undefined) }
}

/** The context keys as VS Code would hold them. */
function contextKeys() {
	const keys: Record<string, boolean> = {}
	registerTopBarContextSetter((key, value) => {
		keys[key] = value
	})
	return keys
}

describe("top bar buttons", () => {
	beforeEach(() => resetTopBarButtonsContext())

	it("hides Customize and Account by default and never hides Settings", () => {
		expect(DEFAULT_HIDDEN_TOP_BAR_BUTTONS).toEqual(["customize", "account"])
		expect(normalizeHiddenTopBarButtons(["settings", "account", "bogus", "newTask"])).toEqual(["newTask", "account"])
	})

	it("saves the hidden list, sets a context key per button, and posts it to the webview", async () => {
		const keys = contextKeys()
		const controller = makeController()
		await updateSettings(
			controller as never,
			UpdateSettingsRequest.create({ topBarHiddenButtons: JSON.stringify(["history", "settings"]) }),
		)
		expect(controller.stateManager.setGlobalState).toHaveBeenCalledWith("topBarHiddenButtons", ["history"])
		expect(keys["cline.topBarHidden.history"]).toBe(true)
		expect(keys["cline.topBarHidden.account"]).toBe(false)
		expect(keys["cline.topBarHidden.settings"]).toBe(false)
		expect((await getStateToPostToWebview(controller as never)).topBarHiddenButtons).toEqual(["history"])
	})

	it("refuses a value that isn't a list", async () => {
		const controller = makeController()
		await expect(
			updateSettings(controller as never, UpdateSettingsRequest.create({ topBarHiddenButtons: '"history"' })),
		).rejects.toThrow("list of button ids")
		expect(controller.stateManager.setGlobalState).not.toHaveBeenCalled()
	})

	it("applies a list saved before the host registered, and only touches the keys when it changes", () => {
		applyTopBarButtons(["customize", "account"])
		const setter = vi.fn()
		registerTopBarContextSetter(setter)
		expect(setter).toHaveBeenCalledWith("cline.topBarHidden.account", true)
		setter.mockClear()
		applyTopBarButtons(["customize", "account"])
		expect(setter).not.toHaveBeenCalled()
	})

	it("guards every hideable title-bar button in package.json with its context key", () => {
		const manifest = JSON.parse(readFileSync(path.join(__dirname, "../../../../package.json"), "utf8"))
		const whenFor = (command: string) =>
			manifest.contributes.menus["view/title"].find((entry: { command: string }) => entry.command === command)?.when
		expect(whenFor("cline.accountButtonClicked")).toContain("!cline.topBarHidden.account")
		expect(whenFor("cline.marketplaceButtonClicked")).toContain("!cline.topBarHidden.customize")
		expect(whenFor("cline.historyButtonClicked")).toContain("!cline.topBarHidden.history")
		expect(whenFor("cline.plusButtonClicked")).toContain("!cline.topBarHidden.newTask")
		expect(whenFor("cline.mcpButtonClicked")).toContain("!cline.topBarHidden.mcp")
		expect(whenFor("cline.rulesButtonClicked")).toContain("!cline.topBarHidden.rules")
		expect(whenFor("cline.settingsButtonClicked")).not.toContain("topBarHidden")
	})
})
