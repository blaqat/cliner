import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OptionsButtons } from "./OptionsButtons"

const askResponseMock = vi.hoisted(() => vi.fn())

vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: {
		askResponse: askResponseMock,
	},
}))

describe("OptionsButtons", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("removes hover affordance from the other options immediately after a selection", async () => {
		askResponseMock.mockReturnValue(new Promise(() => undefined))

		render(<OptionsButtons decisionId="question-a" isActive options={["Use this", "Use that"]} taskId="child-a" />)

		const selectedButton = screen.getByRole("button", { name: "Use this" })
		const otherButton = screen.getByRole("button", { name: "Use that" })

		expect(getComputedStyle(otherButton).cursor).toBe("pointer")

		fireEvent.click(selectedButton)

		expect(askResponseMock).toHaveBeenCalledWith(expect.objectContaining({ decisionId: "question-a", taskId: "child-a" }))
		expect(askResponseMock).toHaveBeenCalledTimes(1)
		await waitFor(() => {
			expect(getComputedStyle(selectedButton).cursor).toBe("default")
			expect(getComputedStyle(otherButton).cursor).toBe("default")
		})

		fireEvent.click(otherButton)

		expect(askResponseMock).toHaveBeenCalledTimes(1)
	})

	it("hands the pick to onPick, which sends it with the composer's draft", async () => {
		const onPick = vi.fn(async () => undefined)
		render(<OptionsButtons decisionId="round-1" inputValue="only staging" isActive onPick={onPick} options={["Ship"]} />)
		fireEvent.click(screen.getByRole("button", { name: "Ship" }))
		await waitFor(() => expect(onPick).toHaveBeenCalledWith("Ship", "round-1"))
		expect(askResponseMock).not.toHaveBeenCalled()
	})

	it("re-enables options after askResponse rejects", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
		askResponseMock.mockRejectedValue(new Error("failed"))

		render(<OptionsButtons isActive options={["Use this", "Use that"]} />)

		const selectedButton = screen.getByRole("button", { name: "Use this" })
		const otherButton = screen.getByRole("button", { name: "Use that" })

		fireEvent.click(selectedButton)

		expect(askResponseMock).toHaveBeenCalledTimes(1)
		await waitFor(() => {
			expect(selectedButton).not.toBeDisabled()
			expect(otherButton).not.toBeDisabled()
			expect(getComputedStyle(otherButton).cursor).toBe("pointer")
		})

		consoleError.mockRestore()
	})
})
