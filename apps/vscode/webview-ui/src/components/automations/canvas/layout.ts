import type { AutomationDefinition } from "@shared/automations"
import { type CanvasNodeInfo, canvasNodes, INPUTS_KEY, nodeKeysById, nodePorts, OUTPUT_KEY } from "./model"

/**
 * The automation canvas's geometry, top to bottom and fit to the width (no positions are saved): node
 * boxes, the flow edges between them, "+" handles on the edges, the For each frame, Threads together's
 * fork and join, an Ask you's choices fed by the members it picks between, and the dashed edge from an
 * Ask you back to the thread its answers go to. Pure, so it can be unit-tested; the canvas measures the
 * cards and lays out again with their heights.
 */

/** At or below this canvas width, Threads together members stack with a bracket instead of sitting side by side. */
export const STACK_AT_MOST = 420
/** From this builder width, the inspector is a side panel; narrower, it opens under the selected node. */
export const SIDE_INSPECTOR_FROM = 640
/** The left and right gutters: data edges curve through the left one, answer back-edges run in the right one. */
export const GUTTER = 16
/** Horizontal padding inside a card; Ask you choice chips are spaced by it. */
export const CARD_PAD = 8
/** The title line's middle: where side edges attach to a card. */
export const HEADER_Y = 14

/** The widest the column of nodes gets; wider builders center it. */
export const MAX_COLUMN = 640
const MIN_WIDTH = 240
/** Between nodes: room for the edge and its "+" handle. */
const GAP = 36
/** Output port chips straddle a card's bottom edge. */
const PORT_ROOM = 8
const FRAME_PAD = 10
const AFTER_FRAME = 20
const MIN_MEMBER = 150
const COLUMN_GAP = 12
const FORK_GAP = 24
const ROW_GAP = 32
const STACK_GAP = 8
const BRACKET = 18
const INSPECTOR_GAP = 14

export interface CanvasBox {
	key: string
	x: number
	y: number
	width: number
	height: number
}

export interface CanvasEdge {
	key: string
	/** flow: solid order; choice: a member into the Ask you chip that picks it; back: where answers go back to. */
	kind: "flow" | "choice" | "back"
	d: string
	/** An arrowhead path, for edges whose direction isn't plain top to bottom. */
	arrow?: string
}

/** A "+" on an edge: inserts a step at `index`. The zone is where a dragged node drops to move there. */
export interface CanvasHandle {
	index: number
	x: number
	y: number
	zone: { x: number; y: number; width: number; height: number }
}

export interface CanvasLabel {
	key: string
	/** The label's right end. */
	x: number
	y: number
	text: string
}

export interface CanvasLayout {
	width: number
	height: number
	/** Together members stack (narrow) instead of sitting side by side. */
	stacked: boolean
	column: { x: number; width: number }
	/** Reading order: Inputs, the steps (members after their together), Output. */
	nodes: CanvasNodeInfo[]
	boxes: Record<string, CanvasBox>
	edges: CanvasEdge[]
	handles: CanvasHandle[]
	/** The For each frame around the per-item steps. */
	frames: CanvasBox[]
	labels: CanvasLabel[]
	/** Ask you steps whose chips sit in a grid of this many columns, one under each member that feeds it. */
	chipColumns: Record<string, number>
	/** Where the inline inspector goes, when one is open (narrow builders). */
	inspector?: CanvasBox
}

export interface LayoutOptions {
	/** Measured card heights by node key; estimates fill the rest. */
	heights?: Readonly<Record<string, number>>
	/** An inline inspector under this node, this tall: the canvas below it moves down. */
	inspector?: { key: string; height: number }
}

/** A first guess before the card is measured. */
function estimatedHeight(definition: AutomationDefinition, node: CanvasNodeInfo): number {
	if (node.kind === "inputs" || node.kind === "output") return 50
	if (node.kind === "member") return 58
	return definition.steps[node.stepIndex]?.kind === "checkpoint" ? 74 : 62
}

const arrowLeft = (x: number, y: number) => `M ${x + 5} ${y - 3.5} L ${x} ${y} L ${x + 5} ${y + 3.5}`
const arrowRight = (x: number, y: number) => `M ${x - 5} ${y - 3.5} L ${x} ${y} L ${x - 5} ${y + 3.5}`
const arrowDown = (x: number, y: number) => `M ${x - 3.5} ${y - 5} L ${x} ${y} L ${x + 3.5} ${y - 5}`

export function layoutAutomation(definition: AutomationDefinition, width: number, options: LayoutOptions = {}): CanvasLayout {
	const total = Math.max(MIN_WIDTH, Math.round(width || 0))
	const stacked = total <= STACK_AT_MOST
	const columnWidth = Math.min(total - 2 * GUTTER, MAX_COLUMN)
	const columnX = Math.round((total - columnWidth) / 2)
	const center = columnX + Math.round(columnWidth / 2)
	const nodes = canvasNodes(definition)
	const steps = definition.steps

	const boxes: Record<string, CanvasBox> = {}
	const edges: CanvasEdge[] = []
	const handles: CanvasHandle[] = []
	const frames: CanvasBox[] = []
	const labels: CanvasLabel[] = []
	const chipColumns: Record<string, number> = {}
	let inspector: CanvasBox | undefined

	const place = (node: CanvasNodeInfo, x: number, y: number, w: number): CanvasBox => {
		const box = {
			key: node.key,
			x: Math.round(x),
			y: Math.round(y),
			width: Math.round(w),
			height: Math.round(options.heights?.[node.key] ?? estimatedHeight(definition, node)),
		}
		boxes[node.key] = box
		return box
	}
	// The inline inspector sits under the node (or under the row of members it's in); returns the new bottom.
	const reserve = (keys: string[], x: number, w: number, bottom: number): number => {
		if (!options.inspector || !keys.includes(options.inspector.key)) return bottom
		inspector = {
			key: options.inspector.key,
			x: Math.round(x),
			y: bottom + INSPECTOR_GAP,
			width: Math.round(w),
			height: Math.round(options.inspector.height),
		}
		return inspector.y + inspector.height
	}
	const edge = (key: string, kind: CanvasEdge["kind"], d: string, arrow?: string) =>
		edges.push({ key, kind, d, ...(arrow ? { arrow } : {}) })

	let x = columnX
	let w = columnWidth
	const handle = (index: number, top: number, height: number, portRoom: number) =>
		handles.push({
			index,
			x: center,
			y: Math.round(top + portRoom + (height - portRoom) / 2),
			zone: { x, y: top, width: w, height },
		})

	const inputs = place(nodes[0], x, 0, w)
	let exitY = reserve([INPUTS_KEY], x, w, inputs.y + inputs.height)
	let portRoom = 0
	let frameTop: number | undefined
	let eachKey: string | undefined
	// A together whose members run straight into the next Ask you's chips instead of joining.
	let feeding: { rows: CanvasBox[][]; toBus: (row: number, member: CanvasBox) => string } | undefined

	for (const node of nodes) {
		if (node.kind !== "step") continue
		const index = node.stepIndex
		const step = steps[index]
		const gapTop = exitY
		const gap = GAP + portRoom
		handle(index, gapTop, gap, portRoom)
		let top = gapTop + gap
		if (step.kind === "each") {
			frameTop = top
			eachKey = node.key
			x = columnX + FRAME_PAD
			w = columnWidth - 2 * FRAME_PAD
			top += FRAME_PAD
		}

		if (feeding && step.kind === "checkpoint") {
			const members = feeding.rows.flat()
			chipColumns[node.key] = members.length
			const chipX = (column: number) => Math.round(x + CARD_PAD + ((column + 0.5) * (w - 2 * CARD_PAD)) / members.length)
			let column = 0
			feeding.rows.forEach((row, r) =>
				row.forEach((member) => {
					edge(`${member.key}:choice`, "choice", `${feeding?.toBus(r, member)} H ${chipX(column++)} V ${top}`)
				}),
			)
		} else {
			edge(`${node.key}:in`, "flow", `M ${center} ${gapTop} V ${top}`)
		}
		feeding = undefined

		const box = place(node, x, top, w)
		const bottom = box.y + box.height
		portRoom = 0
		if (step.kind !== "together") {
			exitY = reserve([node.key], x, w, bottom)
			if (exitY === bottom && nodePorts(definition, node).length) portRoom = PORT_ROOM
			continue
		}

		const headerBottom = reserve([node.key], x, w, bottom)
		const members = nodes.filter((candidate) => candidate.kind === "member" && candidate.stepIndex === index)
		if (members.length === 0) {
			exitY = headerBottom
			continue
		}
		if (stacked) {
			// Stacked members with a bracket on the left: the fork runs into it, the join out of it.
			const bracketX = x + 6
			const stackTop = headerBottom + FORK_GAP
			let y = stackTop
			const placed = members.map((member) => {
				const memberBox = place(member, x + BRACKET, y, w - BRACKET)
				const memberBottom = reserve([member.key], x + BRACKET, w - BRACKET, memberBox.y + memberBox.height)
				const ports = memberBottom === memberBox.y + memberBox.height && nodePorts(definition, member).length > 0
				y = memberBottom + STACK_GAP + (ports ? PORT_ROOM : 0)
				return memberBox
			})
			const bracketTop = stackTop - 10
			const bracketBottom = y - STACK_GAP + 10
			edge(`${node.key}:fork`, "flow", `M ${center} ${headerBottom} V ${bracketTop} H ${bracketX}`)
			edge(
				`${node.key}:bracket`,
				"flow",
				`M ${bracketX} ${bracketTop} V ${bracketBottom}${placed.map((m) => ` M ${bracketX} ${m.y + HEADER_Y} H ${m.x}`).join("")}`,
			)
			edge(`${node.key}:join`, "flow", `M ${bracketX} ${bracketBottom} H ${center} V ${bracketBottom + 8}`)
			exitY = bracketBottom + 8
			continue
		}

		// Side by side, wrapping into rows; lines between rows run down a channel between two columns.
		const columns = Math.min(members.length, Math.max(2, Math.floor((w + COLUMN_GAP) / (MIN_MEMBER + COLUMN_GAP))))
		const memberWidth = Math.floor((w - (columns - 1) * COLUMN_GAP) / columns)
		const rows: CanvasBox[][] = []
		const rowBottoms: number[] = []
		let rowTop = headerBottom + FORK_GAP
		for (let start = 0; start < members.length; start += columns) {
			const row = members
				.slice(start, start + columns)
				.map((member, column) => place(member, x + column * (memberWidth + COLUMN_GAP), rowTop, memberWidth))
			const rowBottom = reserve(
				row.map((memberBox) => memberBox.key),
				x,
				w,
				Math.max(...row.map((memberBox) => memberBox.y + memberBox.height)),
			)
			rows.push(row)
			rowBottoms.push(rowBottom)
			rowTop = rowBottom + ROW_GAP
		}
		const channel = Math.round(x + Math.max(1, Math.floor(columns / 2)) * (memberWidth + COLUMN_GAP) - COLUMN_GAP / 2)
		const forkY = (row: number) => rows[row][0].y - 10
		rows.forEach((row, r) =>
			row.forEach((member) => {
				const mx = member.x + Math.round(member.width / 2)
				const via = r === 0 ? "" : ` H ${channel} V ${forkY(r)}`
				edge(`${member.key}:fork`, "flow", `M ${center} ${headerBottom} V ${forkY(0)}${via} H ${mx} V ${member.y}`)
			}),
		)
		const last = rows.length - 1
		const busY = rowBottoms[last] + 10
		const toBus = (r: number, member: CanvasBox) => {
			const mx = member.x + Math.round(member.width / 2)
			const start = `M ${mx} ${member.y + member.height}`
			return r === last ? `${start} V ${busY}` : `${start} V ${rowBottoms[r] + 10} H ${channel} V ${busY}`
		}
		const next = steps[index + 1]
		if (next?.kind === "checkpoint" && next.choicesFrom === step.id) {
			feeding = { rows, toBus }
			exitY = busY
		} else {
			rows.forEach((row, r) =>
				row.forEach((member) => edge(`${member.key}:join`, "flow", `${toBus(r, member)} H ${center} V ${busY + 8}`)),
			)
			exitY = busY + 8
		}
	}

	const output = nodes[nodes.length - 1]
	let outputTop: number
	if (frameTop !== undefined && eachKey) {
		// The last "+" is inside the frame: a step added there runs once per item.
		const gap = GAP + portRoom
		handle(steps.length, exitY, gap, portRoom)
		const frameBottom = exitY + gap
		frames.push({ key: eachKey, x: columnX, y: frameTop, width: columnWidth, height: frameBottom - frameTop })
		x = columnX
		w = columnWidth
		outputTop = frameBottom + AFTER_FRAME
	} else {
		const gap = GAP + portRoom
		handle(steps.length, exitY, gap, portRoom)
		outputTop = exitY + gap
	}
	edge(`${OUTPUT_KEY}:in`, "flow", `M ${center} ${exitY} V ${outputTop}`)
	const outputBox = place(output, x, outputTop, w)
	const end = reserve([OUTPUT_KEY], x, w, outputBox.y + outputBox.height)

	// Ask you → the thread its typed answers go back to: dashed, up the right gutter.
	const byId = nodeKeysById(definition, nodes)
	let lane = 0
	for (const node of nodes) {
		const step = node.kind === "step" ? steps[node.stepIndex] : undefined
		if (step?.kind !== "checkpoint" || !step.replyTo) continue
		const target = byId.get(step.replyTo)
		const from = boxes[node.key]
		const to = target ? boxes[target] : undefined
		if (!from || !to || to.y >= from.y) continue
		const gutterX = Math.min(total - 3, columnX + columnWidth + 6 + lane * 5)
		lane++
		const fromY = from.y + HEADER_Y
		const toY = to.y + HEADER_Y
		const toX = to.x + to.width
		edge(`${node.key}:back`, "back", `M ${from.x + from.width} ${fromY} H ${gutterX} V ${toY} H ${toX}`, arrowLeft(toX, toY))
		labels.push({ key: `${node.key}:back`, x: gutterX - 6, y: from.y - 8, text: "answers go back" })
	}

	return {
		width: total,
		height: end + 8,
		stacked,
		column: { x: columnX, width: columnWidth },
		nodes,
		boxes,
		edges,
		handles,
		frames,
		labels,
		chipColumns,
		...(inspector ? { inspector } : {}),
	}
}

/**
 * A dashed data edge from the node a value comes from to the node that uses it. Cards at the column's left
 * edge connect on their left side through the gutter; members further right connect at their bottom (as
 * a source) or top (as a user).
 */
export function dataEdgePath(from: CanvasBox, to: CanvasBox, column: { x: number }): { d: string; arrow: string } {
	// Inset by at most the For each frame and the stacked members' bracket: the left side is clear.
	const atLeft = (box: CanvasBox) => box.x - column.x <= FRAME_PAD + BRACKET + 4
	const bulge = Math.round(Math.min(GUTTER - 2, 6 + Math.abs(to.y - from.y) / 60))
	const gutterX = column.x - bulge
	const start = atLeft(from)
		? { x: from.x, y: from.y + HEADER_Y, cx: gutterX, cy: from.y + HEADER_Y }
		: {
				x: from.x + Math.round(from.width / 2),
				y: from.y + from.height,
				cx: from.x + Math.round(from.width / 2),
				cy: from.y + from.height + 36,
			}
	const end = atLeft(to)
		? { x: to.x, y: to.y + HEADER_Y, cx: gutterX, cy: to.y + HEADER_Y }
		: { x: to.x + Math.round(to.width / 2), y: to.y, cx: to.x + Math.round(to.width / 2), cy: to.y - 36 }
	return {
		d: `M ${start.x} ${start.y} C ${start.cx} ${start.cy}, ${end.cx} ${end.cy}, ${end.x} ${end.y}`,
		arrow: atLeft(to) ? arrowRight(end.x, end.y) : arrowDown(end.x, end.y),
	}
}
