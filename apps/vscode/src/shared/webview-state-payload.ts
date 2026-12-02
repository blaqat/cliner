import type { ExtensionMessage, ExtensionStateUpdate } from "./ExtensionMessage"

export interface WebviewStatePayload {
	stateJson: string | ArrayBuffer
}

// VS Code transfers buffers separately from the JSON envelope. Keep small posts inline.
const BINARY_STATE_THRESHOLD = 64 * 1024

export function encodeVscodeStateMessage(message: ExtensionMessage): ExtensionMessage {
	const response = message.grpc_response
	const payload = response?.message
	const stateJson = payload?.stateJson
	if (!response?.is_streaming || typeof stateJson !== "string" || stateJson.length < BINARY_STATE_THRESHOLD) {
		return message
	}

	return {
		...message,
		grpc_response: {
			...response,
			message: { ...payload, stateJson: new TextEncoder().encode(stateJson).buffer } satisfies WebviewStatePayload,
		},
	}
}

export function parseWebviewState({ stateJson }: WebviewStatePayload): ExtensionStateUpdate {
	return JSON.parse(typeof stateJson === "string" ? stateJson : new TextDecoder().decode(stateJson))
}
