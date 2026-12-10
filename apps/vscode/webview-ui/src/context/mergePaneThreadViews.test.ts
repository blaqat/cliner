import type { PaneThreadView } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { mergePaneThreadViews } from "./ExtensionStateContext"

const view = (id: string, key = "1"): PaneThreadView => ({ id, key, clineMessages: [] })

describe("mergePaneThreadViews", () => {
	it("keeps unchanged views, takes changed ones, and drops views no longer watched", () => {
		const a = view("a")
		const b = view("b")
		const first = mergePaneThreadViews(undefined, [a, b], ["a", "b"])
		expect(first).toEqual([a, b])
		const b2 = view("b", "2")
		expect(mergePaneThreadViews(first, [b2], ["a", "b"])).toEqual([a, b2])
		expect(mergePaneThreadViews(first, [], ["b"])).toEqual([b])
		expect(mergePaneThreadViews(first, [], [])).toEqual([])
	})

	it("a post without the id list keeps what's there, and nothing changed keeps the same array", () => {
		const first = mergePaneThreadViews(undefined, [view("a")], ["a"])
		expect(mergePaneThreadViews(first, undefined, undefined)).toBe(first)
		expect(mergePaneThreadViews(first, [], ["a"])).toBe(first)
	})
})
