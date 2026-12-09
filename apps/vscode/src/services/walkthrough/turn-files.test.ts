import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Message } from "@cline/shared"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { ACT_MODE_CONTINUATION_PROMPT } from "@/sdk/sdk-user-message-mapping"
import { collectTurns, git } from "./collection"
import type { ContentChange, EditTurn } from "./engine"
import { changesByResponse, turnFile, turnFilesList } from "./turn-files"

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
const turn = (id: string, startIndex: number, changes: ContentChange[]): EditTurn => ({
	id,
	prose: "",
	context: "",
	changes,
	startIndex,
})
const say = (ts: number, kind: ClineMessage["say"], text = ""): ClineMessage => ({ ts, type: "say", say: kind, text })

describe("changesByResponse", () => {
	it("keys each turn's changes by the chat message that started it, listing responses without changes too", () => {
		const sdk = [
			{ role: "user", content: "first" },
			{ role: "assistant", content: "done" },
			{ role: "user", content: "second" },
			{ role: "assistant", content: "nothing to change" },
			{ role: "user", content: "third" },
		]
		const chat = [say(100, "task"), say(101, "text"), say(200, "user_feedback"), say(201, "text"), say(300, "user_feedback")]
		const responses = changesByResponse(
			[turn("turn1", 0, [change("a.ts", "old\n", "new\n")]), turn("turn3", 4, [change("b.ts", "", "b\n")])],
			sdk,
			chat,
		)
		expect([...responses.keys()]).toEqual([100, 200, 300])
		expect(responses.get(100)?.map((c) => c.path)).toEqual(["a.ts"])
		expect(responses.get(200)).toEqual([])
		expect(responses.get(300)?.map((c) => c.path)).toEqual(["b.ts"])
	})

	it("adds a run a hidden prompt started to the response before it, net per file", () => {
		const sdk = [
			{ role: "user", content: "plan it" },
			{ role: "assistant", content: "plan" },
			{ role: "user", content: ACT_MODE_CONTINUATION_PROMPT },
			{ role: "assistant", content: "did it" },
		]
		const chat = [say(100, "task"), say(101, "text"), say(102, "completion_result")]
		const responses = changesByResponse(
			[
				turn("turn1", 0, [change("a.ts", "one\n", "two\n")]),
				turn("turn2", 2, [change("a.ts", "two\n", "three\n"), change("c.ts", "same\n", "same\n")]),
			],
			sdk,
			chat,
		)
		expect([...responses.keys()]).toEqual([100])
		expect(responses.get(100)).toEqual([change("a.ts", "one\n", "three\n")])
	})

	it("doesn't start a response at an answer to a question", () => {
		const sdk = [
			{ role: "user", content: "ask me" },
			{ role: "assistant", content: "which?" },
			{ role: "user", content: "next prompt" },
		]
		const chat: ClineMessage[] = [
			say(100, "task"),
			{ ts: 101, type: "ask", ask: "followup", text: "which?" },
			say(102, "user_feedback", "this one"),
			say(200, "user_feedback", "next prompt"),
		]
		const responses = changesByResponse([turn("turn2", 2, [change("a.ts", "x\n", "y\n")])], sdk, chat)
		expect([...responses.keys()]).toEqual([100, 200])
		expect(responses.get(200)?.map((c) => c.path)).toEqual(["a.ts"])
	})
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
})

describe("files a response changed, from checkpoints", () => {
	let directory = ""
	beforeEach(async () => {
		directory = await realpath(await mkdtemp(path.join(tmpdir(), "turn-files-")))
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	const commit = async (root: string, message: string) => {
		await git(root, ["add", "-A"])
		await git(root, ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-qm", message])
		return (await git(root, ["rev-parse", "HEAD"])).trim()
	}

	it("includes files a command changed, which no edit tool recorded", async () => {
		const root = directory
		await git(root, ["init", "-q"])
		await git(root, ["config", "user.name", "Turn files test"])
		await git(root, ["config", "user.email", "test@example.invalid"])
		await writeFile(path.join(root, "a.ts"), "old\n")
		const first = await commit(root, "before turn 1")
		// Turn 1 edits a.ts and a command writes generated.txt.
		await writeFile(path.join(root, "a.ts"), "new\n")
		await writeFile(path.join(root, "generated.txt"), "one\ntwo\n")
		const second = await commit(root, "before turn 2")
		// Turn 2 changes a.ts again; it's still the latest turn, so it compares with the disk.
		await writeFile(path.join(root, "a.ts"), "newer\nlines\n")

		const messages = [
			{ role: "user", content: "first" },
			{ role: "assistant", content: "done" },
			{ role: "user", content: "second" },
			{ role: "assistant", content: "done again" },
		] as Message[]
		const { turns } = await collectTurns({
			taskId: "t1",
			scope: "thread",
			roots: [root],
			messages,
			runSpans: [1, 0, 1, 0],
			edits: [],
			checkpoints: [
				{ ref: first, runCount: 1, kind: "commit" },
				{ ref: second, runCount: 2, kind: "commit" },
			],
			checkpointRoot: root,
		})
		const chat = [say(100, "task"), say(101, "text"), say(200, "user_feedback"), say(201, "text")]
		expect(turnFilesList(changesByResponse(turns, messages, chat))).toEqual([
			{
				ts: 100,
				files: [
					{ path: "a.ts", added: 1, removed: 1, status: "modified" },
					{ path: "generated.txt", added: 2, removed: 0, status: "added" },
				],
			},
			{ ts: 200, files: [{ path: "a.ts", added: 2, removed: 1, status: "modified" }] },
		])
	})
})
