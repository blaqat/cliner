import { renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import {
	getComposerSendTaskGroup,
	getComposerTaskGroup,
	setComposerPageTaskGroup,
	setComposerTaskGroup,
	useClearComposerTaskOnLeavingTask,
} from "./composerTaskGroup"

describe("useClearComposerTaskOnLeavingTask", () => {
	afterEach(() => setComposerTaskGroup(undefined))

	it("drops the composer's task pick when you leave a task for home", () => {
		const { rerender } = renderHook(({ inTask }) => useClearComposerTaskOnLeavingTask(inTask), {
			initialProps: { inTask: "task-1" as string | undefined },
		})
		setComposerTaskGroup("task-1")
		rerender({ inTask: undefined })
		expect(getComposerTaskGroup()).toBeUndefined()
	})

	it("keeps a pick made on home, where there's no task to leave", () => {
		const { rerender } = renderHook(({ inTask }) => useClearComposerTaskOnLeavingTask(inTask), {
			initialProps: { inTask: undefined as string | undefined },
		})
		setComposerTaskGroup("task-2")
		rerender({ inTask: undefined })
		expect(getComposerTaskGroup()).toBe("task-2")
	})
})

describe("each pane's composer has its own task pick (finding 6)", () => {
	afterEach(() => {
		setComposerTaskGroup(undefined, "p1")
		setComposerTaskGroup(undefined, "p2")
	})

	it("a pick in pane A's Home composer never files pane B's next thread", () => {
		setComposerTaskGroup("task-x", "p1")
		expect(getComposerSendTaskGroup("p1")).toBe("task-x")
		expect(getComposerSendTaskGroup("p2")).toBeUndefined()
		expect(getComposerSendTaskGroup()).toBeUndefined()
	})

	it("a task page fixes only its own pane's composer", () => {
		setComposerPageTaskGroup("page", "p2")
		expect(getComposerSendTaskGroup("p2")).toBe("page")
		expect(getComposerSendTaskGroup("p1")).toBeUndefined()
		setComposerPageTaskGroup(undefined, "p2")
	})
})
