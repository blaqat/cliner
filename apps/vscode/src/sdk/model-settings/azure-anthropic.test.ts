import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { createHandler } from "@cline/llms"
import { createCompatibleConnection, createDefaultModelSettings, type ModelValues } from "@shared/model-settings"
import {
	azureAnthropicBaseUrl,
	cleanBaseUrl,
	cleanCompatibleConnection,
	connectionProviderId,
} from "@shared/model-settings-cleanup"
import { afterEach, describe, expect, it, vi } from "vitest"
import { InMemoryConnectionSecretStore } from "./connection-secret-store"
import { resolveConnectionConfig } from "./request-adapter"
import { configuredProviderConfig } from "./runtime-config"

const transport = vi.hoisted(() => vi.fn())
vi.mock("@/shared/net", () => ({ fetch: transport }))
afterEach(() => transport.mockReset())

const base = "https://resource.services.ai.azure.com/ant/anthropic"
const modelId = "claude-sonnet-4-5"
function fixture(overrides: Partial<ModelValues> = {}) {
	const connection = createCompatibleConnection("azure")
	Object.assign(connection, {
		baseUrl: `${base}/v1/messages?api-version=2024-06-01`,
		apiFormat: "responses",
		azureApiVersion: "2025-04-01-preview",
		keyHeader: "api-key",
		auth: { kind: "environment", variable: "TEST_KEY" },
	})
	const settings = createDefaultModelSettings()
	settings.connections.push(connection)
	settings.models.push({
		id: "claude",
		connectionId: connection.id,
		upstreamId: modelId,
		name: "Claude",
		kind: "chat",
		overrides,
		providerOptions: {},
	})
	const deps = { secrets: new InMemoryConnectionSecretStore(), environment: { TEST_KEY: "fake-test-key" } }
	const pick = { modelId: "claude", levelId: "default" }
	return { connection, settings, deps, pick }
}

async function send(config: Parameters<typeof createHandler>[0]) {
	try {
		for await (const _chunk of createHandler(config).createMessage("System", [{ role: "user", content: "Hello" }])) {
			// The test transport answers 400; only the outgoing request is under test.
		}
	} catch {
		// Assert a request reached the transport at each call site.
	}
}

describe("Anthropic on Azure", () => {
	it.each([
		".services.ai.azure.com",
		".cognitiveservices.azure.com",
		".openai.azure.com",
		".azure-api.net",
	])("detects and normalizes %s including a prefix", (host) => {
		for (const suffix of ["", "/", "/v1", "/v1/", "/v1/messages", "/v1/messages/"]) {
			const url = `https://resource${host}/ant/anthropic${suffix}?api-version=2024-06-01`
			const canonical = `https://resource${host}/ant/anthropic`
			expect(azureAnthropicBaseUrl(url)).toBe(canonical)
			expect(cleanBaseUrl(url, "2024-06-01")).toEqual({ baseUrl: canonical, clearApiVersion: true })
		}
	})

	it.each([
		null,
		"invalid",
		"https://resource.services.ai.azure.com/models",
		"https://resource.openai.azure.com/openai/v1",
		"https://resource.services.ai.azure.com/anthropic-proxy",
		"https://resource.services.ai.azure.com.evil.test/anthropic",
		"https://gateway.test/anthropic",
	])("does not guess Anthropic for %s", (url) => {
		expect(azureAnthropicBaseUrl(url)).toBeUndefined()
	})

	it("repairs saved compatible settings without replacing the connection, models or key", async () => {
		const { connection, deps } = fixture()
		const cleaned = cleanCompatibleConnection(connection)?.connection
		expect(cleaned).toMatchObject({
			id: "azure",
			kind: "openai-compatible",
			baseUrl: base,
			azureApiVersion: null,
			auth: connection.auth,
		})
		expect(connectionProviderId(connection)).toBe("anthropic")
		const config = await resolveConnectionConfig(connection, deps)
		expect(config).toMatchObject({
			providerId: "anthropic",
			baseUrl: `${base}/v1`,
			apiKeyEnv: [],
			headers: { "x-api-key": "fake-test-key", "api-key": "fake-test-key" },
		})
		expect(config.options).not.toHaveProperty("apiVersion")
	})

	it("routes an API Management gateway's /anthropic path to Messages, with its own key header too", async () => {
		const { connection, settings, deps, pick } = fixture()
		connection.baseUrl = "https://corp.azure-api.net/ant/anthropic"
		connection.keyHeader = "Ocp-Apim-Subscription-Key"
		expect(connectionProviderId(connection)).toBe("anthropic")
		const config = await resolveConnectionConfig(connection, deps)
		expect(config).toMatchObject({
			providerId: "anthropic",
			baseUrl: "https://corp.azure-api.net/ant/anthropic/v1",
			headers: {
				"x-api-key": "fake-test-key",
				"api-key": "fake-test-key",
				"Ocp-Apim-Subscription-Key": "fake-test-key",
			},
		})
		expect(config.options).not.toHaveProperty("apiVersion")
		const runtime = await configuredProviderConfig(settings, pick, deps)
		expect(runtime).toMatchObject({ providerId: "anthropic", baseUrl: "https://corp.azure-api.net/ant/anthropic/v1" })
	})

	it("builds a native Anthropic runtime config with the entered model id", async () => {
		const { settings, deps, pick } = fixture()
		const config = await configuredProviderConfig(settings, pick, deps)
		expect(config).toMatchObject({ providerId: "anthropic", modelId, baseUrl: `${base}/v1` })
		expect(config.routingProviderId).toBeUndefined()
		expect(config.azure).toBeUndefined()
		expect(config.settingsRequestIntent).toBeDefined()
	})

	it("sends POST /anthropic/v1/messages and dual keys through a local HTTP server", async () => {
		const received: Array<{
			method: string | undefined
			path: string | undefined
			headers: Record<string, unknown>
			body: Record<string, unknown>
		}> = []
		const server = createServer(async (req, res) => {
			let body = ""
			for await (const chunk of req) body += chunk
			received.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(body) })
			res.writeHead(400, { "content-type": "application/json" })
			res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "test capture" } }))
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		try {
			const port = (server.address() as AddressInfo).port
			transport.mockImplementation((url, init) => {
				// Keep the Azure URL for detection, but send only to the loopback mock server.
				const path = new URL(String(url))
				return globalThis.fetch(`http://127.0.0.1:${port}${path.pathname}${path.search}`, init)
			})
			const { connection, settings, deps, pick } = fixture()
			connection.baseUrl = "https://resource.services.ai.azure.com/anthropic/v1/messages"
			await send(await configuredProviderConfig(settings, pick, deps))
			expect(received).toHaveLength(1)
			expect(received[0]).toMatchObject({
				method: "POST",
				path: "/anthropic/v1/messages",
				headers: { "x-api-key": "fake-test-key", "api-key": "fake-test-key", "anthropic-version": "2023-06-01" },
				body: {
					model: modelId,
					stream: true,
					system: [{ type: "text", text: "System" }],
					messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
				},
			})
			expect(received[0].body).not.toHaveProperty("input")
		} finally {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		}
	})

	it("keeps the Azure OpenAI request config, Responses path and version", async () => {
		const { connection, settings, deps, pick } = fixture()
		connection.baseUrl = "https://resource.openai.azure.com/openai"
		const config = await resolveConnectionConfig(connection, deps)
		expect(config).toMatchObject({
			providerId: "openai-native",
			baseUrl: connection.baseUrl,
			headers: { "api-key": "fake-test-key" },
			options: { apiVersion: "2025-04-01-preview" },
		})
		expect(config.headers).not.toHaveProperty("x-api-key")
		const runtime = await configuredProviderConfig(settings, pick, deps)
		expect(runtime).toMatchObject({
			providerId: "openai-compatible",
			routingProviderId: "openai-native",
			azure: { apiVersion: "2025-04-01-preview", useIdentity: false },
		})
		transport.mockResolvedValue(new Response("{}", { status: 400 }))
		await send(runtime)
		expect(transport).toHaveBeenCalledTimes(1)
		expect(String(transport.mock.calls[0][0])).toBe(
			"https://resource.openai.azure.com/openai/responses?api-version=2025-04-01-preview",
		)
	})

	it("keeps reasoning, thinking budget, tools, images and caching on the normal Anthropic path", async () => {
		transport.mockImplementation(
			async () => new Response(JSON.stringify({ error: { message: "test capture" } }), { status: 400 }),
		)
		const { connection, settings, deps } = fixture({
			reasoning: "yes",
			thinkingBudgetTokens: 2048,
			maxOutputTokens: 8192,
			images: "yes",
			tools: "yes",
			promptCache: "yes",
			levels: [{ id: "high", label: "High", rank: 1, request: { kind: "effort", value: "high" } }],
		})
		settings.models[0].upstreamId = "claude-sonnet-4-5-20250929"
		const messages = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Hello" },
					{ type: "image", mediaType: "image/png", data: "AAAA" },
				],
			},
		]
		const tools = [{ name: "read_file", description: "Read", inputSchema: { type: "object", properties: {} } }]
		async function capture() {
			transport.mockClear()
			const config = await configuredProviderConfig(settings, { modelId: "claude", levelId: "high" }, deps)
			try {
				for await (const _chunk of createHandler(config).createMessage("System", messages as never, tools as never)) {
				}
			} catch {}
			expect(transport).toHaveBeenCalledTimes(1)
			return JSON.parse(String(transport.mock.calls[0][1].body))
		}
		const azureBody = await capture()
		const { apiFormat: _format, azureApiVersion: _version, keyHeader: _header, ...common } = connection
		settings.connections[0] = {
			...common,
			kind: "provider",
			providerId: "anthropic",
			baseUrl: "https://native.test/v1",
			options: {},
			secretRefs: {},
		} as never
		const nativeBody = await capture()
		expect(azureBody).toEqual(nativeBody)
		expect(azureBody.thinking).toMatchObject({ type: "enabled", budget_tokens: 2048 })
		expect(azureBody.tools[0].name).toBe("read_file")
		expect(azureBody.messages[0].content.some((c: { type: string }) => c.type === "image")).toBe(true)
	})
})
