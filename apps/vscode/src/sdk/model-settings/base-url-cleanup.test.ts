import { type CompatibleConnection, createCompatibleConnection, createDefaultModelSettings } from "@shared/model-settings"
import {
	cleanBaseUrl,
	cleanCompatibleConnection,
	cleanUpCompatibleConnections,
	compatibleApiFormat,
	refusesTemperature,
} from "@shared/model-settings-cleanup"
import { describe, expect, it } from "vitest"

describe("compatibleApiFormat", () => {
	it.each([
		[null, "responses"],
		[undefined, "responses"],
		["", "responses"],
		["  ", "responses"],
		["https://api.openai.com/v1", "responses"],
		["https://API.OpenAI.com", "responses"],
		["https://r.openai.azure.com/openai/v1", "responses"],
		["https://r.openai.azure.com", "responses"],
		["https://r.cognitiveservices.azure.com/openai", "responses"],
		["https://acme.azure-api.net", "responses"],
		["https://acme.azure-api.net/team/openai", "responses"],
		["https://gw.test/openai", "responses"],
		["https://gw.test/team/openai/v1", "responses"],
		["https://gw.test/OpenAI/v1", "responses"],
		["https://x.services.ai.azure.com/models", "chat"],
		["https://x.services.ai.azure.com/models/", "chat"],
		["https://gw.test/v1", "chat"],
		["https://gw.test", "chat"],
		["http://localhost:11434/v1", "chat"],
		["https://api.deepseek.com", "chat"],
		["https://gw.test/openai-compat/v1", "chat"],
		["https://gw.test/myopenai/v1", "chat"],
		["not a url", "chat"],
	] as const)("%s uses %s", (baseUrl, expected) => {
		expect(compatibleApiFormat(baseUrl)).toBe(expected)
	})
})

describe("cleanBaseUrl", () => {
	it.each([
		// Azure's own hosts move to the v1 path, which serves every deployment with no version.
		[
			"https://r.openai.azure.com/openai/deployments/gpt4o/chat/completions?api-version=2024-10-21",
			{ baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true, deployment: "gpt4o" },
		],
		[
			"https://r.openai.azure.com/openai/responses",
			{ baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true },
		],
		[
			"https://r.openai.azure.com/openai/v1/chat/completions",
			{ baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true },
		],
		// An Azure host with an old version in the URL, even with no path after /openai.
		[
			"https://r.cognitiveservices.azure.com/openai?api-version=2024-06-01",
			{ baseUrl: "https://r.cognitiveservices.azure.com/openai/v1", clearApiVersion: true },
		],
		[
			"https://r.openai.azure.com?api-version=2024-02-15-preview",
			{ baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true },
		],
		[
			"https://r.openai.azure.com/openai/v1?api-version=2025-04-01-preview",
			{ baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true },
		],
		// One Responses takes stays.
		[
			"https://r.openai.azure.com/openai?api-version=2025-04-01-preview",
			{ baseUrl: "https://r.openai.azure.com/openai", apiVersion: "2025-04-01-preview" },
		],
		// A gateway keeps its prefix and the version the URL carried, when Responses takes it.
		[
			"https://acme.azure-api.net/team/openai/deployments/gpt/chat/completions?api-version=2025-04-01-preview",
			{ baseUrl: "https://acme.azure-api.net/team/openai", apiVersion: "2025-04-01-preview", deployment: "gpt" },
		],
		// One picked for Chat moves up.
		[
			"https://acme.azure-api.net/openai/deployments/prod-41/chat/completions?api-version=2024-10-21",
			{ baseUrl: "https://acme.azure-api.net/openai", apiVersion: "2025-04-01-preview", deployment: "prod-41" },
		],
		["https://gw.test/team/openai/v1/responses", { baseUrl: "https://gw.test/team/openai/v1" }],
		["https://gw.test/v1/chat/completions", { baseUrl: "https://gw.test/v1" }],
		["https://gw.test/v1?api-version=2025-01-01", { baseUrl: "https://gw.test/v1", apiVersion: "2025-04-01-preview" }],
		[
			"https://gw.test/v1?api-version=2025-03-01-preview",
			{ baseUrl: "https://gw.test/v1", apiVersion: "2025-03-01-preview" },
		],
	])("%s becomes what requests build on", (input, expected) => {
		expect(cleanBaseUrl(input)).toEqual(expected)
	})

	it.each([
		// Azure: an old saved version moves a clean URL to v1, and v1 drops any saved version.
		[
			"https://r.openai.azure.com/openai",
			"2024-06-01",
			{ baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true },
		],
		["https://r.openai.azure.com", "2024-10-21", { baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true }],
		[
			"https://r.openai.azure.com/openai/v1",
			"2025-04-01-preview",
			{ baseUrl: "https://r.openai.azure.com/openai/v1", clearApiVersion: true },
		],
		["https://r.openai.azure.com/openai", "2025-04-01-preview", { baseUrl: "https://r.openai.azure.com/openai" }],
		// Elsewhere an old saved version moves up, and one Responses takes, or someone's own word, stays.
		[
			"https://acme.azure-api.net/team/openai",
			"2024-10-21",
			{ baseUrl: "https://acme.azure-api.net/team/openai", apiVersion: "2025-04-01-preview" },
		],
		["https://acme.azure-api.net/team/openai", "2025-04-01-preview", { baseUrl: "https://acme.azure-api.net/team/openai" }],
		["https://acme.azure-api.net/team/openai", "preview", { baseUrl: "https://acme.azure-api.net/team/openai" }],
	])("%s with %s saved", (input, saved, expected) => {
		expect(cleanBaseUrl(input, saved)).toEqual(expected)
	})

	it.each([
		["https://x.services.ai.azure.com/models/chat/completions?api-version=2024-05-01-preview", undefined],
		["https://x.services.ai.azure.com/models", "2024-05-01-preview"],
	])("leaves Azure AI Foundry's %s exactly as it is", (input, saved) => {
		expect(cleanBaseUrl(input, saved)).toEqual({ baseUrl: input })
	})

	it.each([
		"https://api.openai.com/v1",
		"https://api.groq.com/openai/v1",
		"https://r.openai.azure.com/openai",
		"https://r.openai.azure.com/openai/v1",
		"https://r.openai.azure.com",
		"https://acme.azure-api.net/team/openai",
		"http://localhost:11434/v1",
		"https://gw.test/v1/",
	])("leaves %s as it is", (input) => {
		expect(cleanBaseUrl(input)).toEqual({ baseUrl: input })
	})
})

describe("cleanCompatibleConnection", () => {
	const connection = (change: Partial<CompatibleConnection>): CompatibleConnection => ({
		...createCompatibleConnection("c"),
		baseUrl: "https://gw.test/v1",
		...change,
	})
	it("moves Chat to Responses on an OpenAI or Azure URL", () => {
		for (const baseUrl of [
			"https://api.openai.com/v1",
			"https://r.openai.azure.com/openai/v1",
			"https://gw.test/team/openai/v1",
		]) {
			expect(cleanCompatibleConnection(connection({ baseUrl, apiFormat: "chat" }))?.connection.apiFormat).toBe("responses")
		}
	})
	it("moves a stored Responses connection to Chat on any other server", () => {
		for (const baseUrl of ["https://gw.test/v1", "http://localhost:11434/v1", "https://x.services.ai.azure.com/models"]) {
			expect(cleanCompatibleConnection(connection({ baseUrl, apiFormat: "responses" }))?.connection.apiFormat).toBe("chat")
		}
	})
	it("changes nothing on a clean Responses connection", () => {
		expect(
			cleanCompatibleConnection(connection({ baseUrl: "https://api.openai.com/v1", apiFormat: "responses" })),
		).toBeUndefined()
	})
	it("changes nothing on a clean Chat connection", () => {
		expect(cleanCompatibleConnection(connection({ apiFormat: "chat" }))).toBeUndefined()
	})
	it("keeps a version already saved over the one in the URL", () => {
		const cleaned = cleanCompatibleConnection(
			connection({ baseUrl: "https://gw.test/openai/chat/completions?api-version=old", azureApiVersion: "mine" }),
		)
		expect(cleaned?.connection).toMatchObject({ baseUrl: "https://gw.test/openai", azureApiVersion: "mine" })
	})
	it("sends the key in api-key when an Azure URL moves to v1, as a paste does", () => {
		const cleaned = cleanCompatibleConnection(
			connection({ baseUrl: "https://r.openai.azure.com/openai/deployments/x", azureApiVersion: "2024-10-21" }),
		)
		expect(cleaned).toEqual({
			connection: expect.objectContaining({
				baseUrl: "https://r.openai.azure.com/openai/v1",
				azureApiVersion: null,
				keyHeader: "api-key",
			}),
			deployment: "x",
		})
	})
	it("leaves the base URL and version to an organization that sets them", () => {
		const locked = connection({
			apiFormat: "chat",
			baseUrl: "https://r.openai.azure.com/openai/deployments/x?api-version=2024-10-21",
			azureApiVersion: "2024-10-21",
		})
		expect(cleanCompatibleConnection(locked, { keepBaseUrl: true })).toEqual({
			connection: { ...locked, apiFormat: "responses" },
		})
	})
	it("leaves a Foundry models connection's version alone", () => {
		const foundry = connection({
			baseUrl: "https://x.services.ai.azure.com/models",
			apiFormat: "chat",
			azureApiVersion: "2024-05-01-preview",
		})
		expect(cleanCompatibleConnection(foundry)).toBeUndefined()
	})
	it("moves an Azure host whose URL is already clean onto v1 when its saved version predates Responses", () => {
		const cleaned = cleanCompatibleConnection(
			connection({ baseUrl: "https://r.openai.azure.com/openai", azureApiVersion: "2024-06-01" }),
		)
		expect(cleaned?.connection).toMatchObject({
			baseUrl: "https://r.openai.azure.com/openai/v1",
			azureApiVersion: null,
			keyHeader: "api-key",
		})
	})
	it("keeps a key header someone chose", () => {
		const cleaned = cleanCompatibleConnection(
			connection({ baseUrl: "https://r.openai.azure.com/openai/deployments/x", keyHeader: "x-team-key" }),
		)
		expect(cleaned?.connection.keyHeader).toBe("x-team-key")
	})
})

describe("cleanUpCompatibleConnections", () => {
	it("moves every connection and model off Chat, and keeps what a deployment URL sent", () => {
		const settings = createDefaultModelSettings()
		settings.connections.push({
			...createCompatibleConnection("c"),
			apiFormat: "chat",
			baseUrl: "https://acme.azure-api.net/openai/deployments/prod-41/chat/completions?api-version=2024-10-21",
			defaults: { apiFormat: "chat", temperature: 0.2 },
		})
		settings.models.push(
			{
				id: "a",
				connectionId: "c",
				upstreamId: "gpt-4.1",
				name: "",
				kind: "chat",
				overrides: { apiFormat: "chat" },
				providerOptions: {},
			},
			{ id: "b", connectionId: "c", upstreamId: "prod-41", name: "Prod", kind: "chat", overrides: {}, providerOptions: {} },
		)
		expect(cleanUpCompatibleConnections(settings)).toBe(true)
		expect(settings.connections[0]).toMatchObject({
			apiFormat: "responses",
			baseUrl: "https://acme.azure-api.net/openai",
			azureApiVersion: "2025-04-01-preview",
			defaults: { temperature: 0.2 },
		})
		expect(settings.connections[0].defaults).not.toHaveProperty("apiFormat")
		// Every model was sent to the deployment, so that's its ID now; what it showed and ran stays.
		expect(settings.models[0]).toMatchObject({ upstreamId: "prod-41", name: "gpt-4.1", catalogModelId: "gpt-4.1" })
		expect(settings.models[0].overrides).not.toHaveProperty("apiFormat")
		expect(settings.models[1]).toMatchObject({ upstreamId: "prod-41", name: "Prod" })
		expect(settings.models[1]).not.toHaveProperty("catalogModelId")
		expect(cleanUpCompatibleConnections(settings)).toBe(false)
	})
})

describe("refusesTemperature", () => {
	it.each(["gpt-5", "gpt-5.1-codex", "GPT-6-sol", "o1", "o3-mini", "openai/o4-mini", "azure/gpt-5-mini"])("%s does", (id) => {
		expect(refusesTemperature(id)).toBe(true)
	})
	it.each(["gpt-4.1", "gpt-4o", "claude-sonnet-4-5", "llama-3.1-70b", "prod-deployment", undefined])("%s doesn't", (id) => {
		expect(refusesTemperature(id)).toBe(false)
	})
	it("checks the catalog model a deployment runs", () => {
		expect(refusesTemperature("prod-deployment", "gpt-5")).toBe(true)
	})
})
