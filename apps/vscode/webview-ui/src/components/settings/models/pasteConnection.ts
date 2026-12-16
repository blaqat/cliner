import {
	azureAnthropicBaseUrl,
	findOpenAiDeployment,
	isAzureHost,
	responsesApiVersion,
	splitOpenAiPath,
	stripCompatibleEndpoint,
} from "@shared/model-settings-cleanup"

const KEY_HEADERS = ["authorization", "api-key", "x-api-key", "ocp-apim-subscription-key"]
const SKIPPED_HEADERS = ["content-type", "accept", "user-agent", "content-length"]
const ENV_REF = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/

export const isAzureOpenAiHost = (url: string | null | undefined) => {
	try {
		return !azureAnthropicBaseUrl(url) && isAzureHost(new URL(url ?? "").hostname)
	} catch {
		return false
	}
}

/** What a pasted URL or curl command says about a connection. Nothing is sent to read it. */
export type PastedConnection = {
	kind: "azure-anthropic" | "azure" | "apim" | "openai" | "gateway"
	baseUrl: string
	/** A version to set, null to clear one, undefined to leave it. */
	azureApiVersion?: string | null
	/** Where the key goes. Undefined leaves it. */
	keyHeader?: string | null
	key?: { value: string } | { variable: string }
	headers: { name: string; value: string }[]
	/** A deployment in the URL, or the model a curl body names. */
	model?: string
	/** More than a plain base URL: a curl command, or a URL with an endpoint, deployment or version in it. */
	rich: boolean
	/** Parts of the plain sentence saying what was read. */
	notes: string[]
}

const curlHeaders = (text: string) => {
	const found: { name: string; value: string }[] = []
	const pattern = /(?:-H|--header)\s+(?:"([^"]*)"|'([^']*)')/g
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		const line = match[1] ?? match[2] ?? ""
		const at = line.indexOf(":")
		if (at > 0) {
			found.push({ name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() })
		}
	}
	return found
}

const readKey = (value: string): PastedConnection["key"] => {
	const bare = value.replace(/^Bearer\s+/i, "").trim()
	if (!bare) {
		return undefined
	}
	const reference = ENV_REF.exec(bare)
	return reference ? { variable: reference[1] } : { value: bare }
}

/** The version a pasted URL carried, moved up when it's older than Responses takes. Undefined leaves it. */
const takeVersion = (version: string | undefined, notes: string[]) => {
	if (!version) {
		return undefined
	}
	const taken = responsesApiVersion(version)
	notes.push(
		taken === version ? `API version ${version}` : `API version ${taken}, since Responses needs it (yours was ${version})`,
	)
	return taken
}

/**
 * Reads a pasted endpoint URL (Azure, API Management, a gateway, api.openai.com) or a curl command into the
 * connection fields it names. A problem says why it can't be read; undefined is text that isn't a paste.
 */
export function readPastedConnection(text: string): PastedConnection | { problem: string } | undefined {
	const raw = text.trim()
	if (!raw) {
		return undefined
	}
	if (/^(sk-[\w-]{10,}|[a-f0-9]{32,})$/i.test(raw)) {
		return { problem: "That looks like a key. Paste it in API key below." }
	}
	const found = raw.match(/https?:\/\/[^\s"'<>\\]+/)
	if (!found) {
		return undefined
	}
	let url: URL
	try {
		url = new URL(found[0])
	} catch {
		return undefined
	}
	const curl = /^curl\b/i.test(raw) || raw !== found[0]
	const host = url.hostname.toLowerCase()
	const path = url.pathname.replace(/\/+$/, "")
	const version = url.searchParams.get("api-version") ?? undefined
	const notes: string[] = []
	const pasted: PastedConnection = { kind: "gateway", baseUrl: "", headers: [], rich: curl, notes }

	const basePath = stripCompatibleEndpoint(path, true)
	const openAiPath = splitOpenAiPath(path)
	const deployment = findOpenAiDeployment(path)
	if (deployment) {
		pasted.model = decodeURIComponent(deployment.id)
	}
	pasted.rich ||= basePath !== path || !!deployment || !!version

	const anthropicBase = azureAnthropicBaseUrl(url.toString())
	if (anthropicBase) {
		pasted.kind = "azure-anthropic"
		pasted.baseUrl = anthropicBase
		pasted.azureApiVersion = null
		pasted.keyHeader = null
		pasted.rich ||= path !== new URL(anthropicBase).pathname
		notes.push(`Anthropic on Azure (${host.split(".")[0]})`, "Anthropic Messages, no API version")
	} else if (isAzureHost(host)) {
		// One base for every deployment; the v1 path serves Chat and Responses with no version to keep current.
		pasted.kind = "azure"
		pasted.baseUrl = `${url.origin}/openai/v1`
		pasted.azureApiVersion = null
		pasted.keyHeader = "api-key"
		notes.push(`Azure OpenAI (${host.split(".")[0]})`)
		notes.push(version ? `the v1 path, which needs no API version (yours was ${version})` : "the v1 path, no API version")
	} else if (host.endsWith(".azure-api.net")) {
		pasted.kind = "apim"
		pasted.keyHeader = "Ocp-Apim-Subscription-Key"
		notes.push("Azure API Management")
		if (openAiPath) {
			const { prefix, v1 } = openAiPath
			pasted.baseUrl = `${url.origin}${prefix}/openai${v1 ? "/v1" : ""}`
			if (v1) {
				pasted.azureApiVersion = null
				notes.push("no API version")
			} else {
				pasted.azureApiVersion = takeVersion(version, notes)
			}
		} else {
			pasted.baseUrl = `${url.origin}${basePath}`
			pasted.azureApiVersion = takeVersion(version, notes)
		}
	} else if (host === "api.openai.com") {
		pasted.kind = "openai"
		pasted.baseUrl = "https://api.openai.com/v1"
		notes.push("OpenAI")
	} else {
		notes.push(`a gateway at ${url.host}`)
		pasted.baseUrl = deployment ? `${url.origin}${deployment.prefix}/openai` : `${url.origin}${basePath}`
		pasted.azureApiVersion = takeVersion(version, notes)
	}
	if (deployment) {
		notes.push("the base URL split from the deployment URL")
	}

	for (const header of curl ? curlHeaders(raw) : []) {
		const lower = header.name.toLowerCase()
		if (SKIPPED_HEADERS.includes(lower)) {
			continue
		}
		if (KEY_HEADERS.includes(lower)) {
			pasted.key = readKey(header.value) ?? pasted.key
			// Bearer is what a connection sends with no key header; Azure's own hosts get api-key either way.
			pasted.keyHeader = anthropicBase
				? null
				: lower === "authorization"
					? pasted.kind === "azure"
						? "api-key"
						: null
					: header.name
			continue
		}
		pasted.headers.push({ name: header.name, value: ENV_REF.test(header.value) ? "" : header.value })
	}
	const key = pasted.key && ("variable" in pasted.key ? `the key from $${pasted.key.variable}` : "your key")
	if (key || pasted.keyHeader) {
		notes.push(
			anthropicBase
				? `${key ?? "the key"}, sent in x-api-key and api-key`
				: pasted.keyHeader
					? `${key ?? "the key"}, sent in ${pasted.keyHeader}`
					: key!,
		)
	}
	for (const header of pasted.headers) {
		notes.push(header.value ? `header ${header.name}` : `header ${header.name} (type its value)`)
	}
	const named = raw.match(/"model"\s*:\s*"([^"]+)"/)?.[1]
	pasted.model ??= named
	if (pasted.model) {
		notes.push(`${pasted.model} as its first model`)
	}
	return pasted
}
