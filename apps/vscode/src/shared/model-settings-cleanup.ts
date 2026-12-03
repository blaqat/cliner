import { type CompatibleConnection, MODEL_ID_NEEDED, type ModelRow, type ModelSettings } from "./model-settings"

/** Azure's own hosts, the same list the SDK sends `api-key` to. */
const AZURE_HOSTS = [".openai.azure.com", ".cognitiveservices.azure.com", ".services.ai.azure.com"]
const ENDPOINT = /\/(chat\/completions|responses|completions)$/

const isAzureHost = (host: string) => AZURE_HOSTS.some((suffix) => host.toLowerCase().endsWith(suffix))

export type CleanedBaseUrl = {
	baseUrl: string
	/** A version the URL carried, for a connection that has none. */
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
 * the v1 path, which serves every deployment with no version to keep current. Anything else is left as it is.
 */
export function cleanBaseUrl(baseUrl: string): CleanedBaseUrl {
	let url: URL
	try {
		url = new URL(baseUrl)
	} catch {
		return { baseUrl }
	}
	const path = url.pathname.replace(/\/+$/, "")
	const version = url.searchParams.get("api-version")?.trim() || undefined
	const at = /^(.*?)\/openai(\/.*)?$/.exec(path)
	const result: CleanedBaseUrl = { baseUrl }
	let next: string
	if (at) {
		const rest = at[2] ?? ""
		const deployment = /^\/deployments\/([^/]+)/.exec(rest)?.[1]
		if (deployment) {
			result.deployment = decodeURIComponent(deployment)
		}
		if (isAzureHost(url.hostname) && rest && rest !== "/v1") {
			next = `${url.origin}${at[1]}/openai/v1`
			result.clearApiVersion = true
		} else {
			next = `${url.origin}${at[1]}/openai${/^\/v1(\/|$)/.test(rest) ? "/v1" : ""}`
			if (version) {
				result.apiVersion = version
			}
		}
	} else {
		const params = new URLSearchParams(url.search)
		params.delete("api-version")
		const query = params.toString()
		next = `${url.origin}${path.replace(ENDPOINT, "")}${query ? `?${query}` : ""}`
		if (version) {
			result.apiVersion = version
		}
	}
	// A trailing slash alone isn't worth rewriting what someone typed.
	if (next !== baseUrl.replace(/\/+$/, "") || result.apiVersion || result.deployment) {
		result.baseUrl = next
	}
	return result
}

/** The connection with its base URL cleaned and its API on Responses. Undefined when nothing changes. */
export function cleanCompatibleConnection(
	connection: CompatibleConnection,
): { connection: CompatibleConnection; deployment?: string } | undefined {
	const next: CompatibleConnection = { ...connection, apiFormat: "responses" }
	let deployment: string | undefined
	if (connection.baseUrl) {
		const cleaned = cleanBaseUrl(connection.baseUrl)
		next.baseUrl = cleaned.baseUrl
		deployment = cleaned.deployment
		if (cleaned.clearApiVersion) {
			next.azureApiVersion = null
			// As a pasted Azure URL does: the key goes in api-key, which Azure's own hosts always take.
			if (!connection.keyHeader && !connection.headers.some((header) => header.name.toLowerCase() === "api-key")) {
				next.keyHeader = "api-key"
			}
		} else if (cleaned.apiVersion && !connection.azureApiVersion) {
			next.azureApiVersion = cleaned.apiVersion
		}
	}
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
