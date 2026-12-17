import { createGateway } from "@cline/llms"
import { toLegacyApiProvider } from "@shared/model-catalog/provider-helpers"
import {
	BASE_URL_NEEDED,
	ConnectionOptionsSchema,
	ConnectionSchema,
	createDefaultModelSettings,
	MODEL_ID_NEEDED,
	type ModelLevel,
	type ModelPick,
	ModelProviderOptionsSchema,
	type ModelRow,
	type ModelSettings,
	ModelSettingsSchema,
	type ModelValues,
	resolveModelValues,
} from "@shared/model-settings"
import { azureAnthropicBaseUrl } from "@shared/model-settings-cleanup"
import type { ModelSettingsFixTarget, ModelSettingsState } from "@shared/model-settings-state"
import { getProviderModelIdKey } from "@shared/storage/provider-keys"
import type { StateManager } from "@/core/storage/StateManager"
import { resolveConfiguredPick } from "../model-settings-resolver"
import { connectionProviderOptions } from "./provider-options"

const detectedMetadata = new WeakMap<StateManager, Map<string, { revision: number; values: Partial<ModelValues> }>>()
/** Detection suggestions are metadata, scoped to the settings revision that produced them. */
export function rememberDetectedModelMetadata(
	state: StateManager,
	modelId: string,
	revision: number,
	values: Partial<ModelValues>,
): void {
	const metadata = detectedMetadata.get(state) ?? new Map()
	metadata.set(modelId, { revision, values: structuredClone(values) })
	detectedMetadata.set(state, metadata)
	snapshots.delete(state)
}
const snapshots = new WeakMap<StateManager, { key: string; value: Promise<ModelSettingsState> }>()
export function readModelSettingsState(state: StateManager): Promise<ModelSettingsState> {
	const key = JSON.stringify([
		state.getGlobalStateKey("modelSettings")?.revision ?? 0,
		state.getRemoteConfigSettings(),
		state.getModelSettingsMigrationStatus(),
	])
	const cached = snapshots.get(state)
	if (cached?.key === key) return cached.value
	const value = buildModelSettingsState(state)
	snapshots.set(state, { key, value })
	void value.catch(() => {
		if (snapshots.get(state)?.value === value) snapshots.delete(state)
	})
	return value
}
/** A reset can leave a new store at the revision the old one had, so its projection can't be reused. */
export function forgetModelSettingsSnapshot(state: StateManager): void {
	snapshots.delete(state)
}
async function buildModelSettingsState(state: StateManager): Promise<ModelSettingsState> {
	const settings = ModelSettingsSchema.parse(state.getGlobalStateKey("modelSettings") ?? createDefaultModelSettings())
	const configuredSecrets: Record<string, boolean> = {}
	for (const c of settings.connections)
		for (const ref of connectionSecretRefs(c)) configuredSecrets[ref] = !!(await state.connectionSecrets?.get(ref))
	const effective: ModelSettingsState["effective"] = {}
	const planning: ModelSettingsState["planning"] = {}
	const availability: ModelSettingsState["availability"] = {}
	for (const row of settings.models) {
		const connection = settings.connections.find((c) => c.id === row.connectionId)!
		effective[row.id] = resolveModelValues(
			row.overrides,
			{
				...catalogModelValues(row, connection),
				...(detectedMetadata.get(state)?.get(row.id)?.revision === settings.revision
					? detectedMetadata.get(state)!.get(row.id)!.values
					: {}),
			},
			connection.defaults,
			managedModelValues(state, row, connection),
		)
		const contextWindow = effective[row.id].contextWindow.value
		planning[row.id] = { contextWindowKnown: contextWindow !== null, planningContextWindow: contextWindow ?? 128000 }
		let reason: string | undefined
		try {
			await assertConfiguredModelRequestAllowed(state, settings, { modelId: row.id, levelId: "default" })
			if (connectionSecretRefs(managedConnection(state, connection)).some((ref) => !configuredSecrets[ref]))
				reason = "Connection credentials are missing"
			if (connection.auth.kind === "environment" && !process.env[connection.auth.variable])
				reason = "Connection environment variable is empty"
		} catch (error) {
			reason = error instanceof Error ? error.message : "Model is unavailable"
		}
		availability[row.id] = {
			available: !reason,
			...(reason
				? { reason, target: flaggedFixTarget(row, connection) ?? { page: "models", connectionId: connection.id } }
				: {}),
		}
	}
	const { roles } = settings
	const backgroundUse = (use: "generate" | "commitMessages" | "titles") =>
		[roles.background.overrides[use] ?? roles.background.pick, roles.background.overrides[use] ? use : "background"] as const
	for (const [name, [pick, role]] of Object.entries({
		"role.chat": [roles.chat, "chat"],
		"role.ask": roles.ask.enabled ? [roles.ask.pick, "ask"] : [roles.chat, "chat"],
		"role.background": [roles.background.pick, "background"],
		...(roles.walkthroughAsk?.pick ? { "role.walkthroughAsk": [roles.walkthroughAsk.pick, "walkthroughAsk"] as const } : {}),
		...(roles.subagents.kind === "model" ? { "role.subagents": [roles.subagents.pick, "subagents"] } : {}),
		"background.generate": backgroundUse("generate"),
		"background.commitMessages": backgroundUse("commitMessages"),
		"background.titles": backgroundUse("titles"),
	} as Record<string, readonly [ModelPick | null, string]>)) {
		try {
			resolveEffectiveConfiguredPick(state, settings, pick)
			availability[name] = availability[pick!.modelId]
		} catch (error) {
			availability[name] = {
				available: false,
				reason: error instanceof Error ? error.message : "Choose a model in Settings > Models",
				target: pickFixTarget(settings, pick, role),
			}
		}
	}
	// Legacy metadata is a host-only compatibility carrier, not an editable JSON bag.
	for (const model of settings.models) delete model.legacyMetadata
	return {
		settings,
		planning,
		configuredSecrets,
		effective,
		availability,
		managed: Object.keys(state.getRemoteConfigSettings()),
		migration: state.getModelSettingsMigrationStatus(),
		openAiCatalog: openAiCatalog(),
	}
}

/** The field a flagged migrated row needs filled in. Nothing else about it can run until then. */
function flaggedFixTarget(
	row: ModelRow,
	connection: ModelSettings["connections"][number] | undefined,
): ModelSettingsFixTarget | undefined {
	if (row.upstreamId === MODEL_ID_NEEDED) return { page: "models", modelId: row.id, field: "upstreamId" }
	if (connection?.baseUrl === BASE_URL_NEEDED) return { page: "models", connectionId: connection.id, field: "baseUrl" }
	return undefined
}

/** The control that fixes a pick the resolver refused: the role when its model is gone, otherwise the model. */
function pickFixTarget(settings: ModelSettings, pick: ModelPick | null, role: string): ModelSettingsFixTarget {
	const model = settings.models.find((row) => row.id === pick?.modelId)
	if (!model) return { page: "models", role }
	const flagged = flaggedFixTarget(
		model,
		settings.connections.find((c) => c.id === model.connectionId),
	)
	if (flagged) return flagged
	return model.kind === "non-chat"
		? { page: "models", modelId: model.id }
		: { page: "models", modelId: model.id, field: "levels" }
}

/** A migrated value stays that only while it's exactly what migration stored. Any edit makes it the user's. */
export function withSettledMigratedValues(row: ModelRow, previous: ModelRow | undefined): ModelRow {
	const { migratedValues: _claimed, ...rest } = row
	const kept = previous?.migratedValues?.filter(
		(key) => JSON.stringify(row.overrides[key]) === JSON.stringify(previous.overrides[key]),
	)
	return kept?.length ? { ...rest, migratedValues: kept } : rest
}

/** A shared default reaches every model that didn't set its own, and a migrated value isn't anyone's own. */
export function followSharedDefaults(
	settings: ModelSettings,
	connection: ModelSettings["connections"][number],
	previous: ModelSettings["connections"][number] | undefined,
): void {
	settings.models = settings.models.map((row) => {
		if (row.connectionId !== connection.id || !row.migratedValues) return row
		const yielded = row.migratedValues.filter(
			(key) =>
				connection.defaults[key] !== undefined &&
				JSON.stringify(connection.defaults[key]) !== JSON.stringify(previous?.defaults[key]),
		)
		if (!yielded.length) return row
		const overrides = { ...row.overrides }
		for (const key of yielded) delete overrides[key]
		const kept = row.migratedValues.filter((key) => !yielded.includes(key))
		const { migratedValues: _old, ...rest } = row
		return { ...rest, overrides, ...(kept.length ? { migratedValues: kept } : {}) }
	})
}

export function connectionSecretRefs(connection: ModelSettings["connections"][number]): string[] {
	return [
		...(connection.auth.kind === "keychain" ? [connection.auth.secretRef] : []),
		...connection.headers.flatMap((h) => (h.storage === "secret" ? [h.secretRef] : [])),
		...Object.values(connection.kind === "provider" ? connection.secretRefs : {}),
	]
}

/** A connection cannot read or mutate a different connection's keychain namespace. */
export function validateConnectionSecretRefs(connection: ModelSettings["connections"][number]): void {
	ConnectionSchema.parse(connection)
	const prefix = `settings:v1:connection:${connection.id}:`
	if (connectionSecretRefs(connection).some((ref) => !ref.startsWith(prefix) || ref.length === prefix.length))
		throw new Error("Invalid connection secret reference")
}

type Managed = Record<string, unknown>

/**
 * The IDs organization policy (a model table, a locked model ID) knows a model by. A compatible connection's
 * model on an Azure URL sends a deployment name, so it also goes by the catalog model it runs: the settings
 * move renames such models to the deployment their base URL named and keeps the old ID there. That's no
 * wider than before, when a deployment in the base URL was sent whatever the model's ID said. Only on Azure
 * URLs, and with a locked base URL only one naming its own deployment, so the endpoint can't serve other models.
 */
export function policyModelIds(state: StateManager, row: ModelRow, connection: ModelSettings["connections"][number]): string[] {
	const ids = [row.upstreamId]
	if (connection.kind !== "openai-compatible" || !row.catalogModelId || row.catalogModelId === row.upstreamId) return ids
	const locked = (state.getRemoteConfigSettings() as Managed).openAiBaseUrl
	const baseUrl = typeof locked === "string" ? locked : connection.baseUrl
	let url: URL
	try {
		url = new URL(baseUrl ?? "")
	} catch {
		return ids
	}
	if (azureAnthropicBaseUrl(baseUrl)) return ids
	const azure = typeof locked === "string" ? /\/openai\/deployments\/[^/]+/.test(url.pathname) : isAzureShaped(url)
	return azure ? [...ids, row.catalogModelId] : ids
}

const isAzureShaped = (url: URL) =>
	[".openai.azure.com", ".cognitiveservices.azure.com", ".services.ai.azure.com"].some((suffix) =>
		url.hostname.toLowerCase().endsWith(suffix),
	) || /\/openai(\/|$)/.test(url.pathname)
const MANAGED_OPTION_PREFIXES: Record<string, string> = { bedrock: "aws", vertex: "vertex", litellm: "liteLlm" }
const managedProviderKeys = (managed: Managed, providerId: string) => {
	const prefix = MANAGED_OPTION_PREFIXES[toLegacyApiProvider(providerId)]
	return prefix ? Object.keys(managed).filter((key) => key.startsWith(prefix)) : []
}

/**
 * The connection a request runs on: the organization's value wherever one is locked, as legacy overlaid at
 * read time. A stored copy from before the lock, or from another organization, is left alone but never used.
 */
export function managedConnection(
	state: StateManager,
	connection: ModelSettings["connections"][number],
): ModelSettings["connections"][number] {
	const managed = state.getRemoteConfigSettings() as Managed
	const next = structuredClone(connection)
	if (next.kind === "openai-compatible") {
		if (typeof managed.openAiBaseUrl === "string") next.baseUrl = managed.openAiBaseUrl
		if (typeof managed.azureApiVersion === "string") next.azureApiVersion = managed.azureApiVersion
		if (managed.azureIdentity === true) next.auth = { kind: "azure-identity" }
		if (managed.azureIdentity === false && next.auth.kind === "azure-identity")
			next.auth = { kind: "keychain", secretRef: `settings:v1:connection:${next.id}:apiKey` }
		if (managed.openAiHeaders && typeof managed.openAiHeaders === "object")
			next.headers = Object.entries(managed.openAiHeaders as Record<string, string>).map(([name, value]) => ({
				id: `managed:${name}`,
				name,
				storage: "plain" as const,
				value,
			}))
		return next
	}
	if (next.providerId === "anthropic" && typeof managed.anthropicBaseUrl === "string") next.baseUrl = managed.anthropicBaseUrl
	for (const key of managedProviderKeys(managed, next.providerId))
		if (Object.hasOwn(ConnectionOptionsSchema.shape, key)) Object.assign(next.options, { [key]: managed[key] })
	return next
}

/** The model-level half of {@link managedConnection}. */
export function managedModelRow(state: StateManager, row: ModelRow, connection: ModelSettings["connections"][number]): ModelRow {
	if (connection.kind !== "provider") return row
	const managed = state.getRemoteConfigSettings() as Managed
	const next = structuredClone(row)
	for (const key of managedProviderKeys(managed, connection.providerId))
		if (Object.hasOwn(ModelProviderOptionsSchema.shape, key)) Object.assign(next.providerOptions, { [key]: managed[key] })
	return next
}

/** A new connection starts on the locked values. Locked headers stay out of the store: they only apply at request time. */
export function managedConnectionForSave(
	state: StateManager,
	connection: ModelSettings["connections"][number],
): ModelSettings["connections"][number] {
	return { ...managedConnection(state, connection), headers: connection.headers }
}

/** Refuses a connection the organization's provider allowlist leaves out. */
export function assertConnectionAllowed(state: StateManager, connection: ModelSettings["connections"][number]): void {
	const providers = state.getRemoteConfigSettings().remoteConfiguredProviders ?? []
	const provider = connection.kind === "provider" ? connection.providerId : "openai"
	if (providers.length && !providers.includes(toLegacyApiProvider(provider) as never))
		throw new Error("This provider is not allowed by your organization")
}

const pickedModelIds = (settings: ModelSettings) =>
	new Set(
		[
			settings.roles.chat,
			settings.roles.ask.pick,
			settings.roles.background.pick,
			settings.roles.walkthroughAsk?.pick,
			...Object.values(settings.roles.background.overrides),
			settings.roles.subagents.kind === "model" ? settings.roles.subagents.pick : null,
			...settings.subagents.allowed.map((entry) => (entry.kind === "model" ? { modelId: entry.modelId } : null)),
		].flatMap((pick) => (pick ? [pick.modelId] : [])),
	)

/**
 * Existing remote provider controls remain authoritative at the host boundary. Only what this change
 * touches is judged, so something outside policy from before can still be moved away from and removed.
 * Requests check everything, every time: see {@link assertConfiguredModelRequestAllowed}.
 */
export function assertModelSettingsUnlocked(state: StateManager, next: ModelSettings): void {
	const managed = state.getRemoteConfigSettings()
	const before = state.getGlobalStateKey("modelSettings") ?? createDefaultModelSettings()
	const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)
	const lockedValue = (key: string) => (managed as Managed)[key]
	/** A locked value can stay as it was or become the organization's; anything else is refused. */
	const assertLock = (key: string, previous: unknown, value: unknown, matchesLock = !changed(lockedValue(key), value)) => {
		if (lockedValue(key) !== undefined && changed(previous, value) && !matchesLock)
			throw new Error(`Setting "${key}" is managed by your organization`)
	}
	const connectionOf = (settings: ModelSettings, modelId: string) => {
		const model = settings.models.find((row) => row.id === modelId)
		return { model, connection: settings.connections.find((c) => c.id === model?.connectionId) }
	}

	for (const connection of next.connections) {
		const previous = before.connections.find((c) => c.id === connection.id)
		if (changed(previous, connection)) assertConnectionAllowed(state, connection)
	}
	for (const model of next.models) {
		const { connection } = connectionOf(next, model.id)
		if (
			connection &&
			changed(
				before.models.find((row) => row.id === model.id),
				model,
			)
		)
			assertConnectionAllowed(state, connection)
	}
	const pickedBefore = pickedModelIds(before)
	for (const modelId of pickedModelIds(next)) {
		const { connection } = connectionOf(next, modelId)
		if (connection && !pickedBefore.has(modelId)) assertConnectionAllowed(state, connection)
	}

	const policyLocks = {
		subagentsEnabled: [before.subagents.enabled, next.subagents.enabled],
		subagentsMaxConcurrent: [before.subagents.maxConcurrent, next.subagents.maxConcurrent],
		subagentsAllowWrite: [before.subagents.access.write, next.subagents.access.write],
		subagentsAllowCommands: [before.subagents.access.commands, next.subagents.access.commands],
		subagentsAllowWeb: [before.subagents.access.web, next.subagents.access.web],
		subagentsAllowMcp: [before.subagents.access.mcp, next.subagents.access.mcp],
	}
	for (const [key, [previous, value]] of Object.entries(policyLocks)) assertLock(key, previous, value)
	for (const connection of next.connections) {
		const previous = before.connections.find((c) => c.id === connection.id)
		const options = connection.kind === "provider" ? connection.options : {}
		for (const model of next.models.filter((row) => row.connectionId === connection.id)) {
			const previousModel = before.models.find((row) => row.id === model.id)
			const previousOptions = previousModel?.providerOptions ?? {}
			for (const key of new Set([...Object.keys(previousOptions), ...Object.keys(model.providerOptions)]))
				assertLock(
					key,
					previousOptions[key as keyof typeof previousOptions],
					model.providerOptions[key as keyof typeof model.providerOptions],
				)
		}
		const previousOptions = previous?.kind === "provider" ? previous.options : {}
		for (const key of new Set([...Object.keys(options), ...Object.keys(previousOptions)]))
			assertLock(key, previousOptions[key as keyof typeof previousOptions], options[key as keyof typeof options])

		if (connection.kind === "openai-compatible") {
			const compatible = previous?.kind === "openai-compatible" ? previous : undefined
			assertLock("openAiBaseUrl", compatible?.baseUrl ?? null, connection.baseUrl)
			assertLock("azureApiVersion", compatible?.azureApiVersion ?? null, connection.azureApiVersion)
			assertLock("azureIdentity", compatible?.auth.kind === "azure-identity", connection.auth.kind === "azure-identity")
			assertLock(
				"openAiHeaders",
				compatible?.headers ?? [],
				connection.headers,
				headersMatch(lockedValue("openAiHeaders"), connection.headers),
			)
		} else if (connection.providerId === "anthropic") {
			assertLock("anthropicBaseUrl", previous?.baseUrl ?? null, connection.baseUrl)
		}
		if (previous && connection.kind === "provider" && previous.kind === "provider") {
			for (const key of new Set([...Object.keys(previous.secretRefs), ...Object.keys(connection.secretRefs)]))
				if (lockedValue(key) !== undefined && changed(previous.secretRefs[key], connection.secretRefs[key]))
					throw new Error(`Setting "${key}" is managed by your organization`)
		}
	}
	const rolePicks = (settings: ModelSettings) =>
		[
			["act", settings.roles.chat],
			["plan", settings.roles.ask.enabled ? settings.roles.ask.pick : settings.roles.chat],
		] as const
	const previousPicks = rolePicks(before)
	rolePicks(next).forEach(([mode, pick], index) => {
		if (!pick) return
		const { model, connection } = connectionOf(next, pick.modelId)
		if (!model || !connection) return
		const previousPick = previousPicks[index][1]
		const previousModel = previousPick ? connectionOf(before, previousPick.modelId).model : undefined
		if (previousPick?.modelId === pick.modelId && previousModel?.upstreamId === model.upstreamId) return
		const provider = toLegacyApiProvider(connection.kind === "provider" ? connection.providerId : "openai")
		const lockedId = managed[getProviderModelIdKey(provider, mode)]
		if (typeof lockedId === "string" && !policyModelIds(state, model, connection).includes(lockedId))
			throw new Error("This model is managed by your organization")
	})
}

/** Plain headers whose names and values are exactly the organization's. A saved secret can't be read here. */
const headersMatch = (locked: unknown, headers: ModelSettings["connections"][number]["headers"]) => {
	if (!locked || typeof locked !== "object") return false
	const expected = Object.entries(locked as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value] as const)
	return (
		headers.length === expected.length &&
		expected.every(([name, value]) =>
			headers.some((h) => h.name.toLowerCase() === name && h.storage === "plain" && h.value === value),
		)
	)
}

export function modelDependencies(
	state: StateManager,
	settings: ModelSettings,
	ids: string[],
	history: Array<{ id: string; modelSelectionV1?: unknown; apiSelection?: { modelSelectionV1?: unknown } }> = [],
) {
	const targets = new Set(ids)
	const dependencies: string[] = []
	const visit = (value: unknown, path: string): void => {
		if (!value || typeof value !== "object") return
		if ("modelId" in value && targets.has(String(value.modelId))) dependencies.push(path)
		for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
	}
	visit(settings.roles, "roles")
	visit(settings.subagents.allowed, "subagents.allowed")
	for (const item of [...(state.getGlobalStateKey("taskHistory") ?? []), ...history])
		visit(item.modelSelectionV1 ?? item.apiSelection?.modelSelectionV1, `thread:${item.id}`)
	return [...new Set(dependencies)]
}

/**
 * Saved threads whose stored picks name these models. Live, pending and next-message entries belong to
 * their thread; the home draft and in-flight background calls aren't saved threads.
 */
export function savedThreadsUsingModels(
	state: StateManager,
	ids: string[],
	history: Array<{ id: string; modelSelectionV1?: unknown; apiSelection?: { modelSelectionV1?: unknown } }>,
): string[] {
	const targets = new Set(ids)
	const uses = (value: unknown): boolean =>
		!!value &&
		typeof value === "object" &&
		(("modelId" in value && targets.has(String(value.modelId))) || Object.values(value).some(uses))
	const threads = new Set<string>()
	for (const item of [...(state.getGlobalStateKey("taskHistory") ?? []), ...history]) {
		const selection = item.modelSelectionV1 ?? item.apiSelection?.modelSelectionV1
		const [threadId, suffix] = item.id.split(":")
		const owned = suffix === undefined || THREAD_SELECTION_SUFFIXES.has(suffix)
		if (threadId && threadId !== "home" && owned && uses(selection)) threads.add(threadId)
	}
	return [...threads]
}
const THREAD_SELECTION_SUFFIXES = new Set(["live", "pending", "previous", "next-message"])

/** Same metadata and managed precedence for publication and request construction. */
export function configuredModelMetadata(
	state: StateManager,
	settings: ModelSettings,
	model: ModelRow,
	connection: ModelSettings["connections"][number],
	includeDetected = true,
) {
	const detected = includeDetected ? detectedMetadata.get(state)?.get(model.id) : undefined
	return {
		modelId: model.id,
		source: "catalog" as const,
		fetchedAt: Date.now(),
		values: {
			...catalogModelValues(model, connection),
			...(detected?.revision === settings.revision ? detected.values : {}),
		},
	}
}

const CATALOG_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"]
const defaultLevel: ModelLevel = { id: "default", label: "Default", rank: 0, request: { kind: "default" } }
const effortLevels = (efforts: string[]): ModelLevel[] => [
	defaultLevel,
	...efforts.map(
		(value, index): ModelLevel => ({ id: value, label: value, rank: index + 1, request: { kind: "effort", value } }),
	),
]
/**
 * Levels a catalog model's reasoning metadata advertises. Effort values map one to one, and a budget range
 * gets three points inside it. A budget with no upper limit is sent as an effort, which the SDK maps to the
 * budget legacy sends. With no metadata the SDK sends only broadly supported efforts, so those are what's
 * offered. A toggle alone, or an empty list, has nothing to choose between.
 */
export function catalogReasoningLevels(model: {
	capabilities?: readonly string[]
	reasoningOptions?: ReadonlyArray<{ type: string; values?: ReadonlyArray<string | null>; min?: number; max?: number }>
}): ModelLevel[] | undefined {
	if (!model.capabilities?.includes("reasoning")) return undefined
	if (!model.reasoningOptions) return effortLevels(["low", "medium", "high"])
	const advertised = model.reasoningOptions.flatMap((option) => (option.type === "effort" ? (option.values ?? []) : []))
	const efforts = CATALOG_EFFORTS.filter((effort) => advertised.includes(effort))
	if (efforts.length) return effortLevels(efforts)
	const budget = model.reasoningOptions.find((option) => option.type === "budget_tokens")
	if (!budget) return undefined
	if (!budget.max || budget.max <= 0) return effortLevels(["low", "medium", "high"])
	const floor = Math.max(budget.min ?? 1, 1)
	const points = [
		["low", "Low", budget.max / 4],
		["medium", "Medium", budget.max / 2],
		["high", "High", budget.max],
	] as const
	return [
		defaultLevel,
		...points.map(
			([id, label, tokens], index): ModelLevel => ({
				id,
				label,
				rank: index + 1,
				request: { kind: "thinking-budget", tokens: Math.max(Math.round(tokens), floor) },
			}),
		),
	]
}

/** OpenAI's chat models, which a compatible connection's model can say it runs. */
export function openAiCatalog(): Array<{ id: string; name: string }> {
	return createGateway()
		.listModels("openai-native")
		.filter((m) => !m.operation || m.operation === "language")
		.map((m) => ({ id: m.id, name: m.name ?? m.id }))
}

const price = (pricing: unknown, key: string) => {
	const value = pricing && typeof pricing === "object" ? (pricing as Record<string, unknown>)[key] : undefined
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Maintained catalog facts remain metadata, never user overrides. A compatible connection's model that
 * names the OpenAI model it runs gets that model's facts, its prices too, and a no for what it can't do.
 */
export function catalogModelValues(row: ModelRow, connection: ModelSettings["connections"][number]): Partial<ModelValues> {
	const anthropic = !!azureAnthropicBaseUrl(connection.baseUrl)
	const linked = connection.kind === "openai-compatible" && !anthropic ? row.catalogModelId : undefined
	const providerId = anthropic
		? "anthropic"
		: connection.kind === "provider"
			? connection.providerId
			: linked
				? "openai-native"
				: "openai-compatible"
	const model = createGateway()
		.listModels(providerId)
		.find((m) => m.id === (linked ?? row.upstreamId))
	if (!model) return {}
	const levels = catalogReasoningLevels(model)
	const pricing = linked ? model.metadata?.pricing : undefined
	const prices = Object.fromEntries(
		(
			[
				["inputPrice", "input"],
				["outputPrice", "output"],
				["cacheReadPrice", "cacheRead"],
				["cacheWritePrice", "cacheWrite"],
			] as const
		).flatMap(([key, field]) => {
			const value = price(pricing, field)
			return value === undefined ? [] : [[key, value]]
		}),
	)
	return {
		...(linked ? { reasoning: "no" as const, tools: "no" as const, images: "no" as const, ...prices } : {}),
		...(levels ? { levels } : {}),
		...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
		...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
		...(model.maxInputTokens !== undefined ? { maxInputTokens: model.maxInputTokens } : {}),
		...Object.fromEntries(
			(
				[
					["images", "images"],
					["tools", "tools"],
					["reasoning", "reasoning"],
					["streaming", "streaming"],
					["files", "files"],
					["promptCache", "prompt-cache"],
				] as const
			)
				.filter(([, capability]) => model.capabilities?.includes(capability as never))
				.map(([key]) => [key, "yes"]),
		),
	}
}
function remoteProviderTable(state: StateManager, connection: ModelSettings["connections"][number]) {
	const names: Record<string, string> = {
		openai: "OpenAiCompatible",
		bedrock: "AwsBedrock",
		cline: "Cline",
		vertex: "Vertex",
		litellm: "LiteLLM",
		anthropic: "Anthropic",
	}
	const provider = toLegacyApiProvider(connection.kind === "provider" ? connection.providerId : "openai")
	const tables = state.getRemoteConfigSettings().remoteProviderSettings as
		| Record<string, { models?: Array<Record<string, unknown>>; customModels?: Array<Record<string, unknown>> }>
		| undefined
	return tables?.[names[provider]]
}
export function managedModelValues(
	state: StateManager,
	row: ModelRow,
	connection: ModelSettings["connections"][number],
): Partial<ModelValues> {
	const managed = state.getRemoteConfigSettings() as Record<string, unknown>
	const values: Partial<ModelValues> = {}
	const table = remoteProviderTable(state, connection)
	const ids = policyModelIds(state, row, connection)
	const entries = [...(table?.models ?? []), ...(table?.customModels ?? [])]
	const entry = ids.map((id) => entries.find((entry) => (entry.id ?? entry.name) === id)).find(Boolean)
	if (entry) {
		for (const [source, target] of [
			["contextWindow", "contextWindow"],
			["maxTokens", "maxOutputTokens"],
			["temperature", "temperature"],
			["inputPrice", "inputPrice"],
			["outputPrice", "outputPrice"],
			["thinkingBudgetTokens", "thinkingBudgetTokens"],
		] as const)
			if (typeof entry[source] === "number") Object.assign(values, { [target]: entry[source] })
		if (typeof entry.supportsImages === "boolean") values.images = entry.supportsImages ? "yes" : "no"
		if (typeof entry.promptCachingEnabled === "boolean") values.promptCache = entry.promptCachingEnabled ? "yes" : "no"
	}
	if (
		connection.kind === "provider" &&
		connection.providerId === "bedrock" &&
		typeof managed.awsBedrockUsePromptCache === "boolean"
	)
		values.promptCache = managed.awsBedrockUsePromptCache ? "yes" : "no"
	// Read only fields actually present in the managed state, never user model-info snapshots.
	const provider = toLegacyApiProvider(connection.kind === "provider" ? connection.providerId : "openai")
	for (const mode of ["act", "plan"] as const) {
		const key = getProviderModelIdKey(provider, mode)
		const lockedId = managed[key]
		if (typeof lockedId !== "string" || !ids.includes(lockedId)) continue
		const info = managed[key.replace(/Id$/, "Info")] as Record<string, unknown> | undefined
		if (!info) continue
		for (const [source, target] of [
			["contextWindow", "contextWindow"],
			["maxTokens", "maxOutputTokens"],
			["temperature", "temperature"],
			["inputPrice", "inputPrice"],
			["outputPrice", "outputPrice"],
			["thinkingBudgetTokens", "thinkingBudgetTokens"],
		] as const)
			if (typeof info[source] === "number") Object.assign(values, { [target]: info[source] })
		if (typeof info.supportsImages === "boolean") values.images = info.supportsImages ? "yes" : "no"
	}
	return values
}

/** Validate levels against the same effective fields used to construct the request. */
export function resolveEffectiveConfiguredPick(
	state: StateManager,
	settings: ModelSettings,
	pick: ModelPick | null,
	includeDetected = true,
) {
	const model = settings.models.find((row) => row.id === pick?.modelId)
	const connection = settings.connections.find((row) => row.id === model?.connectionId)
	if (!model || !connection) return resolveConfiguredPick(settings, pick)
	const effective: ModelSettings = {
		...settings,
		connections: settings.connections.map((c) => (c.id === connection.id ? managedConnection(state, c) : c)),
		models: settings.models.map((row) => (row.id === model.id ? managedModelRow(state, row, connection) : row)),
	}
	return resolveConfiguredPick(
		effective,
		pick,
		configuredModelMetadata(state, settings, model, connection, includeDetected),
		managedModelValues(state, model, connection),
	)
}

/** Validate the selected request against current organization policy, including policy updates after save. */
export async function assertConfiguredModelRequestAllowed(
	state: StateManager,
	settings: ModelSettings,
	pick: { modelId: string; levelId: string },
	mode?: "act" | "plan",
): Promise<void> {
	const { model, connection } = resolveEffectiveConfiguredPick(state, settings, pick)
	const managed = state.getRemoteConfigSettings() as Record<string, unknown>
	const provider = toLegacyApiProvider(connection.kind === "provider" ? connection.providerId : "openai")
	const providers = managed.remoteConfiguredProviders as string[] | undefined
	const fail = () => {
		throw new Error("This model configuration is managed by your organization. Open Settings > Models.")
	}
	if (providers?.length && !providers.includes(provider)) fail()
	const table = remoteProviderTable(state, connection)
	const ids = policyModelIds(state, model, connection)
	if (
		table &&
		(table.models !== undefined || table.customModels !== undefined) &&
		![...(table.models ?? []), ...(table.customModels ?? [])].some((entry) =>
			ids.some((id) => id === (entry.id ?? entry.name)),
		)
	)
		fail()
	const customModel = ids.map((id) => table?.customModels?.find((entry) => entry.name === id)).find(Boolean)
	if (
		customModel?.baseModelId !== undefined &&
		connectionProviderOptions(connection, {}, model).customModelBaseId !== customModel.baseModelId
	)
		fail()
	const modes = mode ? [mode] : (["act", "plan"] as const)
	const lockedIds = modes
		.map((m) => managed[getProviderModelIdKey(provider, m)])
		.filter((id): id is string => typeof id === "string")
	if (lockedIds.length && !lockedIds.some((id) => ids.includes(id))) fail()
	const equal = (key: string, value: unknown) => {
		if (managed[key] !== undefined && JSON.stringify(managed[key]) !== JSON.stringify(value)) fail()
	}
	if (connection.kind === "openai-compatible") {
		equal("openAiBaseUrl", connection.baseUrl)
		equal("azureApiVersion", connection.azureApiVersion)
		equal("azureIdentity", connection.auth.kind === "azure-identity")
		if (managed.openAiHeaders !== undefined) {
			const headers: Record<string, string | undefined> = {}
			for (const header of connection.headers)
				headers[header.name.toLowerCase()] =
					header.storage === "plain" ? header.value : await state.connectionSecrets?.get(header.secretRef)
			const expected = Object.fromEntries(
				Object.entries(managed.openAiHeaders as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
			)
			if (
				Object.keys(headers).length !== Object.keys(expected).length ||
				Object.entries(expected).some(([k, v]) => headers[k] !== v)
			)
				fail()
		}
	} else {
		for (const key of managedProviderKeys(managed, provider)) {
			if (key in connection.options) equal(key, connection.options[key as keyof typeof connection.options])
			else if (key in model.providerOptions) equal(key, model.providerOptions[key as keyof typeof model.providerOptions])
			else fail()
		}
		if (provider === "anthropic") equal("anthropicBaseUrl", connection.baseUrl)
		for (const [key, value] of Object.entries(managed)) {
			if (Object.hasOwn(connection.options, key)) equal(key, connection.options[key as keyof typeof connection.options])
			if (Object.hasOwn(model.providerOptions, key))
				equal(key, model.providerOptions[key as keyof typeof model.providerOptions])
			if (Object.hasOwn(connection.secretRefs, key))
				equal(key, await state.connectionSecrets?.get(connection.secretRefs[key]))
		}
	}
}
