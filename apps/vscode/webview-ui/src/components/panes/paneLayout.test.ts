import { describe, expect, it } from "vitest"
import {
	dropPreviewRect,
	dropZoneAt,
	fitSizes,
	layoutDividers,
	layoutFits,
	leaf,
	MAX_PANES,
	minimumSize,
	movePane,
	movePaneInDirection,
	neighborPane,
	type PaneNode,
	paneCount,
	paneIds,
	paneRects,
	parseLayout,
	removePane,
	resizeDivider,
	splitPane,
	swapPanes,
} from "./paneLayout"

const two = (): PaneNode => splitPane(leaf("a"), "a", "b", "right")

describe("pane layout tree", () => {
	it("splits right and down, and joins a same-direction parent instead of nesting", () => {
		const row = splitPane(two(), "b", "c", "right")
		expect(row).toMatchObject({ type: "split", dir: "row" })
		expect(paneIds(row)).toEqual(["a", "b", "c"])
		expect((row as { sizes: number[] }).sizes).toEqual([0.5, 0.25, 0.25])

		const nested = splitPane(two(), "b", "c", "bottom")
		expect(nested).toMatchObject({
			type: "split",
			dir: "row",
			children: [
				{ type: "pane", id: "a" },
				{ type: "split", dir: "column" },
			],
		})
		expect(paneIds(nested)).toEqual(["a", "b", "c"])
	})

	it("splits left and top put the new pane first", () => {
		expect(paneIds(splitPane(leaf("a"), "a", "b", "left"))).toEqual(["b", "a"])
		expect(splitPane(leaf("a"), "a", "b", "top")).toMatchObject({ dir: "column", children: [{ id: "b" }, { id: "a" }] })
	})

	it("closing a pane gives its room to its siblings and collapses one-child splits", () => {
		const three = splitPane(two(), "b", "c", "bottom")
		const closed = removePane(three, "c")
		expect(closed).toEqual({ type: "split", dir: "row", children: [leaf("a"), leaf("b")], sizes: [0.5, 0.5] })
		expect(removePane(closed!, "a")).toEqual(leaf("b"))
		expect(removePane(leaf("a"), "a")).toBeUndefined()
	})

	it("swaps two panes in place", () => {
		const three = splitPane(two(), "b", "c", "bottom")
		const swapped = swapPanes(three, "a", "c")
		expect(paneIds(swapped)).toEqual(["c", "b", "a"])
		expect(movePane(three, "a", "c", "center")).toEqual(swapped)
	})

	it("docks a dragged pane on another pane's edge", () => {
		const three = splitPane(two(), "b", "c", "right")
		// a | b | c → drop a under c: b | (c / a)
		const docked = movePane(three, "a", "c", "bottom")
		expect(docked).toMatchObject({
			dir: "row",
			children: [{ id: "b" }, { type: "split", dir: "column", children: [{ id: "c" }, { id: "a" }] }],
		})
		expect(movePane(three, "a", "a", "left")).toBe(three)
	})

	it("finds the neighbor in each direction and moves by keyboard", () => {
		// a | (b / c)
		const tree = splitPane(two(), "b", "c", "bottom")
		expect(neighborPane(tree, "a", "right")).toBe("b")
		expect(neighborPane(tree, "c", "left")).toBe("a")
		expect(neighborPane(tree, "c", "up")).toBe("b")
		expect(neighborPane(tree, "a", "left")).toBeUndefined()

		expect(paneIds(movePaneInDirection(tree, "c", "left")!)).toEqual(["c", "b", "a"])
		// b has no neighbor above, but doesn't span the top edge: it takes it.
		const up = movePaneInDirection(tree, "b", "up")!
		expect(up).toMatchObject({ dir: "column", children: [{ id: "b" }, { dir: "row" }] })
		// a already runs along the whole left edge.
		expect(movePaneInDirection(tree, "a", "left")).toBeUndefined()
		expect(movePaneInDirection(leaf("a"), "a", "right")).toBeUndefined()
	})

	it("lays panes out in the unit square", () => {
		const rects = paneRects(splitPane(two(), "b", "c", "bottom"))
		expect(rects.get("a")).toEqual({ x: 0, y: 0, w: 0.5, h: 1 })
		expect(rects.get("c")).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 })
	})

	it("knows the room the layout needs", () => {
		const tree = splitPane(two(), "b", "c", "bottom")
		expect(minimumSize(tree)).toEqual({ width: 604, height: 404 })
		expect(layoutFits(tree, 340, 900)).toBe(false)
		expect(layoutFits(tree, 700, 500)).toBe(true)
		expect(layoutFits(leaf("a"), 100, 100)).toBe(true)
	})

	it("resizes a divider, keeping both sides a minimum share", () => {
		const resized = resizeDivider(two(), [], 0, 0.2) as { sizes: number[] }
		expect(resized.sizes[0]).toBeCloseTo(0.7)
		const squeezed = resizeDivider(two(), [], 0, 0.9) as { sizes: number[] }
		expect(squeezed.sizes[1]).toBeCloseTo(0.1)
	})

	it("parses saved layouts and drops bad ones", () => {
		const tree = splitPane(two(), "b", "c", "bottom")
		expect(parseLayout(JSON.parse(JSON.stringify(tree)))).toEqual(tree)
		expect(parseLayout({ type: "split", dir: "row", children: [leaf("a"), leaf("a")], sizes: [1, 1] })).toBeUndefined()
		expect(parseLayout({ type: "pane" })).toBeUndefined()
		const five = { type: "split", dir: "row", children: ["a", "b", "c", "d", "e"].map(leaf), sizes: [] }
		expect(parseLayout(five)).toBeUndefined()
		expect(paneCount(parseLayout({ ...five, children: five.children.slice(0, MAX_PANES) })!)).toBe(MAX_PANES)
	})
	it("a drop near an edge docks there, in the middle it swaps", () => {
		expect(dropZoneAt(0.1, 0.5)).toBe("left")
		expect(dropZoneAt(0.9, 0.5)).toBe("right")
		expect(dropZoneAt(0.5, 0.05)).toBe("top")
		expect(dropZoneAt(0.5, 0.95)).toBe("bottom")
		expect(dropZoneAt(0.5, 0.5)).toBe("center")
		const rect = { x: 0.5, y: 0, w: 0.5, h: 1 }
		expect(dropPreviewRect(rect, "right")).toEqual({ x: 0.75, y: 0, w: 0.25, h: 1 })
		expect(dropPreviewRect(rect, "center")).toEqual(rect)
	})

	it("lists each divider with its split, for dragging", () => {
		const dividers = layoutDividers(splitPane(two(), "b", "c", "bottom"))
		expect(dividers).toEqual([
			{ path: [], index: 0, dir: "row", splitRect: { x: 0, y: 0, w: 1, h: 1 }, at: 0.5 },
			{ path: [1], index: 0, dir: "column", splitRect: { x: 0.5, y: 0, w: 0.5, h: 1 }, at: 0.5 },
		])
	})
})

describe("fitSizes", () => {
	it("refits a split that halved one of two panes into a layout layoutFits accepts", () => {
		// Two even columns at 1167 px; splitting the right one leaves it two quarter-width panes (~291 px).
		const split = splitPane(two(), "b", "c", "right")
		expect(layoutFits(split, 1167, 797)).toBe(false)
		const fitted = fitSizes(split, 1167, 797)
		expect(layoutFits(fitted, 1167, 797)).toBe(true)
	})
})
