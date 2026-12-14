import { useEffect, useRef } from "react"
import { BackButton } from "@/components/navigation/BackButton"
import { PANEL_TITLES, PanelSlot } from "./panelHost"
import { closeTopBarPage, type TopBarPanel, takePageReturnFocus } from "./topBarPanels"

const FALLBACK_BACK = { label: "chat", onSelect: closeTopBarPage }

/**
 * A title bar panel (or what's open in it) as a full page over the webview. The same content as
 * the overlay, moved here as it was. Back returns: from an item to the panel's list, and from the
 * panel to where you were. Escape does nothing here; it's a page, not a popup.
 */
export function TopBarPanelPage({ panel }: { panel: TopBarPanel }) {
	const meta = PANEL_TITLES[panel]
	const headerRef = useRef<HTMLDivElement>(null)

	// Focus starts on Back, the page's way out; leaving gives focus back to where it was before.
	useEffect(() => {
		// After the overlay this page came from lets go of focus (its trap would pull it back).
		const frame = requestAnimationFrame(() =>
			headerRef.current?.querySelector<HTMLElement>("[data-testid='crumb-back']")?.focus(),
		)
		return () => {
			cancelAnimationFrame(frame)
			const target = takePageReturnFocus()
			// After the views underneath are interactive again.
			requestAnimationFrame(() => {
				if (target?.isConnected) target.focus()
			})
		}
	}, [])

	return (
		<section
			aria-label={meta.title}
			className="absolute inset-0 z-40 flex flex-col bg-background text-foreground"
			data-panel={panel}
			data-testid="top-bar-page">
			<div
				className="flex shrink-0 items-center gap-1.5 border-b border-solid border-x-0 border-t-0 border-(--vscode-panel-border) py-1.5 pr-2 pl-2"
				ref={headerRef}>
				<BackButton crumbIds={[]} fallback={FALLBACK_BACK} />
				<span aria-hidden className={`codicon codicon-${meta.icon} text-[14px]! text-description`} />
				<div className="flex min-w-0 flex-1 flex-col">
					<h2 className="m-0 truncate text-[13px] font-semibold">{meta.title}</h2>
					<span className="truncate text-[11px] text-description">{meta.description}</span>
				</div>
			</div>
			{/* Wide windows keep lines short enough to read. */}
			<div className="mx-auto flex min-h-0 w-full max-w-[960px] flex-1 flex-col">
				<PanelSlot panel={panel} />
			</div>
		</section>
	)
}
