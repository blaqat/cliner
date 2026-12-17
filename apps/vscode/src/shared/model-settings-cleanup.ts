import {
	type ApiFormat,
	type CompatibleConnection,
	type Connection,
	MODEL_ID_NEEDED,
	type ModelRow,
	type ModelSettings,
} from "./model-settings"

/** Azure's own hosts, the same list the SDK sends `api-key` to. */
const AZURE_HOSTS = [".openai.azure.com", ".cognitiveservices.azure.com", ".services.ai.azure.com"]
const ENDPOINT = /\/(chat\/completions|responses|completions)$/

export const isAzureHost = (host: string) => AZURE_HOSTS.some((suffix) => host.toLowerCase().endsWith(suffix))

/** Azure API Management gateways, which often front Foundry's Claude endpoints under a path of their own. */
const isAzureGatewayHost = (host: string) => host.toLowerCase().endsWith(".azure-api.net")

/**
 * Azure-hosted Claude uses Messages, on Azure's own hosts or behind an API Management gateway
 * (`https://x.azure-api.net/ant/anthropic`), including endpoints below a gateway path prefix.
 */
export function azureAnthropicBaseUrl(baseUrl: string | null | undefined): string | undefined {
	try {
		const url = new URL(baseUrl?.trim() ?? "")
		if (!["https:", "http:"].includes(url.protocol) || !(isAzureHost(url.hostname) || isAzureGatewayHost(url.hostname)))
			return undefined
		const path = /^(.*?\/anthropic)(?:\/|$)/i.exec(url.pathname)?.[1]
		return path ? `${url.origin}${path}` : undefined
	} catch {
		return undefined
	}
}

/** Saved compatible connections are routed at use time, so old Azure-Claude rows need no migration. */
export function connectionProviderId(connection: Connection): string {
	if (connection.kind === "provider") return connection.providerId
	if (azureAnthropicBaseUrl(connection.baseUrl)) return "anthropic"
	return compatibleApiFormat(connection.baseUrl) === "responses" ? "openai-native" : "openai-compatible"
}

export function splitOpenAiPath(path: string) {
	const match = /^(.*?)\/openai(\/.*)?$/.exec(path)
	if (!match) return undefined
	const [, prefix, rest = ""] = match
	return { prefix, rest, v1: /^\/v1(\/|$)/.test(rest) }
}

export function findOpenAiDeployment(path: string) {
	const match = /^(.*?)\/openai\/deployments\/([^/]+)/.exec(path)
	return match && { prefix: match[1], id: match[2] }
}

export function stripCompatibleEndpoint(path: string, includeCollections = false): string {
	const endpoint = ENDPOINT.exec(path) ?? (includeCollections ? /\/(models|embeddings)$/.exec(path) : null)
	return endpoint ? path.slice(0, endpoint.index) : path
}

/**
 * The oldest `api-version` Azure's Responses API takes. A version picked for Chat Completions is older, and
 * Responses answers it with a 400 or 404.
 */
const OLDEST_RESPONSES_VERSION = "2025-03-01"
/** What an older version becomes. The same one the form suggests. */
export const RESPONSES_API_VERSION = "2025-04-01-preview"

/** A dated version older than Responses takes. Anything not shaped like a date is someone's own choice. */
export function isPreResponsesApiVersion(version: string | null | undefined): boolean {
	const date = /^(\d{4}-\d{2}-\d{2})(?:-preview)?$/.exec(version?.trim() ?? "")?.[1]
	return !!date && date < OLDEST_RESPONSES_VERSION
}

/** A version Responses takes: an older dated one moves to {@link RESPONSES_API_VERSION}. */
export function responsesApiVersion(version: string): string {
	return isPreResponsesApiVersion(version) ? RESPONSES_API_VERSION : version.trim()
}

/**
 * Azure AI Foundry's serverless models (`<name>.services.ai.azure.com/models`) serve Llama, DeepSeek and the
 * like on Chat Completions only. Left exactly as they are until it's settled how those connect.
 */
const isFoundryModels = (url: URL) =>
	url.hostname.toLowerCase().endsWith(".services.ai.azure.com") && /^\/models(\/|$)/.test(url.pathname)

/**
 * The API a compatible connection talks, decided by its base URL; there's no setting. OpenAI and Azure
 * (Azure's hosts, API Management gateways, and any gateway with an /openai segment in its path) use Responses.
 * Every other server (DeepSeek, Gemini, Mistral, Ollama, LM Studio, vLLM, Foundry's /models) uses Chat,
 * which nearly all of them speak and few speak Responses. No base URL means OpenAI itself.
 */
export function compatibleApiFormat(baseUrl: string | null | undefined): ApiFormat {
	const text = baseUrl?.trim()
	if (!text) return "responses"
	let url: URL
	try {
		url = new URL(text)
	} catch {
		return "chat"
	}
	if (isFoundryModels(url)) return "chat"
	const host = url.hostname.toLowerCase()
	if (
		host === "api.openai.com" ||
		host.endsWith(".openai.azure.com") ||
		host.endsWith(".cognitiveservices.azure.com") ||
		host.endsWith(".azure-api.net")
	)
		return "responses"
	// A gateway in front of Azure keeps its /openai segment, sometimes under a prefix of its own.
	return /(^|\/)openai(\/|$)/i.test(url.pathname) ? "responses" : "chat"
}

export type CleanedBaseUrl = {
	baseUrl: string
	/** The version to save: one the URL carried for a connection that has none, or a newer one for a version Responses refuses. */
	apiVersion?: string
	/**
	 * Moved to Azure's v1 path, which takes no version (so one saved would only mislead) and is where a
	 * pasted Azure URL goes too.
	 */
	clearApiVersion?: boolean
	/** The deployment the URL named. Requests sent it as the model. */
	deployment?: string
}

/**
 * Every compatible connection talks Responses, and the SDK builds each request path itself: `<base>/responses`,
 * Azure's `<prefix>/openai/responses?api-version=…`, or the versionless `<prefix>/openai/v1/responses`. So a base
 * URL stops at `/openai` (or `/openai/v1`), never a deployment, an endpoint or a query. Azure's own hosts go to
 * the v1 path, which serves every deployment with no version to keep current; they stay put only with a
 * version Responses takes. Anywhere else, a version older than Responses takes is moved up. `savedVersion` is
 * the connection's own, which wins over one in the URL. Anything else is left as it is.
 */
export function cleanBaseUrl(baseUrl: string, savedVersion?: string | null): CleanedBaseUrl {
	let url: URL
	try {
		url = new URL(baseUrl)
	} catch {
		return { baseUrl }
	}
	const anthropic = azureAnthropicBaseUrl(baseUrl)
	if (anthropic) return { baseUrl: anthropic, clearApiVersion: true }
	if (isFoundryModels(url)) {
		return { baseUrl }
	}
	const path = url.pathname.replace(/\/+$/, "")
	const urlVersion = url.searchParams.get("api-version")?.trim() || undefined
	const saved = savedVersion?.trim() || undefined
	const at = splitOpenAiPath(path)
	const deployment = findOpenAiDeployment(path)
	const result: CleanedBaseUrl = { baseUrl }
	/** The version requests would send, moved up when Responses refuses it. */
	const keepVersion = () => {
		if (saved ? isPreResponsesApiVersion(saved) : urlVersion) {
			result.apiVersion = responsesApiVersion(saved ?? urlVersion!)
		}
	}
	let next: string
	if (isAzureHost(url.hostname) && (at || path === "")) {
		const { prefix, rest } = at ?? { prefix: "", rest: "" }
		if (deployment?.prefix === prefix) {
			result.deployment = decodeURIComponent(deployment.id)
		}
		const version = saved ?? urlVersion
		if (rest || isPreResponsesApiVersion(version)) {
			next = `${url.origin}${prefix}/openai/v1`
			// Already on v1 with no version, there's nothing to clear.
			if (rest !== "/v1" || version) {
				result.clearApiVersion = true
			}
		} else {
			next = path === "" ? url.origin : `${url.origin}${prefix}/openai`
			keepVersion()
		}
	} else if (at) {
		if (deployment?.prefix === at.prefix) {
			result.deployment = decodeURIComponent(deployment.id)
		}
		next = `${url.origin}${at.prefix}/openai${at.v1 ? "/v1" : ""}`
		keepVersion()
	} else {
		const params = new URLSearchParams(url.search)
		params.delete("api-version")
		const query = params.toString()
		next = `${url.origin}${stripCompatibleEndpoint(path)}${query ? `?${query}` : ""}`
		keepVersion()
	}
	// A trailing slash alone isn't worth rewriting what someone typed.
	if (next !== baseUrl.replace(/\/+$/, "") || result.apiVersion || result.deployment || result.clearApiVersion) {
		result.baseUrl = next
	}
	return result
}

/**
 * The connection with its base URL cleaned and its API on Responses. Undefined when nothing changes.
 * `keepBaseUrl` leaves the base URL, version and key header alone, for an organization that sets them.
 */
export function cleanCompatibleConnection(
	connection: CompatibleConnection,
	options: { keepBaseUrl?: boolean } = {},
): { connection: CompatibleConnection; deployment?: string } | undefined {
	const next: CompatibleConnection = { ...connection }
	let deployment: string | undefined
	if (connection.baseUrl && !options.keepBaseUrl) {
		const cleaned = cleanBaseUrl(connection.baseUrl, connection.azureApiVersion)
		next.baseUrl = cleaned.baseUrl
		deployment = cleaned.deployment
		if (cleaned.clearApiVersion) {
			next.azureApiVersion = null
			// As a pasted Azure URL does: the key goes in api-key, which Azure's own hosts always take.
			if (
				!azureAnthropicBaseUrl(next.baseUrl) &&
				!connection.keyHeader &&
				!connection.headers.some((header) => header.name.toLowerCase() === "api-key")
			) {
				next.keyHeader = "api-key"
			}
		} else if (cleaned.apiVersion) {
			next.azureApiVersion = cleaned.apiVersion
		}
	}
	// Kept in step with the URL for anything that still reads it; requests decide from the URL alone.
	next.apiFormat = compatibleApiFormat(next.baseUrl)
	if (connection.defaults.apiFormat !== undefined) {
		const { apiFormat: _chat, ...defaults } = connection.defaults
		next.defaults = defaults
	}
	const changed =
		next.apiFormat !== connection.apiFormat ||
		next.baseUrl !== connection.baseUrl ||
		next.azureApiVersion !== connection.azureApiVersion ||
		next.keyHeader !== connection.keyHeader ||
		next.defaults !== connection.defaults
	return changed ? { connection: next, ...(deployment ? { deployment } : {}) } : undefined
}

/**
 * The one-time move to Responses everywhere, with base URLs cleaned. A deployment that was in a base URL is
 * what every model on that connection was sent as, so those models take it as their ID and keep their old ID
 * as their name and as the catalog model they run, so nothing they send or show changes.
 */
export function cleanUpCompatibleConnections(settings: ModelSettings): boolean {
	let changed = false
	settings.connections = settings.connections.map((connection) => {
		if (connection.kind !== "openai-compatible") {
			return connection
		}
		const cleaned = cleanCompatibleConnection(connection)
		if (!cleaned) {
			return connection
		}
		changed = true
		const deployment = cleaned.deployment
		if (deployment) {
			settings.models = settings.models.map((row): ModelRow => {
				if (row.connectionId !== connection.id || row.upstreamId === deployment) {
					return row
				}
				if (row.upstreamId === MODEL_ID_NEEDED) {
					return { ...row, upstreamId: deployment }
				}
				return {
					...row,
					upstreamId: deployment,
					name: row.name || row.upstreamId,
					catalogModelId: row.catalogModelId ?? row.upstreamId,
				}
			})
		}
		return cleaned.connection
	})
	settings.models = settings.models.map((row) => {
		if (row.overrides.apiFormat === undefined) {
			return row
		}
		changed = true
		const { apiFormat: _chat, ...overrides } = row.overrides
		return { ...row, overrides }
	})
	return changed
}

const O_SERIES = /(^|[^a-z0-9])o[134](?=$|[^a-z0-9])/
const GPT5_AND_LATER = /(^|[^a-z0-9])gpt-?[5-9](?=$|[^a-z0-9])/

/** OpenAI's reasoning models (GPT-5 and later, the o-series) refuse a temperature. Same test as the SDK's. */
export function refusesTemperature(...modelIds: Array<string | undefined>): boolean {
	return modelIds.some((id) => {
		const normalized = id?.trim().toLowerCase()
		return !!normalized && (O_SERIES.test(normalized) || GPT5_AND_LATER.test(normalized))
	})
}
