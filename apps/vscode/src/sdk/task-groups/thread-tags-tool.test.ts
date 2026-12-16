import type { AgentToolContext } from "@cline/shared"
import type { TaskTag } from "@shared/task-groups"
import { applyThreadTagEdits, parseTagInput } from "@shared/thread-tags"
import { describe, expect, it, vi } from "vitest"
import { createVscodeExtraTools } from "../vscode-runtime-builder"
import { createThreadTagsTool } from "./thread-tags-tool"

const context = { agentId: "main" } as AgentToolContext

function setup(tags: TaskTag[] = [], dismissedAutoTags: string[] = []) {
	let state = { tags, dismissedAutoTags }
	const update = vi.fn(async (edits) => {
		state = applyThreadTagEdits(state.tags, state.dismissedAutoTags, edits)
	})
	return { tool: createThreadTagsTool({ update }), update, state: () => state }
}

describe("thread_tags", () => {
	it.each([
		[" release-5 ", "label", "release-5"],
		["branch:feature/tags", "branch", "feature/tags"],
		["⎇ feature/tags", "branch", "feature/tags"],
		["ABC-123", "ticket", "ABC-123"],
		["https://linear.app/cline/issue/abc-123/title", "ticket", "ABC-123"],
		["https://github.com/cline/cline/issues/123", "ticket", "cline/cline#123"],
	])("reuses the UI parser for %s", async (text, kind, value) => {
		const { tool, state } = setup()
		expect(parseTagInput(text)).toEqual({ kind, value })
		await tool.execute({ add: [text] }, context)
		expect(state().tags).toEqual([{ kind, value, source: "user" }])
		await tool.execute({ remove: [text] }, context)
		expect(state().tags).toEqual([])
	})

	it("merges, dedupes case-insensitively by kind and preserves unrelated tags", async () => {
		const existing: TaskTag = { kind: "ticket", value: "ABC-123", source: "auto" }
		const { tool, state } = setup([existing])
		await tool.execute({ add: ["ABC-123", "release-5", "Release-5", "branch:release-5"] }, context)
		expect(state().tags).toEqual([
			existing,
			{ kind: "label", value: "release-5", source: "user" },
			{ kind: "branch", value: "release-5", source: "user" },
		])
		await tool.execute({ remove: ["Release-5"] }, context)
		expect(state().tags).toEqual([existing, { kind: "branch", value: "release-5", source: "user" }])
	})

	it("dismisses removed auto tags and restores explicitly added dismissed tags", async () => {
		const { tool, state } = setup([{ kind: "ticket", value: "ABC-123", source: "auto" }], ["keep-dismissed"])
		await tool.execute({ remove: ["ABC-123"] }, context)
		expect(state()).toEqual({ tags: [], dismissedAutoTags: ["keep-dismissed", "ABC-123"] })
		await tool.execute({ add: ["ABC-123"] }, context)
		expect(state()).toEqual({
			tags: [{ kind: "ticket", value: "ABC-123", source: "user" }],
			dismissedAutoTags: ["keep-dismissed"],
		})
	})

	it("clears dismissals case-insensitively, lets adds win and treats retries as idempotent", async () => {
		const { tool, state } = setup([], ["abc-123"])
		const input = { add: ["ABC-123"], remove: ["ABC-123"] }
		await tool.execute(input, context)
		await tool.execute(input, context)
		expect(state()).toEqual({ tags: [{ kind: "ticket", value: "ABC-123", source: "user" }], dismissedAutoTags: [] })
	})

	it.each([
		{},
		{ add: [] },
		{ add: [" "] },
		{ add: ["branch:"] },
		{ add: [42] },
		{ remove: "label" },
		{ add: ["valid", ""] },
	])("rejects invalid input atomically: %j", async (input) => {
		const { tool, update } = setup()
		expect(await tool.execute(input, context)).toHaveProperty("error")
		expect(update).not.toHaveBeenCalled()
	})

	it("returns storage errors rather than reporting success", async () => {
		const tool = createThreadTagsTool({
			update: async () => {
				throw new Error("Save failed")
			},
		})
		expect(await tool.execute({ add: ["release-5"] }, context)).toEqual({ error: "Save failed" })
	})

	it("registers for side threads, stays scoped to its bound update and is not offered to spawned subagents", async () => {
		const main = setup()
		const side = setup()
		const tools = await createVscodeExtraTools({ getServers: () => [] } as never, { threadTags: { update: side.update } })
		const tool = tools.find((tool) => tool.name === "thread_tags")!
		expect(tool.metadata?.subagentAccess).toBeUndefined()
		await tool.execute({ add: ["side-only"], taskId: "main" }, context)
		expect(main.state().tags).toEqual([])
		expect(side.state().tags).toEqual([{ kind: "label", value: "side-only", source: "user" }])
		expect(
			await tool.execute({ add: ["child"] }, { ...context, snapshot: { parentAgentId: "main" } } as AgentToolContext),
		).toHaveProperty("error")
		expect(side.update).toHaveBeenCalledTimes(1)
	})
})
