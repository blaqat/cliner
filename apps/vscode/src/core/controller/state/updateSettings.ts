import { setCompactionStrategyGlobally, setModelToolEnabledGlobally } from "@cline/core"
import { Empty } from "@shared/proto/cline/common"
import { PlanActMode, McpDisplayMode as ProtoMcpDisplayMode, UpdateSettingsRequest } from "@shared/proto/cline/state"
import { TelemetrySetting } from "@shared/TelemetrySetting"
import { applyTerminalEnvironmentPatch } from "@shared/terminal-environment"
import { normalizeHiddenTopBarButtons } from "@shared/topBarButtons"
import { ClineEnv } from "@/config"
import { McpDisplayMode } from "@/shared/McpDisplayMode"
import { Logger } from "@/shared/services/Logger"
import { telemetryService } from "../../../services/telemetry"
import { BrowserSettings as SharedBrowserSettings } from "../../../shared/BrowserSettings"
import { Controller } from ".."
import { accountLogoutClicked } from "../account/accountLogoutClicked"
import { applyTopBarButtons } from "./topBarButtonsContext"

/**
 * Updates multiple extension settings in a single request
 * @param controller The controller instance
 * @param request The request containing the settings to update
 * @returns An empty response
 */
export async function updateSettings(controller: Controller, request: UpdateSettingsRequest): Promise<Empty> {
	try {
		// Refuse managed fields before applying any part of this request.
		const managed = Object.keys(request).some(
			(key) => key.startsWith("openTelemetry") && request[key as keyof UpdateSettingsRequest] !== undefined,
		)
			? controller.stateManager.getRemoteConfigSettings()
			: {}
		for (const key of Object.keys(request)) {
			if (
				key.startsWith("openTelemetry") &&
				request[key as keyof UpdateSettingsRequest] !== undefined &&
				managed[key as keyof typeof managed] !== undefined
			) {
				throw new Error(`Managed setting cannot be changed: ${key}`)
			}
		}

		for (const key of [
			"openTelemetryMetricExportInterval",
			"openTelemetryLogBatchSize",
			"openTelemetryLogBatchTimeout",
			"openTelemetryLogMaxQueueSize",
		] as const) {
			const value = request[key]
			if (value !== undefined && (!Number.isInteger(value) || value <= 0))
				throw new Error(`Invalid positive interval or size: ${key}`)
		}

		if (request.openTelemetryEnabled !== undefined)
			controller.stateManager.setGlobalState("openTelemetryEnabled", request.openTelemetryEnabled)
		if (request.openTelemetryMetricsExporter !== undefined)
			controller.stateManager.setGlobalState("openTelemetryMetricsExporter", request.openTelemetryMetricsExporter)
		if (request.openTelemetryLogsExporter !== undefined)
			controller.stateManager.setGlobalState("openTelemetryLogsExporter", request.openTelemetryLogsExporter)
		if (request.openTelemetryTracesExporter !== undefined)
			controller.stateManager.setGlobalState("openTelemetryTracesExporter", request.openTelemetryTracesExporter)
		if (request.openTelemetryOtlpProtocol !== undefined)
			controller.stateManager.setGlobalState("openTelemetryOtlpProtocol", request.openTelemetryOtlpProtocol)
		if (request.openTelemetryOtlpEndpoint !== undefined)
			controller.stateManager.setGlobalState("openTelemetryOtlpEndpoint", request.openTelemetryOtlpEndpoint)
		if (request.openTelemetryOtlpMetricsProtocol !== undefined)
			controller.stateManager.setGlobalState("openTelemetryOtlpMetricsProtocol", request.openTelemetryOtlpMetricsProtocol)
		if (request.openTelemetryOtlpMetricsEndpoint !== undefined)
			controller.stateManager.setGlobalState("openTelemetryOtlpMetricsEndpoint", request.openTelemetryOtlpMetricsEndpoint)
		if (request.openTelemetryOtlpLogsProtocol !== undefined)
			controller.stateManager.setGlobalState("openTelemetryOtlpLogsProtocol", request.openTelemetryOtlpLogsProtocol)
		if (request.openTelemetryOtlpLogsEndpoint !== undefined)
			controller.stateManager.setGlobalState("openTelemetryOtlpLogsEndpoint", request.openTelemetryOtlpLogsEndpoint)
		if (request.openTelemetryMetricExportInterval !== undefined)
			controller.stateManager.setGlobalState("openTelemetryMetricExportInterval", request.openTelemetryMetricExportInterval)
		if (request.openTelemetryOtlpInsecure !== undefined)
			controller.stateManager.setGlobalState("openTelemetryOtlpInsecure", request.openTelemetryOtlpInsecure)
		if (request.openTelemetryLogBatchSize !== undefined)
			controller.stateManager.setGlobalState("openTelemetryLogBatchSize", request.openTelemetryLogBatchSize)
		if (request.openTelemetryLogBatchTimeout !== undefined)
			controller.stateManager.setGlobalState("openTelemetryLogBatchTimeout", request.openTelemetryLogBatchTimeout)
		if (request.openTelemetryLogMaxQueueSize !== undefined)
			controller.stateManager.setGlobalState("openTelemetryLogMaxQueueSize", request.openTelemetryLogMaxQueueSize)

		if (request.enterSendsAs !== undefined) {
			if (request.enterSendsAs !== "steer" && request.enterSendsAs !== "interject") throw new Error("Invalid enterSendsAs")
			controller.stateManager.setGlobalState("enterSendsAs", request.enterSendsAs)
		}
		if (request.promptStash !== undefined) await controller.stateManager.applyPromptStash(request.promptStash.entries)

		if (request.clineEnv !== undefined && request.clineEnv !== "") {
			ClineEnv.setEnvironment(request.clineEnv)
			await accountLogoutClicked(controller, Empty.create())
		}

		// Update telemetry setting
		if (request.telemetrySetting) {
			await controller.updateTelemetrySetting(request.telemetrySetting as TelemetrySetting)
		}

		// Update checkpoints setting
		if (request.enableCheckpointsSetting !== undefined) {
			const previousCheckpointsEnabled = controller.stateManager.getGlobalSettingsKey("enableCheckpointsSetting") ?? true
			const checkpointsEnabled = request.enableCheckpointsSetting
			controller.stateManager.setGlobalState("enableCheckpointsSetting", checkpointsEnabled)
			if (previousCheckpointsEnabled !== checkpointsEnabled) {
				// The new value takes effect on the next message. An active turn finishes
				// first, then its idle session is rebuilt before that message is sent.
				controller.handleCheckpointsSettingChanged(previousCheckpointsEnabled, checkpointsEnabled)
			}
		}

		// Update MCP responses collapsed setting
		if (request.mcpResponsesCollapsed !== undefined) {
			controller.stateManager.setGlobalState("mcpResponsesCollapsed", request.mcpResponsesCollapsed)
		}

		// Update MCP display mode setting
		if (request.mcpDisplayMode !== undefined) {
			// Convert proto enum to string type
			let displayMode: McpDisplayMode
			switch (request.mcpDisplayMode) {
				case ProtoMcpDisplayMode.RICH:
					displayMode = "rich"
					break
				case ProtoMcpDisplayMode.PLAIN:
					displayMode = "plain"
					break
				case ProtoMcpDisplayMode.MARKDOWN:
					displayMode = "markdown"
					break
				default:
					throw new Error(`Invalid MCP display mode value: ${request.mcpDisplayMode}`)
			}
			controller.stateManager.setGlobalState("mcpDisplayMode", displayMode)
		}

		if (request.mode !== undefined) {
			const mode = request.mode === PlanActMode.PLAN ? "plan" : "act"
			controller.stateManager.setGlobalState("mode", mode)
		}

		if (request.preferredLanguage !== undefined) {
			controller.stateManager.setGlobalState("preferredLanguage", request.preferredLanguage)
		}

		// Update terminal timeout setting
		if (request.shellIntegrationTimeout !== undefined) {
			controller.stateManager.setGlobalState("shellIntegrationTimeout", Number(request.shellIntegrationTimeout))
			controller.terminalManager?.setShellIntegrationTimeout(Number(request.shellIntegrationTimeout))
		}

		// Update terminal reuse setting
		if (request.terminalReuseEnabled !== undefined) {
			controller.stateManager.setGlobalState("terminalReuseEnabled", request.terminalReuseEnabled)
			controller.terminalManager?.setTerminalReuseEnabled(!!request.terminalReuseEnabled)
		}

		if (request.vscodeTerminalExecutionMode !== undefined && request.vscodeTerminalExecutionMode !== "") {
			const previousMode = controller.stateManager.getGlobalStateKey("vscodeTerminalExecutionMode")
			const nextMode = request.vscodeTerminalExecutionMode === "backgroundExec" ? "backgroundExec" : "vscodeTerminal"
			controller.stateManager.setGlobalState("vscodeTerminalExecutionMode", nextMode)
			controller.handleTerminalExecutionModeChanged(previousMode, nextMode)
		}

		if (request.hooksEnabled !== undefined) {
			const wasEnabled = controller.stateManager.getGlobalSettingsKey("hooksEnabled") ?? true
			const isEnabled = !!request.hooksEnabled
			controller.stateManager.setGlobalState("hooksEnabled", isEnabled)
			if (controller.task && wasEnabled !== isEnabled) {
				telemetryService.captureFeatureToggle(controller.task.ulid, "hooks", isEnabled, controller.task.api.getModel().id)
			}
		}
		// Update worktrees setting
		if (request.worktreesEnabled !== undefined) {
			controller.stateManager.setGlobalState("worktreesEnabled", request.worktreesEnabled)
		}

		if (request.cloudSessionsEnabled !== undefined) {
			controller.stateManager.setGlobalState("cloudSessionsEnabled", request.cloudSessionsEnabled)
			// Merged History includes cloud rows only while cloud sessions are enabled.
			controller.invalidateTaskHistoryCache()
		}

		// Terminal environment arrives as a granular patch for one scope, applied
		// to the freshest stored value so back-to-back edits cannot clobber each
		// other. Workspace scope lives in per-workspace state so machine-local
		// values stay out of the repo. Values are never logged.
		if (request.terminalEnvironment !== undefined) {
			const patch = request.terminalEnvironment
			const isWorkspace = !!patch.workspace
			const current = isWorkspace
				? controller.stateManager.getWorkspaceStateKey("terminalEnvironment")
				: controller.stateManager.getGlobalStateKey("terminalEnvironment")
			const env = applyTerminalEnvironmentPatch(current, {
				setVariables: patch.setVariables,
				removeVariables: patch.removeVariables,
				envFilePath: patch.envFilePath,
				addPathEntries: patch.addPathEntries,
				removePathEntries: patch.removePathEntries,
			})
			if (isWorkspace) {
				controller.stateManager.setWorkspaceState("terminalEnvironment", env)
			} else {
				controller.stateManager.setGlobalState("terminalEnvironment", env)
			}
		}

		// Update auto-condense setting
		if (request.useAutoCondense !== undefined) {
			if (controller.task) {
				telemetryService.captureAutoCondenseToggle(
					controller.task.ulid,
					request.useAutoCondense,
					controller.task.api.getModel().id,
				)
			}
			controller.stateManager.setGlobalState("useAutoCondense", request.useAutoCondense)
		}

		// Update web search setting (stored in the SDK global settings file; applied when the next session is built)
		if (request.webSearchEnabled !== undefined) {
			setModelToolEnabledGlobally("web_search", !!request.webSearchEnabled)
		}

		if (request.compactionStrategy !== undefined) {
			const strategy = request.compactionStrategy
			if (strategy !== "basic" && strategy !== "agentic") {
				throw new Error(`Invalid compaction strategy value: ${strategy}`)
			}
			setCompactionStrategyGlobally(strategy)
		}

		// Update browser settings
		if (request.browserSettings !== undefined) {
			// Get current browser settings to preserve fields not in the request
			const currentSettings = controller.stateManager.getGlobalSettingsKey("browserSettings")

			// Convert from protobuf format to shared format, merging with existing settings
			const newBrowserSettings: SharedBrowserSettings = {
				...currentSettings, // Start with existing settings (and defaults)
				viewport: {
					// Apply updates from request
					width: request.browserSettings.viewport?.width || currentSettings.viewport.width,
					height: request.browserSettings.viewport?.height || currentSettings.viewport.height,
				},
				// Explicitly handle optional boolean and string fields from the request
				remoteBrowserEnabled:
					request.browserSettings.remoteBrowserEnabled === undefined
						? currentSettings.remoteBrowserEnabled
						: request.browserSettings.remoteBrowserEnabled,
				remoteBrowserHost:
					request.browserSettings.remoteBrowserHost === undefined
						? currentSettings.remoteBrowserHost
						: request.browserSettings.remoteBrowserHost,
				chromeExecutablePath:
					// If chromeExecutablePath is explicitly in the request (even as ""), use it.
					// Otherwise, fall back to mergedWithDefaults.
					"chromeExecutablePath" in request.browserSettings
						? request.browserSettings.chromeExecutablePath
						: currentSettings.chromeExecutablePath,
				disableToolUse:
					request.browserSettings.disableToolUse === undefined
						? currentSettings.disableToolUse
						: request.browserSettings.disableToolUse,
				customArgs:
					"customArgs" in request.browserSettings ? request.browserSettings.customArgs : currentSettings.customArgs,
			}

			// Update global state with new settings
			controller.stateManager.setGlobalState("browserSettings", newBrowserSettings)
		}

		// Update default terminal profile
		if (request.defaultTerminalProfile !== undefined) {
			controller.stateManager.setGlobalState("defaultTerminalProfile", request.defaultTerminalProfile)
			// Update the live terminal manager so new terminals use the new profile.
			// Existing terminals are left open — they're keyed by effective shell
			// and reused when compatible, or skipped when not. No session rebuild
			// is needed: the run_commands tool re-reads the profile each time a
			// model request is built, so the description and execution both pick
			// up the new shell at the next request boundary.
			controller.terminalManager?.setDefaultTerminalProfile(request.defaultTerminalProfile)
		}

		if (request.backgroundEditEnabled !== undefined) {
			controller.stateManager.setGlobalState("backgroundEditEnabled", !!request.backgroundEditEnabled)
		}

		if (request.multiRootEnabled !== undefined) {
			controller.stateManager.setGlobalState("multiRootEnabled", !!request.multiRootEnabled)
		}

		if (request.optOutOfRemoteConfig !== undefined) {
			const hadOptedOut = !!controller.stateManager.getGlobalSettingsKey("optOutOfRemoteConfig")
			const isOptingOut = !!request.optOutOfRemoteConfig

			// Update first so the authoritative refresh evaluates the new preference.
			controller.stateManager.setGlobalState("optOutOfRemoteConfig", isOptingOut)
			if (isOptingOut !== hadOptedOut) {
				// force: never coalesce onto an in-flight refresh that already
				// evaluated the pre-change opt-out preference.
				await controller.refreshRemoteConfig({ force: true })
			}
		}

		if (request.showFeatureTips !== undefined) {
			controller.stateManager.setGlobalState("showFeatureTips", request.showFeatureTips)
		}

		if (request.threadToastsEnabled !== undefined) {
			controller.stateManager.setGlobalState("threadToastsEnabled", request.threadToastsEnabled)
		}
		if (request.sideInNewPane !== undefined) {
			controller.stateManager.setGlobalState("sideInNewPane", request.sideInNewPane)
		}

		if (request.continueAnswerOnActSwitch !== undefined) {
			controller.stateManager.setGlobalState("continueAnswerOnActSwitch", request.continueAnswerOnActSwitch)
		}
		if (request.oneViewEnabled !== undefined) {
			controller.stateManager.setGlobalState("oneViewEnabled", request.oneViewEnabled)
		}
		if (request.topBarHiddenButtons !== undefined) {
			const ids: unknown = JSON.parse(request.topBarHiddenButtons)
			if (!Array.isArray(ids)) throw new Error("Top bar buttons must be a list of button ids.")
			const hidden = normalizeHiddenTopBarButtons(ids)
			controller.stateManager.setGlobalState("topBarHiddenButtons", hidden)
			applyTopBarButtons(hidden)
		}
		if (request.threadToastSeconds !== undefined) {
			if (!Number.isInteger(request.threadToastSeconds) || request.threadToastSeconds < 1) {
				throw new Error("Toast duration must be a whole number of seconds, at least 1.")
			}
			controller.stateManager.setGlobalState("threadToastSeconds", request.threadToastSeconds)
		}

		// Post updated state to webview
		await controller.postStateToWebview(true)

		return Empty.create()
	} catch (error) {
		Logger.error("Failed to update settings:", error)
		throw error
	}
}
