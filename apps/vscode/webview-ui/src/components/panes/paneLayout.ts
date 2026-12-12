/**
 * The pane layout: a small tree of rows and columns whose leaves are panes. Pure functions only;
 * the store ({@link ./paneStore}) keeps the tree and what each pane shows.
 */

export type SplitDir = "row" | "column"

export type PaneNode = { type: "pane"; id: string } | { type: "split"; dir: SplitDir; children: PaneNode[]; sizes: number[] }

/** Where a pane docks against another: one of its edges, or its center (the two swap). */
export type DockZone = "left" | "right" | "top" | "bottom" | "center"
export type MoveDirection = "left" | "right" | "up" | "down"

export const MAX_PANES = 4
export const PANE_MIN_WIDTH = 300
export const PANE_MIN_HEIGHT = 200
/** The divider between two panes, in px. */
export const DIVIDER_SIZE = 4
/** No pane can be dragged smaller than this share of its split. */
const MIN_SHARE = 0.1

export const MAX_PANES_REASON = `Up to ${MAX_PANES} panes`

export interface Rect {
	x: number
	y: number
	w: number
	h: number
}

export function leaf(id: string): PaneNode {
	return { type: "pane", id }
}

/** Pane ids in reading order (left to right, top to bottom within each split). */
export function paneIds(node: PaneNode): string[] {
	return node.type === "pane" ? [node.id] : node.children.flatMap(paneIds)
}

export function paneCount(node: PaneNode): number {
	return paneIds(node).length
}

export function hasPane(node: PaneNode, id: string): boolean {
	return paneIds(node).includes(id)
}

function evenSizes(count: number): number[] {
	return Array.from({ length: count }, () => 1 / count)
}

function normalizeSizes(sizes: number[], count: number): number[] {
	if (sizes.length !== count || sizes.some((size) => !Number.isFinite(size) || size <= 0)) return evenSizes(count)
	const total = sizes.reduce((sum, size) => sum + size, 0)
	return sizes.map((size) => size / total)
}

/** Collapses one-child splits and folds a split into a same-direction parent. */
function simplify(node: PaneNode): PaneNode {
	if (node.type === "pane") return node
	const children: PaneNode[] = []
	const sizes: number[] = []
	const own = normalizeSizes(node.sizes, node.children.length)
	node.children.forEach((raw, index) => {
		const child = simplify(raw)
		if (child.type === "split" && child.dir === node.dir) {
			for (const [at, grandchild] of child.children.entries()) {
				children.push(grandchild)
				sizes.push(own[index] * child.sizes[at])
			}
		} else {
			children.push(child)
			sizes.push(own[index])
		}
	})
	if (children.length === 1) return children[0]
	return { type: "split", dir: node.dir, children, sizes: normalizeSizes(sizes, children.length) }
}

function zoneDir(zone: Exclude<DockZone, "center">): SplitDir {
	return zone === "left" || zone === "right" ? "row" : "column"
}

/**
 * Puts a new pane `newId` beside `targetId` on `side`, splitting the target's room in half.
 * A split in the same direction as the target's parent joins that parent instead of nesting.
 */
export function splitPane(root: PaneNode, targetId: string, newId: string, side: Exclude<DockZone, "center">): PaneNode {
	if (!hasPane(root, targetId) || hasPane(root, newId)) return root
	const dir = zoneDir(side)
	const before = side === "left" || side === "top"
	const replace = (node: PaneNode): PaneNode => {
		if (node.type === "pane") {
			if (node.id !== targetId) return node
			const children = before ? [leaf(newId), node] : [node, leaf(newId)]
			return { type: "split", dir, children, sizes: [0.5, 0.5] }
		}
		const index = node.children.findIndex((child) => child.type === "pane" && child.id === targetId)
		if (index >= 0 && node.dir === dir) {
			const children = [...node.children]
			const sizes = [...node.sizes]
			const half = sizes[index] / 2
			sizes[index] = half
			children.splice(before ? index : index + 1, 0, leaf(newId))
			sizes.splice(before ? index : index + 1, 0, half)
			return { ...node, children, sizes }
		}
		return { ...node, children: node.children.map(replace) }
	}
	return simplify(replace(root))
}

/** The tree without pane `id`; its room goes to its siblings. Undefined if it was the last pane. */
export function removePane(root: PaneNode, id: string): PaneNode | undefined {
	const remove = (node: PaneNode): PaneNode | undefined => {
		if (node.type === "pane") return node.id === id ? undefined : node
		const children: PaneNode[] = []
		const sizes: number[] = []
		node.children.forEach((child, index) => {
			const kept = remove(child)
			if (kept) {
				children.push(kept)
				sizes.push(node.sizes[index] ?? 0)
			}
		})
		if (children.length === 0) return undefined
		return { ...node, children, sizes: normalizeSizes(sizes, children.length) }
	}
	const next = remove(root)
	return next && simplify(next)
}

/** Swaps two panes' places; the layout's shape stays. */
export function swapPanes(root: PaneNode, a: string, b: string): PaneNode {
	if (a === b || !hasPane(root, a) || !hasPane(root, b)) return root
	const swap = (node: PaneNode): PaneNode => {
		if (node.type === "pane") return node.id === a ? leaf(b) : node.id === b ? leaf(a) : node
		return { ...node, children: node.children.map(swap) }
	}
	return swap(root)
}

/** Drops pane `id` on `targetId`: an edge docks it there, the center swaps the two. */
export function movePane(root: PaneNode, id: string, targetId: string, zone: DockZone): PaneNode {
	if (id === targetId || !hasPane(root, id) || !hasPane(root, targetId)) return root
	if (zone === "center") return swapPanes(root, id, targetId)
	const without = removePane(root, id)
	if (!without) return root
	return splitPane(without, targetId, id, zone)
}

/** Each pane's place in the unit square. */
export function paneRects(root: PaneNode): Map<string, Rect> {
	const rects = new Map<string, Rect>()
	const walk = (node: PaneNode, rect: Rect) => {
		if (node.type === "pane") {
			rects.set(node.id, rect)
			return
		}
		let offset = 0
		node.children.forEach((child, index) => {
			const share = node.sizes[index] ?? 1 / node.children.length
			const childRect =
				node.dir === "row"
					? { x: rect.x + offset * rect.w, y: rect.y, w: share * rect.w, h: rect.h }
					: { x: rect.x, y: rect.y + offset * rect.h, w: rect.w, h: share * rect.h }
			offset += share
			walk(child, childRect)
		})
	}
	walk(root, { x: 0, y: 0, w: 1, h: 1 })
	return rects
}

const EPSILON = 1e-6

/** The nearest pane beside `id` in `direction` that shares an edge with it. */
export function neighborPane(root: PaneNode, id: string, direction: MoveDirection): string | undefined {
	const rects = paneRects(root)
	const from = rects.get(id)
	if (!from) return undefined
	let best: { id: string; overlap: number } | undefined
	for (const [other, rect] of rects) {
		if (other === id) continue
		const touches =
			direction === "left"
				? Math.abs(rect.x + rect.w - from.x) < EPSILON
				: direction === "right"
					? Math.abs(from.x + from.w - rect.x) < EPSILON
					: direction === "up"
						? Math.abs(rect.y + rect.h - from.y) < EPSILON
						: Math.abs(from.y + from.h - rect.y) < EPSILON
		if (!touches) continue
		const overlap =
			direction === "left" || direction === "right"
				? Math.min(from.y + from.h, rect.y + rect.h) - Math.max(from.y, rect.y)
				: Math.min(from.x + from.w, rect.x + rect.w) - Math.max(from.x, rect.x)
		if (overlap > EPSILON && (!best || overlap > best.overlap)) best = { id: other, overlap }
	}
	return best?.id
}

const DIRECTION_EDGE: Record<MoveDirection, Exclude<DockZone, "center">> = {
	left: "left",
	right: "right",
	up: "top",
	down: "bottom",
}

/** Whether `id` already runs along the whole outer edge in `direction` (nowhere further to go). */
function atOuterEdge(root: PaneNode, id: string, direction: MoveDirection): boolean {
	const rect = paneRects(root).get(id)
	if (!rect) return true
	switch (direction) {
		case "left":
			return rect.x < EPSILON && Math.abs(rect.h - 1) < EPSILON
		case "right":
			return Math.abs(rect.x + rect.w - 1) < EPSILON && Math.abs(rect.h - 1) < EPSILON
		case "up":
			return rect.y < EPSILON && Math.abs(rect.w - 1) < EPSILON
		case "down":
			return Math.abs(rect.y + rect.h - 1) < EPSILON && Math.abs(rect.w - 1) < EPSILON
	}
}

/**
 * Keyboard Move: swaps with the pane beside it in that direction; with none there, the pane
 * takes that whole outer edge. Undefined when it can't go further.
 */
export function movePaneInDirection(root: PaneNode, id: string, direction: MoveDirection): PaneNode | undefined {
	if (paneCount(root) < 2 || !hasPane(root, id)) return undefined
	const neighbor = neighborPane(root, id, direction)
	if (neighbor) return swapPanes(root, id, neighbor)
	if (atOuterEdge(root, id, direction)) return undefined
	const without = removePane(root, id)
	if (!without) return undefined
	const edge = DIRECTION_EDGE[direction]
	const before = edge === "left" || edge === "top"
	const dir = zoneDir(edge)
	const share = 1 / (paneCount(without) + 1)
	return simplify({
		type: "split",
		dir,
		children: before ? [leaf(id), without] : [without, leaf(id)],
		sizes: before ? [share, 1 - share] : [1 - share, share],
	})
}

/** The smallest room, in px, the layout needs with every pane at its minimum. */
export function minimumSize(node: PaneNode): { width: number; height: number } {
	if (node.type === "pane") return { width: PANE_MIN_WIDTH, height: PANE_MIN_HEIGHT }
	const sizes = node.children.map(minimumSize)
	const dividers = DIVIDER_SIZE * (node.children.length - 1)
	return node.dir === "row"
		? { width: sizes.reduce((sum, size) => sum + size.width, 0) + dividers, height: Math.max(...sizes.map((s) => s.height)) }
		: { width: Math.max(...sizes.map((s) => s.width)), height: sizes.reduce((sum, size) => sum + size.height, 0) + dividers }
}

/**
 * Whether the whole layout fits `width` × `height` as it's split: every pane gets its minimum at
 * its actual share. If not, only the focused pane shows (with the switcher).
 */
export function layoutFits(root: PaneNode, width: number, height: number): boolean {
	if (root.type === "pane") return true
	const min = minimumSize(root)
	if (width < min.width || height < min.height) return false
	const half = DIVIDER_SIZE / 2
	for (const rect of paneRects(root).values()) {
		const insetX = (rect.x > 0.0001 ? half : 0) + (rect.x + rect.w < 0.9999 ? half : 0)
		const insetY = (rect.y > 0.0001 ? half : 0) + (rect.y + rect.h < 0.9999 ? half : 0)
		if (rect.w * width - insetX < PANE_MIN_WIDTH - 0.5 || rect.h * height - insetY < PANE_MIN_HEIGHT - 0.5) return false
	}
	return true
}

/**
 * The layout with every split's shares raised to its children's minimums at `width` × `height`,
 * taking the room from siblings that can spare it. A split too small for all its minimums keeps
 * its shares. Returns `node` itself when nothing changes.
 */
export function fitSizes(node: PaneNode, width: number, height: number): PaneNode {
	if (node.type === "pane" || width <= 0 || height <= 0) return node
	const row = node.dir === "row"
	const span = (row ? width : height) - DIVIDER_SIZE * (node.children.length - 1)
	let sizes = node.sizes
	if (span > 0) {
		// One divider's width of slack: layoutFits takes half a divider off each inner edge of a pane, so
		// a share at the bare minimum would refit into a layout that doesn't fit (three columns at ~1170 px).
		const mins = node.children.map((child) => {
			const min = minimumSize(child)
			return ((row ? min.width : min.height) + DIVIDER_SIZE) / span
		})
		const deficit = sizes.reduce((sum, size, index) => sum + Math.max(0, mins[index] - size), 0)
		if (deficit > 0.0001 && mins.reduce((sum, min) => sum + min, 0) <= 1) {
			const surplus = sizes.map((size, index) => Math.max(0, size - mins[index]))
			const totalSurplus = surplus.reduce((sum, value) => sum + value, 0)
			sizes = sizes.map((size, index) =>
				size < mins[index] ? mins[index] : size - (deficit * surplus[index]) / totalSurplus,
			)
		}
	}
	let changed = sizes !== node.sizes
	const children = node.children.map((child, index) => {
		const share = Math.max(0, sizes[index] * span)
		const next = fitSizes(child, row ? share : width, row ? height : share)
		if (next !== child) changed = true
		return next
	})
	return changed ? { ...node, sizes, children } : node
}

/** The split at `path` (child indexes from the root), if there is one. */
export function nodeAt(root: PaneNode, path: readonly number[]): PaneNode | undefined {
	let node: PaneNode | undefined = root
	for (const index of path) {
		if (node?.type !== "split") return undefined
		node = node.children[index]
	}
	return node
}

/** Sets the sizes of the split at `path`; each child keeps at least a small share. */
export function setSplitSizes(root: PaneNode, path: readonly number[], sizes: number[]): PaneNode {
	const target = nodeAt(root, path)
	if (target?.type !== "split" || sizes.length !== target.children.length) return root
	const clamped = sizes.map((size) => Math.max(MIN_SHARE, size))
	const next = normalizeSizes(clamped, clamped.length)
	const update = (node: PaneNode, depth: number): PaneNode => {
		if (node.type === "pane") return node
		if (depth === path.length) return { ...node, sizes: next }
		return {
			...node,
			children: node.children.map((child, index) => (index === path[depth] ? update(child, depth + 1) : child)),
		}
	}
	return update(root, 0)
}

/**
 * Moves the divider after child `index` of the split at `path` by `delta` (a share of that
 * split), keeping both neighbors at least {@link MIN_SHARE}.
 */
export function resizeDivider(root: PaneNode, path: readonly number[], index: number, delta: number): PaneNode {
	const target = nodeAt(root, path)
	if (target?.type !== "split" || index < 0 || index >= target.children.length - 1) return root
	const sizes = [...target.sizes]
	const pair = sizes[index] + sizes[index + 1]
	const first = Math.min(pair - MIN_SHARE, Math.max(MIN_SHARE, sizes[index] + delta))
	sizes[index] = first
	sizes[index + 1] = pair - first
	return setSplitSizes(root, path, sizes)
}

/** A saved tree, checked: unknown shapes, duplicate ids or more than {@link MAX_PANES} panes are dropped. */
export function parseLayout(value: unknown): PaneNode | undefined {
	const seen = new Set<string>()
	const parse = (raw: unknown, depth: number): PaneNode | undefined => {
		if (!raw || typeof raw !== "object" || depth > MAX_PANES) return undefined
		const node = raw as Record<string, unknown>
		if (node.type === "pane") {
			if (typeof node.id !== "string" || !node.id || seen.has(node.id)) return undefined
			seen.add(node.id)
			return leaf(node.id)
		}
		if (node.type !== "split" || (node.dir !== "row" && node.dir !== "column") || !Array.isArray(node.children)) {
			return undefined
		}
		const children = node.children.map((child) => parse(child, depth + 1))
		if (children.length === 0 || children.some((child) => !child)) return undefined
		const sizes = Array.isArray(node.sizes) ? node.sizes.map(Number) : []
		return { type: "split", dir: node.dir, children: children as PaneNode[], sizes: normalizeSizes(sizes, children.length) }
	}
	const root = parse(value, 0)
	if (!root || paneCount(root) > MAX_PANES) return undefined
	return simplify(root)
}

/** Where a drop at (`u`, `v`) inside a pane (each 0–1) lands: an edge band docks, the middle swaps. */
export function dropZoneAt(u: number, v: number): DockZone {
	const edges: [DockZone, number][] = [
		["left", u],
		["right", 1 - u],
		["top", v],
		["bottom", 1 - v],
	]
	const [zone, distance] = edges.reduce((best, edge) => (edge[1] < best[1] ? edge : best))
	return distance < 0.25 ? zone : "center"
}

/** The part of a pane's rect a drop in `zone` would take: the preview drawn while dragging. */
export function dropPreviewRect(rect: Rect, zone: DockZone): Rect {
	switch (zone) {
		case "left":
			return { ...rect, w: rect.w / 2 }
		case "right":
			return { ...rect, x: rect.x + rect.w / 2, w: rect.w / 2 }
		case "top":
			return { ...rect, h: rect.h / 2 }
		case "bottom":
			return { ...rect, y: rect.y + rect.h / 2, h: rect.h / 2 }
		default:
			return rect
	}
}

export interface DividerSpec {
	/** The split's path from the root. */
	path: number[]
	/** The divider sits after this child. */
	index: number
	dir: SplitDir
	/** The split's rect (the divider spans it). */
	splitRect: Rect
	/** Where the divider is along the split's axis, in the unit square. */
	at: number
}

/** Every divider in the layout, for dragging. */
export function layoutDividers(root: PaneNode): DividerSpec[] {
	const dividers: DividerSpec[] = []
	const walk = (node: PaneNode, rect: Rect, path: number[]) => {
		if (node.type === "pane") return
		let offset = 0
		node.children.forEach((child, index) => {
			const share = node.sizes[index]
			const childRect =
				node.dir === "row"
					? { x: rect.x + offset * rect.w, y: rect.y, w: share * rect.w, h: rect.h }
					: { x: rect.x, y: rect.y + offset * rect.h, w: rect.w, h: share * rect.h }
			offset += share
			if (index < node.children.length - 1) {
				dividers.push({
					path,
					index,
					dir: node.dir,
					splitRect: rect,
					at: node.dir === "row" ? rect.x + offset * rect.w : rect.y + offset * rect.h,
				})
			}
			walk(child, childRect, [...path, index])
		})
	}
	walk(root, { x: 0, y: 0, w: 1, h: 1 }, [])
	return dividers
}
