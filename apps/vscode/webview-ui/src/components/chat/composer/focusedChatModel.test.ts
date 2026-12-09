import type { ApiConfigProfile } from "@shared/api-profiles"
import { createCompatibleConnection, createDefaultModelSettings, resolveModelValues } from "@shared/model-settings"
import { describe, expect, it } from "vitest"
import { isTaskCostVisible } from "@/hooks/useTaskCostVisible"
import { describeModel } from "./describeModel"
import { effectiveContextWindow, type FocusedChatState, resolveFocusedChatModel } from "./focusedChatModel"

const settingsDefault: ApiConfigProfile = { id: "default", name: "Claude", provider: "anthropic", modelId: "claude-sonnet" }
const local: ApiConfigProfile = {
	id: "local",
	name: "Local",
	provider: "openai",
	modelId: "qwen-coder",
	openAiCompatibleApiType: "responses",
	options: {
		planModeOpenAiModelInfo: { contextWindow: 32_000, inputPrice: 0.5, outputPrice: 1.5, supportsPromptCache: false },
	},
}

describe("with the new store in use", () => {
	const published = (images: "yes" | "no" = "yes", baseUrl = "", apiFormat: "chat" | "responses" = "responses") => {
		const settings = createDefaultModelSettings()
		settings.connections.push({ ...createCompatibleConnection("c"), baseUrl, apiFormat })
		settings.models.push(
			{ id: "m", connectionId: "c", upstreamId: "local", name: "", kind: "chat", overrides: {}, providerOptions: {} },
			{ id: "n", connectionId: "c", upstreamId: "other", name: "", kind: "chat", overrides: {}, providerOptions: {} },
		)
		settings.roles.chat = { modelId: "m", levelId: "default" }
		return {
			settings,
			effective: {
				m: resolveModelValues({ images, contextWindow: 64_000, inputPrice: 2, outputPrice: 4 }, undefined, {}),
				n: resolveModelValues({}, undefined, {}),
			},
		} as never
	}
	// The old selection names another provider; it says nothing about what runs.
	const stale = {
		apiConfiguration: { actModeApiProvider: "anthropic", actModeApiModelId: "claude-sonnet" },
	} as FocusedChatState
	const oldFallback = { provider: "anthropic" as const, modelId: "claude-sonnet" }

	it("reads the role's configured model, not the old configuration", () => {
		const model = resolveFocusedChatModel("act", { ...stale, modelSettings: published() }, oldFallback)
		expect(model).toMatchObject({ provider: "openai", modelId: "local", apiFormat: "responses" })
		expect(model.customModelInfo).toMatchObject({ contextWindow: 64_000, inputPrice: 2, outputPrice: 4 })
		expect(isTaskCostVisible(model.provider, model.customModelInfo, undefined, 1)).toBe(true)
	})
	it("derives the compatible API format from the connection's base URL, ignoring stale apiFormat", () => {
		const ollama = resolveFocusedChatModel(
			"act",
			{ ...stale, modelSettings: published("yes", "http://localhost:11434/v1", "responses") },
			oldFallback,
		)
		expect(ollama.apiFormat).toBe("chat")
		expect(describeModel(ollama)).toBe("OpenAI Compatible · local · Chat Completions")

		const azure = resolveFocusedChatModel(
			"act",
			{ ...stale, modelSettings: published("yes", "https://my.openai.azure.com/openai/v1", "chat") },
			oldFallback,
		)
		expect(azure.apiFormat).toBe("responses")
		expect(describeModel(azure)).toBe("OpenAI Compatible · local · Responses")
	})
	it("reads this chat's pick over the role", () => {
		const model = resolveFocusedChatModel(
			"act",
			{
				...stale,
				modelSettings: published(),
				composerApiSelection: { modelSelectionV1: { version: 1, act: { modelId: "n", levelId: "default" }, ask: null } },
			} as FocusedChatState,
			oldFallback,
		)
		expect(model.modelId).toBe("other")
	})
	it("a live session wins, without another model's facts", () => {
		const model = resolveFocusedChatModel(
			"act",
			{
				...stale,
				modelSettings: published(),
				focusedSessionModels: { act: { provider: "anthropic", modelId: "running" } },
			} as FocusedChatState,
			oldFallback,
		)
		expect(model).toMatchObject({ provider: "anthropic", modelId: "running" })
		expect(model.customModelInfo).toBeUndefined()
		expect(model.apiFormat).toBeUndefined()
	})
	it("a configured session keeps its model's facts for the context ring", () => {
		const model = resolveFocusedChatModel(
			"act",
			{
				...stale,
				modelSettings: published(),
				focusedSessionModels: {
					act: {
						provider: "openai",
						modelId: "local",
						reasoningEffort: "high",
						pick: { modelId: "m", levelId: "high" },
					},
				},
			} as FocusedChatState,
			oldFallback,
		)
		expect(model).toMatchObject({ provider: "openai", modelId: "local" })
		expect(model.customModelInfo).toMatchObject({ contextWindow: 64_000, inputPrice: 2, outputPrice: 4 })
	})
	it("with nothing picked, nothing is borrowed from the old selection", () => {
		const modelSettings = published() as { settings: { roles: { chat: unknown } } }
		modelSettings.settings.roles.chat = null
		expect(resolveFocusedChatModel("act", { ...stale, modelSettings } as never, oldFallback).modelId).toBe("")
	})
})

/** Settings default is the Anthropic profile; this chat overrides Act to the local OpenAI Compatible one. */
const overriddenChat: FocusedChatState = {
	apiConfiguration: { actModeApiProvider: "anthropic", actModeApiModelId: "claude-sonnet" },
	apiConfigProfiles: [settingsDefault, local],
	actProfileId: "default",
	composerApiSelection: { actProfileId: "local" },
}
const settingsFallback = { provider: "anthropic" as const, modelId: "claude-sonnet" }

describe("resolveFocusedChatModel", () => {
	it("uses the Settings default when the chat has no override", () => {
		const model = resolveFocusedChatModel("act", { ...overriddenChat, composerApiSelection: undefined }, settingsFallback)
		expect(model).toMatchObject({ provider: "anthropic", modelId: "claude-sonnet" })
		expect(model.customModelInfo).toBeUndefined()
		expect(effectiveContextWindow(model.customModelInfo, { contextWindow: 200_000 })).toBe(200_000)
	})

	it("uses the composer configuration's model info for chats without a saved configuration", () => {
		const model = resolveFocusedChatModel(
			"act",
			{
				apiConfiguration: {
					actModeApiProvider: "openai",
					actModeOpenAiModelId: "custom",
					actModeOpenAiModelInfo: { contextWindow: 64_000, supportsPromptCache: false },
				},
			},
			{ provider: "openai", modelId: "custom" },
		)
		expect(model.customModelInfo?.contextWindow).toBe(64_000)
	})
})

describe("effectiveContextWindow", () => {
	it("lets a user-set window override the catalog", () => {
		expect(effectiveContextWindow({ contextWindow: 32_000 }, { contextWindow: 200_000 })).toBe(32_000)
	})

	it("treats the safe default as unset, like the host does", () => {
		expect(effectiveContextWindow({ contextWindow: 128_000 }, { contextWindow: 200_000 })).toBe(200_000)
		expect(effectiveContextWindow({ contextWindow: 128_000 }, {})).toBe(128_000)
	})

	it("is unknown when neither side knows", () => {
		expect(effectiveContextWindow(undefined, {})).toBeUndefined()
	})
})

describe("describeModel", () => {
	it("labels compatible models from their API format or base URL, and omits it when unknown", () => {
		expect(describeModel({ provider: "openai", modelId: "gpt-5", baseUrl: "https://api.openai.com/v1" })).toBe(
			"OpenAI Compatible · gpt-5 · Responses",
		)
		expect(describeModel({ provider: "openai", modelId: "qwen", baseUrl: "http://localhost:11434/v1" })).toBe(
			"OpenAI Compatible · qwen · Chat Completions",
		)
		expect(describeModel({ provider: "openai", modelId: "custom" })).toBe("OpenAI Compatible · custom")
		expect(describeModel({ provider: "anthropic", modelId: "claude-sonnet" })).toBe("Anthropic · claude-sonnet")
	})
})
