import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { PreWithCopyButton } from "./markdownParts"

describe("a code block's copy button", () => {
	afterEach(() => vi.restoreAllMocks())

	it("copies the code without the markdown fences", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined)
		Object.assign(navigator, { clipboard: { writeText } })
		render(
			<PreWithCopyButton>
				<code className="language-ts">{"const a = 1\n"}</code>
			</PreWithCopyButton>,
		)
		fireEvent.click(screen.getByRole("button", { name: "Copy code" }))
		expect(writeText).toHaveBeenCalledWith("const a = 1\n")
		expect(writeText.mock.calls[0][0]).not.toContain("```")
	})
})
