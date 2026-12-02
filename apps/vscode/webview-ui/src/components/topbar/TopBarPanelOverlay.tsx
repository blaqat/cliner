import * as DialogPrimitive from "@radix-ui/react-dialog"
import { useEffect, useLayoutEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { openAutomationBuilder } from "@/components/automations/builderNavigation"
import McpServersPanel from "@/components/chat/composer/McpServersPanel"
import { HEADER_ICON_BUTTON_CLASS } from "@/components/chat/task-header/HeaderIconButton"
import ClineRulesPanel from "@/components/cline-rules/ClineRulesPanel"
import { useReducedMotionPreference } from "@/hooks/useReducedMotionPreference"
import { cn } from "@/lib/utils"
import { PANEL_TITLES, PanelSlot, panelHost, rulesItemName, useMountedPanels } from "./panelHost"
import {
	closeTopBarPage,
	openTopBarPage,
	openTopBarPanel,
	requestScriptDraft,
	type TopBarPanel,
	useRulesPanelItem,
	useTopBarPage,
	useTopBarPanel,
} from "./topBarPanels"

/** Closes the panel wherever it is: the overlay and the full page. */
function closePanels() {
	openTopBarPanel(null)
	closeTopBarPage()
}

/**
 * The panels' content. It renders once per panel into a detached element that moves between the
 * overlay and the full page, so switching keeps everything in it as it was: the tab, the open item,
 * unsaved edits, the share page's picks.
 */
function PanelContent({ panel, presentation }: { panel: TopBarPanel; presentation: "overlay" | "page" }) {
	if (panel === "mcp") return <McpServersPanel onOpenSettings={closePanels} />
	return (
		<ClineRulesPanel
			onEditAutomation={(target) => {
				closePanels()
				openAutomationBuilder(target)
			}}
			onOpenFullPage={presentation === "overlay" ? () => openTopBarPage("rules") : undefined}
			onUseScript={(name) => {
				closePanels()
				requestScriptDraft(name)
			}}
			presentation={presentation}
		/>
	)
}

/**
 * The view title bar's MCP servers and Rules & workflows buttons open their panels here: a large
 * panel anchored to the webview's top-right corner, right under those title bar icons, that grows
 * down and out from that corner (no motion under reduced motion). Clicking the same icon again
 * closes it; the other icon switches the content. Escape, ✕ or a click on the backdrop close it
 * too. Focus stays inside while it is open and goes back where it was after. The panels scroll
 * inside; the overlay itself never does, so there is one scrollbar. The full-screen button opens
 * the panel (and whatever is open in it) as a full page instead.
 */
export function TopBarPanelOverlay() {
	const panel = useTopBarPanel()
	const page = useTopBarPage()
	const rulesItem = useRulesPanelItem()
	const mounted = useMountedPanels()
	const reduceMotion = useReducedMotionPreference()
	const close = () => openTopBarPanel(null)
	// Opened from the title bar, the dialog has no trigger to return to: remember what had focus.
	const returnFocusRef = useRef<HTMLElement | null>(null)
	const isOpen = !!panel
	useLayoutEffect(() => {
		if (isOpen) returnFocusRef.current = document.activeElement as HTMLElement | null
	}, [isOpen])
	// Keep showing the last panel while the overlay animates out.
	const lastPanelRef = useRef(panel)
	if (panel) lastPanelRef.current = panel
	const shown = panel ?? lastPanelRef.current
	const meta = shown ? PANEL_TITLES[shown] : undefined
	// Moved to a page, the overlay goes at once: its content is already on the page.
	const leavingForPage = !panel && !!shown && page === shown

	// The content renders through a portal of its own, so Radix can't tell from the React tree that
	// a press in it (or in a menu it opened) is inside the dialog. A press that went through the
	// content counts as inside; each new press starts outside.
	const pressedInsideRef = useRef(false)
	useEffect(() => {
		const reset = () => {
			pressedInsideRef.current = false
		}
		window.addEventListener("pointerdown", reset, true)
		return () => window.removeEventListener("pointerdown", reset, true)
	}, [])

	// Going home leaves a full page too.
	useEffect(() => {
		document.addEventListener("cline:home", closeTopBarPage)
		return () => document.removeEventListener("cline:home", closeTopBarPage)
	}, [])

	const itemName = shown === "rules" && rulesItem ? rulesItemName(rulesItem) : undefined

	return (
		<>
			{mounted.map((mountedPanel) =>
				createPortal(
					<div
						className="contents"
						key={mountedPanel}
						onPointerDownCapture={() => {
							pressedInsideRef.current = true
						}}>
						<PanelContent panel={mountedPanel} presentation={page === mountedPanel ? "page" : "overlay"} />
					</div>,
					panelHost(mountedPanel),
					mountedPanel,
				),
			)}
			<DialogPrimitive.Root
				onOpenChange={(next) => {
					if (!next) close()
				}}
				open={!!panel}>
				<DialogPrimitive.Portal>
					<DialogPrimitive.Overlay
						className={cn(
							"fixed inset-0 z-50 bg-black/40",
							!reduceMotion &&
								!leavingForPage &&
								"data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 motion-reduce:animate-none",
						)}
						data-testid="top-bar-panel-backdrop"
					/>
					<DialogPrimitive.Content
						aria-describedby={undefined}
						className={cn(
							// Top-right, under the title bar icons; as large as the webview allows, up to 560×720.
							"fixed top-1 right-1 z-50 flex w-[min(560px,calc(100vw-8px))] h-[min(720px,calc(100vh-8px))] origin-top-right flex-col overflow-hidden rounded-xs border border-solid border-menu-foreground/10 bg-menu text-menu-foreground shadow-md outline-none",
							!reduceMotion &&
								!leavingForPage &&
								"data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-90 data-[state=open]:slide-in-from-top-2 data-[state=open]:slide-in-from-right-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:duration-200 data-[state=closed]:duration-150 motion-reduce:animate-none",
						)}
						data-anchor="top-right"
						data-panel={shown ?? undefined}
						data-testid="top-bar-panel"
						onCloseAutoFocus={(event) => {
							event.preventDefault()
							const target = returnFocusRef.current
							returnFocusRef.current = null
							// The page takes focus itself and gives it back when it closes.
							if (leavingForPage) return
							if (target?.isConnected && target !== document.body) target.focus()
						}}
						onPointerDownOutside={(event) => {
							if (pressedInsideRef.current) event.preventDefault()
						}}>
						{shown && meta && (
							<>
								<div className="flex shrink-0 items-center gap-2 border-b border-solid border-x-0 border-t-0 border-menu-foreground/10 py-1.5 pr-1.5 pl-3">
									<span aria-hidden className={`codicon codicon-${meta.icon} text-[14px]! text-description`} />
									<div className="flex min-w-0 flex-1 flex-col">
										<DialogPrimitive.Title className="m-0 text-[13px] font-semibold">
											{meta.title}
										</DialogPrimitive.Title>
										<span className="truncate text-[11px] text-description">{meta.description}</span>
									</div>
									<button
										aria-label={itemName ? `Open ${itemName} as a full page` : "Open as a full page"}
										className={HEADER_ICON_BUTTON_CLASS}
										data-testid="top-bar-panel-full-page"
										onClick={() => openTopBarPage(shown, undefined, returnFocusRef.current)}
										title={itemName ? `Open ${itemName} as a full page` : "Open as a full page"}
										type="button">
										<span aria-hidden className="codicon codicon-screen-full text-[14px]!" />
									</button>
									<DialogPrimitive.Close
										aria-label="Close"
										className={HEADER_ICON_BUTTON_CLASS}
										data-testid="top-bar-panel-close">
										<span aria-hidden className="codicon codicon-close text-[14px]!" />
									</DialogPrimitive.Close>
								</div>
								<PanelSlot panel={shown} />
							</>
						)}
					</DialogPrimitive.Content>
				</DialogPrimitive.Portal>
			</DialogPrimitive.Root>
		</>
	)
}
