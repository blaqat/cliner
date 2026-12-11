export interface SlashCommand {
	name: string
	description?: string
	section?: "default" | "custom" | "mcp" | "automation"
	cliCompatible?: boolean
}

export const BASE_SLASH_COMMANDS: SlashCommand[] = [
	// `/newtask` is an alias of `/compact`: condensing achieves its goal
	// (continue working with a fresh, summarized context window) without the
	// legacy new_task tool. The webview intercepts all three spellings and
	// runs the condense RPC (see useMessageHandlers.handleSendMessage).
	{
		name: "newtask",
		description: "Condenses the current task and continues with a fresh context window",
		section: "default",
		cliCompatible: true,
	},
	{
		name: "deep-planning",
		description: "Create a comprehensive implementation plan before coding",
		section: "default",
		cliCompatible: true,
	},
	// NOTE: legacy's /newrule and /reportbug are hidden until their prompt
	// expansions are ported to the SDK runtime — without expansion the literal
	// command text reaches the model, which silently degrades to plain chat.
	{
		name: "compact",
		description: "Condenses your current context window",
		section: "default",
		cliCompatible: true,
	},
	{
		name: "smol",
		description: "Alias for /compact",
		section: "default",
		cliCompatible: true,
	},
]

// VS Code-only slash commands
export const VSCODE_ONLY_COMMANDS: SlashCommand[] = [
	{ name: "side", description: "Side thread from here. Main keeps going.", section: "default" },
	{ name: "btw", description: "Quick question on the side. Doesn't interrupt.", section: "default" },
	{ name: "skill", description: "Make a skill or workflow from this thread", section: "default" },
	// `/ask` and `/act` are intercepted by the webview composer and routed
	// through the same RPC as the Ask/Act toggle, so they must not reach the
	// model as literal text. Any text after the command is sent in the new mode.
	{
		name: "ask",
		description: "Switch to Ask mode; any text after the command is sent in Ask mode",
		section: "default",
	},
	{
		name: "act",
		description: "Switch to Act mode; any text after the command is sent in Act mode",
		section: "default",
	},
]

/**
 * Composer commands a skill or workflow can't be named after: typed as /name,
 * it would shadow the command in the slash menu.
 */
export const RESERVED_COMMAND_NAMES: readonly string[] = ["side", "btw"]

/** Why a skill or workflow can't use `name`, or undefined when it can. */
export function reservedCommandNameError(name: string): string | undefined {
	return RESERVED_COMMAND_NAMES.includes(name.trim().toLowerCase())
		? `/${name.trim().toLowerCase()} is a composer command (side threads), so pick another name`
		: undefined
}
