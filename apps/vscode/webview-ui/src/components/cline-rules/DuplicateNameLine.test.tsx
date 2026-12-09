import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DuplicateNameLine } from "./DuplicateNameLine"

const mocks = vi.hoisted(() => ({ rename: vi.fn() }))
vi.mock("@/services/grpc-client", () => ({
	SkillsetServiceClient: { renameSkillItem: (request: unknown) => mocks.rename(request) },
}))

const item = { path: "/w/.claude/skills/review/SKILL.md", isGlobal: false, enabled: true }
const other = { path: "/h/.agents/skills/review/SKILL.md", isGlobal: true, enabled: true, place: "Global .agents/skills" }

describe("DuplicateNameLine", () => {
	beforeEach(() => mocks.rename.mockReset().mockResolvedValue({ json: "{}" }))

	it("names the other places and keeps this one", () => {
		const onKeep = vi.fn()
		render(<DuplicateNameLine item={item} kind="skill" onKeep={onKeep} others={[other]} />)
		expect(screen.getByTestId("duplicate-name-line")).toHaveTextContent("Same name in Global .agents/skills.")
		fireEvent.click(screen.getByTestId("duplicate-keep"))
		expect(onKeep).toHaveBeenCalled()
	})

	it("says when this is already the only one on", () => {
		render(<DuplicateNameLine item={item} kind="skill" onKeep={vi.fn()} others={[{ ...other, enabled: false }]} />)
		expect(screen.getByTestId("duplicate-name-line")).toHaveTextContent("This is the one that's on.")
		expect(screen.queryByTestId("duplicate-keep")).not.toBeInTheDocument()
	})

	it("renames in place, and shows why when it can't", async () => {
		const onRenamed = vi.fn()
		render(<DuplicateNameLine item={item} kind="skill" onKeep={vi.fn()} onRenamed={onRenamed} others={[other]} />)
		fireEvent.click(screen.getByTestId("duplicate-rename"))
		const input = screen.getByTestId("duplicate-rename-input")
		expect(input).toHaveValue("review")
		fireEvent.change(input, { target: { value: "review-mine" } })
		mocks.rename.mockRejectedValueOnce(new Error("review-mine is already used in that folder. Pick another name."))
		fireEvent.keyDown(input, { key: "Enter" })
		expect(await screen.findByRole("alert")).toHaveTextContent("already used")
		fireEvent.click(screen.getByTestId("duplicate-rename-save"))
		await waitFor(() => expect(onRenamed).toHaveBeenCalled())
		expect(mocks.rename).toHaveBeenLastCalledWith(
			expect.objectContaining({ kind: "skill", path: item.path, isGlobal: false, enabled: true, name: "review-mine" }),
		)
		expect(screen.queryByTestId("duplicate-rename-input")).not.toBeInTheDocument()
	})

	it("omits Keep this one and shows the note when items can't be switched off", () => {
		render(
			<DuplicateNameLine
				item={{ path: "/h/.cline/automations/review.md", isGlobal: true, enabled: true, name: "review" }}
				kind="automation"
				note="The workspace copy runs for /review (automations can't be switched off)."
				others={[
					{
						path: "/w/.clinerules/automations/review.md",
						isGlobal: false,
						enabled: true,
						name: "review",
						place: "Workspace .clinerules/automations",
					},
				]}
			/>,
		)
		expect(screen.getByTestId("duplicate-name-line")).toHaveTextContent(
			"Same name in Workspace .clinerules/automations. The workspace copy runs for /review (automations can't be switched off).",
		)
		expect(screen.queryByTestId("duplicate-keep")).not.toBeInTheDocument()
		expect(screen.getByTestId("duplicate-rename")).toBeInTheDocument()
	})
})
