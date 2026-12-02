import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { SqliteSessionStore } from "@cline/core"
import type { MessageWithMetadata } from "@cline/llms"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MessageIdMinter } from "./message-id-minter"
import { sdkMessagesToDisplayClineMessages } from "./sdk-display-transcript"
import { SdkMessageCoordinator } from "./sdk-message-coordinator"
import { SdkSessionRebuildScheduler } from "./sdk-session-rebuild-scheduler"
import { SdkTaskControlCoordinator } from "./sdk-task-control-coordinator"
import { SdkTaskHistory } from "./sdk-task-history"
import { sideThreadNoteText } from "./side-thread-notes"
import type { TaskProxy } from "./task-proxy"
import { ThreadTranscriptCache } from "./thread-transcript-cache"
import type { ProjectTranscript } from "./thread-transcript-prewarmer"

const unmount: (() => Promise<void>)[] = []

afterEach(async () => {
	vi.restoreAllMocks()
	await Promise.all(unmount.splice(0).map((dispose) => dispose()))
})

async function fixture() {
	const dir = await mkdtemp(path.join(os.tmpdir(), "thread-transcript-test-"))
	const store = new SqliteSessionStore({ sessionsDir: dir })
	const peer = new SqliteSessionStore({ sessionsDir: dir })
	const minter = new MessageIdMinter()
	const read = async (file: string): Promise<MessageWithMetadata[]> => JSON.parse(await readFile(file, "utf8"))
	const host = {
		get: async (id: string) => store.get(id),
		listAllHistory: async () => store.list(10_000),
		listHistory: async () => store.list(10_000),
		readMessages: vi.fn(async (id: string) => {
			const file = store.get(id)?.messagesPath
			return file ? read(file) : []
		}),
		update: async (id: string, patch: Record<string, unknown>) => {
			store.update({ sessionId: id, ...patch })
			return { updated: true }
		},
		delete: async (id: string) => store.delete(id),
	}
	const sessions = { getActiveSession: () => ({ sdkHost: host }), focusSession() {} }
	let pendingReview: ClineMessage | undefined
	const resolveNotebookChanges = vi.fn(async (_id: string, rows: ClineMessage[]) =>
		pendingReview ? [...rows, pendingReview] : rows,
	)
	const history = new SdkTaskHistory({
		databaseDir: dir,
		metadataLockDir: path.join(dir, "locks"),
		mcpHub: {} as never,
		sessions: sessions as never,
		getMinter: () => minter,
		resolveNotebookChanges,
	})
	let task: TaskProxy | undefined
	const install = vi.fn((next: TaskProxy | undefined) => {
		task = next
	})
	const phase = vi.fn()
	const post = vi.fn(async () => {})
	const coordinator = new SdkTaskControlCoordinator({
		sessions: sessions as never,
		interactions: {} as never,
		taskHistory: history,
		messages: new SdkMessageCoordinator({ getTask: () => task }),
		getTask: () => task,
		setTask: install,
		onAskResponse: async () => {},
		resetMessageTranslator: () => {},
		postStateToWebview: post,
		rebuilds: new SdkSessionRebuildScheduler({ sessions: sessions as never }),
		clearTaskSettings: async () => {},
		setTurnPhase: phase,
	})
	const create = async (id: string, metadata: Record<string, unknown> = {}) => {
		const file = path.join(dir, `${id}.messages.json`)
		await writeFile(
			file,
			JSON.stringify([
				{ role: "user", content: `Question for ${id}` },
				{ role: "assistant", content: "Reply" },
			]),
		)
		const now = new Date().toISOString()
		store.create({
			sessionId: id,
			source: "vscode",
			pid: 0,
			startedAt: now,
			updatedAt: now,
			status: "idle",
			interactive: true,
			provider: "test",
			model: "test",
			cwd: dir,
			workspaceRoot: dir,
			enableTools: true,
			enableSpawn: true,
			enableTeams: true,
			isSubagent: false,
			metadata: { size: 1, vscodeThreadStatus: "done", ...metadata },
			prompt: `Question for ${id}`,
			messagesPath: file,
		})
		return file
	}
	const project: ProjectTranscript = async ({ file, cwd, finalTurnCompleted }) =>
		sdkMessagesToDisplayClineMessages(await read(file), undefined, { cwd, finalTurnCompleted: !!finalTurnCompleted })
	unmount.push(async () => {
		await history.dispose()
		store.close()
		peer.close()
		await rm(dir, { recursive: true, force: true })
	})
	return {
		history,
		store,
		peer,
		minter,
		create,
		host,
		coordinator,
		install,
		phase,
		post,
		project,
		resolveNotebookChanges,
		current: () => task,
		setPendingReview: (row: ClineMessage) => {
			pendingReview = row
		},
		warm: (load = project) => history.prewarmTranscripts(load, async () => true),
	}
}

describe("thread transcript cache", () => {
	it("reuses the transcript, keeps resume per open, and never gives a task the cached rows", async () => {
		const f = await fixture()
		await f.create("root")
		const clock = vi.spyOn(Date, "now").mockReturnValue(79_000_000)
		await f.coordinator.showTaskWithId("root")
		const live = f.current()!.messageStateHandler
		const rows = live.getClineMessages()
		const { ts, sdkMessageIndex } = rows[0]
		expect(rows.at(-1)).toMatchObject({ ask: "resume_completed_task", ts: 79_000_000 })
		expect(f.phase).toHaveBeenLastCalledWith("completed", 79_000_000)
		rows[0].text = "An in-place edit"
		live.addMessages([{ ts: f.minter.nextId(), type: "say", say: "text", text: "Live update" }])
		clock.mockReturnValue(79_000_001)
		await f.coordinator.showTaskWithId("root")
		const reopened = f.current()!.messageStateHandler.getClineMessages()
		expect(f.host.readMessages).toHaveBeenCalledTimes(1)
		expect(reopened[0]).toMatchObject({ ts, sdkMessageIndex, text: "Question for root" })
		expect(reopened.some((row) => row.text === "Live update")).toBe(false)
		expect(reopened.at(-1)).toMatchObject({ ask: "resume_completed_task", ts: 79_000_001 })
		expect(f.phase).toHaveBeenLastCalledWith("completed", 79_000_001)
		expect(f.minter.nextId()).toBeGreaterThan(ts)
	})

	it("reads a peer's replacement transcript even when the new file has the same size", async () => {
		const f = await fixture()
		const file = await f.create("root")
		await f.coordinator.showTaskWithId("root")
		const replacement = (await readFile(file, "utf8")).replace("Reply", "Fresh")
		await writeFile(`${file}.tmp`, replacement)
		await rename(`${file}.tmp`, file)
		await f.coordinator.showTaskWithId("root")
		expect(f.host.readMessages).toHaveBeenCalledTimes(2)
		expect(
			f
				.current()!
				.messageStateHandler.getClineMessages()
				.map((row) => row.text),
		).toContain("Fresh")
	})

	it("retries when a peer changes a cached transcript during the open", async () => {
		const f = await fixture()
		const file = await f.create("root")
		await f.coordinator.showTaskWithId("root")
		f.resolveNotebookChanges.mockImplementationOnce(async (_id, rows) => {
			const replacement = (await readFile(file, "utf8")).replace("Reply", "Fresh")
			await writeFile(`${file}.tmp`, replacement)
			await rename(`${file}.tmp`, file)
			f.peer.update({ sessionId: "root", status: "cancelled" })
			return rows
		})
		await f.coordinator.showTaskWithId("root")
		const rows = f.current()!.messageStateHandler.getClineMessages()
		expect(rows).toContainEqual(expect.objectContaining({ say: "text", text: "Fresh" }))
		expect(rows.at(-1)?.ask).toBe("resume_task")
		expect(f.host.readMessages).toHaveBeenCalledTimes(2)
	})

	it("still opens a thread another window keeps writing, showing the latest read", async () => {
		const f = await fixture()
		const file = await f.create("root")
		let writes = 0
		f.resolveNotebookChanges.mockImplementation(async (_id, rows) => {
			writes++
			const replacement = JSON.stringify([
				{ role: "user", content: "Question for root" },
				{ role: "assistant", content: `Reply ${writes}` },
			])
			await writeFile(`${file}.tmp`, replacement)
			await rename(`${file}.tmp`, file)
			return rows
		})
		await f.coordinator.showTaskWithId("root")
		expect(writes).toBe(3)
		expect(f.install).toHaveBeenCalled()
		const rows = f.current()!.messageStateHandler.getClineMessages()
		expect(rows.map((row) => row.text)).toContain("Reply 2")
	})

	it("reads renamed, notebook, side-thread and externally changed metadata on a hit", async () => {
		const f = await fixture()
		await f.create("root")
		await f.coordinator.showTaskWithId("root")
		await f.history.renameTask("root", "New title")
		expect((await f.coordinator.showTaskWithId("root"))?.title).toBe("New title")

		const notebook: ClineMessage = {
			ts: 15,
			type: "say",
			say: "notebook_changes",
			text: JSON.stringify({ taskGroupId: "test", revision: "first", status: "discarded", changes: [] }),
			sdkMessageIndex: 1,
		}
		await f.history.saveNotebookChangesMessage("root", notebook)
		const sideNote = sideThreadNoteText("side", "Side-thread note")
		await f.history.saveSideThreadNote("root", { ts: 16, type: "say", say: "subagent_update", text: sideNote })
		// The notebook store is a separate source, including on a transcript hit.
		f.setPendingReview({ ...notebook, ts: 999, text: "Fresh notebook review" })
		const record = f.peer.get("root")!
		f.peer
			.getRawDb()
			.prepare("UPDATE sessions SET metadata_json = ? WHERE session_id = ?")
			.run(JSON.stringify({ ...record.metadata, threadTitle: "Peer title" }), "root")
		expect((await f.coordinator.showTaskWithId("root"))?.title).toBe("Peer title")
		expect(
			f
				.current()!
				.messageStateHandler.getClineMessages()
				.map((row) => row.text),
		).toEqual(expect.arrayContaining([notebook.text, sideNote, "Fresh notebook review"]))
		expect(f.host.readMessages).toHaveBeenCalledTimes(1)
	})

	it("uses a fresh completion status for both the translated rows and resume ask", async () => {
		const f = await fixture()
		await f.create("root")
		await f.coordinator.showTaskWithId("root")
		await f.history.saveThreadStatus("root", "stopped")
		await f.coordinator.showTaskWithId("root")
		let rows = f.current()!.messageStateHandler.getClineMessages()
		expect(rows).toContainEqual(expect.objectContaining({ say: "text", text: "Reply" }))
		expect(rows.at(-1)?.ask).toBe("resume_task")
		expect(f.phase).toHaveBeenLastCalledWith("resumable", rows.at(-1)?.ts)

		f.peer.update({ sessionId: "root", status: "completed" })
		await f.coordinator.showTaskWithId("root")
		rows = f.current()!.messageStateHandler.getClineMessages()
		expect(rows).toContainEqual(expect.objectContaining({ say: "completion_result", text: "Reply" }))
		expect(rows.at(-1)?.ask).toBe("resume_completed_task")
	})

	it("reads an automation's current rows from its record", async () => {
		const f = await fixture()
		await f.create("root", { automation: { runId: "run", name: "Test run" } })
		const row: ClineMessage = { ts: 1, type: "say", say: "text", text: "Step finished." }
		await f.coordinator.showTaskWithId("root")
		await f.history.appendAutomationMessage("root", row)
		await f.coordinator.showTaskWithId("root")
		expect(f.current()!.messageStateHandler.getClineMessages()).toEqual([row])
		expect(f.host.readMessages).not.toHaveBeenCalled()
	})

	it("evicts stashed and deleted rows and warms an unstashed thread again", async () => {
		const f = await fixture()
		await f.create("root")
		await f.warm()
		await f.coordinator.showTaskWithId("root")
		expect(f.host.readMessages).not.toHaveBeenCalled()

		await f.history.setTasksStashed(["root"], true)
		const warm = vi.fn(f.project)
		await f.warm(warm)
		expect(warm).not.toHaveBeenCalled()
		await f.coordinator.showTaskWithId("root")
		await f.coordinator.showTaskWithId("root")
		expect(f.host.readMessages).toHaveBeenCalledTimes(2)
		expect(f.post).toHaveBeenLastCalledWith(false)

		await f.history.setTasksStashed(["root"], false)
		await f.warm(warm)
		expect(warm).toHaveBeenCalledTimes(1)
		await f.coordinator.showTaskWithId("root")
		expect(f.host.readMessages).toHaveBeenCalledTimes(2)
		await f.history.deleteTaskFromState("root")
		expect(await f.coordinator.showTaskWithId("root")).toBeUndefined()
	})

	it("warms by activity and serves clicks without waiting for a queued or in-progress load", async () => {
		const f = await fixture()
		await f.create("newest", { lastActivityTs: 300 })
		await f.create("side", { lastActivityTs: 200, sideKind: "side", parentTaskId: "newest" })
		await f.create("step", { lastActivityTs: 100, automationStep: { runId: "run", stepId: "step", specId: "spec" } })
		let release!: () => void
		const stalled = new Promise<void>((resolve) => {
			release = resolve
		})
		const warm = vi.fn(f.project).mockImplementationOnce(async (source) => {
			await stalled
			return f.project(source)
		})
		const warming = f.warm(warm)
		try {
			await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(1))
			expect(warm.mock.calls[0][0].file).toMatch(/newest\.messages\.json$/)
			await f.coordinator.showTaskWithId("step")
			await f.coordinator.showTaskWithId("newest")
			expect(f.host.readMessages.mock.calls).toEqual([["step"], ["newest"]])
		} finally {
			release()
			await warming
		}
		expect(warm.mock.calls.map(([request]) => path.basename(request.file))).toEqual([
			"newest.messages.json",
			"side.messages.json",
		])
		await f.coordinator.showTaskWithId("side")
		expect(f.host.readMessages).toHaveBeenCalledTimes(2)
	})

	it("skips a thread too big to warm, still warms the smaller ones behind it, and doesn't project it again", async () => {
		const f = await fixture()
		const budget = 6_000
		;(f.history as unknown as { transcriptCache: ThreadTranscriptCache }).transcriptCache = new ThreadTranscriptCache(budget)
		await f.create("small", { lastActivityTs: 100 })
		const bigFile = await f.create("big", { lastActivityTs: 200 })
		await writeFile(
			bigFile,
			JSON.stringify([
				{ role: "user", content: "Question for big" },
				{ role: "assistant", content: "x".repeat(2_900) },
			]),
		)
		// The file fits the budget, but its rows don't.
		expect((await readFile(bigFile)).length).toBeLessThan(budget)
		const load = vi.fn(f.project)
		await f.warm(load)
		expect(load.mock.calls.map(([request]) => path.basename(request.file))).toEqual([
			"big.messages.json",
			"small.messages.json",
		])
		await f.coordinator.showTaskWithId("small")
		expect(f.host.readMessages).not.toHaveBeenCalled()
		load.mockClear()
		await f.warm(load)
		expect(load).not.toHaveBeenCalled()
	})

	it("keeps the newer click when a cold open is superseded by a warm open", async () => {
		const f = await fixture()
		await f.create("warm")
		await f.warm()
		await f.create("cold")
		let release!: () => void
		const stalled = new Promise<void>((resolve) => {
			release = resolve
		})
		f.host.readMessages.mockImplementationOnce(async () => {
			await stalled
			return [{ role: "user", content: "A superseded question" }]
		})
		const first = f.coordinator.showTaskWithId("cold")
		await vi.waitFor(() => expect(f.host.readMessages).toHaveBeenCalledWith("cold"))
		const second = f.coordinator.showTaskWithId("warm")
		release()
		await Promise.all([first, second])
		expect(f.install.mock.calls.map(([task]) => task?.taskId)).toEqual(["warm"])
	})

	it("evicts least recently used rows by estimated bytes", () => {
		const cache = new ThreadTranscriptCache(3_500)
		const rows: ClineMessage[] = [{ ts: 1, type: "say", say: "text", text: "x".repeat(500) }]
		expect(cache.store("a", "v", rows)).toBe(true)
		expect(cache.store("b", "v", rows)).toBe(true)
		expect(cache.read("a", "v")).toEqual(rows)
		expect(cache.store("c", "v", rows, true)).toBe(false)
		expect(cache.store("c", "v", rows)).toBe(true)
		expect(cache.has("a", "v")).toBe(true)
		expect(cache.has("b", "v")).toBe(false)
		expect(cache.read("c", "changed")).toBeUndefined()
	})

	it("copies nested message data on hits", () => {
		const cache = new ThreadTranscriptCache()
		const rows: ClineMessage[] = [{ ts: 1, type: "say", say: "task", images: ["image"], files: ["file"] }]
		cache.store("root", "v", rows)
		const copy = cache.read("root", "v")!
		copy[0].images!.push("changed")
		copy[0].files![0] = "changed"
		copy.push({ ts: 2, type: "say", say: "text", text: "new row" })
		expect(cache.read("root", "v")).toEqual(rows)
	})
})
