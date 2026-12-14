import { describe, expect, it } from "bun:test"
import type { ApiHandler } from "@cline/llms"
import type { ChangeWalkthrough } from "@shared/Walkthrough"
import {
	buildRoundup,
	chatText,
	checkedAnchor,
	parseRoundup,
	postMessage,
	roundupPrompt,
	roundupSources,
	sanitizeComments,
} from "./roundup"

const walk: ChangeWalkthrough = {
	version: 1,
	taskId: "task",
	scope: "authored",
	source: "authored",
	authoredId: "id",
	fingerprint: "fp",
	title: "Parser",
	focus: "",
	origin: { label: "PR #7", url: "https://example.com/pr/7" },
	chapters: [{ id: "c1", title: "Parser", stops: [{ id: "s1", title: "Validate", prose: "", hunkIds: ["h1"] }] }],
	support: [],
	hunks: [
		{
			id: "h1",
			fingerprint: "f1",
			fileId: "file",
			path: "src/a.ts",
			header: "@@ -10,2 +10,3 @@",
			patch: "@@ -10,2 +10,3 @@\n keep\n-old\n+new\n+more\n",
			oldStart: 10,
			newStart: 10,
		},
	],
	warnings: [],
	review: { notes: [{ id: "r1", kind: "risk", title: "Guard", text: "Unchecked.", stopId: "s1", hunkId: "h1", line: 2 }] },
}

const handler = (args: unknown): ApiHandler =>
	({
		async *createMessage() {
			yield { type: "tool_calls", tool_call: { call_id: "c", function: { name: "submit_comments", arguments: args } } }
		},
	}) as unknown as ApiHandler

describe("round up sources", () => {
	it("anchors notes, answered review notes and Ask why threads to file lines", () => {
		const sources = roundupSources(
			walk,
			{
				stopNotes: { s1: "Why here?" },
				lineNotes: [{ hunkId: "h1", line: 2, endLine: 3, note: "Name this better" }],
				overallNote: "Looks good overall",
				reviewResponses: { r1: { fix: true } },
			},
			[
				{
					id: "a",
					hunkId: "h1",
					line: 0,
					endLine: 0,
					turns: [
						{ question: "Why keep?", answer: "It is used.", pick: { modelId: "m", levelId: "l" }, context: "thread" },
					],
				},
			],
		)
		expect(sources.map((source) => [source.id, source.kind, source.path, source.startLine, source.endLine])).toEqual([
			["n1", "note", "src/a.ts", undefined, undefined],
			["n2", "note", "src/a.ts", 11, 12],
			["n3", "review", "src/a.ts", 11, undefined],
			["n4", "ask", "src/a.ts", 10, undefined],
			["n5", "note", undefined, undefined, undefined],
		])
		expect(sources[2].text).toContain("The reviewer wants this fixed.")
		expect(roundupSources(walk, { stopNotes: {}, reviewResponses: { r1: { dismissed: true, fix: true } } }, [])).toEqual([])
	})

	it("keeps only user and assistant text from the chat, newest last, bounded", () => {
		const text = chatText([
			{ role: "user", content: "Review PR 7" },
			{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "x", input: {} }] },
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
		] as never)
		expect(text).toBe("User: Review PR 7\n\nCline: Done.")
		expect(chatText([{ role: "user", content: "x".repeat(20000) }] as never).length).toBe(12000)
	})
})

describe("round up comments", () => {
	const sources = roundupSources(walk, { stopNotes: {}, lineNotes: [{ hunkId: "h1", line: 2, note: "Rename" }] }, [])

	it("keeps model anchors only on shown lines and falls back to the source's", () => {
		const comments = parseRoundup(
			{
				comments: [
					{ body: "Please rename `new`.", from: ["n1"], path: "src/a.ts", startLine: 99 },
					{ body: "Consider a test.", from: ["chat"] },
					{ body: "  ", from: ["n1"] },
					{ body: "Exact lines", from: [], path: "src/a.ts", startLine: 11, endLine: 12 },
				],
			},
			walk,
			sources,
		)
		expect(comments).toHaveLength(3)
		expect(comments[0]).toMatchObject({ path: "src/a.ts", startLine: 11, body: "Please rename `new`." })
		expect(comments[0].sources).toEqual([{ kind: "note", label: "Note on src/a.ts:11", text: "Rename" }])
		expect(comments[1]).toMatchObject({ sources: [{ kind: "chat", label: "From the chat", text: "" }] })
		expect(comments[1].path).toBeUndefined()
		expect(comments[2]).toMatchObject({ startLine: 11, endLine: 12 })
		expect(checkedAnchor(walk, { path: "other.ts", startLine: 1 })).toEqual({})
	})

	it("makes one model call with the sources and chat as data", async () => {
		const comments = await buildRoundup(handler({ comments: [{ body: "Rename it", from: ["n1"] }] }), walk, sources, "")
		expect(comments.map((comment) => comment.body)).toEqual(["Rename it"])
		const prompt = JSON.parse(roundupPrompt(walk, sources, "User: hi"))
		expect(prompt.sources[0]).toMatchObject({ id: "n1", anchor: { path: "src/a.ts", startLine: 11 } })
		expect(prompt.chat).toBe("User: hi")
		await expect(buildRoundup(handler({ nope: true }), walk, sources, "")).rejects.toThrow("without comments")
	})

	it("cleans the user's edited list and posts the exact texts and anchors", () => {
		const comments = sanitizeComments(
			[
				{ id: "a", body: "Rename `new`.\nIt reads oddly.", path: "src/a.ts", startLine: 10, endLine: 11, sources: [] },
				{ id: "b", body: "Dropped one", sources: [], dropped: true },
				{ id: "c", body: "General point", startLine: 5, sources: [{ kind: "bogus", label: "x", text: "y" }] },
				{ id: "../../x", body: "", sources: [] },
			],
			walk,
		)
		expect(comments[2]).toEqual({ id: "c", body: "General point", sources: [] })
		expect(comments[3].id).not.toBe("../../x")
		const message = postMessage(walk, { comments, builtAt: 1, fingerprint: "fp" })
		expect(message).toContain("to the pull request PR #7 (https://example.com/pr/7), exactly as written")
		expect(message).toContain("1. src/a.ts:10-11\n   Rename `new`.\n   It reads oddly.")
		expect(message).toContain("2. General comment (not on a line)\n   General point")
		expect(message).not.toContain("Dropped one")
		expect(() => postMessage(walk, { comments: [comments[1]], builtAt: 1, fingerprint: "fp" })).toThrow(
			"Keep at least one comment",
		)
	})
})
