import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { MarkedCode, MarkedNote } from "./MarkedNote"

describe("full proposal files", () => {
	it("renders every Markdown section and marks a changed block", () => {
		const lines = Array.from({ length: 30 }, (_, index) => `Unchanged line ${index + 1}`)
		const before = ["# Flow", "", ...lines.flatMap((line) => [line, ""]), "## Steps", ""]
		const content = [...before, "Added a step."].join("\n")
		render(
			<MarkedNote
				content={content}
				diff={[
					{ kind: "collapsed", text: before.join("\n") },
					{ kind: "add", text: "Added a step." },
				]}
			/>,
		)
		expect(screen.getByRole("heading", { name: "Flow" })).toBeInTheDocument()
		expect(screen.getByText("Unchanged line 30")).toBeInTheDocument()
		expect(screen.getByText("Added a step.").closest("[data-marked]")).toBeTruthy()
		expect(screen.queryByRole("button", { name: /Flow/ })).not.toBeInTheDocument()
	})

	it("shows source code and marks only added lines", () => {
		render(
			<MarkedCode
				content={"# Script\n**verbatim**"}
				diff={[
					{ kind: "add", text: "# Script" },
					{ kind: "context", text: "**verbatim**" },
				]}
			/>,
		)
		expect(screen.getByText("# Script")).toHaveAttribute("data-marked", "true")
		expect(screen.getByText("**verbatim**")).not.toHaveAttribute("data-marked")
	})
})
