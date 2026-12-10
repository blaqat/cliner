import { Empty } from "@shared/proto/cline/common"
import type { PaneCommandsRequest } from "@shared/proto/cline/ui"
import type { Controller } from "../index"
import { PANE_COMMANDS, type PaneCommand } from "./subscribeToPaneCommand"

type SetContext = (key: string, value: boolean) => unknown

let setContext: SetContext | undefined
/** Each webview's available pane commands; a key is on while any webview has it. */
const available = new Map<unknown, ReadonlySet<PaneCommand>>()
/** The webviews that hold keyboard focus now. */
const focused = new Set<unknown>()
const applied = new Map<string, boolean>()

/**
 * The `when`-clause key that is on while keyboard focus is inside a Cline webview. VS Code hosts
 * a webview view in an overlay outside the view's DOM, so `focusedView` stays empty while the
 * webview (its composer, say) has focus: a key forwarded from the webview never matches a
 * `focusedView == …` binding, and VS Code's own command for the key runs instead.
 */
export const WEBVIEW_FOCUSED_CONTEXT_KEY = "cline.webviewFocused"

/** The `when`-clause key that a pane command's keybinding requires. */
export function paneCommandContextKey(command: PaneCommand): string {
	return `cline.paneCommand.${command}`
}

/** The host's way to set a `when`-clause context key (VS Code's `setContext`); other hosts have none. */
export function registerPaneCommandContextSetter(setter: SetContext | undefined): void {
	setContext = setter
	applied.clear()
	apply()
}

function set(key: string, on: boolean): void {
	if (!setContext || applied.get(key) === on) return
	applied.set(key, on)
	void Promise.resolve(setContext(key, on)).catch(() => applied.delete(key))
}

function apply(): void {
	if (!setContext) return
	for (const command of PANE_COMMANDS) {
		set(
			paneCommandContextKey(command),
			Array.from(available.values()).some((commands) => commands.has(command)),
		)
	}
	set(WEBVIEW_FOCUSED_CONTEXT_KEY, focused.size > 0)
}

/** Records which pane commands would do something in `owner`'s webview now. */
export function updatePaneCommands(owner: unknown, commands: readonly string[]): void {
	const known = new Set(commands.filter((command): command is PaneCommand => PANE_COMMANDS.includes(command as PaneCommand)))
	if (known.size) available.set(owner, known)
	else available.delete(owner)
	apply()
}

/**
 * Records whether keyboard focus is inside `owner`'s webview. The host also clears it when the
 * view is hidden or disposed, since a webview that goes away may never post its blur.
 */
export function updateWebviewFocus(owner: unknown, isFocused: boolean): void {
	if (isFocused) focused.add(owner)
	else focused.delete(owner)
	apply()
}

/**
 * The webview's pane commands that would do something now. Their keybindings claim a key only
 * then, so with Classic, one pane or the 4-pane limit, VS Code's own command for the key runs.
 */
export async function setPaneCommandsAvailable(controller: Controller, request: PaneCommandsRequest): Promise<Empty> {
	updatePaneCommands(controller, request.commands)
	return Empty.create({})
}

/** Tests only. */
export function resetPaneCommandContext(): void {
	setContext = undefined
	available.clear()
	focused.clear()
	applied.clear()
}
