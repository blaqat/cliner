import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { failedRun, runningRun } from "./automationRunFixtures"
import { useMarkAutomationThreadSeen } from "./useRunSeen"

const mocks = vi.hoisted(() => ({ seen: vi.fn() }))
vi.mock("@/services/grpc-client", () => ({
	AutomationServiceClient: { markAutomationRunSeen: (request: unknown) => mocks.seen(request) },
}))

let visibility: DocumentVisibilityState = "visible"
beforeEach(() => {
	mocks.seen.mockReset().mockResolvedValue({})
	visibility = "visible"
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
})
const setVisibility = (next: DocumentVisibilityState) =>
	act(() => {
		visibility = next
		document.dispatchEvent(new Event("visibilitychange"))
	})

describe("useMarkAutomationThreadSeen", () => {
	it("marks the run seen when its thread opens, and again when it fails while on screen", () => {
		const { rerender } = renderHook(({ run }) => useMarkAutomationThreadSeen(run, true, true), {
			initialProps: { run: runningRun() },
		})
		expect(mocks.seen).toHaveBeenCalledTimes(1)
		rerender({ run: failedRun("run-a") })
		expect(mocks.seen).toHaveBeenCalledTimes(2)
	})

	it("a failure behind another view or a hidden panel stays unseen until the thread shows again", () => {
		const { rerender } = renderHook(({ run, shown }) => useMarkAutomationThreadSeen(run, true, shown), {
			initialProps: { run: runningRun(), shown: false },
		})
		rerender({ run: failedRun("run-a"), shown: false })
		expect(mocks.seen).not.toHaveBeenCalled()

		setVisibility("hidden")
		rerender({ run: failedRun("run-a"), shown: true })
		expect(mocks.seen).not.toHaveBeenCalled()
		setVisibility("visible")
		expect(mocks.seen).toHaveBeenCalledWith(expect.objectContaining({ value: "run-a" }))
	})

	it("does nothing for a thread that isn't an automation thread", () => {
		renderHook(() => useMarkAutomationThreadSeen(failedRun(), false, true))
		expect(mocks.seen).not.toHaveBeenCalled()
	})
})
