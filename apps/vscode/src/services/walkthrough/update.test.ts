import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { AgentToolContext } from "@cline/shared"
import type { AuthoredWalkthroughInput, ChangeWalkthrough, WalkthroughUpdateInput } from "@shared/Walkthrough"

let directory = ""
mock.module("@/core/storage/disk", () => ({ ensureTaskDirectoryExists: async () => directory }))
const { normalizeAuthoredWalkthrough, saveAuthoredWalkthrough } = await import("./authored")
const {
	applyLocalLayout,
	applyWalkthroughUpdate,
	readLocalWalkthrough,
	readStoredWalkthrough,
	saveLocalWalkthrough,
	updateRequestMessage,
	updatedReady,
} = await import("./update")
const { createUpdateWalkthroughTool } = await import("./update-tool")

const patch = (from: string, to: string) => `@@ -1 +1 @@\n-${from}\n+${to}\n`
const authoredInput = (): AuthoredWalkthroughInput => ({
	title: "Review parser",
	origin: { label: "MR !12" },
	chapters: [
		{
			title: "Parser",
			stops: [
				{
					title: "Validate input",
					prose: "Reject invalid input.",
					hunks: [{ path: "src/a.ts", patch: patch("a", "b") }],
				},
				{ title: "Name things", prose: "Rename the helper.", hunks: [{ path: "src/b.ts", patch: patch("c", "d") }] },
			],
		},
	],
	review: {
		notes: [{ kind: "risk", title: "Guard", text: "Unchecked.", stop: "Name things", path: "src/b.ts", lines: "d" }],
	},
})

/** A local (from turns) walkthrough over two files. */
function localWalk(): ChangeWalkthrough {
	const authored = normalizeAuthoredWalkthrough("task", authoredInput())
	return {
		...authored,
		scope: "thread",
		source: "fallback",
		authoredId: undefined,
		origin: undefined,
		review: undefined,
		hunks: authored.hunks.map((hunk) => ({ ...hunk, external: undefined })),
		support: [],
	}
}

beforeEach(async () => {
	directory = await mkdtemp(path.join(tmpdir(), "walkthrough-update-"))
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

describe("applyWalkthroughUpdate", () => {
	it("keeps stops by id, marks what changed, adds and retires stops", () => {
		const walk = normalizeAuthoredWalkthrough("task", authoredInput())
		const next = applyWalkthroughUpdate(
			walk,
			{
				walkthroughId: walk.authoredId!,
				summary: "Explain the guard and drop the rename",
				chapters: [
					{
						title: "Parser",
						stops: [
							{ id: "s1", prose: "Reject empty and invalid input." },
							{ title: "Why the guard", prose: "It runs before parsing.", hunkIds: ["h2"] },
						],
					},
				],
			} satisfies WalkthroughUpdateInput,
			42,
		)
		expect(next.fingerprint).toBe(walk.fingerprint)
		expect(next.chapters[0].stops.map((stop) => stop.id)).toEqual(["s1", "u1-1"])
		expect(next.chapters[0].stops[0]).toMatchObject({ title: "Validate input", hunkIds: ["h1"] })
		expect(next.revision).toEqual({
			number: 1,
			summary: "Explain the guard and drop the rename",
			changedStopIds: ["s1"],
			addedStopIds: ["u1-1"],
			removedStopTitles: ["Name things"],
			headerChanged: false,
			at: 42,
		})
		expect(next.retiredStops).toEqual([{ id: "s2", title: "Name things" }])
		// The review note on the removed stop's hunk follows the hunk to its new stop.
		expect(next.review?.notes[0]).toMatchObject({ hunkId: "h2", stopId: "u1-1" })
		expect(applyWalkthroughUpdate(next, { walkthroughId: "x", summary: "Again", title: "New title" }).revision?.number).toBe(
			2,
		)
	})

	it("adds patches to authored walkthroughs only, and drops hunks no stop shows", () => {
		const walk = normalizeAuthoredWalkthrough("task", authoredInput())
		const next = applyWalkthroughUpdate(walk, {
			walkthroughId: walk.authoredId!,
			summary: "Add the test",
			chapters: [{ title: "Parser", stops: [{ id: "s1", hunks: [{ path: "src/a.test.ts", patch: patch("x", "y") }] }] }],
		})
		expect(next.chapters[0].stops[0].hunkIds).toEqual(["h1", "h3"])
		expect(next.hunks.map((hunk) => hunk.id)).toEqual(["h1", "h3"])
		expect(next.hunks[1]).toMatchObject({ path: "src/a.test.ts", external: true })
		expect(() =>
			applyWalkthroughUpdate(localWalk(), {
				walkthroughId: "local:thread",
				summary: "x",
				chapters: [{ title: "P", stops: [{ id: "s1", hunks: [{ path: "a", patch: patch("1", "2") }] }] }],
			}),
		).toThrow("can't be added")
	})

	it("keeps every local hunk on the page by moving unplaced ones to Support", () => {
		const next = applyWalkthroughUpdate(localWalk(), {
			walkthroughId: "local:thread",
			summary: "Focus on validation",
			chapters: [{ title: "Parser", stops: [{ id: "s1" }] }],
		})
		expect(next.support).toEqual([{ id: "support", title: "Supporting changes", prose: "", hunkIds: ["h2"] }])
		expect(next.hunks).toHaveLength(2)
	})

	it("rejects unknown ids and aliases and updates that change nothing", () => {
		const walk = normalizeAuthoredWalkthrough("task", authoredInput())
		const update = (chapters: unknown) => () =>
			applyWalkthroughUpdate(walk, { walkthroughId: walk.authoredId!, summary: "x", chapters })
		expect(update([{ title: "P", stops: [{ id: "s9" }] }])).toThrow('Unknown stop id "s9"')
		expect(update([{ title: "P", stops: [{ id: "s1", hunkIds: ["h9"] }] }])).toThrow('Unknown hunk alias "h9"')
		expect(update([{ title: "P", stops: [{ title: "New" }] }])).toThrow("needs a title and prose")
		expect(update([{ title: "P", stops: [{ id: "s1" }, { id: "s1" }] }])).toThrow("appears twice")
		expect(update([{ title: "Parser", stops: [{ id: "s1" }, { id: "s2" }] }])).toThrow("changes nothing")
	})
})

describe("applyLocalLayout", () => {
	it("maps the saved layout onto the live diff by content, then by file", () => {
		const stored = applyWalkthroughUpdate(localWalk(), {
			walkthroughId: "local:thread",
			summary: "Reorder",
			chapters: [{ title: "Parser", stops: [{ id: "s2" }, { id: "s1" }] }],
		})
		const live = localWalk()
		// b.ts changed again since; a new file appeared; aliases moved.
		live.hunks = [
			{ ...live.hunks[1], id: "h1", fingerprint: "changed", patch: patch("c", "e") },
			{ ...live.hunks[0], id: "h2" },
			{ ...live.hunks[0], id: "h3", path: "src/new.ts", fingerprint: "new" },
		]
		live.fingerprint = "live"
		const placed = applyLocalLayout(stored, live)
		expect(placed.fingerprint).toBe("live")
		expect(placed.revision?.number).toBe(1)
		expect(placed.chapters[0].stops.map((stop) => [stop.id, stop.hunkIds])).toEqual([
			["s2", ["h1"]],
			["s1", ["h2"]],
		])
		expect(placed.support[0].hunkIds).toEqual(["h3"])
	})

	it("retires a stop whose changes are all gone", () => {
		const stored = localWalk()
		const live = localWalk()
		live.hunks = [live.hunks[0]]
		const placed = applyLocalLayout(stored, live)
		expect(placed.chapters[0].stops.map((stop) => stop.id)).toEqual(["s1"])
		expect(placed.retiredStops).toEqual([{ id: "s2", title: "Name things" }])
	})
})

describe("update requests and the tool", () => {
	it("asks the thread to update by id, with the Ask why answers and the outline", () => {
		const walk = localWalk()
		const message = updateRequestMessage(
			walk,
			[
				{
					id: "a",
					hunkId: "h1",
					line: 0,
					endLine: 1,
					turns: [{ question: "Why?", answer: "Because.", pick: { modelId: "m", levelId: "l" }, context: "thread" }],
				},
			],
			"Explain the guard",
		)
		expect(message).toContain('walkthroughId: "local:thread"')
		expect(message).toContain("What to change:\nExplain the guard")
		expect(message).toContain("> src/a.ts:1-1\nQ: Why?\nA: Because.")
		expect(message).toContain('- s1 "Validate input" [h1 src/a.ts]: Reject invalid input.')
	})

	it("revises a stored authored walkthrough in place and returns an updated card", async () => {
		const walk = await saveAuthoredWalkthrough("task", authoredInput())
		const tool = createUpdateWalkthroughTool()
		const raw = await tool.execute(
			{
				walkthroughId: walk.authoredId!,
				summary: "Clarify validation",
				chapters: [{ title: "Parser", stops: [{ id: "s1", prose: "Clearer." }, { id: "s2" }] }],
			},
			{ sessionId: "task" } as AgentToolContext,
		)
		const result = JSON.parse(raw as string)
		expect(result.walkthroughReady).toMatchObject({
			authoredId: walk.authoredId,
			updated: { revision: 1, summary: "Clarify validation", changed: 1, added: 0, removed: 0 },
		})
		const saved = await readStoredWalkthrough("task", walk.authoredId!)
		expect(saved.chapters[0].stops[0].prose).toBe("Clearer.")
		expect(saved.fingerprint).toBe(walk.fingerprint)
	})

	it("updates a saved local layout and refuses one the user hasn't saved", async () => {
		const tool = createUpdateWalkthroughTool()
		const context = { sessionId: "task" } as AgentToolContext
		const call = { walkthroughId: "local:thread", summary: "x", title: "New" }
		await expect(tool.execute(call, context)).rejects.toThrow('click "Update from chat"')
		await saveLocalWalkthrough({ ...localWalk(), askThreads: [], cacheHit: true })
		const stored = JSON.parse(await readFile(path.join(directory, "walkthroughs", "local-thread.json"), "utf8"))
		expect(stored.askThreads).toBeUndefined()
		await tool.execute(call, context)
		const updated = await readLocalWalkthrough("task", "thread")
		expect(updated?.title).toBe("New")
		expect(updatedReady(updated!)).toMatchObject({ authoredId: "local:thread", updated: { revision: 1 } })
	})
})
