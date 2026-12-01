import {
	AUTOMATION_STEP_LABELS,
	type AutomationDefinition,
	type AutomationIssue,
	type AutomationStepKind,
	eachStepIndex,
} from "@shared/automations"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useElementWidth } from "@/components/chat/composer/composerRowLayout"
import { handleMenuKeyDown } from "@/components/chat/composer/menuKeyboard"
import { LinkButton } from "@/components/common/LinkButton"
import { MenuItem } from "@/components/common/MenuItem"
import { HEADER_MENU_CLASS } from "@/components/common/menuStyles"
import ScreenReaderAnnounce from "@/components/common/ScreenReaderAnnounce"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { modKeyLabel } from "@/utils/platformUtils"
import { CanvasNodeCard } from "./CanvasNodeCard"
import { insertStep, kindsAt, moveBlock, moveNodeBy, moveStep, removeNode } from "./edits"
import { type CanvasHandle, dataEdgePath, GUTTER, layoutAutomation, MAX_COLUMN, SIDE_INSPECTOR_FROM } from "./layout"
import {
	type CanvasNodeInfo,
	type CanvasUse,
	canvasNodes,
	issuesByNode,
	nodeKeysById,
	nodeLabel,
	nodePorts,
	nodeUses,
	STEP_ICONS,
} from "./model"
import { altKeyPrefix, NodeInspector } from "./NodeInspector"
import { useMeasuredHeights } from "./useMeasuredHeights"

const INLINE_INSPECTOR = "@inspector"
const SIDE_INSPECTOR = "@panel"
const PANEL_GAP = 12

const KIND_HINTS: Record<string, string> = {
	thread: "One thread runs a prompt on a model",
	together: "Several threads run at once, on different models or prompts",
	checkpoint: "Waits for you: pick a choice or type an answer",
	each: "Runs the steps after it once per item of a list, each in its own task",
	task: "Finds the task tagged with a ticket, or makes one, for the steps to run in",
}

const STACKED_FRAME_SHADOW =
	"3px 3px 0 -1px var(--vscode-sideBar-background), 3px 3px 0 0 var(--vscode-editorGroup-border), 6px 6px 0 -1px var(--vscode-sideBar-background), 6px 6px 0 0 var(--vscode-editorGroup-border)"

/** A deleted node, kept until the next edit so Undo can put it back. */
interface DeletedNode {
	before: AutomationDefinition
	after: AutomationDefinition
	label: string
	/** The key to select again after Undo. */
	key: string
	/** Where the pill sits: the gap the step left, or under the together a thread was removed from. */
	at: { gap: number } | { under: string }
}

/**
 * The automation's steps as an auto-laid-out canvas: Inputs, one node per step (a together's threads side
 * by side, the per-item steps in the For each frame), and Output. Click a node (or Enter) to edit it in
 * the inspector; "+" on an edge adds a step there; drag a node onto an edge or use Alt+↑/↓ to reorder;
 * Delete removes with an inline Undo. Fits the width and scrolls with the page: no zoom or pan.
 */
export function AutomationCanvas({
	definition,
	issues,
	onChange,
}: {
	definition: AutomationDefinition
	issues: readonly AutomationIssue[]
	onChange: (next: AutomationDefinition) => void
}) {
	const wrapRef = useRef<HTMLDivElement>(null)
	// Not laid out yet (and in tests): lay out for the sidebar.
	const builderWidth = useElementWidth(wrapRef) || 340
	const side = builderWidth >= SIDE_INSPECTOR_FROM
	const panelWidth = side ? Math.min(420, Math.max(300, Math.round(builderWidth * 0.4))) : 0
	const { heights, measure } = useMeasuredHeights()

	const [selected, setSelected] = useState<string>()
	const [inspecting, setInspecting] = useState(false)
	const [hovered, setHovered] = useState<string>()
	const [menuAt, setMenuAt] = useState<number>()
	const [drag, setDrag] = useState<{ key: string; from: number }>()
	const [dropAt, setDropAt] = useState<number>()
	const [deleted, setDeleted] = useState<DeletedNode>()
	const [notice, setNotice] = useState<{ key: string; text: string }>()
	const [announcement, setAnnouncement] = useState("")
	const [focusRequest, setFocusRequest] = useState<{ key: string; into?: boolean }>()
	const nodeElements = useRef(new Map<string, HTMLDivElement>())
	const nodeRefs = useRef(new Map<string, (element: HTMLDivElement | null) => void>())
	// One stable ref per node: it's measured, and focused by the arrow keys.
	const nodeRef = (key: string) => {
		let ref = nodeRefs.current.get(key)
		if (!ref) {
			ref = (element) => {
				if (element) nodeElements.current.set(key, element)
				else nodeElements.current.delete(key)
				measure(key)(element)
			}
			nodeRefs.current.set(key, ref)
		}
		return ref
	}
	const inspectorElement = useRef<HTMLElement | null>(null)

	const nodes = useMemo(() => canvasNodes(definition), [definition])
	const selectedNode = nodes.find((node) => node.key === selected)
	const open = inspecting && !!selectedNode
	const inlineKey = open && !side ? selectedNode?.key : undefined
	// Wide: the column is centered in the builder, and room for the side inspector is made only while it's open
	// (then the column and the inspector are centered together).
	const withPanel = open && side
	const canvasWidth = withPanel ? Math.min(builderWidth - panelWidth - PANEL_GAP, MAX_COLUMN + 2 * GUTTER) : builderWidth
	const groupWidth = withPanel ? canvasWidth + PANEL_GAP + panelWidth : canvasWidth
	const offsetX = Math.max(0, Math.round((builderWidth - groupWidth) / 2))
	const inlineHeight = heights[INLINE_INSPECTOR] ?? 260
	const layout = useMemo(
		() =>
			layoutAutomation(definition, canvasWidth, {
				heights,
				...(inlineKey ? { inspector: { key: inlineKey, height: inlineHeight } } : {}),
			}),
		[definition, canvasWidth, heights, inlineKey, inlineHeight],
	)
	const byId = useMemo(() => nodeKeysById(definition, nodes), [definition, nodes])
	const uses = useMemo(
		() => new Map<string, CanvasUse[]>(nodes.map((node) => [node.key, nodeUses(definition, node, byId)])),
		[definition, nodes, byId],
	)
	const placed = useMemo(() => issuesByNode(issues, byId), [issues, byId])
	const each = eachStepIndex(definition.steps)
	const undoable = deleted && deleted.after === definition ? deleted : undefined
	const mod = modKeyLabel()

	useEffect(() => {
		if (!focusRequest) return
		setFocusRequest(undefined)
		if (focusRequest.into) {
			const field = inspectorElement.current?.querySelector<HTMLElement>("input, textarea, select")
			;(field ?? inspectorElement.current)?.focus()
		} else nodeElements.current.get(focusRequest.key)?.focus()
	}, [focusRequest])

	useEffect(() => {
		if (!notice) return
		const timer = setTimeout(() => setNotice(undefined), 6000)
		return () => clearTimeout(timer)
	}, [notice])

	const select = (key: string, options: { inspect?: boolean; focus?: boolean | "into" } = {}) => {
		setSelected(key)
		if (options.inspect !== undefined) setInspecting(options.inspect)
		setNotice(undefined)
		if (options.focus) setFocusRequest({ key, into: options.focus === "into" })
	}

	const insert = (index: number, kind: AutomationStepKind) => {
		const result = insertStep(definition, index, kind)
		setMenuAt(undefined)
		onChange(result.definition)
		setAnnouncement(`Added ${AUTOMATION_STEP_LABELS[kind]}.`)
		select(result.id, { inspect: true, focus: "into" })
	}

	const move = (node: CanvasNodeInfo, by: -1 | 1) => {
		const result = moveNodeBy(definition, node, by)
		if ("reason" in result) {
			setNotice({ key: node.key, text: result.reason })
			setAnnouncement(result.reason)
			return
		}
		onChange(result.definition)
		setNotice(undefined)
		setAnnouncement(`Moved ${nodeLabel(definition, node)} ${by < 0 ? "up" : "down"}.`)
	}

	/** Deletes a node with an inline Undo. `from` keeps the inspector it was removed from open (a Together's thread list). */
	const remove = (node: CanvasNodeInfo, from?: CanvasNodeInfo) => {
		const result = removeNode(definition, node)
		if ("reason" in result) {
			setNotice({ key: node.key, text: result.reason })
			setAnnouncement(result.reason)
			return
		}
		const index = nodes.indexOf(node)
		const gone = (candidate: CanvasNodeInfo) => candidate.key === node.key || candidate.parent === node.key
		const next =
			nodes.slice(index + 1).find((candidate) => !gone(candidate)) ??
			[...nodes.slice(0, index)].reverse().find((candidate) => !gone(candidate))
		onChange(result.definition)
		setDeleted({
			before: definition,
			after: result.definition,
			label: result.label,
			key: from?.key ?? node.key,
			at: node.kind === "member" && node.parent ? { under: node.parent } : { gap: node.stepIndex },
		})
		setAnnouncement(`Deleted ${result.label}. Undo with ${mod}Z.`)
		if (from) return
		setInspecting(false)
		if (next) select(next.key, { focus: true })
	}

	const restore = () => {
		if (!undoable) return
		onChange(undoable.before)
		setDeleted(undefined)
		setAnnouncement(`Restored ${undoable.label}.`)
		select(undoable.key, { focus: true })
	}

	const closeInspector = () => {
		setInspecting(false)
		if (selected) setFocusRequest({ key: selected })
	}

	const onTreeKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
		const target = event.target as HTMLElement
		const key = target.dataset.nodeKey
		const node = key && target.getAttribute("role") === "treeitem" ? nodes.find((n) => n.key === key) : undefined
		if (!node) return
		const index = nodes.indexOf(node)
		const go = (next: CanvasNodeInfo | undefined) => next && select(next.key, { focus: true })
		let handled = true
		switch (event.key) {
			case "ArrowDown":
			case "ArrowUp": {
				const by = event.key === "ArrowDown" ? 1 : -1
				if (event.altKey) move(node, by)
				else go(nodes[index + by])
				break
			}
			case "ArrowRight":
			case "ArrowLeft": {
				const by = event.key === "ArrowRight" ? 1 : -1
				if (node.kind === "member") {
					if (event.altKey) move(node, by)
					else {
						const siblings = nodes.filter((n) => n.kind === "member" && n.parent === node.parent)
						go(
							siblings[siblings.indexOf(node) + by] ??
								(by < 0 ? nodes.find((n) => n.key === node.parent) : undefined),
						)
					}
				} else if (by > 0) go(nodes.find((n) => n.parent === node.key))
				else go(nodes.find((n) => n.key === node.parent))
				break
			}
			case "Home":
				go(nodes[0])
				break
			case "End":
				go(nodes[nodes.length - 1])
				break
			case "Enter":
			case " ":
				select(node.key, { inspect: true, focus: "into" })
				break
			case "Escape":
				if (open) setInspecting(false)
				else handled = false
				break
			case "Delete":
			case "Backspace":
				remove(node)
				break
			case "z":
			case "Z":
				if ((event.metaKey || event.ctrlKey) && !event.shiftKey && undoable) restore()
				else handled = false
				break
			default:
				handled = false
		}
		if (handled) {
			event.preventDefault()
			event.stopPropagation()
		}
	}

	const onInspectorKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
		if (event.key !== "Escape") return
		// Esc in the model picker or another popover inside closes that, not the inspector.
		const target = event.target as HTMLElement
		if (target.closest("[data-radix-popper-content-wrapper], [role='menu'], [role='listbox'], [role='dialog']")) return
		event.preventDefault()
		event.stopPropagation()
		closeInspector()
	}

	const inlineRef = useCallback(
		(element: HTMLElement | null) => {
			inspectorElement.current = element
			measure(INLINE_INSPECTOR)(element)
		},
		[measure],
	)
	const sideRef = useCallback(
		(element: HTMLElement | null) => {
			inspectorElement.current = element
			measure(SIDE_INSPECTOR)(element)
		},
		[measure],
	)

	// Data edges: only for the hovered (else selected) node, into it and out of it.
	const focusKey = hovered ?? selected
	const dataEdges = useMemo(() => {
		const { boxes } = layout
		if (!focusKey || !boxes[focusKey]) return []
		const edges: { key: string; d: string; arrow: string }[] = []
		const add = (from: string, to: string) => {
			const key = `${from}>${to}`
			if (from === to || !boxes[from] || !boxes[to] || edges.some((edge) => edge.key === key)) return
			edges.push({ key, ...dataEdgePath(boxes[from], boxes[to], layout.column) })
		}
		for (const use of uses.get(focusKey) ?? []) if (use.source) add(use.source, focusKey)
		for (const [key, list] of uses) if (list.some((use) => use.source === focusKey)) add(focusKey, key)
		return edges
	}, [layout, focusKey, uses])

	const sideTop = open && side && selectedNode ? (layout.boxes[selectedNode.key]?.y ?? 0) : 0
	const height = Math.max(layout.height, open && side ? sideTop + (heights[SIDE_INSPECTOR] ?? 0) + 8 : 0)
	// Under the together a thread left; below its inline inspector when that is open there (a removal from it).
	const underBox = undoable && "under" in undoable.at ? layout.boxes[undoable.at.under] : undefined
	const belowBox =
		underBox && open && !side && layout.inspector && layout.inspector.key === selectedNode?.key ? layout.inspector : underBox
	const undoAnchor = undoable
		? "gap" in undoable.at
			? layout.handles.find((handle) => "gap" in undoable.at && handle.index === undoable.at.gap)
			: underBox && belowBox
				? { x: underBox.x + underBox.width / 2, y: belowBox.y + belowBox.height + 10 }
				: undefined
		: undefined
	const noticeBox = notice ? layout.boxes[notice.key] : undefined
	const handleLabel = (handle: CanvasHandle) => {
		const before = definition.steps[handle.index - 1]
		const where = before ? `after “${before.title || before.id}”` : "first"
		return `Add a step ${where}${each >= 0 && handle.index > each ? " (runs for each item)" : ""}`
	}

	const inspector = (style: React.CSSProperties, ref: (element: HTMLElement | null) => void, className?: string) =>
		selectedNode && (
			// biome-ignore lint/a11y/noStaticElementInteractions: Esc closes the inspector from any field inside it
			<div className={className} onKeyDown={onInspectorKeyDown} style={style}>
				<NodeInspector
					definition={definition}
					issues={placed.byNode.get(selectedNode.key) ?? []}
					node={selectedNode}
					onChange={onChange}
					onClose={closeInspector}
					onDelete={() => remove(selectedNode)}
					onMove={(by) => move(selectedNode, by)}
					onOpenMember={(id) => {
						const key = byId.get(id)
						if (key) select(key, { inspect: true, focus: "into" })
					}}
					onRemoveMember={(id) => {
						const member = nodes.find((candidate) => candidate.key === byId.get(id))
						if (member) remove(member, selectedNode)
					}}
					ref={ref}
				/>
			</div>
		)

	return (
		<div data-testid="builder-canvas">
			{issues.length > 0 && (
				<div
					className="mb-2 rounded-xs border border-solid border-error/40 px-2 py-1 text-[11px]"
					data-testid="builder-problems">
					<div className="font-medium text-error">
						{issues.length === 1 ? "1 problem" : `${issues.length} problems`} to fix before saving
					</div>
					<ul className="m-0 list-none p-0">
						{[...placed.byNode].flatMap(([key, list]) => {
							const node = nodes.find((candidate) => candidate.key === key)
							return list.map((issue) => (
								<li key={`${key}-${issue.message}`}>
									<button
										className="w-full cursor-pointer truncate border-0 bg-transparent p-0 text-left text-[11px] text-error hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder)"
										data-testid={`builder-problem-${key}`}
										onClick={() => select(key, { inspect: true, focus: "into" })}
										title={issue.message}
										type="button">
										<span className="font-medium">{node ? nodeLabel(definition, node) : key}:</span>{" "}
										{issue.message}
									</button>
								</li>
							))
						})}
					</ul>
					{placed.general.length > 0 && (
						<ul className="m-0 list-none p-0 text-error" data-testid="builder-general-issues">
							{placed.general.map((issue) => (
								<li key={issue.message}>{issue.message}</li>
							))}
						</ul>
					)}
				</div>
			)}
			<div className="relative w-full" ref={wrapRef} style={{ height }}>
				{/* Centered when there's room: the column alone, or the column with the side inspector beside it. */}
				<div className="absolute top-0 bottom-0" style={{ left: offsetX, width: groupWidth }}>
					{layout.frames.map((frame) => (
						<div
							aria-hidden
							className="absolute rounded-xs border border-solid border-link/40"
							key={frame.key}
							style={{
								left: frame.x,
								top: frame.y,
								width: frame.width,
								height: frame.height,
								boxShadow: STACKED_FRAME_SHADOW,
							}}
						/>
					))}
					<svg
						aria-hidden
						className="pointer-events-none absolute top-0 left-0 overflow-visible"
						height={layout.height}
						width={layout.width}>
						<g fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.25}>
							{layout.edges.map((edge) => (
								<g
									data-edge={edge.kind}
									key={edge.key}
									stroke={
										edge.kind === "choice"
											? "var(--vscode-charts-yellow)"
											: "var(--vscode-descriptionForeground)"
									}
									strokeDasharray={edge.kind === "back" ? "4 3" : undefined}
									strokeOpacity={edge.kind === "flow" ? 0.5 : 0.8}>
									<path d={edge.d} />
									{edge.arrow && <path d={edge.arrow} strokeDasharray="none" />}
								</g>
							))}
							{dataEdges.map((edge) => (
								<g data-edge="data" key={edge.key} stroke="var(--vscode-textLink-foreground)" strokeOpacity={0.9}>
									<path d={edge.d} strokeDasharray="3 3" />
									<path d={edge.arrow} />
								</g>
							))}
						</g>
					</svg>
					{layout.labels.map((label) => (
						<span
							className="pointer-events-none absolute -translate-x-full text-[10px] leading-3 whitespace-nowrap text-description italic"
							key={label.key}
							style={{ left: label.x, top: label.y - 6 }}>
							{label.text}
						</span>
					))}
					<div
						aria-describedby="builder-canvas-keys"
						aria-label="Automation steps"
						className="pointer-events-none absolute top-0 left-0"
						onKeyDown={onTreeKeyDown}
						role="tree"
						style={{ width: layout.width, height: layout.height }}>
						{layout.nodes.map((node, index) => {
							const box = layout.boxes[node.key]
							if (!box) return null
							const step = node.stepIndex >= 0 ? definition.steps[node.stepIndex] : undefined
							const draggable = node.kind === "step" && step?.kind !== "task"
							return (
								<CanvasNodeCard
									box={box}
									chipColumns={layout.chipColumns[node.key]}
									className="pointer-events-auto"
									definition={definition}
									draggable={draggable}
									dragging={drag?.key === node.key}
									issues={placed.byNode.get(node.key) ?? []}
									key={node.key}
									node={node}
									onDragEnd={() => {
										setDrag(undefined)
										setDropAt(undefined)
									}}
									onDragStart={(event) => {
										if (!draggable) return
										event.dataTransfer?.setData("text/plain", node.key)
										if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
										setDrag({ key: node.key, from: node.stepIndex })
									}}
									onMouseEnter={() => setHovered(node.key)}
									onMouseLeave={() => setHovered((current) => (current === node.key ? undefined : current))}
									onSelect={() => select(node.key, { inspect: true })}
									ports={nodePorts(definition, node)}
									position={{ index, of: layout.nodes.length }}
									ref={nodeRef(node.key)}
									selected={selected === node.key}
									tabStop={selectedNode ? selectedNode.key === node.key : index === 0}
									uses={uses.get(node.key) ?? []}
								/>
							)
						})}
					</div>
					{open &&
						!side &&
						layout.inspector &&
						inspector(
							{ left: layout.inspector.x, top: layout.inspector.y, width: layout.inspector.width },
							inlineRef,
							"absolute",
						)}
					{open &&
						side &&
						inspector({ left: canvasWidth + PANEL_GAP, top: sideTop, width: panelWidth }, sideRef, "absolute")}
					{!drag &&
						layout.handles.map((handle) => {
							const kinds = kindsAt(definition, handle.index)
							if (kinds.length === 0 || (undoable && "gap" in undoable.at && undoable.at.gap === handle.index))
								return null
							return (
								<Popover
									key={handle.index}
									onOpenChange={(next) => setMenuAt(next ? handle.index : undefined)}
									open={menuAt === handle.index}>
									<PopoverTrigger asChild>
										<button
											aria-label={handleLabel(handle)}
											className={cn(
												"absolute flex size-[18px] cursor-pointer items-center justify-center rounded-full border border-solid border-editor-group-border bg-sidebar-background p-0 text-description hover:border-(--vscode-focusBorder) hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-(--vscode-focusBorder) data-[state=open]:border-(--vscode-focusBorder) data-[state=open]:text-foreground",
											)}
											data-testid={`builder-insert-${handle.index}`}
											style={{ left: handle.x - 9, top: handle.y - 9 }}
											title={handleLabel(handle)}
											type="button">
											<span aria-hidden className="codicon codicon-add text-[11px]!" />
										</button>
									</PopoverTrigger>
									<PopoverContent
										align="center"
										className={HEADER_MENU_CLASS}
										onKeyDown={handleMenuKeyDown}
										side="bottom">
										<div aria-label="Add a step" className="flex flex-col" role="menu">
											{kinds.map((kind) => (
												<MenuItem
													data-testid={`builder-add-${kind}`}
													icon={STEP_ICONS[kind]}
													key={kind}
													label={AUTOMATION_STEP_LABELS[kind]}
													onClick={() => insert(handle.index, kind)}
													title={KIND_HINTS[kind]}
												/>
											))}
										</div>
									</PopoverContent>
								</Popover>
							)
						})}
					{drag &&
						layout.handles.map((handle) => {
							if (
								moveBlock(definition, drag.from, handle.index) ||
								handle.index === drag.from ||
								handle.index === drag.from + 1
							)
								return null
							const { zone } = handle
							return (
								<div
									className="absolute"
									data-testid={`builder-drop-${handle.index}`}
									key={handle.index}
									onDragLeave={() => setDropAt((current) => (current === handle.index ? undefined : current))}
									onDragOver={(event) => {
										event.preventDefault()
										if (event.dataTransfer) event.dataTransfer.dropEffect = "move"
										setDropAt(handle.index)
									}}
									onDrop={(event) => {
										event.preventDefault()
										const node = nodes.find((candidate) => candidate.key === drag.key)
										onChange(moveStep(definition, drag.from, handle.index))
										setDrag(undefined)
										setDropAt(undefined)
										if (node) {
											setAnnouncement(`Moved ${nodeLabel(definition, node)}.`)
											select(node.key, { focus: true })
										}
									}}
									style={{ left: zone.x, top: zone.y, width: zone.width, height: zone.height }}>
									<div
										className={cn(
											"absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 rounded-full",
											dropAt === handle.index
												? "bg-(--vscode-focusBorder)"
												: "bg-(--vscode-focusBorder)/25",
										)}
									/>
								</div>
							)
						})}
					{!drag && definition.steps.length === 0 && layout.handles[0] && (
						<LinkButton
							className="absolute -translate-y-1/2 text-[11px]"
							data-testid="builder-add-first"
							onClick={() => setMenuAt(0)}
							style={{ left: layout.handles[0].x + 16, top: layout.handles[0].y }}>
							Add the first step
						</LinkButton>
					)}
					{undoable && undoAnchor && (
						<div
							className="absolute flex max-w-[calc(100%-16px)] -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 rounded-full border border-solid border-editor-group-border bg-sidebar-background px-2 text-[11px] leading-5"
							data-testid="builder-undo"
							style={{ left: undoAnchor.x, top: undoAnchor.y }}>
							<span className="min-w-0 truncate text-description">Deleted “{undoable.label}”</span>
							<LinkButton className="shrink-0" onClick={restore} title={`Undo (${mod}Z)`}>
								Undo
							</LinkButton>
							<button
								aria-label="Dismiss"
								className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-description hover:text-foreground"
								onClick={() => setDeleted(undefined)}
								type="button">
								<span aria-hidden className="codicon codicon-close text-[11px]!" />
							</button>
						</div>
					)}
					{notice && noticeBox && (
						<div
							className="absolute z-10 max-w-[calc(100%-16px)] -translate-x-1/2 rounded-xs border border-solid border-warning/50 bg-sidebar-background px-2 py-0.5 text-[11px] text-foreground"
							data-testid="builder-notice"
							style={{ left: noticeBox.x + noticeBox.width / 2, top: noticeBox.y + noticeBox.height + 4 }}>
							{notice.text}
						</div>
					)}
				</div>
			</div>
			<div className="mt-1 text-[10.5px] text-description" id="builder-canvas-keys">
				Click a step or press Enter to edit it. Arrow keys move between steps, {altKeyPrefix()}↑↓ reorders, Delete
				removes, and ＋ adds a step. Drag a step onto a line to move it.
			</div>
			<ScreenReaderAnnounce message={announcement} politeness="polite" />
		</div>
	)
}
