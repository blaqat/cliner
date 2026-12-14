import type { NotebookDiffLine } from "@shared/task-groups"
import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NotebookDiff } from "./NotebookDiff"

afterEach(() => vi.restoreAllMocks())
describe("NotebookDiff", () => {
	it("shows all lines and scrolls its own body to each change", () => {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const line = this.dataset.diffLine
			const scroll = this.closest<HTMLElement>("[data-proposal-scroll]")
			return new DOMRect(0, line === undefined ? 0 : Number(line) * 20 - (scroll?.scrollTop ?? 0), 340, 20)
		})
		const lines: NotebookDiffLine[] = [
			{ kind: "collapsed", text: "First\nSecond" },
			{ kind: "remove", text: "Read the code." },
			{ kind: "add", text: "Read the tests." },
			{ kind: "context", text: "In the middle" },
			{ kind: "add", text: "Final change" },
			{ kind: "context", text: "Last context line" },
		]
		render(
			<div data-proposal-scroll data-testid="scroll">
				<NotebookDiff jumpToChange lines={lines} />
			</div>,
		)
		const scroll = screen.getByTestId("scroll")
		const previous = screen.getByRole("button", { name: "Previous change" })
		const next = screen.getByRole("button", { name: "Next change" })
		expect(scroll.scrollTop).toBe(20)
		expect(previous).toBeDisabled()
		expect(screen.getByText("First")).toBeInTheDocument()
		expect(screen.getByText("Last context line")).toBeInTheDocument()
		expect(screen.getByText("tests")).toHaveProperty("tagName", "MARK")
		fireEvent.click(next)
		expect(scroll.scrollTop).toBe(80)
		expect(next).toBeDisabled()
		fireEvent.click(previous)
		expect(scroll.scrollTop).toBe(20)
	})
})
