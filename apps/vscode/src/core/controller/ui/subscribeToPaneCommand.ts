import { type EmptyRequest, String as ProtoString } from "@shared/proto/cline/common"
import { Logger } from "@/shared/services/Logger"
import { getRequestRegistry, type StreamingResponseHandler } from "../grpc-handler"
import type { Controller } from "../index"

/** The pane commands the command palette and keybindings send to the webview. */
export const PANE_COMMANDS = ["splitRight", "splitDown", "closePane", "focusNextPane", "focusPreviousPane"] as const
export type PaneCommand = (typeof PANE_COMMANDS)[number]

const activePaneCommandSubscriptions = new Set<StreamingResponseHandler<ProtoString>>()

export async function subscribeToPaneCommand(
	_controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<ProtoString>,
	requestId?: string,
): Promise<void> {
	activePaneCommandSubscriptions.add(responseStream)
	const cleanup = () => {
		activePaneCommandSubscriptions.delete(responseStream)
	}
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "paneCommand_subscription" }, responseStream)
	}
}

/** Sends a pane command to every open Cline webview. */
export async function sendPaneCommandEvent(command: PaneCommand): Promise<void> {
	await Promise.all(
		Array.from(activePaneCommandSubscriptions).map(async (responseStream) => {
			try {
				await responseStream(ProtoString.create({ value: command }), false)
			} catch (error) {
				Logger.error("Error sending pane command:", error)
				activePaneCommandSubscriptions.delete(responseStream)
			}
		}),
	)
}
