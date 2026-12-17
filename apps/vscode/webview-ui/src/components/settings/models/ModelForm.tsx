import {
	type Connection,
	ExtraBodySchema,
	type Json,
	type Knowledge,
	type ModelLevel,
	type ModelRow,
	type ModelValues,
	resolveModelValues,
} from "@shared/model-settings"
import { azureAnthropicBaseUrl, compatibleApiFormat, refusesTemperature } from "@shared/model-settings-cleanup"
import { useEffect, useMemo, useState } from "react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ManagedTag } from "../shell/SettingRow"
import { useSettingsShell } from "../shell/SettingsShellContext"
import {
	ActionButton,
	CAPABILITY_OPTIONS,
	CommitInput,
	ControlRow,
	Field,
	FieldGrid,
	FoldHeader,
	GroupHeading,
	Hint,
	Icon,
	KNOWLEDGE_OPTIONS,
	LinkButton,
	OverrideTag,
	parseAmount,
	parseTokens,
	Segmented,
	SmallSwitch,
	Why,
} from "./fields"
import type { PreviewResult } from "./modelSettingsClient"
import { useModelsPage } from "./modelsPageContext"
import {
	DEFAULT_OFFERED,
	type Effective,
	fieldAnchor,
	fieldControl,
	hasOverride,
	levelTableRows,
	levelTitle,
	listWords,
	MORE_FIELD_KEYS,
	modelName,
	overridesShared,
	previewPick,
	ROLE_LABELS,
	roleRowId,
	rolesUsingLevel,
	withOverride,
	withoutOverride,
} from "./modelsView"
import { ProviderFieldControl } from "./ProviderFields"
import { isFieldVisible, providerSpec } from "./providerSpecs"
import { RemoveFlow } from "./RemoveFlow"

/**
 * One model, in place, with every field. Saved models write each field as it's left. A model with no
 * ID yet (a fresh duplicate) stays here until it has one: the host won't store a row without it.
 */
export const ModelForm = ({ row, connection, isDraft }: { row: ModelRow; connection: Connection; isDraft: boolean }) => {
	const page = useModelsPage()
	const { store, managedKey } = page
	const { openRow } = useSettingsShell()
	const published = store.state?.effective[row.id]
	const effective: Effective =
		published && !isDraft ? published : resolveModelValues(row.overrides, undefined, connection.defaults)
	const [error, setError] = useState<string>()
	const [blockedBy, setBlockedBy] = useState<{ text: string; roles: (keyof typeof ROLE_LABELS)[] }>()
	const moreOpen = page.isMoreOpen(row.id)

	// Responses (OpenAI and Azure) nests the effort; Chat and providers send it flat.
	const anthropic = !!azureAnthropicBaseUrl(connection.baseUrl)
	const effortName = anthropic
		? "Anthropic thinking / output_config.effort"
		: connection.kind === "openai-compatible" && compatibleApiFormat(connection.baseUrl) === "responses"
			? "reasoning.effort"
			: "reasoning_effort"
	// OpenAI's reasoning models refuse a temperature, so there's nothing to set for them.
	const noTemperature = refusesTemperature(row.upstreamId, row.catalogModelId)
	const hasId = !!row.upstreamId

	/** Saved models change from the latest row at write time, so two quick edits never undo each other. */
	const commit = async (change: (current: ModelRow) => ModelRow): Promise<string | undefined> => {
		setBlockedBy(undefined)
		setError(undefined)
		if (isDraft) {
			const next = change(row)
			if (!next.upstreamId) {
				page.setDraftModels((current) => current.map((draft) => (draft.id === next.id ? next : draft)))
				return undefined
			}
			const saved = await store.saveModels([next])
			if (!saved.ok) {
				setError(saved.message)
				return saved.message
			}
			page.setDraftModels((current) => current.filter((draft) => draft.id !== next.id))
			return undefined
		}
		const saved = await store.updateModel(row.id, change)
		if (!saved.ok) {
			setError(saved.message)
			return saved.message
		}
		return undefined
	}

	const set = <K extends keyof ModelValues>(key: K, value: ModelValues[K]) =>
		commit((current) => withOverride(current, key, value))
	const reset = (key: keyof ModelValues) => commit((current) => withoutOverride(current, key))

	const isManagedField = (key: keyof ModelValues) => effective[key].source === "managed"

	const tag = (key: keyof ModelValues, label: string) =>
		isManagedField(key) ? (
			<ManagedTag />
		) : overridesShared(row, connection, key) ? (
			<OverrideTag label={label} onReset={() => void reset(key)} />
		) : undefined

	/** A field left empty says what it follows, or that nobody knows. Some have a real answer for "not set". */
	const placeholderFor = (key: keyof ModelValues, whenEmpty?: string) => {
		const inherited = effective[key].value
		return inherited !== null && !hasOverride(row, key) ? String(inherited) : (whenEmpty ?? "unknown")
	}

	const numberField = (key: keyof ModelValues, label: string, kind: "tokens" | "amount", hint?: string, whenEmpty?: string) => {
		const own = hasOverride(row, key) ? row.overrides[key] : undefined
		return (
			<Field hint={hint} id={fieldAnchor(row.id, key)} label={label} tag={tag(key, label)}>
				<CommitInput
					disabled={isManagedField(key)}
					id={fieldControl(row.id, key)}
					label={label}
					mono
					onCommit={(text) => {
						const parsed = kind === "tokens" ? parseTokens(text) : parseAmount(text)
						if ("error" in parsed) {
							return parsed.error
						}
						return parsed.value === null ? reset(key) : set(key, parsed.value as never)
					}}
					placeholder={placeholderFor(key, whenEmpty)}
					value={own == null ? "" : String(own)}
				/>
			</Field>
		)
	}

	const capabilityRow = (key: "images" | "tools", label: string) => {
		const on = effective[key].value === "yes"
		return (
			<ControlRow id={fieldAnchor(row.id, key)} label={label} tag={tag(key, label)}>
				<Segmented<"yes" | "no">
					controlId={fieldControl(row.id, key)}
					disabled={isManagedField(key)}
					inherited={!hasOverride(row, key) && effective[key].source === "connection"}
					label={label}
					onChange={(value) => void set(key, value)}
					options={CAPABILITY_OPTIONS}
					value={on ? "yes" : "no"}
				/>
			</ControlRow>
		)
	}

	const knowledgeRow = (key: "streaming" | "promptCache" | "files", label: string, description?: string) => (
		<ControlRow description={description} id={fieldAnchor(row.id, key)} label={label} tag={tag(key, label)}>
			<Segmented<Knowledge>
				controlId={fieldControl(row.id, key)}
				disabled={isManagedField(key)}
				inherited={!hasOverride(row, key) && effective[key].source === "connection"}
				label={label}
				onChange={(value) => void pickKnowledge(key, value)}
				options={KNOWLEDGE_OPTIONS}
				value={effective[key].value}
			/>
		</ControlRow>
	)

	/** With no shared default, Unknown just clears the field. With one, it's a real answer that blocks inheriting. */
	const pickKnowledge = (key: "images" | "tools" | "streaming" | "promptCache" | "files" | "reasoning", value: Knowledge) => {
		if (value === "unknown" && !connection.defaults[key]) {
			return reset(key)
		}
		return set(key, value)
	}

	const levels = effective.levels.value

	const blockLevels = (next: ModelLevel[]) => {
		const removed = levels.filter((level) => !next.some((candidate) => candidate.id === level.id))
		const roles = removed.flatMap((level) => rolesUsingLevel(store.state!.settings.roles, row.id, level.id))
		if (!roles.length) {
			return false
		}
		const level = removed.find((candidate) =>
			roles.some(() => rolesUsingLevel(store.state!.settings.roles, row.id, candidate.id).length),
		)
		setBlockedBy({
			text: `${listWords(roles.map((role) => ROLE_LABELS[role]))} ${roles.length === 1 ? "is" : "are"} on ${levelTitle(level?.label ?? "this level")}. Pick another level there first.`,
			roles,
		})
		return true
	}

	const setReasoning = (value: Knowledge) => {
		if (value !== "yes") {
			const stuck = levels
				.filter((level) => level.id !== "default")
				.flatMap((level) => rolesUsingLevel(store.state!.settings.roles, row.id, level.id))
			if (stuck.length) {
				setBlockedBy({
					text: `${listWords(stuck.map((role) => ROLE_LABELS[role]))} ${stuck.length === 1 ? "uses" : "use"} one of this model's levels. Pick another there first.`,
					roles: stuck,
				})
				return
			}
			return pickKnowledge("reasoning", value)
		}
		// Saying it can reason with nothing to offer yet starts from Low to High.
		const onlyDefault = levels.every((level) => level.id === "default")
		return commit((current) => {
			const next = withOverride(current, "reasoning", "yes")
			return onlyDefault ? withOverride(next, "levels", DEFAULT_OFFERED) : next
		})
	}

	const toggleLevel = (level: ModelLevel, offered: boolean) => {
		const next = offered
			? levels.filter((candidate) => candidate.id !== level.id)
			: [...levels, level].sort((a, b) => a.rank - b.rank)
		if (!next.length) {
			setBlockedBy({ text: "A model has to offer at least one level. Turn another on first.", roles: [] })
			return
		}
		if (blockLevels(next)) {
			return
		}
		void set("levels", next)
	}

	const mapLevel = (level: ModelLevel, text: string) => {
		const value = text.trim()
		if (!value) {
			return "Say what to send, or turn this level off."
		}
		const request: ModelLevel["request"] =
			level.request.kind === "thinking-budget"
				? { kind: "thinking-budget", tokens: Number(value) }
				: level.request.kind === "thinking-level"
					? { kind: "thinking-level", value }
					: { kind: "effort", value }
		if (request.kind === "thinking-budget" && !(Number.isSafeInteger(request.tokens) && request.tokens > 0)) {
			return "Has to be a whole number above 0."
		}
		return set(
			"levels",
			levels.map((candidate) => (candidate.id === level.id ? { ...candidate, request } : candidate)),
		)
	}

	const duplicate = async () => {
		setError(undefined)
		const outcome = await store.duplicate(row.id)
		if (!outcome.ok) {
			setError(outcome.message)
			return
		}
		page.setDraftModels((current) => [...current, outcome.value.draft])
		page.setOpenConnection(connection.id)
		page.setOpenModel(outcome.value.draft.id)
		page.setFocusId(fieldControl(outcome.value.draft.id, "upstreamId"))
	}

	const noIdWhy = "Type the model ID first."
	const setInMore = MORE_FIELD_KEYS.filter((key) => hasOverride(row, key)).length
	const spec = connection.kind === "provider" ? providerSpec(connection.providerId) : undefined
	const providerOptions = row.providerOptions as Record<string, unknown>
	const modelFields = spec?.modelFields?.filter((field) => isFieldVisible(field, providerOptions)) ?? []

	return (
		<div className="mb-2.5 rounded-md border border-editor-group-border p-3" data-testid={`model-form-${row.id}`}>
			<FieldGrid className="mt-0">
				<Field id={fieldAnchor(row.id, "upstreamId")} label="Model ID">
					<CommitInput
						id={fieldControl(row.id, "upstreamId")}
						label="Model ID"
						mono
						onCommit={(text) => {
							const upstreamId = text.trim()
							if (!upstreamId) {
								return isDraft ? undefined : "A model needs an ID. Remove it if it's not wanted."
							}
							return commit((current) => ({ ...current, upstreamId }))
						}}
						placeholder="As the server names it"
						value={row.upstreamId}
					/>
				</Field>
				<Field id={fieldAnchor(row.id, "name")} label="Display name">
					<CommitInput
						id={fieldControl(row.id, "name")}
						label="Display name"
						onCommit={(text) => commit((current) => ({ ...current, name: text.trim() }))}
						placeholder={row.upstreamId || "Optional"}
						value={row.name}
					/>
				</Field>
			</FieldGrid>
			{connection.kind === "openai-compatible" && !anthropic && !!store.state?.openAiCatalog?.length && (
				<WhichModel
					catalog={store.state.openAiCatalog}
					onChange={(catalogModelId) =>
						void commit(({ catalogModelId: _old, ...current }) =>
							catalogModelId ? { ...current, catalogModelId } : current,
						)
					}
					row={row}
				/>
			)}

			<div className="mt-3 scroll-my-2 rounded-xs" id={fieldAnchor(row.id, "levels")}>
				<ControlRow id={fieldAnchor(row.id, "reasoning")} label="Reasoning" tag={tag("reasoning", "Reasoning")}>
					<Segmented<Knowledge>
						controlId={fieldControl(row.id, effective.reasoning.value === "yes" ? "reasoning" : "levels")}
						disabled={isManagedField("reasoning")}
						inherited={!hasOverride(row, "reasoning") && effective.reasoning.source === "connection"}
						label="Reasoning"
						onChange={(value) => void setReasoning(value)}
						options={KNOWLEDGE_OPTIONS}
						value={effective.reasoning.value}
					/>
				</ControlRow>
				{effective.reasoning.value === "yes" && (
					<LevelTable
						connection={connection}
						effortName={effortName}
						levels={levels}
						onMap={mapLevel}
						onReset={() => void reset("levels")}
						onToggle={toggleLevel}
						row={row}
					/>
				)}
				{blockedBy && (
					<Why tone="warn">
						{blockedBy.text}{" "}
						{blockedBy.roles.map((role) => (
							<LinkButton key={role} onClick={() => openRow(roleRowId[role])}>
								Open {ROLE_LABELS[role]}
							</LinkButton>
						))}
					</Why>
				)}
			</div>

			<GroupHeading>Price and limits</GroupHeading>
			<FieldGrid className="mt-0.5">
				{numberField("inputPrice", "Input $/1M", "amount")}
				{numberField("outputPrice", "Output $/1M", "amount")}
				{numberField("contextWindow", "Context window", "tokens")}
				{numberField("maxOutputTokens", "Max output tokens", "tokens")}
			</FieldGrid>

			<div className="mt-3">
				<FoldHeader
					onToggle={() => page.setMoreOpen(row.id)}
					open={moreOpen}
					summary={setInMore ? `${setInMore} set` : undefined}
					title="More"
				/>
			</div>
			{moreOpen && (
				<div className="pb-1">
					<div>
						<ControlRow id={fieldAnchor(row.id, "verbosity")} label="Verbosity" tag={tag("verbosity", "Verbosity")}>
							<Segmented<"default" | "low" | "medium" | "high">
								controlId={fieldControl(row.id, "verbosity")}
								label="Verbosity"
								onChange={(value) => void (value === "default" ? reset("verbosity") : set("verbosity", value))}
								options={[
									{ value: "default", label: "Default", quiet: true },
									{ value: "low", label: "Low" },
									{ value: "medium", label: "Medium" },
									{ value: "high", label: "High" },
								]}
								value={effective.verbosity.value ?? "default"}
								wrap
							/>
						</ControlRow>
						{noTemperature ? (
							hasOverride(row, "temperature") && (
								<Why tone="warn">
									{modelName(row)} doesn't take a temperature, so the one set here isn't sent.{" "}
									<LinkButton onClick={() => void reset("temperature")}>Clear it</LinkButton>
								</Why>
							)
						) : (
							<ControlRow
								id={fieldAnchor(row.id, "temperature")}
								label="Temperature"
								tag={tag("temperature", "Temperature")}>
								<CommitInput
									className="w-[96px] text-right"
									disabled={isManagedField("temperature")}
									id={fieldControl(row.id, "temperature")}
									label="Temperature"
									mono
									onCommit={(text) => {
										const parsed = parseAmount(text)
										if ("error" in parsed) {
											return parsed.error
										}
										return parsed.value === null ? reset("temperature") : set("temperature", parsed.value)
									}}
									placeholder={placeholderFor("temperature", "Not sent")}
									value={
										hasOverride(row, "temperature") && row.overrides.temperature != null
											? String(row.overrides.temperature)
											: ""
									}
								/>
							</ControlRow>
						)}
						{knowledgeRow("streaming", "Streaming")}
						{knowledgeRow("promptCache", "Prompt cache")}
						{effective.promptCache.value === "yes" && (
							<FieldGrid className="mt-0 mb-1">
								{numberField("cacheReadPrice", "Cache read price", "amount")}
								{numberField("cacheWritePrice", "Cache write price", "amount")}
							</FieldGrid>
						)}
						{knowledgeRow("files", "Can read files")}
						{capabilityRow("tools", "Can use tools")}
						{capabilityRow("images", "Can see images")}
					</div>
					<FieldGrid>
						{numberField("maxInputTokens", "Max input tokens", "tokens", undefined, "No limit")}
						{numberField("thinkingBudgetTokens", "Thinking budget", "tokens", undefined, "From the level")}
					</FieldGrid>
					<ExtraBodyEditor onSave={(extraBody) => set("extraBody", extraBody)} value={effective.extraBody.value} />
					{modelFields.length > 0 && (
						<>
							<GroupHeading>{connection.name}</GroupHeading>
							<FieldGrid className="mt-0.5">
								{modelFields.map((field) => (
									<ProviderFieldControl
										field={field}
										id={fieldControl(row.id, field.id)}
										key={field.id}
										locked={managedKey(field.id)}
										onChange={(value) => {
											const cleared = value === "" || value === undefined
											return commit((current) => {
												const { [field.id]: _old, ...rest } = current.providerOptions as Record<
													string,
													unknown
												>
												return {
													...current,
													providerOptions: (cleared
														? rest
														: { ...rest, [field.id]: value }) as ModelRow["providerOptions"],
												}
											})
										}}
										value={providerOptions[field.id]}
									/>
								))}
							</FieldGrid>
						</>
					)}
				</div>
			)}

			<RequestPreview disabledReason={hasId ? undefined : noIdWhy} effective={effective} row={row} />

			{error && <Why tone="bad">{error}</Why>}
			<div className="mt-3 flex flex-wrap items-center justify-end gap-2">
				{isDraft ? (
					<ActionButton
						danger
						icon="trash"
						onClick={() => page.setDraftModels((current) => current.filter((draft) => draft.id !== row.id))}>
						Remove
					</ActionButton>
				) : (
					<>
						<ActionButton icon="files" onClick={() => void duplicate()}>
							Duplicate
						</ActionButton>
						<RemoveFlow
							label="Remove"
							modelIds={[row.id]}
							onRemove={() => store.deleteModel(row.id)}
							onRemoved={() => page.setOpenModel(null)}
							question={`Remove ${row.name || row.upstreamId}?`}
						/>
					</>
				)}
			</div>
		</div>
	)
}

const NOT_SET = "not-set"

/**
 * A deployment or alias isn't a catalog ID, so nothing is known about it until it says which model it runs.
 * Picking one fills the catalog's facts; anything set on this model still wins, and Reset follows them again.
 */
const WhichModel = ({
	row,
	catalog,
	onChange,
}: {
	row: ModelRow
	catalog: { id: string; name: string }[]
	onChange: (catalogModelId: string | undefined) => void
}) => {
	const picked = catalog.find((model) => model.id === row.catalogModelId)
	return (
		<div className="mt-3">
			<Field
				hint={
					picked
						? `Prices, limits, levels, tools and images come from ${picked.name}. Anything set below wins.`
						: "For a deployment or alias: pick the OpenAI model it runs to fill in its prices, limits and what it can do."
				}
				id={fieldAnchor(row.id, "catalogModelId")}
				label="Which model is it?">
				<Select
					onValueChange={(value) => onChange(value === NOT_SET ? undefined : value)}
					value={row.catalogModelId ?? NOT_SET}>
					<SelectTrigger
						aria-label="Which model is it?"
						className="w-full rounded-xs px-[7px] py-0 text-[12.5px] data-[size=default]:h-6"
						id={fieldControl(row.id, "catalogModelId")}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={NOT_SET}>Not set</SelectItem>
						{row.catalogModelId && !picked && (
							<SelectItem value={row.catalogModelId}>{row.catalogModelId}</SelectItem>
						)}
						{catalog.map((model) => (
							<SelectItem key={model.id} value={model.id}>
								{model.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</Field>
		</div>
	)
}

const LevelTable = ({
	row,
	connection,
	levels,
	effortName,
	onToggle,
	onMap,
	onReset,
}: {
	row: ModelRow
	connection: Connection
	levels: ModelLevel[]
	effortName: string
	onToggle: (level: ModelLevel, offered: boolean) => void
	onMap: (level: ModelLevel, text: string) => Promise<string | undefined> | string | undefined
	onReset: () => void
}) => {
	const rows = levelTableRows(levels)
	const lastOn = levels.length === 1
	const firstEnabled = rows.find((entry) => !(lastOn && entry.offered))?.level.id
	return (
		<div className="mt-1 mb-1" data-testid="level-table">
			{overridesShared(row, connection, "levels") && (
				<div className="mb-1 flex items-center gap-1.5">
					<OverrideTag label="Levels" onReset={onReset} />
				</div>
			)}
			<div className="grid auto-rows-[1.75rem] grid-cols-[52px_44px_minmax(0,1fr)] items-center gap-x-2 gap-y-[3px] text-[12.5px]">
				<span className="text-[11px] text-description">Level</span>
				<span className="text-[11px] text-description">Offered</span>
				<span className="min-w-0 text-[11px] text-description [overflow-wrap:anywhere]" data-testid="level-table-sent-as">
					Sent as <code>{effortName}</code>
				</span>
				{rows.map(({ level, offered }) => (
					<LevelRow
						firstControlId={level.id === firstEnabled ? fieldControl(row.id, "levels") : undefined}
						key={level.id}
						lastOn={lastOn && offered}
						level={level}
						offered={offered}
						onMap={onMap}
						onToggle={onToggle}
					/>
				))}
			</div>
		</div>
	)
}

const LevelRow = ({
	level,
	offered,
	lastOn,
	firstControlId,
	onToggle,
	onMap,
}: {
	level: ModelLevel
	offered: boolean
	lastOn: boolean
	firstControlId?: string
	onToggle: (level: ModelLevel, offered: boolean) => void
	onMap: (level: ModelLevel, text: string) => Promise<string | undefined> | string | undefined
}) => {
	const title = levelTitle(level.label)
	const request = level.request
	const sent =
		request.kind === "effort" || request.kind === "thinking-level"
			? request.value
			: request.kind === "thinking-budget"
				? String(request.tokens)
				: ""
	return (
		<>
			<span className="truncate" title={title}>
				{title}
			</span>
			<SmallSwitch
				checked={offered}
				disabled={lastOn}
				id={firstControlId}
				label={`Offer ${title}`}
				onChange={() => onToggle(level, offered)}
				title={lastOn ? "A model has to offer at least one level." : undefined}
			/>
			{request.kind === "default" ? (
				<span className="text-[12px] text-description opacity-80">Nothing sent</span>
			) : (
				<div className="min-w-0">
					<CommitInput
						disabled={!offered}
						label={`${title} is sent as`}
						mono
						onCommit={(text) => onMap(level, text)}
						placeholder={level.id}
						value={sent}
					/>
				</div>
			)}
		</>
	)
}

const parseExtraValue = (text: string): Json => {
	try {
		return JSON.parse(text) as Json
	} catch {
		return text
	}
}

const ExtraBodyEditor = ({
	value,
	onSave,
}: {
	value: Record<string, Json>
	onSave: (next: Record<string, Json>) => Promise<string | undefined>
}) => {
	const entries = useMemo(
		() => Object.entries(value).map(([key, item]) => ({ key, text: typeof item === "string" ? item : JSON.stringify(item) })),
		[value],
	)
	const [pending, setPending] = useState<{ id: number; key: string; text: string }[]>([])

	const save = async (next: Record<string, Json>) => {
		const checked = ExtraBodySchema.safeParse(next)
		if (!checked.success) {
			return "That name is handled by its own control (like temperature or tools), or holds a credential. Use the control instead."
		}
		return onSave(next)
	}

	return (
		<div data-testid="extra-body">
			<div className="mt-4 flex flex-wrap items-center gap-x-1.5 text-[13px] text-foreground">
				<span>Extra body params</span>
			</div>
			{entries.map((entry) => (
				<div className="mt-1.5 grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-1.5" key={entry.key}>
					<CommitInput
						label="Param name"
						mono
						onCommit={(text) => {
							const name = text.trim()
							const next = Object.fromEntries(
								Object.entries(value).map(([key, item]) => (key === entry.key ? [name, item] : [key, item])),
							)
							return name ? save(next) : "Give it a name, or remove it."
						}}
						placeholder="top_p"
						value={entry.key}
					/>
					<CommitInput
						label="Param value"
						mono
						onCommit={(text) => save({ ...value, [entry.key]: parseExtraValue(text) })}
						placeholder="Value or JSON"
						value={entry.text}
					/>
					<button
						aria-label={`Remove ${entry.key}`}
						className="grid size-[22px] cursor-pointer place-items-center rounded-xs border-0 bg-transparent text-description hover:bg-list-hover hover:text-foreground"
						onClick={() => {
							const { [entry.key]: _removed, ...rest } = value
							void save(rest)
						}}
						title="Remove"
						type="button">
						<Icon name="close" />
					</button>
				</div>
			))}
			{pending.map((item) => (
				<div className="mt-1.5 grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-1.5" key={item.id}>
					<CommitInput
						label="Param name"
						mono
						onCommit={async (text) => {
							const key = text.trim()
							if (!key) {
								return undefined
							}
							setPending((current) => current.map((entry) => (entry.id === item.id ? { ...entry, key } : entry)))
							if (!item.text) {
								return undefined
							}
							const failed = await save({ ...value, [key]: parseExtraValue(item.text) })
							if (!failed) {
								setPending((current) => current.filter((entry) => entry.id !== item.id))
							}
							return failed
						}}
						placeholder="top_p"
						value={item.key}
					/>
					<CommitInput
						label="Param value"
						mono
						onCommit={async (text) => {
							setPending((current) => current.map((entry) => (entry.id === item.id ? { ...entry, text } : entry)))
							if (!item.key) {
								return undefined
							}
							const failed = await save({ ...value, [item.key]: parseExtraValue(text) })
							if (!failed) {
								setPending((current) => current.filter((entry) => entry.id !== item.id))
							}
							return failed
						}}
						placeholder="Value or JSON"
						value={item.text}
					/>
					<button
						aria-label="Remove"
						className="grid size-[22px] cursor-pointer place-items-center rounded-xs border-0 bg-transparent text-description hover:bg-list-hover"
						onClick={() => setPending((current) => current.filter((entry) => entry.id !== item.id))}
						type="button">
						<Icon name="close" />
					</button>
				</div>
			))}
			<div className="mt-2">
				<ActionButton
					icon="add"
					onClick={() => setPending((current) => [...current, { id: Date.now(), key: "", text: "" }])}>
					Add param
				</ActionButton>
			</div>
		</div>
	)
}

/** What the host would send, built by the host. It never guesses, and says so when it can't show the exact request. */
const RequestPreview = ({ row, effective, disabledReason }: { row: ModelRow; effective: Effective; disabledReason?: string }) => {
	const { store } = useModelsPage()
	const [open, setOpen] = useState(false)
	const [preview, setPreview] = useState<{ result?: PreviewResult; error?: string; loading: boolean }>({ loading: false })
	const revision = store.state?.settings.revision
	const pick = previewPick(row, effective)

	// biome-ignore lint/correctness/useExhaustiveDependencies: refetches when the store changes or the pick does, not each render.
	useEffect(() => {
		if (!open || disabledReason) {
			return
		}
		let current = true
		setPreview((previous) => ({ ...previous, loading: true }))
		void store.preview(pick).then((outcome) => {
			if (current) {
				setPreview(outcome.ok ? { result: outcome.value, loading: false } : { error: outcome.message, loading: false })
			}
		})
		return () => {
			current = false
		}
	}, [open, revision, pick.levelId, pick.modelId, disabledReason])

	const text = (() => {
		const result = preview.result
		if (!result?.exact) {
			return undefined
		}
		const headers = Object.entries(result.request.headers).map(([name, value]) => `${name}: ${value}`)
		return [
			`${result.request.method} ${result.request.url}`,
			...headers,
			"",
			JSON.stringify(result.request.body, null, 2),
		].join("\n")
	})()

	return (
		<div data-testid="request-preview">
			<FoldHeader onToggle={() => setOpen((current) => !current)} open={open} title="Request preview" />
			{open && disabledReason && <Hint>{disabledReason}</Hint>}
			{open && !disabledReason && preview.loading && !text && <Hint>Building it…</Hint>}
			{open && !disabledReason && preview.error && <Why tone="bad">{preview.error}</Why>}
			{open && !disabledReason && preview.result && !preview.result.exact && (
				<Why>Can't show this one exactly: {preview.result.reason}.</Why>
			)}
			{open && !disabledReason && text && (
				<pre className="m-0 rounded-md border border-editor-group-border bg-input-background px-2.5 py-2 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap break-words text-description">
					{text}
				</pre>
			)}
		</div>
	)
}
