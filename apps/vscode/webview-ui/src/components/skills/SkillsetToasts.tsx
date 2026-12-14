import {
	SKILL_ITEM_KINDS,
	SKILL_ITEM_LABELS,
	type SkillsetClash,
	type SkillsetClashChoice,
	type SkillsetImportResult,
} from "@shared/skillsets"
import { useState } from "react"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { LinkButton } from "@/components/common/LinkButton"
import { useToastCountdown } from "@/components/toasts/ThreadToasts"
import { Button } from "@/components/ui/button"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useReducedMotionPreference } from "@/hooks/useReducedMotionPreference"
import { cn } from "@/lib/utils"
import { EatingLogo } from "./EatingLogo"
import { resolveSkillsetClashes } from "./skillsetImport"
import { dismissSkillsetToast, openSkills, type SkillsetToast, setSkillsetClash, useSkillsetState } from "./skillsetStore"

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

/** The toast's two lines and its action, from what an import did. */
export function skillsetToastCopy(result: SkillsetImportResult): {
	title: string
	detail: string
	action?: string
	tone: "added" | "nothing" | "error"
} {
	const setName = result.set?.name ?? result.fileName.replace(/\.skillset\.zip$|\.zip$/i, "")
	if (result.error) {
		return {
			title: result.fileName ? `Couldn't add ${result.fileName}` : "Couldn't add that skillset",
			detail: result.error,
			action: "What's a skillset?",
			tone: "error",
		}
	}
	if (!result.set) {
		if (result.notAdded?.length && !result.alreadyHad && !result.skipped) {
			return { title: `Couldn't add items from ${setName}`, detail: "", tone: "error" }
		}
		if (result.skipped) {
			return {
				title: `Nothing added from ${setName}`,
				detail: `Skipped ${plural(result.skipped, "item")} with a name you already use${result.alreadyHad ? ` · already had ${result.alreadyHad}` : ""}.`,
				tone: "nothing",
			}
		}
		return {
			title: `Nothing new in ${setName}`,
			detail: `You already had ${result.alreadyHad === 1 ? "it" : `all ${result.alreadyHad}`}.`,
			tone: "nothing",
		}
	}
	const kinds = SKILL_ITEM_KINDS.flatMap((kind) => {
		const count = result[`${kind}s`] ?? 0
		return count ? [{ kind, count }] : []
	})
	const [first, ...rest] = kinds
	const title = first ? `${plural(first.count, `new ${first.kind}`)} unlocked` : "Skillset added"
	const extras = [
		...rest.map(({ count, kind }) => `+${plural(count, kind)}`),
		`from ${setName}`,
		result.replaced ? `replaced ${result.replaced}` : "",
		result.skipped ? `skipped ${result.skipped}` : "",
		result.alreadyHad ? `already had ${result.alreadyHad}` : "",
	].filter(Boolean)
	return { title, detail: extras.join(" · "), action: "View", tone: "added" }
}

function SkillsetToastCard({ toast, windowFocused }: { toast: SkillsetToast; windowFocused: boolean }) {
	const still = useReducedMotionPreference()
	const [hovered, setHovered] = useState(false)
	const copy = skillsetToastCopy(toast.result)
	const durationMs = copy.tone === "added" ? 8000 : 10000
	const running = windowFocused && !hovered
	const close = () => dismissSkillsetToast(toast.id)
	useToastCountdown(durationMs, running, close)
	const act = () => {
		close()
		openSkills({ tab: "skills", setId: toast.result.set?.id })
	}
	return (
		<div
			className="pointer-events-auto overflow-hidden rounded-md border border-(--vscode-notifications-border,var(--vscode-editorWidget-border)) bg-(--vscode-notifications-background,var(--vscode-editorWidget-background)) text-(--vscode-notifications-foreground,var(--vscode-foreground)) shadow-[0_6px_18px_var(--vscode-widget-shadow)] animate-[toast-in_0.15s_ease-out] motion-reduce:animate-none"
			data-testid="skillset-toast"
			data-tone={copy.tone}
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			role="status">
			<div className="flex items-start gap-2 py-2 pr-1.5 pl-2.5">
				{copy.tone === "error" ? (
					<span aria-hidden className="codicon codicon-warning shrink-0 text-[14px] text-warning" />
				) : (
					<EatingLogo className="size-7" label="" phase={copy.tone === "added" ? "spark" : "idle"} still />
				)}
				<div className="min-w-0 flex-1 text-[12px]">
					<div className="truncate font-medium" title={copy.title}>
						{copy.title}
					</div>
					<div className={cn("text-[11px] text-description", copy.tone !== "error" && "truncate")} title={copy.detail}>
						{copy.detail}
					</div>
					{(toast.result.notAdded?.length ?? 0) > 0 && (
						<ul className="m-0 mt-1 max-h-[35vh] list-none overflow-y-auto p-0 text-[11px] break-words">
							{toast.result.notAdded?.map((item) => (
								<li className="mt-0.5" key={`${item.kind}:${item.name}`}>
									{item.name} wasn't added. {item.reason}
								</li>
							))}
						</ul>
					)}
					{copy.action && copy.tone === "error" && (
						<LinkButton className="mt-0.5 text-[11px]" data-testid="skillset-toast-action" onClick={act}>
							{copy.action}
						</LinkButton>
					)}
				</div>
				{copy.action && copy.tone !== "error" && (
					<Button className="shrink-0 px-2 py-0.5" data-testid="skillset-toast-action" onClick={act} size="xs">
						{copy.action}
					</Button>
				)}
				<HeaderIconButton data-testid="skillset-toast-close" icon="close" label="Dismiss" onClick={close} />
			</div>
			{!still && (
				<div
					aria-hidden
					className="h-0.5 origin-left bg-(--vscode-progressBar-background)"
					style={{
						animation: `toast-countdown ${durationMs}ms linear forwards`,
						animationPlayState: running ? "running" : "paused",
					}}
				/>
			)}
		</div>
	)
}

const CHOICES: { value: SkillsetClashChoice; label: string }[] = [
	{ value: "keep_both", label: "Keep both" },
	{ value: "replace", label: "Replace" },
	{ value: "skip", label: "Skip" },
]

/** What the picked choice does, in a few words. */
function choiceLine(clash: SkillsetClash, choice: SkillsetClashChoice): string {
	if (choice === "keep_both") return `Adds it as ${clash.keepBothName}`
	if (choice === "replace") return "Yours is replaced; theirs arrives switched off"
	return "Not added; yours stays"
}

/**
 * An import that found names already used in the folder its items go to: each one with Keep both, Replace
 * or Skip (the default), then Add. Nothing was added yet; Cancel leaves everything as it was. It stays
 * until the user picks, unlike the toasts.
 */
function SkillsetClashCard({ result, still }: { result: SkillsetImportResult; still: boolean }) {
	const clashes = result.clashes ?? []
	const [choices, setChoices] = useState<Record<string, SkillsetClashChoice>>({})
	const choiceFor = (clash: SkillsetClash) => choices[clash.key] ?? "skip"
	const setName = result.fileName.replace(/\.skillset\.zip$|\.zip$/i, "")
	const adding = (result.pendingNew ?? 0) + clashes.filter((clash) => choiceFor(clash) !== "skip").length
	return (
		<div
			aria-label={`Names you already have in ${setName}`}
			className="pointer-events-auto overflow-hidden rounded-md border border-(--vscode-notifications-border,var(--vscode-editorWidget-border)) bg-(--vscode-notifications-background,var(--vscode-editorWidget-background)) text-(--vscode-notifications-foreground,var(--vscode-foreground)) shadow-[0_6px_18px_var(--vscode-widget-shadow)] animate-[toast-in_0.15s_ease-out] motion-reduce:animate-none"
			data-testid="skillset-clash-card"
			role="group">
			<div className="flex items-start gap-2 py-2 pr-1.5 pl-2.5">
				<span aria-hidden className="codicon codicon-warning shrink-0 text-[14px] text-warning" />
				<div className="min-w-0 flex-1 text-[12px]">
					<div className="font-medium">
						{plural(clashes.length, "name")} you already have in {setName}
					</div>
					<div className="text-[11px] text-description">
						Pick what to do with each. Nothing is added until you do.
						{result.pendingNew ? ` ${plural(result.pendingNew, "other item")} will be added too.` : ""}
					</div>
					<ul className="m-0 mt-1.5 flex max-h-[35vh] list-none flex-col gap-1.5 overflow-y-auto p-0">
						{clashes.map((clash) => {
							const choice = choiceFor(clash)
							return (
								<li className="min-w-0" data-testid={`skillset-clash-${clash.key}`} key={clash.key}>
									<div className="flex min-w-0 items-baseline gap-1.5">
										<span className="shrink-0 text-[11px] text-description">
											{SKILL_ITEM_LABELS[clash.kind]}
										</span>
										<span className="ph-no-capture min-w-0 truncate font-medium" title={clash.existingPath}>
											{clash.name}
										</span>
										<span className="ph-no-capture min-w-0 flex-1 truncate text-[11px] text-description">
											in {clash.folder}
										</span>
									</div>
									<div
										aria-label={`What to do with ${clash.name}`}
										className="mt-0.5 flex flex-wrap items-center gap-1"
										role="radiogroup">
										{CHOICES.map((option) => (
											<button
												aria-checked={choice === option.value}
												className={cn(
													"cursor-pointer rounded-full border border-solid px-2 text-[11px] leading-4 hover:bg-list-hover",
													choice === option.value
														? "border-(--vscode-focusBorder) bg-list-hover text-foreground"
														: "border-editor-group-border bg-transparent text-description",
												)}
												data-testid={`skillset-clash-${clash.key}-${option.value}`}
												key={option.value}
												onClick={() =>
													setChoices((current) => ({ ...current, [clash.key]: option.value }))
												}
												role="radio"
												type="button">
												{option.label}
											</button>
										))}
									</div>
									<div className="ph-no-capture mt-0.5 truncate text-[11px] text-description">
										{choiceLine(clash, choice)}
									</div>
								</li>
							)
						})}
					</ul>
					<div className="mt-2 flex flex-wrap items-center gap-1.5">
						<Button
							className="px-2 py-0.5"
							data-testid="skillset-clash-add"
							onClick={() => void resolveSkillsetClashes(result, choices, still)}
							size="xs">
							{adding ? `Add ${adding}` : "Skip all"}
						</Button>
						<Button
							className="px-2 py-0.5"
							data-testid="skillset-clash-cancel"
							onClick={() => setSkillsetClash(null)}
							size="xs"
							variant="secondary">
							Cancel
						</Button>
					</div>
				</div>
			</div>
		</div>
	)
}

/**
 * What a skillset brought, top right like thread toasts but never silenced by
 * the thread toasts setting: the user just dropped the file and is waiting.
 * An import that found names already used asks here first.
 */
export function SkillsetToasts() {
	const toasts = useSkillsetState((state) => state.toasts)
	const clash = useSkillsetState((state) => state.clash)
	const { windowFocused } = useExtensionState()
	if (!toasts.length && !clash) return null
	return (
		<div
			aria-live="polite"
			className="pointer-events-none fixed top-10 right-2 z-[61] flex w-[min(300px,calc(100%-16px))] flex-col gap-1.5"
			data-testid="skillset-toasts">
			{clash && <SkillsetClashCard key={clash.result.pendingId} result={clash.result} still={clash.still} />}
			{toasts.map((toast) => (
				<SkillsetToastCard key={toast.id} toast={toast} windowFocused={windowFocused !== false} />
			))}
		</div>
	)
}
