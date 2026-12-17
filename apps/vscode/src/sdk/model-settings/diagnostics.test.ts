import { createCompatibleConnection, createDefaultModelSettings } from "@shared/model-settings"
import { describe, expect, it, vi } from "vitest"
import { cancelModelSettingsDiagnostics, modelSettingsDiagnostic } from "@/core/controller/models/modelSettingsDiagnostics"
import { InMemoryConnectionSecretStore } from "./connection-secret-store"

const transport = vi.hoisted(() => vi.fn())
vi.mock("@/shared/net", () => ({ fetch: transport }))
vi.mock("@/shared/services/Logger", () => ({ Logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/sdk/provider-migration", () => ({
	getProviderSettingsManager: () => {
		throw new Error("SDK account not requested")
	},
}))

function fixture() {
	const settings = createDefaultModelSettings()
	const connection = createCompatibleConnection("c")
	connection.baseUrl = "https://example.invalid/v1"
	connection.auth = { kind: "none" }
	settings.connections.push(connection)
	settings.models.push({
		id: "m",
		connectionId: "c",
		upstreamId: "test",
		name: "Test",
		kind: "chat",
		overrides: { extraBody: { custom: "value" } },
		providerOptions: {},
	})
	const state = {
		connectionSecrets: new InMemoryConnectionSecretStore(),
		getRemoteConfigSettings: () => ({}),
		getGlobalStateKey: () => settings,
	}
	const controller = { stateManager: state }
	return { controller, settings, state }
}
describe("configured connection diagnostics", () => {
	it.each([
		["testConnection", "https://example.invalid/team/openai/deployments/gpt", "2025-01-01-preview", "2025-01-01-preview"],
		["discoverConnectionModels", "https://example.invalid/v1", "2025-01-01-preview", "2025-01-01-preview"],
		["testConnection", "https://example.invalid/openai/v1", "2025-01-01-preview", null],
		["testConnection", "https://example.invalid/v1", null, null],
	] as const)("%s to %s with version %s sends api-version %s", async (operation, baseUrl, version, sent) => {
		const { controller, settings } = fixture()
		const connection = settings.connections[0]
		if (connection.kind !== "openai-compatible") throw new Error("expected a compatible connection")
		connection.baseUrl = baseUrl
		connection.azureApiVersion = version
		transport.mockResolvedValueOnce(Response.json({ data: [] }))
		await modelSettingsDiagnostic(
			controller as never,
			operation,
			JSON.stringify({ expectedRevision: settings.revision, connectionId: "c" }),
			true,
		)
		const [url] = transport.mock.calls.at(-1)!
		expect(new URL(String(url)).searchParams.get("api-version")).toBe(sent)
	})
	it("detects a model with the connection's api-version", async () => {
		const { controller, settings } = fixture()
		const connection = settings.connections[0]
		if (connection.kind !== "openai-compatible") throw new Error("expected a compatible connection")
		connection.azureApiVersion = "2025-01-01-preview"
		transport.mockResolvedValueOnce(Response.json({}))
		await modelSettingsDiagnostic(
			controller as never,
			"detectConfiguredModel",
			JSON.stringify({ expectedRevision: settings.revision, pick: { modelId: "m", levelId: "default" } }),
			true,
		)
		const [url] = transport.mock.calls.at(-1)!
		expect(new URL(String(url)).searchParams.get("api-version")).toBe("2025-01-01-preview")
	})
	it("hides known embeddings and preserves unknown IDs with classification", async () => {
		transport.mockResolvedValueOnce(
			Response.json({
				data: [
					{ id: "text-embedding-3-small" },
					{ id: "whisper-1" },
					{ id: "tts-1" },
					{ id: "text-moderation-latest" },
					{ id: "unknown" },
					{ id: "chat", operation: "language" },
					{ id: "image", modalities: { output: ["image"] } },
				],
			}),
		)
		const f = fixture()
		const result = await modelSettingsDiagnostic(
			f.controller as never,
			"discoverConnectionModels",
			JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
			true,
		)
		expect(result).toEqual({
			status: "ok",
			models: [
				{ upstreamId: "unknown", name: "unknown", classification: "unknown", source: "discovered" },
				{ upstreamId: "chat", name: "chat", classification: "chat", source: "discovered" },
			],
		})
	})
	it("distinguishes missing model listing from authentication rejection without echoing responses", async () => {
		const f = fixture()
		transport.mockResolvedValueOnce(new Response("secret response body", { status: 404 }))
		expect(
			await modelSettingsDiagnostic(
				f.controller as never,
				"testConnection",
				JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
				true,
			),
		).toEqual({ status: "no-list", manualEntry: true, models: [] })
		transport.mockResolvedValueOnce(new Response("secret response body", { status: 401 }))
		expect(
			await modelSettingsDiagnostic(
				f.controller as never,
				"testConnection",
				JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
				true,
			),
		).toEqual({ status: "auth", models: [] })
	})
	it("rejects stale discovery results after a concurrent edit", async () => {
		const f = fixture()
		transport.mockImplementationOnce(async () => {
			f.settings.revision++
			return Response.json({ data: [] })
		})
		await expect(
			modelSettingsDiagnostic(
				f.controller as never,
				"discoverConnectionModels",
				JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
				true,
			),
		).rejects.toThrow("Settings changed")
	})
	it("captures the assembled compatible request without performing network I/O", async () => {
		const f = fixture()
		const result = (await modelSettingsDiagnostic(
			f.controller as never,
			"previewConfiguredModelRequest",
			JSON.stringify({ pick: { modelId: "m", levelId: "default" }, expectedRevision: 0 }),
			true,
		)) as { exact: boolean; request: { body: Record<string, unknown> } }
		expect(result.exact).toBe(true)
		expect(result.request.body).toMatchObject({ model: "test", custom: "value" })
		expect(result.request.body).not.toHaveProperty("reasoning_effort")
	})
})

const KEY_LINES = ["authorization", "api-key", "ocp-apim-subscription-key"]
describe("where the list and test send a compatible key", () => {
	const ref = "settings:v1:connection:c:apiKey"
	const keyLines = async (
		operation: "testConnection" | "discoverConnectionModels" | "detectConfiguredModel",
		baseUrl: string,
		keyHeader?: string,
	) => {
		const { controller, settings, state } = fixture()
		const connection = settings.connections[0]
		if (connection.kind !== "openai-compatible") throw new Error("expected a compatible connection")
		connection.baseUrl = baseUrl
		connection.auth = { kind: "keychain", secretRef: ref }
		if (keyHeader) connection.keyHeader = keyHeader
		await state.connectionSecrets.set(ref, "the-key")
		transport.mockResolvedValueOnce(Response.json({ data: [] }))
		await modelSettingsDiagnostic(
			controller as never,
			operation,
			JSON.stringify(
				operation === "detectConfiguredModel"
					? { expectedRevision: settings.revision, pick: { modelId: "m", levelId: "default" } }
					: { expectedRevision: settings.revision, connectionId: "c" },
			),
			true,
		)
		const [, init] = transport.mock.calls.at(-1)!
		const headers = new Headers(init.headers)
		return Object.fromEntries(KEY_LINES.flatMap((name) => (headers.has(name) ? [[name, headers.get(name)]] : [])))
	}
	it.each([
		"testConnection",
		"discoverConnectionModels",
		"detectConfiguredModel",
	] as const)("%s sends api-key to an Azure host, as its requests do", async (operation) => {
		expect(await keyLines(operation, "https://contoso.openai.azure.com/openai/v1")).toEqual({
			authorization: "Bearer the-key",
			"api-key": "the-key",
		})
	})
	it.each(["testConnection", "detectConfiguredModel"] as const)("%s still sends Bearer alone elsewhere", async (operation) => {
		expect(await keyLines(operation, "https://gateway.test/v1")).toEqual({ authorization: "Bearer the-key" })
		expect(await keyLines(operation, "https://acme.azure-api.net/team/openai")).toEqual({ authorization: "Bearer the-key" })
	})
	it.each(["testConnection", "detectConfiguredModel"] as const)("%s sends a key header alone", async (operation) => {
		expect(await keyLines(operation, "https://acme.azure-api.net/team/openai", "Ocp-Apim-Subscription-Key")).toEqual({
			"ocp-apim-subscription-key": "the-key",
		})
	})
})

describe("request preview headers", () => {
	it("sends the organization's locked values but keeps them redacted", async () => {
		const f = fixture()
		f.state.getRemoteConfigSettings = () =>
			({ openAiBaseUrl: "https://managed.invalid/v1", openAiHeaders: { "X-Org": "org-value" } }) as never
		const preview = (await modelSettingsDiagnostic(
			f.controller as never,
			"previewConfiguredModelRequest",
			JSON.stringify({ expectedRevision: f.settings.revision, pick: { modelId: "m", levelId: "default" } }),
			true,
		)) as { exact: boolean; request?: { url: string; headers: Record<string, string> } }
		expect(preview.exact).toBe(true)
		expect(preview.request?.url).toContain("managed.invalid")
		expect(preview.request?.headers["x-org"]).toBe("[redacted]")
		expect(JSON.stringify(preview)).not.toContain("org-value")
	})
	it("shows every line, masking anything sensitive or secret", async () => {
		const f = fixture()
		const connection = f.settings.connections[0]
		const secretRef = "settings:v1:connection:c:header-h2"
		connection.auth = { kind: "keychain", secretRef: "settings:v1:connection:c:apiKey" }
		connection.headers = [
			{ id: "h1", name: "X-Team", storage: "plain", value: "platform" },
			{ id: "h2", name: "X-Locked", storage: "secret", secretRef },
			{ id: "h3", name: "X-Api-Key", storage: "plain", value: "typed-into-a-plain-box" },
		]
		await f.state.connectionSecrets.set("settings:v1:connection:c:apiKey", "sk-preview-secret")
		await f.state.connectionSecrets.set(secretRef, "locked-secret")
		const result = (await modelSettingsDiagnostic(
			f.controller as never,
			"previewConfiguredModelRequest",
			JSON.stringify({ pick: { modelId: "m", levelId: "default" }, expectedRevision: 0 }),
			true,
		)) as { exact: boolean; request: { headers: Record<string, string> } }
		expect(result.exact).toBe(true)
		expect(result.request.headers).toMatchObject({
			authorization: "[redacted]",
			"x-team": "platform",
			"x-locked": "[redacted]",
			"x-api-key": "[redacted]",
		})
		const wire = JSON.stringify(result)
		for (const secret of ["sk-preview-secret", "locked-secret", "typed-into-a-plain-box"]) expect(wire).not.toContain(secret)
	})
})

describe("native and revision diagnostics", () => {
	it.each([
		[401, "auth"],
		[403, "auth"],
		[404, "no-list"],
		[405, "no-list"],
		[500, "network"],
	] as const)("tests native Anthropic over transport: %s", async (code, status) => {
		const f = fixture()
		f.settings.connections[0] = {
			id: "c",
			name: "Native",
			kind: "provider",
			providerId: "anthropic",
			baseUrl: null,
			headers: [],
			auth: { kind: "keychain", secretRef: "settings:v1:connection:c:apiKey" },
			defaults: {},
			requestTimeoutMs: null,
			options: {},
			secretRefs: {},
		}
		await f.state.connectionSecrets.set("settings:v1:connection:c:apiKey", "private-test-key")
		transport.mockResolvedValueOnce(new Response("private response", { status: code, headers: { "X-Secret": "private" } }))
		const result = await modelSettingsDiagnostic(
			f.controller as never,
			"testConnection",
			JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
			true,
		)
		expect(result).toMatchObject({ status })
		expect(JSON.stringify(result)).not.toContain("private")
		const [url, init] = transport.mock.calls.at(-1)!
		expect(url).toBe("https://api.anthropic.com/v1/models")
		expect(new Headers(init.headers).get("x-api-key")).toBe("private-test-key")
	})
	it("returns native discovered IDs and separates connection failure from a maintained catalog", async () => {
		const f = fixture()
		f.settings.connections[0] = {
			id: "c",
			name: "Native",
			kind: "provider",
			providerId: "anthropic",
			baseUrl: null,
			headers: [],
			auth: { kind: "none" },
			defaults: {},
			requestTimeoutMs: null,
			options: {},
			secretRefs: {},
		}
		transport.mockResolvedValueOnce(Response.json({ data: [{ id: "claude-test" }] }))
		expect(
			await modelSettingsDiagnostic(
				f.controller as never,
				"testConnection",
				JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
				true,
			),
		).toMatchObject({ status: "ok", models: [{ upstreamId: "claude-test" }] })
		transport.mockRejectedValueOnce(new Error("private transport details"))
		expect(
			await modelSettingsDiagnostic(
				f.controller as never,
				"testConnection",
				JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
				true,
			),
		).toEqual({ status: "network", models: [] })
	})
	it("detects compatible endpoint limits without persisting them or changing overrides", async () => {
		const f = fixture()
		transport.mockResolvedValueOnce(
			Response.json({
				context_length: 64000,
				max_output_tokens: 8000,
				max_input_tokens: 56000,
				headers: { secret: "private" },
			}),
		)
		const result = await modelSettingsDiagnostic(
			f.controller as never,
			"detectConfiguredModel",
			JSON.stringify({ pick: { modelId: "m", levelId: "default" }, expectedRevision: 0 }),
			true,
		)
		expect(result).toMatchObject({
			source: "detected",
			metadata: { contextWindow: 64000, maxOutputTokens: 8000, maxInputTokens: 56000 },
		})
		expect(f.settings.models[0].overrides).toEqual({ extraBody: { custom: "value" } })
		expect(JSON.stringify(result)).not.toContain("private")
	})
	it("aborts an in-flight discovery transport and drops its result after a committed mutation", async () => {
		const f = fixture()
		let started!: () => void
		const ready = new Promise<void>((resolve) => {
			started = resolve
		})
		let signal: AbortSignal | undefined
		transport.mockImplementationOnce(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					signal = init.signal
					started()
					signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				}),
		)
		const request = modelSettingsDiagnostic(
			f.controller as never,
			"discoverConnectionModels",
			JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
			true,
		)
		const refusal = expect(request).rejects.toThrow("Settings changed")
		await ready
		cancelModelSettingsDiagnostics(f.state)
		expect(signal!.aborted).toBe(true)
		await refusal
	})
})

it("does not invent a listing endpoint for a native provider with a custom base URL", async () => {
	const f = fixture()
	f.settings.connections[0] = {
		id: "c",
		name: "Native",
		auth: { kind: "none" },
		headers: [],
		defaults: {},
		requestTimeoutMs: null,
		kind: "provider",
		providerId: "bedrock",
		options: {},
		secretRefs: {},
		baseUrl: "https://example.invalid",
	} as never
	transport.mockClear()
	expect(
		await modelSettingsDiagnostic(
			f.controller as never,
			"discoverConnectionModels",
			JSON.stringify({ connectionId: "c", expectedRevision: 0 }),
			true,
		),
	).toEqual({ status: "no-list", manualEntry: true, models: [] })
	expect(transport).not.toHaveBeenCalled()
})

describe("Azure Anthropic diagnostics", () => {
	it("previews an API Management gateway's /anthropic connection as a Messages request, not /responses", async () => {
		const { controller, settings, state } = fixture()
		const connection = settings.connections[0]
		Object.assign(connection, {
			baseUrl: "https://corp.azure-api.net/ant/anthropic",
			keyHeader: "Ocp-Apim-Subscription-Key",
			auth: { kind: "keychain", secretRef: "settings:v1:connection:c:apiKey" },
		})
		await state.connectionSecrets.set("settings:v1:connection:c:apiKey", "test-key")
		const preview = (await modelSettingsDiagnostic(
			controller as never,
			"previewConfiguredModelRequest",
			JSON.stringify({ pick: { modelId: "m", levelId: "default" }, expectedRevision: settings.revision }),
			true,
		)) as { request?: { url: string; headers: Record<string, string>; body: Record<string, unknown> } }
		expect(preview.request?.url).toBe("https://corp.azure-api.net/ant/anthropic/v1/messages")
		expect(preview.request?.url).not.toContain("/responses")
		expect(preview.request?.url).not.toContain("api-version")
		expect(Object.keys(preview.request?.headers ?? {}).map((name) => name.toLowerCase())).toEqual(
			expect.arrayContaining(["x-api-key", "api-key", "ocp-apim-subscription-key", "anthropic-version"]),
		)
		expect(preview.request?.body).toHaveProperty("messages")
		expect(preview.request?.body).not.toHaveProperty("input")
		expect(JSON.stringify(preview)).not.toContain("test-key")
	})

	it.each([
		"testConnection",
		"discoverConnectionModels",
	] as const)("%s uses Anthropic headers without api-version", async (operation) => {
		const { controller, settings, state } = fixture()
		const connection = settings.connections[0]
		Object.assign(connection, {
			baseUrl: "https://r.services.ai.azure.com/anthropic/v1/messages",
			azureApiVersion: "2025-04-01-preview",
			keyHeader: "api-key",
			auth: { kind: "keychain", secretRef: "settings:v1:connection:c:apiKey" },
		})
		await state.connectionSecrets.set("settings:v1:connection:c:apiKey", "test-key")
		transport.mockReset()
		transport.mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }))
		await modelSettingsDiagnostic(
			controller as never,
			operation,
			JSON.stringify({ connectionId: "c", expectedRevision: settings.revision }),
			true,
		)
		const [url, init] = transport.mock.calls[0]
		expect(String(url)).toBe("https://r.services.ai.azure.com/anthropic/v1/models")
		const headers = new Headers(init.headers)
		expect(headers.get("x-api-key")).toBe("test-key")
		expect(headers.get("api-key")).toBe("test-key")
		expect(headers.get("anthropic-version")).toBe("2023-06-01")
		expect(headers.has("authorization")).toBe(false)
	})
})
