import * as PopoverPrimitive from "@radix-ui/react-popover"
import {
	type CSSProperties,
	isValidElement,
	type KeyboardEvent,
	memo,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	type SyntheticEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react"
import { handleMenuKeyDown } from "@/components/chat/composer/menuKeyboard"
import { HeaderIconButton } from "@/components/chat/task-header/HeaderIconButton"
import { HEADER_MENU_CLASS } from "@/components/common/menuStyles"
import { type RowMenuEntry, RowMenuItems } from "@/components/common/RowContextMenu"
import { OneViewContext, useOneView } from "@/components/oneView/OneViewContext"
import { composerScope, forgetComposerScope } from "@/components/taskGroup/composerTaskGroup"
import { Popover, PopoverContent } from "@/components/ui/popover"
import { type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import { modKeyLabel } from "@/utils/platformUtils"
import { PaneStateScope, snapshotNeedsYou, threadSnapshot } from "./PaneScope"
import { PaneIdContext, paneDebug, usePaneDebugRender } from "./paneDebug"
import {
	DIVIDER_SIZE,
	type DividerSpec,
	type DockZone,
	dropPreviewRect,
	dropZoneAt,
	layoutDividers,
	MAX_PANES_REASON,
	type MoveDirection,
	paneIds,
	paneRects,
	type Rect,
} from "./paneLayout"
import {
	canSplit,
	clearPaneNotice,
	closePane,
	dropPane,
	focusPane,
	getPanesState,
	isPaneLive,
	moveBlockedReason,
	movePaneBy,
	notifyPane,
	PANE_SWITCH_PENDING,
	type PaneLocation,
	type PanesState,
	paneBlockReason,
	paneLocation,
	resizePanes,
	retryPaneFocus,
	setPaneRoom,
	setPanesUnavailable,
	splitPaneAt,
	subscribePanes,
	usePaneNotice,
	usePanesSelector,
	usePanesState,
} from "./paneStore"
import { describePaneTitle, paneIcon } from "./paneTitle"
import { sameFields, useWindowStateSelector, WindowStatePublisher } from "./windowState"

/** Pointer travel before a press on a pane header becomes a drag. */
const DRAG_THRESHOLD = 5
/** One arrow-key press on a divider. */
const DIVIDER_STEP = 0.05
/** After a keyboard key (Tab, F6, …), focus landing in a pane focuses that pane. */
const KEYBOARD_FOCUS_MS = 400

export const SPLIT_LIMIT_HINT = `${MAX_PANES_REASON}. Close a pane to split again.`
/** A held action whose switch was replaced by another (focus moved on first). */
export const HELD_SUPERSEDED = "Focus moved to another pane before this one opened, so that didn't run. Try it again."
/** A held action whose switch failed. */
export const HELD_FAILED = "This pane couldn't open its thread, so that didn't run."
/** How long a pane's notice stays up. */
const NOTICE_MS = 8000

export interface PaneInfo {
	title: string
	icon: string
	needsYou: boolean
}

/** A pane's name, icon and whether its thread needs you, from the window's state. */
export function describePane(location: PaneLocation, state: ExtensionStateContextType): PaneInfo {
	const item = location.kind === "thread" ? state.taskHistory?.find((entry) => entry.id === location.id) : undefined
	const needsYou =
		location.kind === "thread" &&
		(state.sessionStatuses?.[location.id] === "waiting" || snapshotNeedsYou(threadSnapshot(state, location.id)))
	return {
		title: describePaneTitle(location, state.taskHistory, state.taskGroups),
		icon: paneIcon(location, item),
		needsYou,
	}
}

function rectStyle(rect: Rect): CSSProperties {
	const half = DIVIDER_SIZE / 2
	const leftInset = rect.x > 0.0001 ? half : 0
	const rightInset = rect.x + rect.w < 0.9999 ? half : 0
	const topInset = rect.y > 0.0001 ? half : 0
	const bottomInset = rect.y + rect.h < 0.9999 ? half : 0
	return {
		left: `calc(${rect.x * 100}% + ${leftInset}px)`,
		top: `calc(${rect.y * 100}% + ${topInset}px)`,
		width: `calc(${rect.w * 100}% - ${leftInset + rightInset}px)`,
		height: `calc(${rect.h * 100}% - ${topInset + bottomInset}px)`,
	}
}

const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 }

/** Whether an event started in a pane's own chrome (its header, menus): those never wait for focus. */
function inChrome(target: EventTarget | null): boolean {
	return target instanceof Element && !!target.closest("[data-pane-chrome]")
}

let lastKeyAt = 0
function noteKey(): void {
	lastKeyAt = Date.now()
}

interface DragState {
	id: string
	/** The pane under the pointer and the zone there; undefined off any other pane. */
	target?: { id: string; zone: DockZone }
}

/**
 * The panes: rows and columns of up to four, each a full chat (or task page, note, home) for its
 * own thread, with draggable dividers. The focused pane has a primary-color border. Without room
 * for every pane's minimum, only the focused pane shows, with a switcher to reach the others.
 */
export const PaneArea = ({ renderPane, hidden }: { renderPane: () => ReactNode; hidden?: boolean }) => {
	const outerRef = useRef<HTMLDivElement>(null)
	const innerRef = useRef<HTMLDivElement>(null)
	const panes = usePanesState()
	const ids = paneIds(panes.root)
	const multi = ids.length > 1
	const showAll = panes.room || !multi
	const rects = paneRects(panes.root)
	const [drag, setDrag] = useState<DragState>()
	// The list's show/hide button is once per window: on the top-left pane (the first in reading
	// order), or the one pane on screen when only the focused one shows.
	const listTogglePane = showAll ? ids[0] : panes.focusedId

	useLayoutEffect(() => {
		const element = outerRef.current
		if (!element) return
		const report = (width: number, height: number) => {
			if (width > 0 && height > 0) setPaneRoom(width, height)
		}
		report(element.clientWidth, element.clientHeight)
		const observer = new ResizeObserver((entries) => {
			const box = entries[0]?.contentRect
			if (box) report(box.width, box.height)
		})
		observer.observe(element)
		return () => observer.disconnect()
	}, [])
	// A new layout needs its room checked again.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measures when the tree changes
	useLayoutEffect(() => {
		const element = outerRef.current
		if (element && element.clientWidth > 0) setPaneRoom(element.clientWidth, element.clientHeight)
	}, [panes.root])
	useEffect(() => () => setPanesUnavailable(), [])

	const paneAt = useCallback(
		(clientX: number, clientY: number, except: string): DragState["target"] => {
			const box = innerRef.current?.getBoundingClientRect()
			if (!box || box.width === 0 || box.height === 0) return undefined
			const x = (clientX - box.left) / box.width
			const y = (clientY - box.top) / box.height
			for (const [id, rect] of rects) {
				if (id === except) continue
				if (x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h) {
					return { id, zone: dropZoneAt((x - rect.x) / rect.w, (y - rect.y) / rect.h) }
				}
			}
			return undefined
		},
		[rects],
	)

	const startDrag = useCallback(
		(id: string, event: ReactPointerEvent<HTMLElement>) => {
			if (event.button !== 0 || !showAll || !multi) return
			const startX = event.clientX
			const startY = event.clientY
			let dragging = false
			let latest: DragState["target"]
			const onMove = (move: PointerEvent) => {
				if (!dragging) {
					if (Math.hypot(move.clientX - startX, move.clientY - startY) < DRAG_THRESHOLD) return
					dragging = true
				}
				latest = paneAt(move.clientX, move.clientY, id)
				setDrag({ id, target: latest })
			}
			const finish = (commit: boolean) => {
				window.removeEventListener("pointermove", onMove)
				window.removeEventListener("pointerup", onUp)
				window.removeEventListener("keydown", onKey, true)
				if (dragging && commit && latest) dropPane(id, latest.id, latest.zone)
				setDrag(undefined)
			}
			const onUp = () => finish(true)
			const onKey = (key: globalThis.KeyboardEvent) => {
				if (key.key === "Escape") {
					key.preventDefault()
					finish(false)
				}
			}
			window.addEventListener("pointermove", onMove)
			window.addEventListener("pointerup", onUp)
			window.addEventListener("keydown", onKey, true)
		},
		[paneAt, showAll, multi],
	)

	// Each pane's header gets one function for the pane's whole life, so a layout change doesn't render it.
	const startDragRef = useRef(startDrag)
	startDragRef.current = startDrag
	const onStartDrag = useCallback((id: string, event: ReactPointerEvent<HTMLElement>) => startDragRef.current(id, event), [])

	const previewRect = drag?.target && rects.get(drag.target.id)

	return (
		<div
			className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", hidden && "hidden")}
			data-testid="pane-area"
			ref={outerRef}>
			<WindowStatePublisher />
			{multi && !showAll && <PaneSwitcher />}
			<div className="relative min-h-0 min-w-0 flex-1" ref={innerRef}>
				{ids.map((id) => (
					<PaneFrame
						hidden={!showAll && id !== panes.focusedId}
						id={id}
						key={id}
						listToggle={id === listTogglePane}
						multi={multi}
						onStartDrag={onStartDrag}
						rect={showAll ? (rects.get(id) ?? FULL) : FULL}>
						{renderPane()}
					</PaneFrame>
				))}
				{showAll &&
					layoutDividers(panes.root).map((divider) => (
						<PaneDivider
							containerRef={innerRef}
							divider={divider}
							key={`${divider.path.join(".")}:${divider.index}`}
						/>
					))}
				{drag && (
					<div aria-hidden className="absolute inset-0 z-30 cursor-grabbing" data-testid="pane-drag-layer">
						{previewRect && drag.target && (
							<div
								className="absolute rounded-xs border border-solid border-(--vscode-focusBorder) bg-(--vscode-editorGroup-dropBackground)"
								data-testid="pane-drop-preview"
								data-zone={drag.target.zone}
								style={rectStyle(dropPreviewRect(previewRect, drag.target.zone))}
							/>
						)}
					</div>
				)}
			</div>
		</div>
	)
}

/** What a held action replays. */
type HeldInput = { kind: "click"; target: Element } | { kind: "key"; target: Element; init: KeyboardEventInit }

/**
 * A replayable action held back while its pane takes focus. It belongs to one switch: it runs only
 * when that switch lands, and is dropped (and the pane says so) when the switch fails or another
 * replaces it, so it can never run later against another thread.
 */
type HeldAction = HeldInput & { generation: number }

interface PaneFrameProps {
	id: string
	rect: Rect
	hidden: boolean
	multi: boolean
	/** Whether this pane's header shows the list's show/hide button. */
	listToggle: boolean
	onStartDrag: (id: string, event: ReactPointerEvent<HTMLElement>) => void
	children: ReactNode
}

/** The same element: same type and key, and the same props. */
function sameElement(a: ReactNode, b: ReactNode): boolean {
	if (a === b) return true
	if (!isValidElement(a) || !isValidElement(b)) return false
	if (a.type !== b.type || a.key !== b.key) return false
	const propsA = a.props as Record<string, unknown>
	const propsB = b.props as Record<string, unknown>
	const keys = Object.keys(propsA)
	return keys.length === Object.keys(propsB).length && keys.every((key) => propsA[key] === propsB[key])
}

/**
 * Memoized: the layout renders every pane again on any change to any pane (a focus switch), and a
 * pane whose place, size and chat are the same has nothing to redo.
 */
const PaneFrame = memo(PaneFrameView, (previous: PaneFrameProps, next: PaneFrameProps) => {
	return (
		previous.id === next.id &&
		previous.hidden === next.hidden &&
		previous.multi === next.multi &&
		previous.listToggle === next.listToggle &&
		previous.onStartDrag === next.onStartDrag &&
		previous.rect.x === next.rect.x &&
		previous.rect.y === next.rect.y &&
		previous.rect.w === next.rect.w &&
		previous.rect.h === next.rect.h &&
		sameElement(previous.children, next.children)
	)
})

/** This pane's part of the panes' state. */
interface FrameState {
	focused: boolean
	live: boolean
	locationKey: string
	failed: boolean
}

function frameState(current: PanesState, id: string): FrameState {
	const focused = current.focusedId === id
	return {
		focused,
		live: isPaneLive(current, id),
		locationKey: JSON.stringify(paneLocation(current.panes[id])),
		failed: focused && !!current.focusSwitch?.failed,
	}
}

const sameFrame = (a: FrameState, b: FrameState) =>
	a.focused === b.focused && a.live === b.live && a.locationKey === b.locationKey && a.failed === b.failed

function PaneFrameView({ id, rect, hidden, multi, listToggle, onStartDrag, children }: PaneFrameProps) {
	usePaneDebugRender("PaneFrame", id)
	const { focused, live, locationKey, failed } = usePanesSelector((current) => frameState(current, id), sameFrame)
	const location = useMemo(() => JSON.parse(locationKey) as PaneLocation, [locationKey])
	const held = useRef<HeldAction>()
	const oneView = useOneView()
	const paneOneView = useMemo(() => (listToggle ? oneView : { ...oneView, listToggle: null }), [oneView, listToggle])

	// An action started in a pane that isn't live (Send, Approve, Stop, a link) focuses the pane
	// first, then runs once the host shows the pane's thread, so it acts on that thread. It's tied
	// to its switch: superseded, failed or timed out, it's dropped and the pane says so. Checked on
	// every change to the panes (without rendering this pane for each).
	useEffect(() => {
		const check = () => {
			const action = held.current
			if (!action) return
			const panes = getPanesState()
			const pending = panes.focusSwitch
			if (pending?.paneId === id && pending.generation === action.generation && !pending.failed) return
			held.current = undefined
			const landed = panes.landed
			if (landed?.paneId !== id || landed.generation !== action.generation || !isPaneLive(panes, id)) {
				notifyPane(id, pending?.failed && pending.generation === action.generation ? HELD_FAILED : HELD_SUPERSEDED)
				return
			}
			setTimeout(() => {
				// Checked again as it runs: still this switch, still live.
				const now = getPanesState()
				if (now.landed?.generation !== action.generation || !isPaneLive(now, id)) {
					notifyPane(id, HELD_SUPERSEDED)
					return
				}
				if (!action.target.isConnected) return
				if (action.kind === "click") {
					action.target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
				} else {
					action.target.dispatchEvent(new KeyboardEvent("keydown", { ...action.init, bubbles: true, cancelable: true }))
				}
			}, 0)
		}
		return subscribePanes(check)
	}, [id])
	// A held action, a notice and a composer's task pick never outlive their pane.
	useEffect(
		() => () => {
			held.current = undefined
			clearPaneNotice(id)
			forgetComposerScope(composerScope(id))
		},
		[id],
	)

	const notLive = () => !isPaneLive(getPanesState(), id)
	const hold = (event: SyntheticEvent, action: HeldInput) => {
		event.preventDefault()
		event.stopPropagation()
		focusPane(id)
		const current = getPanesState()
		const pending = current.focusSwitch
		if (pending?.paneId === id && !pending.failed) {
			held.current = { ...action, generation: pending.generation }
			return
		}
		// Focused but not live with no switch to wait for (it failed): nothing runs.
		notifyPane(id, paneBlockReason(current, id) ?? PANE_SWITCH_PENDING)
	}

	const notice = usePaneNotice(id)
	useEffect(() => {
		if (!notice) return
		const timer = setTimeout(() => clearPaneNotice(id), NOTICE_MS)
		return () => clearTimeout(timer)
	}, [notice, id])

	return (
		<section
			aria-labelledby={multi ? paneLabelId(id) : undefined}
			className={cn("absolute flex flex-col overflow-hidden bg-(--vscode-sidebar-background)", hidden && "hidden")}
			data-focused={focused || undefined}
			data-pane-id={id}
			data-testid="pane"
			onClickCapture={(event) => {
				if (inChrome(event.target) || !notLive()) return
				hold(event, { kind: "click", target: event.target as Element })
			}}
			onFocusCapture={(event) => {
				if (inChrome(event.target)) return
				// Keyboard navigation into a pane focuses it; focus moved by code (an autofocus) doesn't.
				if (Date.now() - lastKeyAt < KEYBOARD_FOCUS_MS) focusPane(id)
			}}
			onKeyDownCapture={(event) => {
				noteKey()
				if (event.key !== "Enter" || inChrome(event.target) || !notLive()) return
				hold(event, {
					kind: "key",
					target: event.target as Element,
					init: {
						key: event.key,
						code: event.code,
						shiftKey: event.shiftKey,
						altKey: event.altKey,
						ctrlKey: event.ctrlKey,
						metaKey: event.metaKey,
					},
				})
			}}
			onPointerDownCapture={(event) => {
				if (!inChrome(event.target)) focusPane(id)
			}}
			style={rectStyle(rect)}>
			<PaneTop failed={failed} focused={focused} id={id} location={location} multi={multi} onStartDrag={onStartDrag} />
			{notice && (
				<div
					className="flex shrink-0 items-center gap-2 border-0 border-b border-solid border-editor-group-border px-2 py-1 text-[12px] text-description"
					data-pane-chrome
					data-testid="pane-notice"
					role="status">
					<span aria-hidden className="codicon codicon-info text-[12px]!" />
					<span className="min-w-0 flex-1">{notice.text}</span>
					<button
						className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-link hover:underline"
						onClick={() => clearPaneNotice(id)}
						type="button">
						Dismiss
					</button>
				</div>
			)}
			<div className="relative flex min-h-0 flex-1 flex-col">
				<PaneIdContext.Provider value={id}>
					<OneViewContext.Provider value={paneOneView}>
						<PaneStateScope paneId={id}>{children}</PaneStateScope>
					</OneViewContext.Provider>
				</PaneIdContext.Provider>
				<PaneLoading id={id} live={live} location={location} />
			</div>
			{multi && focused && !hidden && (
				<div
					aria-hidden
					className="pointer-events-none absolute inset-0 z-20 border border-solid border-(--vscode-focusBorder)"
					data-testid="pane-focus-border"
				/>
			)}
		</section>
	)
}

const paneLabelId = (id: string) => `pane-label-${id}`

/**
 * A pane's header, its accessible name and its failed-switch banner: the parts that read the window's
 * state (the thread's title, whether it needs you), through a selector: they render when those change.
 */
const PaneTop = ({
	id,
	location,
	focused,
	failed,
	multi,
	onStartDrag,
}: {
	id: string
	location: PaneLocation
	focused: boolean
	failed: boolean
	multi: boolean
	onStartDrag: (id: string, event: ReactPointerEvent<HTMLElement>) => void
}) => {
	usePaneDebugRender("PaneTop", id)
	const info = useWindowStateSelector((state) => describePane(location, state), sameFields)
	return (
		<>
			{multi && (
				<span hidden id={paneLabelId(id)}>
					{`Pane: ${info.title}${focused ? " (focused)" : ""}`}
				</span>
			)}
			{multi && (
				<PaneHeader
					focused={focused}
					icon={info.icon}
					id={id}
					needsYou={info.needsYou}
					onStartDrag={onStartDrag}
					title={info.title}
				/>
			)}
			{failed && (
				<div
					className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-0 border-b border-solid border-editor-group-border bg-(--vscode-sideBarSectionHeader-background) px-2 py-1.5 text-[12px]"
					data-pane-chrome
					data-testid="pane-switch-failed"
					role="alert">
					<span aria-hidden className="codicon codicon-warning text-[12px]! text-(--vscode-editorWarning-foreground)" />
					<span className="min-w-0 flex-1">
						Couldn't open {info.title}. This pane can't send or approve until it does.
					</span>
					<button
						className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-link hover:underline"
						data-testid="pane-switch-retry"
						onClick={() => retryPaneFocus(id)}
						type="button">
						Retry
					</button>
					{multi && (
						<button
							className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-link hover:underline"
							onClick={() => closePane(id)}
							type="button">
							Close pane
						</button>
					)}
				</div>
			)}
		</>
	)
}

/** Over a pane on a thread it has nothing of yet: loading, or why it can't show. */
const PaneLoading = ({ id, live, location }: { id: string; live: boolean; location: PaneLocation }) => {
	usePaneDebugRender("PaneLoading", id)
	const thread = location.kind === "thread" ? location.id : undefined
	const { waiting, inHistory, hydrated } = useWindowStateSelector(
		(state) => ({
			waiting: !!thread && !live && !threadSnapshot(state, thread),
			inHistory: !!thread && !!state.taskHistory?.some((entry) => entry.id === thread),
			hydrated: state.didHydrateState,
		}),
		sameFields,
	)
	useEffect(() => {
		if (waiting) paneDebug("pane-loading", id)
	}, [waiting, id])
	if (!waiting) return null
	return (
		<div
			className="absolute inset-0 z-10 flex flex-col items-start gap-1.5 bg-(--vscode-sidebar-background) p-3 text-[12px] text-description"
			data-testid="pane-loading">
			{inHistory || !hydrated ? (
				<span className="flex items-center gap-1.5">
					<span
						aria-hidden
						className="codicon codicon-loading codicon-modifier-spin text-[12px] motion-reduce:animate-none"
					/>
					Loading…
				</span>
			) : (
				<>
					<span>This thread isn't in your history any more.</span>
					<button
						className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-link hover:underline"
						data-pane-chrome
						onClick={() => closePane(id)}
						type="button">
						Close this pane
					</button>
				</>
			)}
		</div>
	)
}

const ICON_BUTTON_LIMITED = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50"

/**
 * A pane's only chrome: drag handle, title, "Needs you", split, the pane menu and close. Memoized:
 * it renders again only when its own title, icon, focus or split limit changes.
 */
const PaneHeader = memo(function PaneHeader({
	id,
	title,
	icon,
	needsYou,
	focused,
	onStartDrag,
}: {
	id: string
	title: string
	icon: string
	needsYou: boolean
	focused: boolean
	onStartDrag: (id: string, event: ReactPointerEvent<HTMLElement>) => void
}) {
	usePaneDebugRender("PaneHeader", id)
	const info = { title, icon, needsYou }
	const splittable = usePanesSelector(canSplit)
	const mod = modKeyLabel()
	const split = (side: "right" | "bottom") => {
		if (splittable) splitPaneAt(side, { id })
	}
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: pressing the header focuses its pane; dragging it moves the pane
		<div
			className={cn(
				"flex h-6.5 shrink-0 cursor-grab items-center gap-1 border-0 border-b border-solid border-editor-group-border pr-1 pl-1 select-none active:cursor-grabbing",
				focused ? "bg-(--vscode-sideBarSectionHeader-background)" : "bg-transparent",
			)}
			data-pane-chrome
			data-testid="pane-header"
			onPointerDown={(event) => {
				if ((event.target as Element).closest("button")) return
				focusPane(id)
				onStartDrag(id, event)
			}}>
			<span aria-hidden className="codicon codicon-gripper shrink-0 text-[12px]! text-description" title="Drag to move" />
			<span aria-hidden className={cn("codicon shrink-0 text-[12px]! text-description", `codicon-${info.icon}`)} />
			<span
				className={cn(
					"ph-no-capture min-w-0 flex-1 truncate text-[11px]",
					focused ? "font-semibold" : "text-description",
				)}
				data-testid="pane-title"
				title={info.title}>
				{info.title}
			</span>
			{info.needsYou && (
				<span
					className="flex shrink-0 items-center gap-1 text-[11px] text-(--vscode-editorWarning-foreground)"
					data-testid="pane-needs-you"
					title="This thread is waiting for your answer or approval">
					<span aria-hidden className="inline-block size-1.75 rounded-full bg-warning" />
					Needs you
				</span>
			)}
			<HeaderIconButton
				aria-disabled={!splittable || undefined}
				className={ICON_BUTTON_LIMITED}
				data-testid="pane-split-right"
				icon="split-horizontal"
				label="Split right"
				onClick={() => split("right")}
				tooltip={splittable ? `Split right (${mod}\\)` : SPLIT_LIMIT_HINT}
			/>
			<HeaderIconButton
				aria-disabled={!splittable || undefined}
				className={ICON_BUTTON_LIMITED}
				data-testid="pane-split-down"
				icon="split-vertical"
				label="Split down"
				onClick={() => split("bottom")}
				tooltip={splittable ? `Split down (${mod}${mod === "⌘" ? "⌥" : "+Alt+"}\\)` : SPLIT_LIMIT_HINT}
			/>
			<PaneMenu id={id} />
			<HeaderIconButton
				data-testid="pane-close"
				icon="close"
				label="Close pane"
				onClick={() => closePane(id)}
				tooltip="Close this pane (its thread keeps running)"
			/>
		</div>
	)
})

const MOVES: { direction: MoveDirection; label: string; icon: string }[] = [
	{ direction: "left", label: "Move left", icon: "arrow-left" },
	{ direction: "right", label: "Move right", icon: "arrow-right" },
	{ direction: "up", label: "Move up", icon: "arrow-up" },
	{ direction: "down", label: "Move down", icon: "arrow-down" },
]

/** The pane menu (⋯): Move left / right / up / down, the keyboard way to rearrange panes. */
const PaneMenu = ({ id }: { id: string }) => {
	const [open, setOpen] = useState(false)
	// Why each move can't happen, read only while the menu is open.
	const reasons = usePanesSelector((current) =>
		open ? MOVES.map(({ direction }) => moveBlockedReason(id, direction, current) ?? "").join("\n") : "",
	)
	const reasonList = reasons.split("\n")
	const entries: RowMenuEntry[] = MOVES.map(({ direction, label, icon }, index) => {
		const reason = open ? reasonList[index] || undefined : moveBlockedReason(id, direction)
		return {
			icon,
			label,
			disabled: !!reason,
			reason,
			onSelect: () => movePaneBy(id, direction),
			testId: `pane-move-${direction}`,
		}
	})
	entries.push({
		icon: "close",
		label: "Close pane",
		onSelect: () => closePane(id),
		destructive: true,
		testId: "pane-menu-close",
	})
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverPrimitive.Trigger asChild>
				<HeaderIconButton
					aria-expanded={open}
					aria-haspopup="menu"
					data-testid="pane-menu"
					icon="ellipsis"
					label="Pane menu"
					tooltip="Move or close this pane"
				/>
			</PopoverPrimitive.Trigger>
			<PopoverContent
				align="end"
				className={HEADER_MENU_CLASS}
				collisionPadding={8}
				data-pane-chrome
				data-testid="pane-menu-content"
				onKeyDown={(event) => handleMenuKeyDown(event)}
				side="bottom"
				sideOffset={2}>
				<RowMenuItems entries={entries} onDone={() => setOpen(false)} />
			</PopoverContent>
		</Popover>
	)
}

/** A draggable (and arrow-key) divider between two panes; the sizes are remembered. */
const PaneDivider = ({
	divider,
	containerRef,
}: {
	divider: DividerSpec
	containerRef: React.RefObject<HTMLDivElement | null>
}) => {
	const row = divider.dir === "row"
	const { splitRect, at } = divider
	const style: CSSProperties = row
		? {
				left: `calc(${at * 100}% - ${DIVIDER_SIZE / 2}px)`,
				width: DIVIDER_SIZE,
				top: `${splitRect.y * 100}%`,
				height: `${splitRect.h * 100}%`,
			}
		: {
				top: `calc(${at * 100}% - ${DIVIDER_SIZE / 2}px)`,
				height: DIVIDER_SIZE,
				left: `${splitRect.x * 100}%`,
				width: `${splitRect.w * 100}%`,
			}
	const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return
		event.preventDefault()
		const box = containerRef.current?.getBoundingClientRect()
		if (!box) return
		const span = row ? splitRect.w * box.width : splitRect.h * box.height
		if (span <= 0) return
		let last = row ? event.clientX : event.clientY
		const onMove = (move: PointerEvent) => {
			const position = row ? move.clientX : move.clientY
			resizePanes(divider.path, divider.index, (position - last) / span, false)
			last = position
		}
		const onUp = () => {
			window.removeEventListener("pointermove", onMove)
			window.removeEventListener("pointerup", onUp)
			resizePanes(divider.path, divider.index, 0, true)
		}
		window.addEventListener("pointermove", onMove)
		window.addEventListener("pointerup", onUp)
	}
	const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
		const back = row ? "ArrowLeft" : "ArrowUp"
		const forward = row ? "ArrowRight" : "ArrowDown"
		if (event.key !== back && event.key !== forward) return
		event.preventDefault()
		// The divider's share of its split: one step moves it 5% of the split.
		resizePanes(divider.path, divider.index, event.key === back ? -DIVIDER_STEP : DIVIDER_STEP)
	}
	return (
		// biome-ignore lint/a11y/useSemanticElements: a focusable splitter has no semantic element
		<div
			aria-label="Resize panes"
			aria-orientation={row ? "vertical" : "horizontal"}
			aria-valuenow={Math.round(at * 100)}
			className={cn(
				"absolute z-10 bg-editor-group-border outline-none transition-colors duration-150 hover:bg-(--vscode-sash-hoverBorder) focus-visible:bg-(--vscode-focusBorder) motion-reduce:transition-none",
				row ? "cursor-col-resize" : "cursor-row-resize",
			)}
			data-pane-chrome
			data-testid="pane-divider"
			onKeyDown={onKey}
			onPointerDown={startResize}
			role="separator"
			style={style}
			tabIndex={0}
		/>
	)
}

/**
 * Too narrow for every pane: only the focused pane shows, and this row of chips (one per pane)
 * reaches the others. The layout comes back when there's room.
 */
const PaneSwitcher = () => {
	const panes = usePanesState()
	const state = useExtensionState()
	return (
		<div
			aria-label="Panes"
			className="flex shrink-0 items-center gap-1 overflow-x-auto border-0 border-b border-solid border-editor-group-border px-1.5 py-1"
			data-pane-chrome
			data-testid="pane-switcher"
			role="toolbar"
			title="Too narrow to show every pane: pick one. Widen the view to see them side by side.">
			{paneIds(panes.root).map((id) => {
				const info = describePane(paneLocation(panes.panes[id]), state)
				const focused = id === panes.focusedId
				return (
					<button
						aria-pressed={focused}
						className={cn(
							"flex h-5.5 max-w-40 min-w-0 shrink-0 cursor-pointer items-center gap-1 rounded-xs border border-solid px-1.5 text-[11px]",
							focused
								? "border-(--vscode-focusBorder) bg-(--vscode-list-activeSelectionBackground) text-(--vscode-list-activeSelectionForeground)"
								: "border-transparent bg-transparent text-description hover:bg-list-hover hover:text-foreground",
						)}
						data-testid="pane-switcher-chip"
						key={id}
						onClick={() => focusPane(id)}
						title={info.needsYou ? `${info.title} · needs you` : info.title}
						type="button">
						<span aria-hidden className={cn("codicon shrink-0 text-[12px]!", `codicon-${info.icon}`)} />
						<span className="ph-no-capture min-w-0 truncate">{info.title}</span>
						{info.needsYou && (
							<span aria-label="needs you" className="size-1.5 shrink-0 rounded-full bg-warning" role="img" />
						)}
					</button>
				)
			})}
		</div>
	)
}
