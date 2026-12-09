import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Message } from "@cline/shared"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { ACT_MODE_CONTINUATION_PROMPT } from "@/sdk/sdk-user-message-mapping"
import { type CollectionInput, git } from "./collection"
import type { ContentChange } from "./engine"
import { TurnFilesCollector, turnFile } from "./turn-files"

setDefaultTimeout(30000)

const change = (file: string, before: string, after: string, extra: Partial<ContentChange> = {}): ContentChange => ({
	filePath: `/repo/${file}`,
	path: file,
	before,
	after,
	beforeExists: true,
	afterExists: true,
	...extra,
})
const say = (ts: number, kind: ClineMessage["say"], text = ""): ClineMessage => ({ ts, type: "say", say: kind, text })
const user = (content: string): Message => ({ role: "user", content })
const done: Message = { role: "assistant", content: "Done." }
const editTool = (id: string): Message => ({
	role: "assistant",
	content: [{ type: "tool_use", id, name: "editor", input: {} }],
})

describe("turnFile", () => {
	it("counts added and removed lines and names the kind of change", () => {
		expect(turnFile(change("a.ts", "a\nb\nc\n", "a\nB\nc\nd\n"))).toEqual({
			path: "a.ts",
			added: 2,
			removed: 1,
			status: "modified",
		})
		expect(turnFile(change("n.ts", "", "1\n2\n", { beforeExists: false }))).toMatchObject({ added: 2, status: "added" })
		expect(turnFile(change("d.ts", "1\n", "", { afterExists: false }))).toMatchObject({ removed: 1, status: "deleted" })
		expect(turnFile(change("i.png", "\0a", "\0b"))).toMatchObject({ binary: true, added: 0, removed: 0 })
	})

	it("skips line counts for a large file", () => {
		expect(turnFile(change("large.ts", "a\n".repeat(70_000), "b\n".repeat(70_000)))).toMatchObject({
			countsUnavailable: "large",
			status: "modified",
		})
	})

	it("bounds the edit distance on line counts even for small files", () => {
		expect(turnFile(change("large.ts", "a\n".repeat(1_000), "b\n".repeat(1_000)))).toMatchObject({
			countsUnavailable: "complex",
			status: "modified",
		})
	})
})

describe("files a response changed", () => {
	let root: string
	let input: CollectionInput
	let collector: TurnFilesCollector
	const rows = [say(100, "task"), say(101, "text"), say(200, "user_feedback"), say(201, "text")]

	const write = (file: string, content: string) => writeFile(path.join(root, file), content)
	const commit = async (message: string, runCount: number) => {
		await git(root, ["add", "-A"])
		await git(root, ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-qm", message])
		return { ref: (await git(root, ["rev-parse", "HEAD"])).trim(), runCount, kind: "commit" as const }
	}
	const edit = (file: string, before: string, after: string, toolCallId = "edit") => ({
		...change(file, before, after, { filePath: path.join(root, file) }),
		toolCallId,
		runId: "run",
	})

	beforeEach(async () => {
		root = await realpath(await mkdtemp(path.join(tmpdir(), "turn-files-")))
		await git(root, ["init", "-q"])
		await git(root, ["config", "user.name", "Turn files test"])
		await git(root, ["config", "user.email", "test@example.invalid"])
		await write("a.ts", "old\n")
		input = {
			taskId: "t1",
			scope: "thread",
			roots: [root],
			checkpointRoot: root,
			messages: [user("first"), done],
			runSpans: [1, 0],
			edits: [],
			checkpoints: [await commit("Before first response", 1)],
		}
		collector = new TurnFilesCollector()
	})

	afterEach(async () => {
		await rm(root, { recursive: true, force: true })
	})

	it("includes command-only changes and reuses the settled response on a second listing", async () => {
		await write("a.ts", "first\n")
		await write("generated.txt", "one\ntwo\n")
		const end = await commit("After first response", 1)
		input.endCheckpoints = [end]
		const first = await collector.list(input, rows.slice(0, 2))
		expect(first).toEqual([
			{
				ts: 100,
				files: [
					{ path: "a.ts", added: 1, removed: 1, status: "modified" },
					{ path: "generated.txt", added: 2, removed: 0, status: "added" },
				],
			},
		])

		await write("a.ts", "second\nresponse\n")
		const secondEnd = await commit("After second response", 2)
		input.messages.push(user("second"), done)
		input.runSpans.push(1, 0)
		input.checkpoints.push({ ...end, runCount: 2 })
		input.endCheckpoints.push(secondEnd)

		// A newly allocated input simulates rereading the session and edit journal in the host.
		const trace = path.join(root, "git-trace")
		const previousTrace = process.env.GIT_TRACE
		process.env.GIT_TRACE = trace
		try {
			expect(await collector.list(structuredClone(input), rows)).toEqual([
				first[0],
				{ ts: 200, files: [{ path: "a.ts", added: 2, removed: 1, status: "modified" }] },
			])
			const listing = await readFile(trace, "utf8")
			expect(listing).toContain(secondEnd.ref)
			expect(listing).not.toContain(input.checkpoints[0].ref)

			await writeFile(trace, "")
			expect((await collector.diff(input, rows, 100)).changes.map(({ path }) => path)).toEqual(["a.ts", "generated.txt"])
			const opening = await readFile(trace, "utf8")
			expect(opening).toContain(input.checkpoints[0].ref)
			expect(opening).not.toContain(secondEnd.ref)
		} finally {
			if (previousTrace === undefined) delete process.env.GIT_TRACE
			else process.env.GIT_TRACE = previousTrace
		}
	})

	it("uses both checkpoint boundaries for a recorded file subsequently rewritten by a command", async () => {
		input.messages[1] = editTool("edit")
		input.edits = [edit("a.ts", "command before tool\n", "intermediate\n")]
		await write("a.ts", "formatted\nsecond line\n")
		input.checkpoints.push(await commit("Before second response", 2))
		input.messages.push(user("second"), done)
		input.runSpans.push(1, 0)

		expect((await collector.list(input, rows))[0].files).toEqual([{ path: "a.ts", added: 2, removed: 1, status: "modified" }])
		expect((await collector.diff(input, rows, 100)).changes).toEqual([
			{ ...change("a.ts", "old\n", "formatted\nsecond line\n"), filePath: path.join(root, "a.ts") },
		])
	})

	it("omits recorded edits when a command restored the starting contents", async () => {
		input.messages[1] = editTool("edit")
		input.edits = [edit("a.ts", "old\n", "intermediate\n")]
		input.messages.push(user("second"), done)
		input.runSpans.push(1, 0)
		input.checkpoints.push({ ...input.checkpoints[0], runCount: 2 })

		expect((await collector.list(input, rows))[0].files).toEqual([])
		expect((await collector.diff(input, rows, 100)).changes).toEqual([])

		// Also when a separate file changed in the same response, so the boundary commits differ.
		await write("b.ts", "kept\n")
		input.checkpoints[1] = await commit("Before second response with b.ts", 2)
		expect((await collector.list(input, rows))[0].files).toEqual([{ path: "b.ts", added: 1, removed: 0, status: "added" }])
		expect((await collector.diff(input, rows, 100)).changes).toEqual([
			{ ...change("b.ts", "", "kept\n", { beforeExists: false }), filePath: path.join(root, "b.ts") },
		])
	})

	it("opens the last response's finish snapshot after manual edits to the checkout", async () => {
		await write("a.ts", "command result\n")
		input.endCheckpoints = [await commit("Response finished", 1)]
		const chat = rows.slice(0, 2)
		const settled = await collector.list(input, chat)
		await write("a.ts", "manual\nchange\n")
		await write("unrelated.ts", "new user file\n")

		const reopened = new TurnFilesCollector()
		expect(await reopened.list(input, chat)).toEqual(settled)
		expect(await reopened.diff(input, chat, 100)).toEqual({
			compareWithCurrent: false,
			changes: [{ ...change("a.ts", "old\n", "command result\n"), filePath: path.join(root, "a.ts") }],
		})

		input.checkpoints.push(await commit("Before the follow-up", 2))
		input.messages.push(user("second"), done)
		input.runSpans.push(1, 0)
		expect((await reopened.list(input, rows))[0]).toEqual(settled[0])
	})

	it("uses only recorded paths when falling back to the current files", async () => {
		input.messages[1] = editTool("edit")
		input.edits = [edit("a.ts", "old\n", "intermediate\n")]
		await write("a.ts", "current\nchange\n")
		await write("unrelated.ts", "new user file\n")
		const chat = rows.slice(0, 2)

		expect((await collector.list(input, chat))[0].files).toEqual([{ path: "a.ts", added: 2, removed: 1, status: "modified" }])
		expect(await collector.diff(input, chat, 100)).toEqual({
			compareWithCurrent: true,
			changes: [{ ...change("a.ts", "old\n", "current\nchange\n"), filePath: path.join(root, "a.ts") }],
		})
	})

	it("groups a hidden continuation and skips chat answers when assigning responses", async () => {
		input.messages = [
			user("first"),
			editTool("plan"),
			user(ACT_MODE_CONTINUATION_PROMPT),
			editTool("act"),
			user("second"),
			done,
		]
		input.runSpans = [1, 0, 1, 0, 1, 0]
		input.checkpoints = []
		input.edits = [edit("a.ts", "old\n", "intermediate\n", "plan"), edit("a.ts", "intermediate\n", "finished\n", "act")]
		const chat = [
			rows[0],
			{ ts: 101, type: "ask", ask: "followup", text: "which?" } satisfies ClineMessage,
			say(102, "user_feedback", "this one"),
			rows[2],
			rows[3],
		]

		expect(await collector.list(input, chat)).toEqual([
			{ ts: 100, files: [{ path: "a.ts", added: 1, removed: 1, status: "modified" }] },
			{ ts: 200, files: [] },
		])
		expect((await collector.diff(input, chat, 100)).changes).toEqual([
			{ ...change("a.ts", "old\n", "finished\n"), filePath: path.join(root, "a.ts") },
		])
	})
})
