import { ALWAYS_SHOWN_TOP_BAR_BUTTON, TOP_BAR_BUTTONS, type TopBarButtonId } from "@shared/topBarButtons"
import { useEffect, useState } from "react"
import { readDock, writeDock } from "@/components/oneView/layoutPrefs"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import { AdvancedFold } from "../shell/AdvancedFold"
import { NumberRow, RowStatus, SelectRow, SettingBlock, SettingGroup, SettingRow, ToggleRow } from "../shell/SettingRow"
import { useSettingsShell } from "../shell/SettingsShellContext"
import { findRow, writeRow } from "../shell/settingsRegistry"
import { updateSetting } from "../utils/settingsHandlers"

const positiveInteger = (text: string) => {
	const n = Number(text)
	return text.trim() && Number.isInteger(n) && n >= 1 ? n : undefined
}
export const LayoutPage = () => {
	const { oneViewEnabled } = useExtensionState()
	const pictureRow = findRow(useSettingsShell().rows, "layout.one-view")
	const [dock, setDock] = useState(readDock)
	useEffect(() => {
		const sync = () => setDock(readDock())
		window.addEventListener("cline:dock-changed", sync)
		window.addEventListener("storage", sync)
		return () => {
			window.removeEventListener("cline:dock-changed", sync)
			window.removeEventListener("storage", sync)
		}
	}, [])
	const selected = !oneViewEnabled ? "classic" : dock === "top" ? "tabs" : "side"
	return (
		<>
			{/* The page's own title names this. The tag's line stays reserved so the pictures don't shift. */}
			<SettingGroup>
				<SettingBlock className="py-3.5" rowId="layout.one-view">
					<div className="flex min-h-[18px] items-center justify-end gap-1.5">
						{pictureRow && <RowStatus row={pictureRow} />}
					</div>
					<div aria-label="Layout" className="grid grid-cols-3 gap-2 py-2" role="radiogroup">
						{[
							["classic", "Classic"],
							["side", "Side Bar"],
							["tabs", "Tab bar"],
						].map(([value, label]) => (
							<button
								aria-checked={selected === value}
								className={`min-w-0 rounded border p-2 text-[12px] ${selected === value ? "border-(--vscode-focusBorder)" : "border-editor-group-border"}`}
								key={value}
								onClick={() => {
									if (value !== "classic") {
										const next = value === "tabs" ? "top" : "left"
										writeDock(next)
										setDock(next)
									}
									updateSetting("oneViewEnabled", value !== "classic")
								}}
								role="radio"
								type="button">
								<div
									aria-hidden
									className={`mb-2 flex h-14 gap-1 rounded border border-editor-group-border p-1 ${value === "tabs" ? "flex-col" : ""}`}>
									{value !== "classic" && (
										<div
											className={`bg-(--vscode-focusBorder)/25 ${value === "tabs" ? "h-2 w-full" : "w-1/3"}`}
										/>
									)}
									<div className="flex flex-1 flex-col justify-end gap-1">
										<div className="h-1 w-3/4 bg-description/25" />
										<div className="h-2 border border-editor-group-border" />
									</div>
								</div>
								{label}
							</button>
						))}
					</div>
				</SettingBlock>
			</SettingGroup>
			<SettingGroup title="Chat">
				<SelectRow
					options={[
						{ value: "steer", label: "Steer" },
						{ value: "interject", label: "Interject" },
					]}
					rowId="layout.enter"
				/>
				<ToggleRow rowId="layout.toasts">
					<AdvancedFold featureId="layout.toasts" summary="how long they stay">
						<ToggleRow rowId="layout.toasts.system" />
						<NumberRow invalid="1 or more, whole seconds" parse={positiveInteger} rowId="layout.toasts.seconds" />
					</AdvancedFold>
				</ToggleRow>
				<ToggleRow rowId="layout.tips" />
				<ToggleRow rowId="layout.side-in-new-pane" />
			</SettingGroup>
			<SettingGroup title="Top bar">
				<SettingRow rowId="layout.top-bar">
					<TopBarButtonChecks />
				</SettingRow>
			</SettingGroup>
		</>
	)
}

/** A checkbox per title-bar button. Settings stays on: it's how the others come back. */
const TopBarButtonChecks = () => {
	const { rows, ctx } = useSettingsShell()
	const [failure, setFailure] = useState<string>()
	const row = findRow(rows, "layout.top-bar")
	if (row?.kind !== "preference") return null
	const hidden = row.read(ctx) as TopBarButtonId[]
	const toggle = (id: TopBarButtonId, show: boolean) => {
		setFailure(undefined)
		const next = show ? hidden.filter((entry) => entry !== id) : [...hidden, id]
		writeRow(row, next, ctx, () => setFailure("Couldn't save. Try again."))
	}
	return (
		<div className="mt-2.5">
			<div
				aria-label="Top bar buttons"
				className="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-x-3 gap-y-1.5"
				role="group">
				{TOP_BAR_BUTTONS.map((button) => {
					const locked = button.id === ALWAYS_SHOWN_TOP_BAR_BUTTON
					return (
						<label
							className={cn(
								"flex min-w-0 items-center gap-1.5 text-[12px]",
								locked ? "cursor-default text-description" : "cursor-pointer text-foreground",
							)}
							key={button.id}
							title={locked ? "Always shown: it's where you turn the others back on." : undefined}>
							<input
								checked={locked || !hidden.includes(button.id)}
								data-testid={`top-bar-button-${button.id}`}
								disabled={locked}
								onChange={(event) => toggle(button.id, event.target.checked)}
								type="checkbox"
							/>
							<span aria-hidden className={`codicon codicon-${button.icon} shrink-0 text-[13px]!`} />
							<span className="min-w-0 truncate">{button.label}</span>
						</label>
					)
				})}
			</div>
			<div className="mt-1.5 text-[11px] text-description">
				Settings always shows: it's where you turn the others back on.
			</div>
			{failure && (
				<div className="mt-1 text-[12px] text-error" role="alert">
					{failure}
				</div>
			)}
		</div>
	)
}
