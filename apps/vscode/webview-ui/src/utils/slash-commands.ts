import type { McpServer } from "@shared/mcp"
import { RESERVED_COMMAND_NAMES } from "@shared/slashCommands"
import { PLATFORM_CONFIG, PlatformType } from "@/config/platform.config"
import { BASE_SLASH_COMMANDS, type SlashCommand, VSCODE_ONLY_COMMANDS } from "../../../src/shared/slashCommands.ts"

export type { SlashCommand }

const DEFAULT_SLASH_COMMANDS: SlashCommand[] =
	PLATFORM_CONFIG.type === PlatformType.VSCODE ? [...BASE_SLASH_COMMANDS, ...VSCODE_ONLY_COMMANDS] : BASE_SLASH_COMMANDS

function getWorkflowCommands(
	localWorkflowToggles: Record<string, boolean>,
	globalWorkflowToggles: Record<string, boolean>,
	remoteWorkflowToggles?: Record<string, boolean>,
	remoteWorkflows?: any[],
): SlashCommand[] {
	const { workflows: localWorkflows, nameSet: localWorkflowNames } = Object.entries(localWorkflowToggles)
		.filter(([_, enabled]) => enabled)
		.reduce(
			(acc, [filePath, _]) => {
				const fileName = filePath.replace(/^.*[/\\]/, "")

				// Add to array of workflows
				acc.workflows.push({
					name: fileName,
					section: "custom",
				} as SlashCommand)

				// Add to set of names
				acc.nameSet.add(fileName)

				return acc
			},
			{ workflows: [] as SlashCommand[], nameSet: new Set<string>() },
		)

	const globalWorkflows = Object.entries(globalWorkflowToggles)
		.filter(([_, enabled]) => enabled)
		.flatMap(([filePath, _]) => {
			const fileName = filePath.replace(/^.*[/\\]/, "")

			// skip if a local workflow with the same name exists
			if (localWorkflowNames.has(fileName)) {
				return []
			}

			return [
				{
					name: fileName,
					section: "custom",
				},
			] as SlashCommand[]
		})

	// Add remote workflows that are enabled
	const remoteWorkflowCommands: SlashCommand[] = []
	if (remoteWorkflows && remoteWorkflowToggles) {
		for (const workflow of remoteWorkflows) {
			// Include if alwaysEnabled or if toggle is not explicitly false
			const enabled = workflow.alwaysEnabled || remoteWorkflowToggles[workflow.name] !== false
			if (enabled) {
				remoteWorkflowCommands.push({
					name: workflow.name,
					section: "custom",
				})
			}
		}
	}

	const workflows = [...localWorkflows, ...globalWorkflows, ...remoteWorkflowCommands]
	return workflows
}

/**
 * Gets MCP prompt commands from connected MCP servers
 * Format: mcp:<server-name>:<prompt-name>
 */
export function getMcpPromptCommands(mcpServers: McpServer[] = []): SlashCommand[] {
	const commands: SlashCommand[] = []

	for (const server of mcpServers) {
		if (server.status !== "connected" || !server.prompts) {
			continue
		}

		for (const prompt of server.prompts) {
			commands.push({
				name: `mcp:${server.name}:${prompt.name}`,
				description: prompt.description || prompt.title || `MCP prompt from ${server.name}`,
				section: "mcp",
			})
		}
	}

	return commands
}

// Regex for detecting slash commands in text
// Must be at start of string OR preceded by whitespace to avoid matching URLs/paths
// e.g., matches "/newtask" or "text /newtask" but not "http://example.com/newtask"
// Note: Colons are allowed to support MCP prompt commands like /mcp:server:prompt
export const slashCommandRegex = /(^|\s)(\/[a-zA-Z0-9_.:@-]+)(?=\s|$)/
export const slashCommandRegexGlobal = new RegExp(slashCommandRegex.source, "g")
// Regex for detecting a slash command at the end of text (for deletion)
// Must be at start OR preceded by whitespace, captures the whole command including slash
export const slashCommandDeleteRegex = /(^|\s)(\/[a-zA-Z0-9_.:@-]+)$/

/**
 * Matches a standalone `/ask` or `/act` token: at the start of the text or
 * after whitespace, and followed by whitespace or end-of-text — the same
 * boundary rule as `slashCommandRegex`. Tokens inside words (`a/act`),
 * longer commands (`/actions`), and URL/path segments (`foo/ask`) don't match.
 */
const MODE_SWITCH_TOKEN_REGEX = /(^|\s)\/(ask|act)(?=\s|$)/gi

/**
 * Event dispatched on `document` when a `/ask` or `/act` command switched the
 * chat mode, so the Ask/Act toggle can flash to make the switch visible.
 */
export const MODE_SWITCHED_BY_COMMAND_EVENT = "cline:mode-switched-by-command"

/**
 * Parses `/ask` and `/act` mode-switch commands anywhere in the text. `/ask`
 * maps to the internal "plan" mode. When several mode commands appear, the
 * last one wins; all of them are removed from the sent text and the extra
 * whitespace they leave behind is collapsed. Returns the target mode and the
 * remaining message text.
 */
export function parseModeSwitchCommand(text: string): { mode: "plan" | "act"; rest: string } | null {
	let mode: "plan" | "act" | null = null
	MODE_SWITCH_TOKEN_REGEX.lastIndex = 0
	const rest = text
		.replace(MODE_SWITCH_TOKEN_REGEX, (_match, _prefix, token: string) => {
			mode = token.toLowerCase() === "ask" ? "plan" : "act"
			return " "
		})
		.replace(/[^\S\r\n]+/g, " ")
		.replace(/ ?\r?\n ?/g, "\n")
		.trim()
	if (mode === null) {
		return null
	}
	return { mode, rest }
}

/** Side-thread commands are composer actions and must lead the prompt: /side keeps a side thread, /btw asks a side question. */
export function parseSideCommand(text: string): { kind: "side" | "btw"; rest: string } | null {
	const match = /^\s*\/(side|btw)(?=\s|$)\s*/i.exec(text)
	return match ? { kind: match[1].toLowerCase() === "btw" ? "btw" : "side", rest: text.slice(match[0].length).trim() } : null
}

/**
 * Removes a slash command at the cursor position
 */
export function removeSlashCommand(text: string, position: number): { newText: string; newPosition: number } {
	const beforeCursor = text.slice(0, position)
	const afterCursor = text.slice(position)

	// Check if we're at the end of a slash command (anywhere in text, not just at start)
	const matchEnd = beforeCursor.match(slashCommandDeleteRegex)

	if (matchEnd) {
		// matchEnd[1] is the whitespace or empty string before the slash
		// matchEnd[2] is the slash command (e.g., "/newtask")
		const slashCommand = matchEnd[2]
		const newText = text.slice(0, position - slashCommand.length) + afterCursor.replace(/^ /, "") // removes the space immediately after the command
		const newPosition = position - slashCommand.length
		return { newText, newPosition }
	}

	// If we're not at the end of a slash command, just return the original text and position
	return { newText: text, newPosition: position }
}

/**
 * Determines whether the slash command menu should be displayed based on text input.
 * Shows for a `/command` typed at the cursor anywhere in the message — every
 * command in the message is expanded, not just the first.
 */
export function shouldShowSlashCommandsMenu(text: string, cursorPosition: number): boolean {
	const beforeCursor = text.slice(0, cursorPosition)

	// first check if there is a slash before the cursor
	const slashIndex = beforeCursor.lastIndexOf("/")

	if (slashIndex === -1) {
		return false
	}

	// Check if slash is preceded by whitespace or is at the beginning
	// This allows slash commands anywhere in the message, similar to @ mentions
	const charBeforeSlash = slashIndex > 0 ? beforeCursor[slashIndex - 1] : null
	if (charBeforeSlash !== null && !/\s/.test(charBeforeSlash)) {
		return false
	}

	// potential partial or full command
	const textAfterSlash = beforeCursor.slice(slashIndex + 1)

	// don't show menu if there's whitespace after the slash but before the cursor
	if (/\s/.test(textAfterSlash)) {
		return false
	}

	return true
}

/** /side and /btw are composer commands: a workflow, script or prompt with that name can't shadow them. */
function withoutReservedNames(commands: SlashCommand[]): SlashCommand[] {
	return commands.filter((command) => !RESERVED_COMMAND_NAMES.includes(command.name.toLowerCase()))
}

/**
 * Gets filtered slash commands that match the current input
 */
export function getMatchingSlashCommands(
	query: string,
	localWorkflowToggles: Record<string, boolean> = {},
	globalWorkflowToggles: Record<string, boolean> = {},
	remoteWorkflowToggles?: Record<string, boolean>,
	remoteWorkflows?: any[],
	mcpServers: McpServer[] = [],
	automationCommands: SlashCommand[] = [],
): SlashCommand[] {
	const workflowCommands = getWorkflowCommands(
		localWorkflowToggles,
		globalWorkflowToggles,
		remoteWorkflowToggles,
		remoteWorkflows,
	)
	const mcpPromptCommands = getMcpPromptCommands(mcpServers)
	const allCommands = [
		...DEFAULT_SLASH_COMMANDS,
		...withoutReservedNames([...workflowCommands, ...automationCommands, ...mcpPromptCommands]),
	]

	if (!query) {
		return allCommands
	}

	// filter commands that start with the query (case insensitive)
	return allCommands.filter((cmd) => cmd.name.toLowerCase().startsWith(query.toLowerCase()))
}

/**
 * Insert a slash command at position or replace partial command
 */
export function insertSlashCommand(
	text: string,
	commandName: string,
	partialCommandLength: number,
	cursorPosition: number,
): { newValue: string; commandIndex: number } {
	// Find the slash nearest to cursor (before cursor position)
	const beforeCursor = text.slice(0, cursorPosition)
	const slashIndex = beforeCursor.lastIndexOf("/")

	const beforeSlash = text.substring(0, slashIndex + 1)
	const afterPartialCommand = text.substring(slashIndex + 1 + partialCommandLength)

	// replace the partial command with the full command
	const newValue =
		beforeSlash + commandName + (afterPartialCommand.startsWith(" ") ? afterPartialCommand : " " + afterPartialCommand)

	return { newValue, commandIndex: slashIndex }
}

/**
 * Determines the validation state of a slash command
 * Returns partial if we have a partial match against valid commands, or full for full match
 */
export function validateSlashCommand(
	command: string,
	localWorkflowToggles: Record<string, boolean> = {},
	globalWorkflowToggles: Record<string, boolean> = {},
	remoteWorkflowToggles?: Record<string, boolean>,
	remoteWorkflows?: any[],
	mcpServers: McpServer[] = [],
	automationCommands: SlashCommand[] = [],
): "full" | "partial" | null {
	if (!command) {
		return null
	}

	const workflowCommands = getWorkflowCommands(
		localWorkflowToggles,
		globalWorkflowToggles,
		remoteWorkflowToggles,
		remoteWorkflows,
	)
	const mcpPromptCommands = getMcpPromptCommands(mcpServers)
	const allCommands = [
		...DEFAULT_SLASH_COMMANDS,
		...withoutReservedNames([...workflowCommands, ...automationCommands, ...mcpPromptCommands]),
	]

	// case insensitive matching
	const exactMatch = allCommands.some((cmd) => cmd.name.toLowerCase() === command.toLowerCase())

	if (exactMatch) {
		return "full"
	}

	const partialMatch = allCommands.some((cmd) => cmd.name.toLowerCase().startsWith(command.toLowerCase()))

	if (partialMatch) {
		return "partial"
	}

	return null // no match
}
