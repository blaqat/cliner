import { Empty } from "@shared/proto/cline/common"
import type { PaneCommandsRequest } from "@shared/proto/cline/ui"
import type { Controller } from "../index"
import { PANE_COMMANDS, type PaneCommand } from "./subscribeToPaneCommand"

type SetContext = (key: string, value: boolean) => unknown

let setContext: SetContext | undefined
/** Each webview's available pane commands; a key is on while any webview has it. */
const available = new Map<unknown, ReadonlySet<PaneCommand>>()
const applied = new Map<PaneCommand, boolean>()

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

function apply(): void {
	if (!setContext) return
	for (const command of PANE_COMMANDS) {
		const on = Array.from(available.values()).some((commands) => commands.has(command))
		if (applied.get(command) === on) continue
		applied.set(command, on)
		void Promise.resolve(setContext(paneCommandContextKey(command), on)).catch(() => applied.delete(command))
	}
}

/** Records which pane commands would do something in `owner`'s webview now. */
export function updatePaneCommands(owner: unknown, commands: readonly string[]): void {
	const known = new Set(commands.filter((command): command is PaneCommand => PANE_COMMANDS.includes(command as PaneCommand)))
	if (known.size) available.set(owner, known)
	else available.delete(owner)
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
	applied.clear()
}
