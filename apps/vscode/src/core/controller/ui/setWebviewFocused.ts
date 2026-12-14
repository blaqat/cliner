import { type BooleanRequest, Empty } from "@shared/proto/cline/common"
import type { Controller } from "../index"
import { updateWebviewFocus } from "./setPaneCommandsAvailable"

/**
 * Whether keyboard focus is inside the webview now. Cline's keybindings (⌘S stash, ⌘K search,
 * the pane shortcuts) claim their key only then; see WEBVIEW_FOCUSED_CONTEXT_KEY.
 */
export async function setWebviewFocused(controller: Controller, request: BooleanRequest): Promise<Empty> {
	updateWebviewFocus(controller, !!request.value)
	return Empty.create({})
}
