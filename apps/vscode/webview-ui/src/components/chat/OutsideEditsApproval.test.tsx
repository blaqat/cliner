import type { ExtensionState } from "@shared/ExtensionMessage"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { OutsideEditsSessionStatus } from "./OutsideEditsApproval"

const mocks = vi.hoisted(() => ({
	state: {} as Pick<ExtensionState, "outsideEditsApproval">,
	setOutsideEditsApproval: vi.fn(),
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: { setOutsideEditsApproval: mocks.setOutsideEditsApproval },
}))

it("shows the active approval and turns it off for the displayed session", async () => {
	mocks.state.outsideEditsApproval = { taskId: "thread", id: "session-approval" }
	mocks.setOutsideEditsApproval.mockResolvedValue({})
	const { rerender } = render(<OutsideEditsSessionStatus />)
	expect(screen.getByText("Edits outside this folder are approved for this session.")).toBeInTheDocument()
	fireEvent.click(screen.getByRole("button", { name: "Turn off" }))
	await waitFor(() =>
		expect(mocks.setOutsideEditsApproval).toHaveBeenCalledWith({ taskId: "thread", approvalId: "session-approval" }),
	)
	mocks.state.outsideEditsApproval = undefined
	rerender(<OutsideEditsSessionStatus />)
	expect(screen.queryByRole("button", { name: "Turn off" })).not.toBeInTheDocument()
})
