import type { ExtensionMessage, ExtensionStateUpdate } from "@shared/ExtensionMessage"
import { encodeVscodeStateMessage, parseWebviewState } from "@shared/webview-state-payload"
import { describe, expect, it } from "vitest"

function stateMessage(state: ExtensionStateUpdate): ExtensionMessage {
	return {
		type: "grpc_response",
		grpc_response: { request_id: "subscription", is_streaming: true, message: { stateJson: JSON.stringify(state) } },
	}
}

describe("VS Code state transport", () => {
	it("keeps small state posts and other replies inline", () => {
		const state = { epoch: 2, stateVersion: 4 }
		const snapshot = stateMessage(state)
		expect(encodeVscodeStateMessage(snapshot)).toBe(snapshot)
		expect(parseWebviewState(snapshot.grpc_response?.message)).toEqual(state)

		const error: ExtensionMessage = { type: "grpc_response", grpc_response: { request_id: "request", error: "closed" } }
		expect(encodeVscodeStateMessage(error)).toBe(error)
	})

	it("transfers large snapshots without changing rows, epoch, or turn state", () => {
		const state: ExtensionStateUpdate = {
			epoch: 5,
			stateVersion: 10,
			turnState: { seq: 9, phase: "resumable" },
			clineMessages: [
				{ ts: 1, seq: 2, epoch: 3, type: "say", say: "text", text: "資料 🐈 café\n".repeat(7_000) },
				{ ts: 2, type: "ask", ask: "resume_task", text: "" },
			],
		}
		const snapshot = stateMessage(state)
		const encoded = encodeVscodeStateMessage(snapshot)
		const unary: ExtensionMessage = {
			...snapshot,
			grpc_response: { ...snapshot.grpc_response, request_id: "unary", is_streaming: false },
		}
		expect(encodeVscodeStateMessage(unary)).toBe(unary)
		expect(encoded.grpc_response?.message.stateJson).toBeInstanceOf(ArrayBuffer)
		expect(encoded.grpc_response).toMatchObject({ request_id: "subscription", is_streaming: true })
		expect(snapshot.grpc_response?.message.stateJson).toBe(JSON.stringify(state))
		expect(parseWebviewState(encoded.grpc_response?.message)).toEqual(state)
	})
})
