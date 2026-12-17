import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ThreadTagsToolRow } from "./ThreadTagsToolRow"

describe("ThreadTagsToolRow", () => {
	it("shows compact add and remove outcomes", () => {
		render(
			<ThreadTagsToolRow
				tool={{ tool: "thread_tags", threadTagAdd: ["release-5", "branch:foo"], threadTagRemove: ["ABC-123"] }}
			/>,
		)
		const row = screen.getByTestId("thread-tags-tool-row")
		expect(row).toHaveTextContent("Tagged this thread:")
		expect(row).toHaveTextContent("Removed from this thread:")
		for (const tag of ["release-5", "branch:foo", "ABC-123"]) expect(screen.getByText(tag).tagName).toBe("CODE")
	})

	it("shows pending edits without claiming success", () => {
		render(<ThreadTagsToolRow tool={{ tool: "thread_tags", threadTagPending: true, threadTagAdd: ["release-5"] }} />)
		expect(screen.getByTestId("thread-tags-tool-row")).toHaveTextContent("Tagging this thread:")
		expect(screen.queryByText("Tagged this thread:")).toBeNull()
	})

	it("shows save errors without claiming tags changed", () => {
		render(<ThreadTagsToolRow tool={{ tool: "thread_tags", threadTagError: "Save failed", threadTagAdd: ["release-5"] }} />)
		expect(screen.getByTestId("thread-tags-tool-row")).toHaveTextContent("Couldn't update thread tags: Save failed")
		expect(screen.queryByText("release-5")).toBeNull()
	})
})
