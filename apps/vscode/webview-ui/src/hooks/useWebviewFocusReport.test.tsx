import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWebviewFocusReport } from "./useWebviewFocusReport"

const mocks = vi.hoisted(() => ({ setWebviewFocused: vi.fn() }))

vi.mock("@/services/grpc-client", () => ({
	UiServiceClient: { setWebviewFocused: mocks.setWebviewFocused },
}))

const reported = () => mocks.setWebviewFocused.mock.calls.map(([request]) => request.value)

describe("useWebviewFocusReport", () => {
	let hasFocus: boolean
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.setWebviewFocused.mockResolvedValue({})
		hasFocus = false
		vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus)
	})
	afterEach(() => vi.restoreAllMocks())

	it("tells the host when focus enters and leaves the webview, so Cline's shortcuts claim keys only then", () => {
		const { unmount } = renderHook(() => useWebviewFocusReport())
		expect(reported()).toEqual([false])

		// The composer takes focus: ⌘\ is Cline's now.
		hasFocus = true
		window.dispatchEvent(new Event("focus"))
		// The same focus again (focus moving inside the webview) isn't re-sent.
		window.dispatchEvent(new Event("focus"))
		expect(reported()).toEqual([false, true])

		// The editor takes focus: ⌘\ splits the editor again.
		hasFocus = false
		window.dispatchEvent(new Event("blur"))
		expect(reported()).toEqual([false, true, false])

		hasFocus = true
		window.dispatchEvent(new Event("focus"))
		unmount()
		// Going away while focused leaves the key off.
		expect(reported()).toEqual([false, true, false, true, false])
	})
})
