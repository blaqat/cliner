import { type AgentTool, createTool } from "@cline/shared"
import { parseTagInput, sameTag, type ThreadTagEdits, threadTagText } from "@shared/thread-tags"

export interface ThreadTagsContext {
	/** Bound by the host to this session's thread, never supplied by the model. */
	update: (edits: ThreadTagEdits) => Promise<void>
}

interface ThreadTagsInput {
	add?: string[]
	remove?: string[]
}

export function createThreadTagsTool(thread: ThreadTagsContext): AgentTool {
	return createTool<ThreadTagsInput, string | { error: string }>({
		name: "thread_tags",
		// Like about_you, not opted into session-spawned subagents.
		description:
			"Add or remove tags on this thread when a prompt, skill or walkthrough asks. " +
			"Use plain labels, branch:name, ticket keys (ABC-123) or issue URLs. " +
			"Changes apply immediately to this thread only, leaving the task's tags unchanged.",
		inputSchema: {
			type: "object",
			properties: {
				add: { type: "array", items: { type: "string" }, description: "Tags to add to this thread" },
				remove: { type: "array", items: { type: "string" }, description: "Tags to remove from this thread" },
			},
			additionalProperties: false,
		},
		retryable: false,
		execute: async (input, context) => {
			try {
				if (context.snapshot?.parentAgentId) return { error: "Thread tags are only available in the thread's own agent." }
				const edits: ThreadTagEdits = { add: [], remove: [] }
				for (const action of ["add", "remove"] as const) {
					const values = input[action] ?? []
					if (!Array.isArray(values)) return { error: `${action} must be a list of tag strings.` }
					for (const value of values) {
						const tag = typeof value === "string" ? parseTagInput(value) : undefined
						if (!tag) return { error: "Each tag must be a non-empty label, branch:name, ticket key or issue URL." }
						if (!edits[action].some((other) => sameTag(tag, other))) edits[action].push(tag)
					}
				}
				edits.remove = edits.remove.filter((tag) => !edits.add.some((other) => sameTag(tag, other)))
				if (!edits.add.length && !edits.remove.length) return { error: "Provide at least one tag to add or remove." }
				await thread.update(edits)
				return [
					edits.add.length ? `Tagged this thread: ${edits.add.map(threadTagText).join(", ")}` : "",
					edits.remove.length ? `Removed from this thread: ${edits.remove.map(threadTagText).join(", ")}` : "",
				]
					.filter(Boolean)
					.join(". ")
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error) }
			}
		},
	}) as AgentTool
}
