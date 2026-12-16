import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionHistoryRecord } from "@cline/core"
import type { HistoryItem } from "@shared/HistoryItem"
import getFolderSize from "get-folder-size"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { McpHub } from "@/services/mcp/McpHub"
import type { TelemetryService } from "@/services/telemetry/TelemetryService"
import reopenedCompletedThread from "./__fixtures__/reopened-completed-thread.json"
import { deleteLegacyTask, readApiConversationHistory, readTaskHistory, readUiMessages } from "./legacy-state-reader"
import { MessageIdMinter } from "./message-id-minter"
import { sdkMessagesToClineMessages } from "./message-translator"
import type { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import {
	type CloudHistorySource,
	historyItemToSessionMetadata,
	SdkTaskHistory,
	type SdkTaskHistoryOptions,
	sanitizeSdkUserMessagesForDisplay,
	sessionHistoryRecordToHistoryItem,
} from "./sdk-task-history"
import type { VscodeSessionHost } from "./vscode-session-host"

vi.mock("@/core/storage/disk", () => ({
	GlobalFileNames: {
		apiConversationHistory: "api_conversation_history.json",
		contextHistory: "context_history.json",
		taskMetadata: "task_metadata.json",
		uiMessages: "ui_messages.json",
	},
}))

vi.mock("@/hosts/host-provider", () => ({
	HostProvider: {
		get: vi.fn(() => ({ globalStorageFsPath: "/tmp/cline" })),
	},
}))

vi.mock("@/utils/fs", () => ({
	fileExistsAtPath: vi.fn(() => Promise.resolve(false)),
}))

const legacyStateReaderMock = vi.hoisted(() => ({
	taskHistory: [] as HistoryItem[],
	taskHistoryByDataDir: new Map<string | undefined, HistoryItem[]>(),
	uiMessages: [] as unknown[],
	uiMessagesByDataDir: new Map<string | undefined, unknown[]>(),
	apiConversationHistory: [] as unknown[],
	apiConversationHistoryByDataDir: new Map<string | undefined, unknown[]>(),
}))

vi.mock("@/shared/services/Logger", () => ({
	Logger: {
		error: vi.fn(),
		log: vi.fn(),
		warn: vi.fn(),
	},
}))

vi.mock("./legacy-state-reader", () => ({
	readTaskHistory: vi.fn(
		(dataDir?: string) => legacyStateReaderMock.taskHistoryByDataDir.get(dataDir) ?? legacyStateReaderMock.taskHistory,
	),
	deleteLegacyTask: vi.fn((taskId: string, dataDir?: string) => {
		const history = legacyStateReaderMock.taskHistoryByDataDir.get(dataDir) ?? legacyStateReaderMock.taskHistory
		const filteredHistory = history.filter((item) => item.id !== taskId)
		if (legacyStateReaderMock.taskHistoryByDataDir.has(dataDir)) {
			legacyStateReaderMock.taskHistoryByDataDir.set(dataDir, filteredHistory)
		} else {
			legacyStateReaderMock.taskHistory = filteredHistory
		}
		return filteredHistory.length !== history.length
	}),
	readUiMessages: vi.fn(
		(_taskId: string, dataDir?: string) =>
			legacyStateReaderMock.uiMessagesByDataDir.get(dataDir) ?? legacyStateReaderMock.uiMessages,
	),
	readApiConversationHistory: vi.fn(
		(_taskId: string, dataDir?: string) =>
			legacyStateReaderMock.apiConversationHistoryByDataDir.get(dataDir) ?? legacyStateReaderMock.apiConversationHistory,
	),
	taskDirPath: vi.fn((taskId: string, dataDir?: string) => `${dataDir ?? "default"}/tasks/${taskId}`),
	uiMessagesPath: vi.fn((taskId: string, dataDir?: string) => `${dataDir ?? "default"}/tasks/${taskId}/ui_messages.json`),
}))

vi.mock("get-folder-size", () => ({
	default: {
		loose: vi.fn(),
	},
}))

describe("SdkTaskHistory", () => {
	beforeEach(() => {
		legacyStateReaderMock.taskHistory = []
		legacyStateReaderMock.taskHistoryByDataDir.clear()
		legacyStateReaderMock.uiMessages = []
		legacyStateReaderMock.uiMessagesByDataDir.clear()
		legacyStateReaderMock.apiConversationHistory = []
		legacyStateReaderMock.apiConversationHistoryByDataDir.clear()
		vi.clearAllMocks()
		vi.mocked(getFolderSize.loose).mockReset()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("reopens the persisted automation transcript with its selected option and intact attachments", async () => {
		const { history, getSession } = makeHistory([
			makeSessionRecord("root", { metadata: { automation: { runId: "run", name: "recipe" }, isSettled: true } }),
		])
		await history.appendAutomationMessage("root", { ts: 10, type: "say", say: "task", text: "/recipe", images: ["image"] })
		const ask = {
			ts: 11,
			type: "ask",
			ask: "followup",
			decisionId: "round",
			text: JSON.stringify({ question: "Pick?", options: ["A"] }),
		} as const
		await history.appendAutomationMessage("root", ask, { unique: true })
		await history.appendAutomationMessage("root", ask, { unique: true })
		await history.appendAutomationMessage(
			"root",
			{ ts: 1, type: "say", say: "user_feedback", text: "A", files: ["/answer.txt"] },
			{ answerTo: "round", selected: "A" },
		)
		const reloaded = makeHistory([(await getSession("root"))!]).history
		expect(await reloaded.getClineMessages("root")).toEqual([
			expect.objectContaining({ say: "task", images: ["image"] }),
			expect.objectContaining({
				ask: "followup",
				text: JSON.stringify({ question: "Pick?", options: ["A"], selected: "A" }),
			}),
			expect.objectContaining({ ts: 12, say: "user_feedback", files: ["/answer.txt"] }),
		])
		expect(await reloaded.findHistoryItem("root")).toMatchObject({
			isSettled: true,
			automation: { runId: "run", name: "recipe" },
		})
	})

	it("never loses an automation row to another window writing back an older copy with its rename", async () => {
		let metadata: Record<string, unknown> = { automation: { runId: "run", name: "recipe" } }
		const read = () => makeSessionRecord("root", { metadata: structuredClone(metadata) })
		const windowOn = (writeDelayMs: number, lockDir: string) => {
			const host = {
				get: vi.fn(async () => read()),
				listHistory: vi.fn(async () => [read()]),
				update: vi.fn(async (_id: string, updates: { metadata?: Record<string, unknown> | null }) => {
					await new Promise((resolve) => setTimeout(resolve, writeDelayMs))
					metadata = updates.metadata ?? metadata
					return { updated: true }
				}),
			} as unknown as VscodeSessionHost
			return new SdkTaskHistory({
				mcpHub: {} as McpHub,
				sessions: {
					removeSession: vi.fn(),
					getActiveSession: () => ({ sdkHost: host }),
				} as unknown as SdkSessionLifecycle,
				metadataLockDir: lockDir,
			})
		}
		const lockDir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-history-locks-"))
		try {
			// Window A appends the user's answer (a slow write); window B renames the thread meanwhile.
			const a = windowOn(40, lockDir)
			const b = windowOn(0, lockDir)
			const appending = a.appendAutomationMessage("root", {
				ts: 1,
				type: "say",
				say: "user_feedback",
				text: "only staging",
			})
			await new Promise((resolve) => setTimeout(resolve, 10))
			await Promise.all([appending, b.renameTask("root", "Renamed")])
			expect(metadata.threadTitle).toBe("Renamed")
			expect(metadata.automationMessages).toEqual([expect.objectContaining({ text: "only staging" })])
		} finally {
			await fs.rm(lockDir, { recursive: true, force: true })
		}
	})

	it("keeps a favorite step thread and its subagents when deleting all but favorites, moving it out of its automation", async () => {
		const stopAutomationForDeletion = vi.fn(async () => () => {})
		const { history, deleteSession, getSession } = makeHistory(
			[
				makeSessionRecord("root", { metadata: { automation: { runId: "run", name: "recipe" } } }),
				makeSessionRecord("step", {
					metadata: {
						parentTaskId: "root",
						automationStep: { runId: "run", stepId: "s", specId: "s" },
						isFavorited: true,
					},
				}),
				makeSessionRecord("agent", { isSubagent: true, parentSessionId: "step" }),
				makeSessionRecord("plain-step", {
					metadata: { parentTaskId: "root", automationStep: { runId: "run", stepId: "t", specId: "t" } },
				}),
				// Moved out from under the automation before: it carries the run's id but isn't its anymore.
				makeSessionRecord("detached", {
					metadata: { automationStep: { runId: "run", stepId: "u", specId: "u" }, isFavorited: true },
				}),
			],
			undefined,
			undefined,
			undefined,
			{ stopAutomationForDeletion },
		)
		await history.deleteAllTaskHistory({ preserveFavorites: true })
		expect(deleteSession.mock.calls.flat().sort()).toEqual(["plain-step", "root"])
		const kept = sessionHistoryRecordToHistoryItem((await getSession("step"))!)
		expect(kept.parentTaskId).toBeUndefined()
		expect(kept.automationStep).toBeUndefined()
	})

	it("leaves a step thread that was moved out of its automation when the automation is deleted", async () => {
		const { history, deleteSession } = makeHistory(
			[
				makeSessionRecord("root", { metadata: { automation: { runId: "run", name: "recipe" } } }),
				makeSessionRecord("moved", { metadata: { automationStep: { runId: "run", stepId: "s", specId: "s" } } }),
			],
			undefined,
			undefined,
			undefined,
			{ stopAutomationForDeletion: vi.fn(async () => () => {}) },
		)
		await history.deleteTasksFromState(["root"])
		expect(deleteSession.mock.calls.flat()).toEqual(["root"])
	})

	it("deletes leaves first and keeps what a thread that couldn't be deleted belongs to", async () => {
		const automationDeleted = vi.fn()
		const { history, deleteSession } = makeHistory(
			[
				makeSessionRecord("root", { metadata: { automation: { runId: "run", name: "recipe" } } }),
				makeSessionRecord("step", {
					metadata: { parentTaskId: "root", automationStep: { runId: "run", stepId: "s", specId: "s" } },
				}),
				makeSessionRecord("agent", { isSubagent: true, parentSessionId: "step" }),
			],
			undefined,
			undefined,
			undefined,
			{ stopAutomationForDeletion: vi.fn(async () => () => {}), automationDeleted },
		)
		const realDelete = deleteSession.getMockImplementation()!
		deleteSession.mockImplementation(async (id: string) => {
			if (id === "agent") throw new Error("locked")
			return realDelete(id)
		})
		await expect(history.deleteTasksFromState(["root"])).rejects.toThrow("couldn't be deleted")
		// Nothing above the subagent went: the run and its thread are still there to retry.
		expect(deleteSession.mock.calls.flat()).toEqual(["agent"])
		expect(automationDeleted).not.toHaveBeenCalled()
	})

	it("deletes an automation and its threads however far back in history they are", async () => {
		const stopAutomationForDeletion = vi.fn(async () => () => {})
		const automationDeleted = vi.fn()
		const recent = Array.from({ length: 5 }, (_, index) => makeSessionRecord(`recent-${index}`))
		const { history, deleteSession, listHistory } = makeHistory(
			[
				...recent,
				makeSessionRecord("old-root", { metadata: { automation: { runId: "old-run", name: "recipe" } } }),
				makeSessionRecord("old-step", {
					metadata: { parentTaskId: "old-root", automationStep: { runId: "old-run", stepId: "s", specId: "s" } },
				}),
			],
			undefined,
			undefined,
			undefined,
			{ stopAutomationForDeletion, automationDeleted },
		)
		// The store returns one page unless asked for more: the old records are past the usual page.
		const all = await listHistory()
		listHistory.mockImplementation(async (options?: { limit?: number }) =>
			(options?.limit ?? 0) > 10_000 ? all : all.slice(0, 3),
		)
		await history.deleteTasksFromState(["old-root"])
		expect(stopAutomationForDeletion).toHaveBeenCalledWith("old-run")
		expect(automationDeleted).toHaveBeenCalledWith("old-run")
		expect(deleteSession.mock.calls.flat()).toEqual(["old-step", "old-root"])
	})

	it("reads every record past the SDK's listing limit when deleting an automation", async () => {
		const { history, deleteSession, listHistory } = makeHistory(
			[
				makeSessionRecord("root", { metadata: { automation: { runId: "run", name: "recipe" } } }),
				makeSessionRecord("old-step", {
					metadata: { parentTaskId: "root", automationStep: { runId: "run", stepId: "s", specId: "s" } },
				}),
			],
			undefined,
			undefined,
			undefined,
			{ stopAutomationForDeletion: vi.fn(async () => () => {}) },
		)
		const all = await listHistory()
		// The SDK's listing stops at its scan limit however large a limit is asked for; the full listing doesn't.
		listHistory.mockImplementation(async () => all.slice(0, 1))
		const listAllHistory = vi.fn(async () => all)
		;(history as unknown as { withHistoryHost: (fn: (host: unknown) => unknown) => unknown }).withHistoryHost = (fn) =>
			fn({
				get: async (id: string) => all.find((record) => record.sessionId === id),
				listHistory,
				listAllHistory,
				delete: deleteSession,
			})
		await history.deleteTasksFromState(["root"])
		expect(listAllHistory).toHaveBeenCalled()
		expect(deleteSession.mock.calls.flat()).toEqual(["old-step", "root"])
	})

	it("skips an automation already being deleted and leaves its steps intact", async () => {
		const stopAutomationForDeletion = vi.fn(async () => () => {})
		const { history, deleteSession } = makeHistory(
			[
				makeSessionRecord("held", { metadata: { automation: { runId: "held-run", name: "recipe" } } }),
				makeSessionRecord("held-step", {
					metadata: { parentTaskId: "held", automationStep: { runId: "held-run", stepId: "s", specId: "s" } },
				}),
				makeSessionRecord("free", { metadata: { automation: { runId: "free-run", name: "recipe" } } }),
				makeSessionRecord("plain"),
			],
			undefined,
			undefined,
			undefined,
			{
				stopAutomationForDeletion,
				automationDeletionBlocked: async (runId) =>
					runId === "held-run" ? "That run is already being deleted." : undefined,
			},
		)
		const left: string[][] = []
		expect(await history.deleteAllTaskHistory({ onLeft: (ids) => left.push(ids) })).toBe(2)
		// The overlapping delete handles the held run and its steps.
		expect(stopAutomationForDeletion.mock.calls.flat()).toEqual(["free-run"])
		expect(deleteSession.mock.calls.flat().sort()).toEqual(["free", "plain"])
		expect(left).toEqual([["held", "held-step"]])
	})

	it("reports an overlapping delete when it prevents deleting the requested run", async () => {
		const stopAutomationForDeletion = vi.fn(async () => () => {})
		const { history, deleteSession } = makeHistory(
			[makeSessionRecord("held", { metadata: { automation: { runId: "held-run", name: "recipe" } } })],
			undefined,
			undefined,
			undefined,
			{ stopAutomationForDeletion, automationDeletionBlocked: async () => "That run is already being deleted." },
		)
		await expect(history.deleteTasksFromState(["held"])).rejects.toThrow("That run is already being deleted.")
		expect(stopAutomationForDeletion).not.toHaveBeenCalled()
		expect(deleteSession).not.toHaveBeenCalled()
	})

	it("deletes every automation attempt and its subagents while keeping For each item roots", async () => {
		const releases = vi.fn()
		const stopAutomationForDeletion = vi.fn(async () => releases)
		const automationDeleted = vi.fn()
		const { history, deleteSession } = makeHistory(
			[
				makeSessionRecord("root", { metadata: { automation: { runId: "run", name: "recipe" } } }),
				makeSessionRecord("step", {
					metadata: { parentTaskId: "root", automationStep: { runId: "run", stepId: "step", specId: "step" } },
				}),
				makeSessionRecord("old-attempt", {
					metadata: { parentTaskId: "root", automationStep: { runId: "run", stepId: "step", specId: "step" } },
				}),
				makeSessionRecord("agent", { isSubagent: true, parentSessionId: "step" }),
				makeSessionRecord("item", { metadata: { automation: { runId: "item-run", name: "recipe" } } }),
			],
			undefined,
			undefined,
			undefined,
			{ stopAutomationForDeletion, automationDeleted },
		)
		const remaining = await history.deleteTasksFromState(["root"])
		expect(stopAutomationForDeletion).toHaveBeenCalledExactlyOnceWith("run")
		expect(automationDeleted).toHaveBeenCalledExactlyOnceWith("run")
		expect(releases).toHaveBeenCalledOnce()
		// Leaves first: a thread goes only after what's under it.
		expect(deleteSession.mock.calls.flat()).toEqual(["agent", "step", "old-attempt", "root"])
		expect(remaining.map(({ id }) => id)).toEqual(["item"])
	})

	it("reads model dependencies beyond every display page without hydration", async () => {
		const records = Array.from({ length: 10025 }, (_, i) =>
			makeSessionRecord(`thread-${i}`, {
				metadata: { modelSelectionV1: { version: 1, act: { modelId: `model-${i}`, levelId: "default" }, ask: null } },
			}),
		)
		const { history, listHistory } = makeHistory(records)
		listHistory.mockImplementation(async (options?: { limit?: number }) => records.slice(0, options?.limit ?? 200))
		const result = await history.listAllLocalHistory()
		expect(result).toHaveLength(10025)
		expect(result[10024].metadata?.modelSelectionV1).toMatchObject({ act: { modelId: "model-10024" } })
		expect(listHistory).toHaveBeenCalledWith({ hydrate: false, includeSubagents: true, limit: Number.MAX_SAFE_INTEGER })
	})

	it("shows a persisted message_reference block as a tag on the bubble, never as text", () => {
		const block =
			'<message_reference thread_id="7_src" thread_title="Dev plan" author="user">\nCap exports at 10k rows\n</message_reference>'
		const messages = sdkMessagesToClineMessages(
			sanitizeSdkUserMessagesForDisplay([
				{ role: "user", content: `<user_input mode="act">${block}\n\nfirst question</user_input>` },
				{ role: "assistant", content: [{ type: "text", text: "ok" }] },
				{ role: "user", content: [{ type: "text", text: `<user_input mode="act">${block}\n\nsecond</user_input>` }] },
			] as never),
		)
		const user = messages.filter((row) => row.say === "task" || row.say === "user_feedback")
		expect(user.map((row) => row.text)).toEqual(["first question", "second"])
		for (const row of user) {
			expect(row.messageReferences).toEqual([
				{ threadId: "7_src", threadTitle: "Dev plan", author: "user", text: "Cap exports at 10k rows" },
			])
		}
		expect(JSON.stringify(messages.map((row) => row.text))).not.toContain("message_reference")
	})

	it("derives a thread title and preview without the message_reference block", () => {
		const block =
			'<message_reference thread_id="7_src" thread_title="Dev plan" author="user">\nCap exports at 10k rows\n</message_reference>'
		const item = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("task-1", { prompt: `<user_input mode="act">${block}\n\nFix the login loop</user_input>` }),
		)
		expect(item.task).toBe("Fix the login loop")
	})

	it("round trips settle and aside metadata", () => {
		const item = makeHistoryItem("aside", { isSettled: true, settledAt: 100, parentTaskId: "parent", forkedAtTs: 42 })
		const result = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("aside", { metadata: historyItemToSessionMetadata(item) }),
		)
		expect(result).toMatchObject({ isSettled: true, settledAt: 100, parentTaskId: "parent", forkedAtTs: 42 })
	})

	it("round trips side-thread kind, close time and fork index, and leaves them unset on older asides", () => {
		const item = makeHistoryItem("side", { parentTaskId: "main", sideKind: "btw", sideClosedAt: 7, sideForkIndex: 12 })
		const result = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("side", { metadata: historyItemToSessionMetadata(item) }),
		)
		expect(result).toMatchObject({ sideKind: "btw", sideClosedAt: 7, sideForkIndex: 12 })
		const older = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("aside", { metadata: { parentTaskId: "main", forkedAtTs: 42 } }),
		)
		expect(older).toMatchObject({ sideKind: undefined, sideClosedAt: undefined, sideForkIndex: undefined })
	})

	it("round trips when the user last sent a message, and leaves it unset on older threads", () => {
		const item = makeHistoryItem("t", { lastUserMessageTs: 1234 })
		const result = sessionHistoryRecordToHistoryItem(makeSessionRecord("t", { metadata: historyItemToSessionMetadata(item) }))
		expect(result.lastUserMessageTs).toBe(1234)
		expect(sessionHistoryRecordToHistoryItem(makeSessionRecord("old", { metadata: {} })).lastUserMessageTs).toBeUndefined()
	})

	describe("threads left by regular Cline or older builds", () => {
		it("settles idle records that carry no settle flag, but not ones still running", () => {
			const done = sessionHistoryRecordToHistoryItem(makeSessionRecord("done", { metadata: {} }))
			const running = sessionHistoryRecordToHistoryItem(makeSessionRecord("run", { status: "running", metadata: {} }))
			const explicitlyOpen = sessionHistoryRecordToHistoryItem(
				makeSessionRecord("open", { metadata: { isSettled: false } }),
			)

			expect(done.isSettled).toBe(true)
			expect(running.isSettled).toBe(false)
			expect(explicitlyOpen.isSettled).toBe(false)
		})

		it("keeps a thread whose display text formats down to nothing", () => {
			const raw = "<environment_details>\nonly wrapper\n</environment_details>"
			const item = sessionHistoryRecordToHistoryItem(makeSessionRecord("odd", { prompt: raw, metadata: {} }))

			expect(item.task).toBeTruthy()
		})

		it("lists unmigrated Cline threads as settled, with every fork field absent", async () => {
			legacyStateReaderMock.taskHistory = [
				{ id: "1700000000001", ts: 1_700_000_000_001, task: "old thread", tokensIn: 1, tokensOut: 1, totalCost: 0 },
			]
			const { history } = makeHistory([])

			const [record] = await history.listHistory({ hydrate: false, includeSubagents: true })
			const item = sessionHistoryRecordToHistoryItem(record)

			expect(item).toMatchObject({ id: "1700000000001", task: "old thread", isSettled: true })
		})

		it("lists unmigrated threads from another workspace and every SDK record past 100", async () => {
			legacyStateReaderMock.taskHistory = [
				makeHistoryItem("elsewhere", { task: "other repo", cwdOnTaskInitialization: "/other/workspace" }),
			]
			const records = Array.from({ length: 250 }, (_, i) =>
				makeSessionRecord(`sdk-${i}`, { updatedAt: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString() }),
			)
			const { history } = makeHistory(records)

			const listed = await history.listHistory({ hydrate: false, includeSubagents: true, limit: 10_000 })

			expect(listed).toHaveLength(251)
			expect(listed.map((record) => record.sessionId)).toContain("elsewhere")
		})
	})

	it("round trips the persisted subagent count", () => {
		const item = makeHistoryItem("task", { subagentCount: 3 })
		const result = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("task", { metadata: historyItemToSessionMetadata(item) }),
		)
		expect(result.subagentCount).toBe(3)
		expect(sessionHistoryRecordToHistoryItem(makeSessionRecord("unset", { metadata: {} })).subagentCount).toBeUndefined()
	})

	it("round trips the task's last-used API selection", () => {
		const apiSelection = {
			askProfileId: "ask-1",
			actProfileId: "act-1",
			planModeReasoningEffort: "low" as const,
			actModeReasoningEffort: "high" as const,
		}
		const item = makeHistoryItem("task", { apiSelection })
		const result = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("task", { metadata: historyItemToSessionMetadata(item) }),
		)
		expect(result.apiSelection).toEqual(apiSelection)
		expect(sessionHistoryRecordToHistoryItem(makeSessionRecord("unset", { metadata: {} })).apiSelection).toBeUndefined()
	})

	it("round trips thread title, task group, tags and dismissed auto tags", () => {
		const item = makeHistoryItem("task", {
			title: "Renamed thread",
			taskGroupId: "group-1",
			tags: [
				{ kind: "ticket", value: "PROJ-482", source: "auto" },
				{ kind: "branch", value: "feat/x", source: "user" },
			],
			dismissedAutoTags: ["OLD-1"],
		})
		const result = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("task", { metadata: historyItemToSessionMetadata(item) }),
		)
		expect(result).toMatchObject({
			title: "Renamed thread",
			taskGroupId: "group-1",
			tags: item.tags,
			dismissedAutoTags: ["OLD-1"],
		})
		// The user-set title must not leak into `task` (the first-message default).
		expect(result.task).not.toBe("Renamed thread")
	})

	it("returns undefined task-group fields when unset or malformed", () => {
		const unset = sessionHistoryRecordToHistoryItem(makeSessionRecord("unset", { metadata: {} }))
		expect(unset.title).toBeUndefined()
		expect(unset.taskGroupId).toBeUndefined()
		expect(unset.tags).toBeUndefined()
		expect(unset.dismissedAutoTags).toBeUndefined()

		const malformed = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("bad", {
				metadata: { tags: [{ kind: "bogus", value: "x", source: "user" }], taskGroupId: 42 },
			}),
		)
		expect(malformed.tags).toEqual([])
		expect(malformed.taskGroupId).toBeUndefined()
	})

	it("flushes the final thread status before history disposal", async () => {
		const { history, getSession } = makeHistory([makeSessionRecord("task-1")])
		const running = history.saveThreadStatus("task-1", "running")
		const waiting = history.saveThreadStatus("task-1", "waiting")
		await history.dispose()
		await Promise.all([running, waiting])
		expect((await getSession("task-1"))?.metadata?.vscodeThreadStatus).toBe("waiting")
	})

	it("serializes owned metadata changes against stale activity and usage snapshots", async () => {
		const { history, getSession } = makeHistory([
			makeSessionRecord("task-1", {
				metadata: {
					threadTitle: "Old",
					taskGroupId: "A",
					tags: [],
					dismissedAutoTags: [],
				},
			}),
		])
		const stale = (await history.findHistoryItem("task-1"))!
		await Promise.all([
			history.setTaskGroup("task-1", "B"),
			history.renameTask("task-1", "New"),
			history.setThreadTags("task-1", [{ kind: "label", value: "keep", source: "user" }], ["PROJ-1"]),
			history.updateTaskHistoryItem({ ...stale, tokensIn: 42, lastActivityTs: 1234 }),
		])
		expect((await getSession("task-1"))?.metadata).toMatchObject({
			threadTitle: "New",
			taskGroupId: "B",
			tags: [{ kind: "label", value: "keep", source: "user" }],
			dismissedAutoTags: ["PROJ-1"],
			tokensIn: 42,
		})
		await Promise.all([
			history.setTaskGroup("task-1", undefined),
			history.renameTask("task-1", ""),
			history.setThreadTags("task-1", [], ["PROJ-2"]),
			history.addAutoTicketTags("task-1", "PROJ-2 PROJ-3"),
			history.updateTaskHistoryItem(stale),
		])
		expect((await getSession("task-1"))?.metadata).toMatchObject({
			threadTitle: "",
			taskGroupId: "",
			tags: [{ kind: "ticket", value: "PROJ-3", source: "auto" }],
			dismissedAutoTags: ["PROJ-2"],
		})
	})

	it("merges concurrent tool edits only into their own thread's metadata", async () => {
		const main = makeSessionRecord("main", {
			metadata: { taskGroupId: "group", tags: [{ kind: "label", value: "main", source: "user" }] },
		})
		const { history, getSession } = makeHistory([
			main,
			makeSessionRecord("side", {
				metadata: { parentTaskId: "main", taskGroupId: "group", tags: [], dismissedAutoTags: ["abc-123"] },
			}),
		])
		await Promise.all([
			history.editThreadTags("side", { add: [{ kind: "ticket", value: "ABC-123" }], remove: [] }),
			history.editThreadTags("side", { add: [{ kind: "label", value: "release-5" }], remove: [] }),
			history.addAutoTicketTags("side", "ABC-123 ABC-456"),
		])
		expect((await getSession("side"))?.metadata).toMatchObject({
			parentTaskId: "main",
			taskGroupId: "group",
			dismissedAutoTags: [],
			tags: [
				{ kind: "ticket", value: "ABC-123", source: "user" },
				{ kind: "label", value: "release-5", source: "user" },
				{ kind: "ticket", value: "ABC-456", source: "auto" },
			],
		})
		expect((await getSession("main"))?.metadata).toEqual(main.metadata)
		await expect(history.editThreadTags("missing", { add: [{ kind: "label", value: "x" }], remove: [] })).rejects.toThrow(
			"no longer exists",
		)
		await history.dispose()
	})

	it("adds auto ticket tags from a user message, skipping existing and dismissed ones", async () => {
		const { history, updateSession } = makeHistory([
			makeSessionRecord("task-1", {
				metadata: {
					tags: [{ kind: "ticket", value: "PROJ-1", source: "user" }],
					dismissedAutoTags: ["PROJ-3"],
				},
			}),
		])
		expect(await history.addAutoTicketTags("task-1", "Fix PROJ-1, PROJ-2 and PROJ-3")).toBe(true)
		expect((await history.findHistoryItem("task-1"))?.tags).toEqual([
			{ kind: "ticket", value: "PROJ-1", source: "user" },
			{ kind: "ticket", value: "PROJ-2", source: "auto" },
		])
		updateSession.mockClear()
		expect(await history.addAutoTicketTags("task-1", "PROJ-2 again, no ticket here")).toBe(false)
		expect(await history.addAutoTicketTags("task-1", "plain message")).toBe(false)
		expect(updateSession).not.toHaveBeenCalled()
	})

	it("serializes selection writes and preserves the latest selection across stale history updates", async () => {
		const { history, getSession, updateSession } = makeHistory([makeSessionRecord("task-1")])
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const firstGet = getSession.getMockImplementation()!
		getSession.mockImplementationOnce(async (id) => {
			await gate
			return firstGet(id)
		})
		const first = history.setTaskApiSelection("task-1", { actProfileId: "P" })
		const second = history.setTaskApiSelection("task-1", { actProfileId: "Q" })
		await vi.waitFor(() => expect(getSession).toHaveBeenCalledOnce())
		expect(updateSession).not.toHaveBeenCalled()
		release()
		await Promise.all([first, second])
		await history.updateTaskHistoryItem(makeHistoryItem("task-1", { apiSelection: { actProfileId: "P" } }))
		expect(await history.getTaskApiSelection("task-1")).toEqual({ actProfileId: "Q" })
	})

	it("persists and reads back a task's API selection via setTaskApiSelection", async () => {
		const { history } = makeHistory([makeSessionRecord("task-1")])
		await history.setTaskApiSelection("task-1", { actProfileId: "act-1", actModeReasoningEffort: "medium" })
		expect((await history.findHistoryItem("task-1"))?.apiSelection).toEqual({
			actProfileId: "act-1",
			actModeReasoningEffort: "medium",
		})
		expect(await history.getTaskApiSelection("task-1")).toEqual({
			actProfileId: "act-1",
			actModeReasoningEffort: "medium",
		})
	})

	it("persists a growing subagent count and skips non-growth writes", async () => {
		const { history, updateSession } = makeHistory([makeSessionRecord("task-1")])
		await history.updateTaskSubagentCount("task-1", 2)
		expect(await history.findHistoryItem("task-1")).toMatchObject({ subagentCount: 2 })
		const writes = updateSession.mock.calls.length
		await history.updateTaskSubagentCount("task-1", 1)
		await history.updateTaskSubagentCount("task-1", 2)
		expect(updateSession.mock.calls.length).toBe(writes)
		await history.updateTaskSubagentCount("task-1", 3)
		expect(await history.findHistoryItem("task-1")).toMatchObject({ subagentCount: 3 })
	})

	it("round trips stash and preview metadata", () => {
		const original = makeHistoryItem("task-1", {
			isStashed: true,
			stashedAt: 123,
			lastLine: { author: "agent", text: "done" },
		})
		const metadata = historyItemToSessionMetadata(original)
		expect(sessionHistoryRecordToHistoryItem(makeSessionRecord("task-1", { metadata }))).toMatchObject({
			isStashed: true,
			stashedAt: 123,
			lastLine: original.lastLine,
		})
	})

	it("keeps stash through agent activity and waiting, clears it on user messages or settle", async () => {
		const { history } = makeHistory([makeSessionRecord("task-1", { metadata: { isSettled: true } })])
		await history.toggleTaskStashed("task-1")
		expect(await history.findHistoryItem("task-1")).toMatchObject({ isStashed: true, isSettled: false, settledAt: undefined })
		await history.markTaskActive("task-1")
		await history.saveThreadStatus("task-1", "waiting")
		await history.recordLastLine("task-1", { author: "ask", text: "approve tool use" })
		expect(await history.findHistoryItem("task-1")).toMatchObject({ isStashed: true, lastLine: { author: "ask" } })
		await history.markUserMessage("task-1", "  hello\n  again  ")
		expect(await history.findHistoryItem("task-1")).toMatchObject({
			isStashed: false,
			stashedAt: undefined,
			lastLine: { author: "user", text: "hello again" },
		})
		await history.toggleTaskStashed("task-1")
		await history.toggleTaskSettled("task-1")
		expect(await history.findHistoryItem("task-1")).toMatchObject({ isSettled: true, isStashed: false, stashedAt: undefined })
		await history.toggleTaskStashed("task-1")
		await history.toggleTaskStashed("task-1")
		expect(await history.findHistoryItem("task-1")).toMatchObject({ isStashed: false, stashedAt: undefined })
	})

	it("does not overwrite newer stash or preview with an older usage snapshot", async () => {
		const { history } = makeHistory([makeSessionRecord("task-1", { metadata: { isStashed: false } })])
		const stale = await history.findHistoryItem("task-1")
		await history.toggleTaskStashed("task-1")
		await history.recordLastLine("task-1", { author: "agent", text: "Finished" })
		await history.updateTaskHistoryItem({ ...stale!, tokensIn: 42 })
		expect(await history.findHistoryItem("task-1")).toMatchObject({
			isStashed: true,
			tokensIn: 42,
			lastLine: { author: "agent", text: "Finished" },
		})
	})

	it("toggles settle and automatically clears it on activity", async () => {
		const { history, updateSession } = makeHistory([makeSessionRecord("task-1", { metadata: { isSettled: false } })])
		await history.toggleTaskSettled("task-1")
		expect((await history.findHistoryItem("task-1"))?.isSettled).toBe(true)
		expect((await history.findHistoryItem("task-1"))?.settledAt).toBeGreaterThan(0)
		await history.markTaskActive("task-1")
		expect(await history.findHistoryItem("task-1")).toMatchObject({ isSettled: false, settledAt: undefined })
		const writes = updateSession.mock.calls.length
		await history.markTaskActive("task-1")
		expect(updateSession.mock.calls.length).toBe(writes)
		await history.toggleTaskSettled("task-1")
		await history.toggleTaskSettled("task-1")
		expect(await history.findHistoryItem("task-1")).toMatchObject({ isSettled: false, settledAt: undefined })
	})

	it("keeps last-activity time when settling and only bumps it on activity", async () => {
		const { history } = makeHistory([
			makeSessionRecord("task-1", {
				updatedAt: "2026-01-02T00:00:00.000Z",
				metadata: { lastActivityTs: 1234, isSettled: false },
			}),
			makeSessionRecord("old-1", { updatedAt: "2026-01-03T00:00:00.000Z", metadata: { isSettled: false } }),
		])
		await history.toggleTaskSettled("task-1")
		expect(await history.findHistoryItem("task-1")).toMatchObject({ ts: 1234, lastActivityTs: 1234, isSettled: true })
		// Chats from before the field existed freeze their previous updatedAt on settle.
		await history.toggleTaskSettled("old-1")
		const frozen = Date.parse("2026-01-03T00:00:00.000Z")
		expect(await history.findHistoryItem("old-1")).toMatchObject({ ts: frozen, lastActivityTs: frozen })
		await history.toggleTaskSettled("old-1")
		expect((await history.findHistoryItem("old-1"))?.ts).toBe(frozen)
		await history.markTaskActive("task-1")
		expect((await history.findHistoryItem("task-1"))?.ts).toBeGreaterThan(1234)
	})

	it("maps SDK session history records to legacy history items", () => {
		const result = sessionHistoryRecordToHistoryItem(
			makeSessionRecord("task-1", {
				metadata: {
					title: "Build feature",
					tokensIn: 10,
					tokensOut: 20,
					totalCost: 0.01,
					isFavorited: true,
				},
				model: "claude-test",
				cwd: "/repo",
			}),
		)

		expect(result).toMatchObject({
			id: "task-1",
			task: "Build feature",
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.01,
			isFavorited: true,
			modelId: "claude-test",
			apiProvider: "anthropic",
			cwdOnTaskInitialization: "/repo",
		})
		expect(result.ts).toBeGreaterThan(0)
	})

	it("converts SDK persisted conversation messages to Cline messages", () => {
		const result = sdkMessagesToClineMessages([
			{ role: "user", content: "Build the feature" },
			{ role: "assistant", content: [{ type: "text", text: "Done" }] },
			{ role: "user", content: "Follow up" },
		])

		expect(result).toMatchObject([
			{ type: "say", say: "task", text: "Build the feature", partial: false },
			// Mid-transcript turns are never retagged into the inferred completion row:
			// history carries no per-turn outcome, so an earlier turn's text stays plain.
			{ type: "say", say: "text", text: "Done", partial: false },
			{ type: "say", say: "user_feedback", text: "Follow up", partial: false },
			// A trailing ask:"completion_result" is appended so a reopened task
			// shows the completion/resume affordance instead of a stuck spinner.
			{ type: "ask", ask: "completion_result", partial: false },
		])
	})

	it("includes persisted SDK message metrics for task header pricing", () => {
		const result = sdkMessagesToClineMessages([
			{ role: "user", content: "Build the feature" },
			{
				role: "assistant",
				content: [{ type: "text", text: "Done" }],
				metrics: {
					inputTokens: 120,
					outputTokens: 30,
					cacheReadTokens: 20,
					cacheWriteTokens: 10,
					cost: 0.0123,
				},
			},
		])

		const metricsMessage = result.find((message) => message.type === "say" && message.say === "api_req_started")
		expect(metricsMessage).toBeDefined()
		expect(JSON.parse(metricsMessage?.text ?? "{}")).toMatchObject({
			tokensIn: 90,
			tokensOut: 30,
			cacheReads: 20,
			cacheWrites: 10,
			cost: 0.0123,
		})
	})

	it("renders persisted SDK tool calls as structured tool rows instead of raw tool result JSON", () => {
		const rawToolResult = JSON.stringify({
			query: "edit:/Users/maxpaulus/c/c2/README.md",
			result: "Edited /Users/maxpaulus/c/c2/README.md",
			success: true,
		})

		const result = sdkMessagesToClineMessages([
			{ role: "user", content: "add a joke" },
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_1",
						name: "editor",
						input: {
							path: "/Users/maxpaulus/c/c2/README.md",
							old_text: "## License",
							new_text: "## A Note from Cline\n\n> Why do programmers prefer dark mode?",
						},
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_1",
						name: "editor",
						content: rawToolResult,
					},
				],
			},
			{ role: "assistant", content: [{ type: "text", text: "Done!" }] },
		])

		expect(result).toMatchObject([
			{ type: "say", say: "task", text: "add a joke", partial: false },
			{ type: "say", say: "tool", partial: false },
			// The turn's final text response is retagged to the inferred completion row.
			{ type: "say", say: "completion_result", text: "Done!", partial: false },
			{ type: "ask", ask: "completion_result", partial: false },
		])
		expect(result.map((message) => message.text).join("\n")).not.toContain(rawToolResult)
		expect(JSON.parse(result[1].text ?? "{}")).toMatchObject({
			tool: "editedExistingFile",
			path: "/Users/maxpaulus/c/c2/README.md",
		})
	})

	it("retags only the final turn's text, styled by the mode recovered from user_input wrappers", async () => {
		const { history, readMessages } = makeHistory([makeSessionRecord("task-1")])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: '<user_input mode="plan">plan the feature</user_input>' },
			{ role: "assistant", content: [{ type: "text", text: "Here is the plan." }] },
			{ role: "user", content: '<user_input mode="act">looks good, do it</user_input>' },
			{ role: "assistant", content: [{ type: "text", text: "Implemented." }] },
		] as never)

		const result = await history.getClineMessages("task-1")

		expect(result).toMatchObject([
			// The <user_input mode="..."> wrapper is stripped for display but its mode
			// styles the final turn's inferred completion row. Mid-transcript turns stay
			// plain — history has no per-turn outcome to trust.
			{ type: "say", say: "task", text: "plan the feature" },
			{ type: "say", say: "text", text: "Here is the plan." },
			{ type: "say", say: "user_feedback", text: "looks good, do it" },
			{ type: "say", say: "completion_result", text: "Implemented." },
			{ type: "ask", ask: "completion_result" },
		])
	})

	it("styles the final turn's inferred completion with the plan box when the last turn ran in plan mode", async () => {
		const { history, readMessages } = makeHistory([makeSessionRecord("task-1")])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: '<user_input mode="act">build it</user_input>' },
			{ role: "assistant", content: [{ type: "text", text: "Built." }] },
			{ role: "user", content: '<user_input mode="plan">now plan the next phase</user_input>' },
			{ role: "assistant", content: [{ type: "text", text: "Phase two plan." }] },
		] as never)

		const result = await history.getClineMessages("task-1")

		expect(result).toContainEqual(
			expect.objectContaining({ type: "say", say: "plan_completion_result", text: "Phase two plan." }),
		)
		expect(result).toContainEqual(expect.objectContaining({ type: "say", say: "text", text: "Built." }))
	})

	it("hides the plan -> act auto-continuation prompt when rehydrating from history", async () => {
		// Live, the canned continuation is sent with fireAndForgetSend and never echoed
		// as user_feedback; reopening the task from history must not resurface it.
		const { history, readMessages } = makeHistory([makeSessionRecord("task-1")])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: '<user_input mode="plan">plan the feature</user_input>' },
			{ role: "assistant", content: [{ type: "text", text: "Here is the plan." }] },
			{
				role: "user",
				content:
					'<user_input mode="act"><mode_notice>The user switched from plan mode to act mode before sending this message.</mode_notice>The user approved switching to act mode. Continue with the approved plan now.</user_input>',
			},
			{ role: "assistant", content: [{ type: "text", text: "Implemented." }] },
		] as never)

		const result = await history.getClineMessages("task-1")

		expect(result.filter((m) => m.say === "user_feedback")).toHaveLength(0)
		expect(result.map((m) => m.text).join("\n")).not.toContain("The user approved switching to act mode")
		// The hidden prompt still carries the turn's mode: the final completion row
		// must render as an act-mode completion, not a plan box.
		expect(result).toContainEqual(expect.objectContaining({ type: "say", say: "completion_result", text: "Implemented." }))
	})

	it("hides [TASK RESUMPTION] prompts when rehydrating from history", async () => {
		const { history, readMessages } = makeHistory([makeSessionRecord("task-1")])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: '<user_input mode="act">build the feature</user_input>' },
			{ role: "assistant", content: [{ type: "text", text: "Partway done." }] },
			{
				role: "user",
				content: '<user_input mode="act">[TASK RESUMPTION] Please continue where you left off.</user_input>',
			},
			{ role: "assistant", content: [{ type: "text", text: "Finished." }] },
		] as never)

		const result = await history.getClineMessages("task-1")

		expect(result.filter((m) => m.say === "user_feedback")).toHaveLength(0)
		expect(result.map((m) => m.text).join("\n")).not.toContain("[TASK RESUMPTION]")
		expect(result).toContainEqual(expect.objectContaining({ type: "say", say: "completion_result", text: "Finished." }))
	})

	it("retags the terminal text of a session whose record says it completed", async () => {
		// "completed" is written by the runtime host when the session is released after a
		// clean final turn (task switch / clear / extension dispose).
		const { history, readMessages } = makeHistory([makeSessionRecord("task-1", { status: "completed" })])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: "first request" },
			{ role: "assistant", content: [{ type: "text", text: "Final answer." }] },
		] as never)

		const result = await history.getClineMessages("task-1")

		expect(result).toContainEqual(expect.objectContaining({ type: "say", say: "completion_result", text: "Final answer." }))
	})

	it("does not retag the terminal text of a session that did not end cleanly", async () => {
		// "failed"/"cancelled" runs ended on a dangling response. Non-terminal statuses at
		// rest mean the process died without recording an outcome — "idle" is also the state
		// after an aborted turn (markTurnIdle runs for every finish reason), so it cannot be
		// trusted as a clean ending.
		for (const status of ["failed", "cancelled", "running", "pending", "idle"] as const) {
			const { history, readMessages } = makeHistory([makeSessionRecord("task-1", { status })])
			readMessages.mockResolvedValueOnce([
				{ role: "user", content: "first request" },
				{ role: "assistant", content: [{ type: "text", text: "First answer." }] },
				{ role: "user", content: "second request" },
				{ role: "assistant", content: [{ type: "text", text: "Dangling partial answer" }] },
			] as never)

			const result = await history.getClineMessages("task-1")

			expect(result).toContainEqual(expect.objectContaining({ type: "say", say: "text", text: "Dangling partial answer" }))
			expect(result.filter((m) => m.say === "completion_result" || m.say === "plan_completion_result")).toHaveLength(0)
		}
	})

	it("does not retag the terminal text when no session record exists (unknown outcome)", async () => {
		const { history, readMessages } = makeHistory([])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: "do the thing" },
			{ role: "assistant", content: [{ type: "text", text: "Answer of unknown outcome" }] },
		] as never)

		const result = await history.getClineMessages("task-without-record")

		expect(result).toContainEqual(expect.objectContaining({ type: "say", say: "text", text: "Answer of unknown outcome" }))
		expect(result.filter((m) => m.say === "completion_result" || m.say === "plan_completion_result")).toHaveLength(0)
	})

	describe("reopening a completed thread after a window reload (real QA session)", () => {
		// The window reload skipped the graceful release, so the SDK record is "idle" — but the
		// extension had persisted vscodeThreadStatus "done" when the turn finished.
		const fixtureRecord = (metadata: Record<string, unknown> = reopenedCompletedThread.record.metadata) =>
			makeSessionRecord(reopenedCompletedThread.record.session_id, {
				status: reopenedCompletedThread.record.status as SessionHistoryRecord["status"],
				metadata,
			})

		async function rebuild(metadata?: Record<string, unknown>) {
			const { history, readMessages } = makeHistory([fixtureRecord(metadata)])
			readMessages.mockResolvedValueOnce(reopenedCompletedThread.messages as never)
			const id = reopenedCompletedThread.record.session_id
			return { history, id, messages: await history.getClineMessages(id) }
		}

		it("rebuilds the final message as the completion row, like the live translator", async () => {
			const { messages } = await rebuild()
			const finalContent = reopenedCompletedThread.messages.at(-1)?.content as { text?: string }[]
			const finalText = finalContent[0].text

			const completions = messages.filter((m) => m.say === "completion_result")
			expect(completions).toHaveLength(1)
			expect(completions[0]).toMatchObject({ type: "say", text: finalText, partial: false })
			// Earlier narration stays plain text; the final message is no longer a text row.
			expect(messages.filter((m) => m.say === "text").map((m) => m.text)).not.toContain(finalText)
		})

		it("keeps the completion row last among visible rows and linked to its SDK message", async () => {
			const { messages } = await rebuild()
			const completion = messages.find((m) => m.say === "completion_result")

			// View Changes / Open walkthrough render only on the last visible, finalized completion
			// row. Everything after it must be a row the webview hides (empty completion ask).
			const afterCompletion = messages.slice(messages.indexOf(completion!) + 1)
			expect(afterCompletion.length).toBeGreaterThan(0)
			for (const row of afterCompletion) {
				expect(row).toMatchObject({ type: "ask", ask: "completion_result", text: "" })
			}
			// Message links and asides resolve through ts and sdkMessageIndex.
			expect(completion?.sdkMessageIndex).toBe(reopenedCompletedThread.messages.length - 1)
			expect(completion?.ts).toBeGreaterThan(0)
		})

		it("reports the thread completed so the reopened view gets no Resume Task ask", async () => {
			const { history, id } = await rebuild()
			expect(await history.getSessionStatus(id)).toBe("completed")
		})

		it.each([
			["stopped by the user", { ...reopenedCompletedThread.record.metadata, vscodeThreadStatus: "stopped" }],
			["still running", { ...reopenedCompletedThread.record.metadata, vscodeThreadStatus: "running" }],
			["errored", { ...reopenedCompletedThread.record.metadata, vscodeThreadStatus: "error" }],
			["unrecorded", {}],
		])("keeps the plain text and the Resume affordance for a thread %s", async (_label, metadata) => {
			const { history, id, messages } = await rebuild(metadata)
			expect(messages.filter((m) => m.say === "completion_result")).toHaveLength(0)
			expect(await history.getSessionStatus(id)).toBe("idle")
		})
	})

	it("does not retag a transcript that ends on a dangling tool call", () => {
		const result = sdkMessagesToClineMessages([
			{ role: "user", content: "do the thing" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Reading the file first." },
					{ type: "tool_use", id: "toolu_dangling", name: "read_files", input: { path: "/a.ts" } },
				],
			},
		])

		// The aborted turn's text stays a plain text row — no inferred completion box.
		expect(result.filter((m) => m.say === "completion_result" || m.say === "plan_completion_result")).toHaveLength(0)
		expect(result).toContainEqual(expect.objectContaining({ type: "say", say: "text", text: "Reading the file first." }))
	})

	it("hides subagent sessions from task history", async () => {
		const rootTask = makeSessionRecord("root")
		const subagent = makeSessionRecord("root__agent", {
			source: "subagent",
			isSubagent: true,
			prompt: "Inspect the SDK adapter",
		})
		const { history } = makeHistory([rootTask, subagent])

		const result = await history.listHistory()

		expect(result.map((item) => item.sessionId)).toEqual(["root"])
	})

	it("reopens a saved child report with its parent, spawn identity, reasoning, and full completion", async () => {
		const child = makeSessionRecord("root__agent", {
			isSubagent: true,
			parentSessionId: "root",
			agentId: "agent",
			prompt: "Report on the SDK",
			status: "completed",
			metadata: { spawnToolCallId: "spawn-a", subagentAccess: "read" },
		})
		const { history, readMessages } = makeHistory([makeSessionRecord("root"), child])
		expect((await history.listHistory({ includeSubagents: true })).map((item) => item.sessionId)).toContain("root__agent")
		await expect(history.findHistoryItem("root__agent")).resolves.toMatchObject({
			id: "root__agent",
			isSubagent: true,
			parentTaskId: "root",
			agentId: "agent",
			spawnToolCallId: "spawn-a",
		})
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: "Report on the SDK" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Read the source" },
					{ type: "text", text: "# Full report\n\n```ts\nconst a = 1\n```" },
				],
			},
		] as never)
		const messages = await history.getClineMessages("root__agent")
		expect(messages).toContainEqual(expect.objectContaining({ say: "task", text: "Report on the SDK" }))
		expect(messages).toContainEqual(expect.objectContaining({ say: "reasoning", text: "Read the source" }))
		expect(messages).toContainEqual(
			expect.objectContaining({ say: "completion_result", text: "# Full report\n\n```ts\nconst a = 1\n```" }),
		)
	})

	it("restores nested spawn links from a subagent transcript on reopen", async () => {
		const root = makeSessionRecord("root")
		const a = makeSessionRecord("root__a", { isSubagent: true, parentSessionId: "root", agentId: "a" })
		const b = makeSessionRecord("root__b", {
			isSubagent: true,
			parentSessionId: "root",
			agentId: "b",
			metadata: { immediateParentSessionId: a.sessionId, spawnToolCallId: "spawn-b" },
		})
		const { history, readMessages } = makeHistory([root, a, b])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: "A" },
			{ role: "assistant", content: [{ type: "tool_use", id: "spawn-b", name: "spawn_agent", input: { task: "B" } }] },
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "spawn-b", content: JSON.stringify({ text: "B report" }) }],
			},
		] as never)
		const messages = await history.getClineMessages(a.sessionId)
		const status = messages.find((message) => message.say === "subagent")
		expect(status).toBeDefined()
		expect(JSON.parse(status!.text!).items).toContainEqual(
			expect.objectContaining({ childSessionId: b.sessionId, toolCallId: "spawn-b" }),
		)
		await expect(history.findHistoryItem(b.sessionId)).resolves.toMatchObject({
			parentTaskId: a.sessionId,
			runtimeOwnerTaskId: root.sessionId,
		})
	})

	it("finds a task from SDK history", async () => {
		const record = makeSessionRecord("task-1")
		const { history } = makeHistory([record])

		await expect(history.findHistoryItem("task-1")).resolves.toMatchObject({
			id: "task-1",
			task: "task-1",
		})
	})

	it("backfills SDK task size from the session artifact directory", async () => {
		vi.mocked(getFolderSize.loose).mockResolvedValue(4096 as never)
		const { history, updateSession } = makeHistory([
			makeSessionRecord("task-1", {
				metadata: { title: "Build feature" },
				messagesPath: "/tmp/cline/sessions/task-1/task-1.messages.json",
			}),
		])

		await expect(history.findHistoryItem("task-1")).resolves.toMatchObject({
			id: "task-1",
			size: 4096,
		})

		expect(getFolderSize.loose).toHaveBeenCalledWith("/tmp/cline/sessions/task-1", { bigint: false })
		expect(updateSession).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				metadata: expect.objectContaining({
					title: "Build feature",
					size: 4096,
				}),
			}),
		)
	})

	it("caches zero-byte SDK task size from the session artifact directory", async () => {
		vi.mocked(getFolderSize.loose).mockResolvedValue(0 as never)
		const { history, updateSession } = makeHistory([
			makeSessionRecord("task-1", {
				messagesPath: "/tmp/cline/sessions/task-1/task-1.messages.json",
			}),
		])

		await expect(history.findHistoryItem("task-1")).resolves.toMatchObject({
			id: "task-1",
			size: 0,
		})
		await expect(history.findHistoryItem("task-1")).resolves.toMatchObject({
			id: "task-1",
			size: 0,
		})

		expect(getFolderSize.loose).toHaveBeenCalledTimes(1)
		expect(updateSession).toHaveBeenCalledTimes(1)
		expect(updateSession).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				metadata: expect.objectContaining({ size: 0 }),
			}),
		)
	})

	it("saves a measured size without writing back the metadata it read before measuring", async () => {
		let saveRow: () => Promise<unknown> = async () => {}
		vi.mocked(getFolderSize.loose).mockImplementation((async () => {
			// Another write lands while the folder is measured.
			await saveRow()
			return 4096
		}) as never)
		const { history, getSession } = makeHistory([
			makeSessionRecord("task-1", { messagesPath: "/tmp/cline/sessions/task-1/task-1.messages.json" }),
		])
		saveRow = () => history.renameTask("task-1", "Renamed meanwhile")
		await expect(history.findHistoryItem("task-1")).resolves.toMatchObject({ size: 4096 })
		expect((await getSession("task-1"))?.metadata).toMatchObject({ threadTitle: "Renamed meanwhile", size: 4096 })
	})

	it("keeps existing SDK task size metadata without measuring artifacts", async () => {
		const { history, updateSession } = makeHistory([makeSessionRecord("task-1", { metadata: { size: 2048 } })])

		await expect(history.findHistoryItem("task-1")).resolves.toMatchObject({
			id: "task-1",
			size: 2048,
		})

		expect(getFolderSize.loose).not.toHaveBeenCalled()
		expect(updateSession).not.toHaveBeenCalled()
	})

	it("returns undefined when a task is missing from SDK history", async () => {
		const { history } = makeHistory([])

		await expect(history.findHistoryItem("missing-task")).resolves.toBeUndefined()
	})

	it("updates SDK session metadata for task history changes", async () => {
		const existing = makeSessionRecord("task-1", {
			metadata: { existing: true },
		})
		const { history, getSession, listHistory, updateSession } = makeHistory([existing])
		const updatedItem = makeHistoryItem("task-1", {
			task: "new title",
			tokensIn: 5,
			totalCost: 0.02,
		})

		await history.updateTaskHistoryItem(updatedItem)

		expect(getSession).toHaveBeenCalledWith("task-1")
		expect(listHistory).not.toHaveBeenCalled()
		expect(updateSession).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				prompt: "new title",
				title: "new title",
				metadata: expect.objectContaining({
					existing: true,
					title: "new title",
					tokensIn: 5,
					totalCost: 0.02,
				}),
			}),
		)
	})

	it("keeps cached SDK task size when updating history without measuring artifacts", async () => {
		vi.mocked(getFolderSize.loose).mockResolvedValue(8192 as never)
		const existing = makeSessionRecord("task-1", {
			metadata: { size: 1024 },
			messagesPath: "/tmp/cline/sessions/task-1/task-1.messages.json",
		})
		const { history, updateSession } = makeHistory([existing])

		await history.updateTaskHistoryItem(makeHistoryItem("task-1"))

		expect(getFolderSize.loose).not.toHaveBeenCalled()
		expect(updateSession).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				metadata: expect.objectContaining({ size: 1024 }),
			}),
		)
	})

	it("does not cache unavailable artifact size as zero", async () => {
		vi.mocked(getFolderSize.loose).mockRejectedValue(new Error("unreadable"))
		const existing = makeSessionRecord("task-1", {
			messagesPath: "/tmp/cline/sessions/task-1/task-1.messages.json",
		})
		const { history, updateSession } = makeHistory([existing])

		const result = await history.findHistoryItem("task-1")

		expect(result?.size).toBeUndefined()
		expect(getFolderSize.loose).toHaveBeenCalledTimes(1)
		expect(updateSession).not.toHaveBeenCalled()
	})

	it("awaits live task teardown before deleting persistence and orphans its aside", async () => {
		const { history, removeSession, deleteSession } = makeHistory([
			makeSessionRecord("parent"),
			makeSessionRecord("aside", { metadata: { parentTaskId: "parent", forkedAtTs: 42 } }),
		])
		let release!: () => void
		removeSession.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve
				}),
		)
		const deleting = history.deleteTaskFromState("parent")
		await vi.waitFor(() => expect(removeSession).toHaveBeenCalledWith("parent"))
		expect(deleteSession).not.toHaveBeenCalled()
		release()
		await deleting
		expect((await history.findHistoryItem("aside"))?.parentTaskId).toBeUndefined()
		expect((await history.findHistoryItem("aside"))?.forkedAtTs).toBeUndefined()
	})

	it("stops all selected sessions before deleting any of a multi-task selection", async () => {
		const { history, removeSession, deleteSession } = makeHistory([makeSessionRecord("a"), makeSessionRecord("b")])
		let release!: () => void
		removeSession.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve
				}),
		)
		const deleting = history.deleteTasksFromState(["a", "b"])
		await vi.waitFor(() => expect(removeSession).toHaveBeenCalledTimes(2))
		expect(deleteSession).not.toHaveBeenCalled()
		release()
		await deleting
		expect(deleteSession).toHaveBeenCalledTimes(2)
	})

	it("stops every deleted task before deleting all history while preserving favorites", async () => {
		const { history, removeSession, deleteSession } = makeHistory([
			makeSessionRecord("a"),
			makeSessionRecord("b"),
			makeSessionRecord("favorite", { metadata: { isFavorited: true } }),
		])
		expect(await history.deleteAllTaskHistory({ preserveFavorites: true })).toBe(2)
		expect(removeSession.mock.calls).toEqual([["a"], ["b"]])
		for (let index = 0; index < 2; index++) {
			expect(removeSession.mock.invocationCallOrder[index]).toBeLessThan(deleteSession.mock.invocationCallOrder[index])
		}
		expect(await history.deleteAllTaskHistory()).toBe(1)
		expect(removeSession).toHaveBeenLastCalledWith("favorite")
	})

	it("deletes SDK sessions", async () => {
		const { history, deleteSession } = makeHistory([makeSessionRecord("task-1")])

		await history.deleteTaskFromState("task-1")

		expect(deleteSession).toHaveBeenCalledWith("task-1")
		expect(deleteLegacyTask).not.toHaveBeenCalled()
	})

	it("deletes legacy task records when deleting history", async () => {
		legacyStateReaderMock.taskHistory = [makeHistoryItem("legacy-task", { task: "legacy prompt" })]
		const { history, deleteSession } = makeHistory([])

		const result = await history.deleteTaskFromState("legacy-task")

		expect(deleteSession).toHaveBeenCalledWith("legacy-task")
		expect(deleteLegacyTask).toHaveBeenCalledWith("legacy-task", undefined)
		expect(result.some((item) => item.id === "legacy-task")).toBe(false)
	})

	it("deletes legacy task records when deleting all history", async () => {
		legacyStateReaderMock.taskHistory = [
			makeHistoryItem("legacy-task", { task: "legacy prompt" }),
			makeHistoryItem("favorite-legacy-task", { task: "favorite legacy prompt", isFavorited: true }),
		]
		const { history, deleteSession } = makeHistory([makeSessionRecord("sdk-task")])

		const deletedCount = await history.deleteAllTaskHistory({ preserveFavorites: true })

		expect(deletedCount).toBe(2)
		expect(deleteSession).toHaveBeenCalledWith("sdk-task")
		expect(deleteSession).toHaveBeenCalledWith("legacy-task")
		expect(deleteLegacyTask).toHaveBeenCalledWith("legacy-task", undefined)
		expect(deleteLegacyTask).not.toHaveBeenCalledWith("favorite-legacy-task", undefined)
		await expect(history.findHistoryItem("legacy-task")).resolves.toBeUndefined()
		await expect(history.findHistoryItem("favorite-legacy-task")).resolves.toMatchObject({ id: "favorite-legacy-task" })
	})

	it("never deletes cloud sessions when deleting all history", async () => {
		const cloudRecord = makeSessionRecord("ses-cloud", { metadata: { executionTarget: "cloud" } })
		const cloud = {
			isCloudSessionId: (id: string) => id.startsWith("ses-"),
			list: vi.fn(async () => [cloudRecord]),
			find: vi.fn(async (id: string) => (id === cloudRecord.sessionId ? cloudRecord : undefined)),
			delete: vi.fn(async () => {}),
		}
		const { history, deleteSession } = makeHistory([makeSessionRecord("sdk-task")], undefined, undefined, cloud)

		await expect(history.deleteAllTaskHistory()).resolves.toBe(1)
		await expect(history.deleteAllTaskHistory({ preserveFavorites: true })).resolves.toBe(0)

		expect(deleteSession).toHaveBeenCalledWith("sdk-task")
		expect(cloud.delete).not.toHaveBeenCalled()
	})

	it("identifies legacy tasks without migrating them", async () => {
		legacyStateReaderMock.taskHistory = [makeHistoryItem("legacy-task", { task: "legacy prompt" })]
		const telemetry = makeTelemetry()
		const { history, startSession } = makeHistory([], telemetry)

		await expect(history.isLegacyTask("legacy-task")).resolves.toBe(true)

		expect(startSession).not.toHaveBeenCalled()
		expect(telemetry.captureLegacyTaskMigration).not.toHaveBeenCalled()
	})

	it("reads legacy task UI messages without migrating", async () => {
		legacyStateReaderMock.taskHistory = [makeHistoryItem("legacy-task", { task: "legacy prompt" })]
		legacyStateReaderMock.uiMessages = [{ ts: 1, type: "say", say: "task", text: "legacy prompt" }]
		const { history, startSession } = makeHistory([])

		const messages = await history.getClineMessages("legacy-task")

		expect(readUiMessages).toHaveBeenCalledWith("legacy-task", undefined)
		expect(messages).toEqual(legacyStateReaderMock.uiMessages)
		expect(startSession).not.toHaveBeenCalled()
	})

	it("persists review cards and updates the newest summary in place across reopen", async () => {
		const { history, readMessages, getSession } = makeHistory([
			makeSessionRecord("root", { metadata: { threadTitle: "Title", taskGroupId: "group" } }),
		])
		readMessages.mockResolvedValue([
			{ role: "user", content: "First" },
			{ role: "assistant", content: "Done" },
		] as never)
		const payload = {
			revision: "r1",
			taskGroupId: "group",
			threadId: "root",
			status: "pending",
			changes: [{ op: "create", slug: "plan", name: "Plan", description: "", content: "Draft" }],
		}
		await history.saveNotebookChangesMessage("root", {
			ts: 1,
			type: "say",
			say: "notebook_changes",
			text: JSON.stringify(payload),
		})
		await history.saveNotebookChangesMessage("root", {
			ts: 1,
			type: "say",
			say: "notebook_changes",
			text: JSON.stringify({
				...payload,
				revision: "r2",
				changes: [{ ...payload.changes[0], content: "User draft", editedByUser: true }],
			}),
		})
		payload.revision = "r2"
		expect((await getSession("root"))?.metadata?.notebookChangesMessages).toHaveLength(1)
		const reopened = await history.getClineMessages("root")
		const card = reopened.find((message) => message.say === "notebook_changes")!
		expect(reopened.at(-1)).toBe(card)
		expect(new Set(reopened.map((message) => message.ts)).size).toBe(reopened.length)
		expect(card.sdkMessageIndex).toBe(1)
		await history.saveNotebookChangesMessage("root", {
			...card,
			text: JSON.stringify({ ...payload, status: "applied", appliedSlugs: ["plan"] }),
		})
		const saved = (await getSession("root"))!.metadata!
		expect(saved.threadTitle).toBe("Title")
		expect(saved.taskGroupId).toBe("group")
		expect(saved.notebookChangesMessages).toHaveLength(1)
		const restored = await history.getClineMessages("root")
		expect(JSON.parse(restored.find((message) => message.say === "notebook_changes")!.text!).status).toBe("applied")
	})

	it("gives a thread that wrote notes the same row ids each time it's read, so its open chat list stays mounted", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-merged-ids-"))
		const messagesPath = path.join(dir, "root.messages.json")
		await fs.writeFile(messagesPath, "[]")
		const card = {
			ts: 7,
			type: "say",
			say: "notebook_changes",
			sdkMessageIndex: 1,
			text: JSON.stringify({ revision: "r1", taskGroupId: "group", threadId: "root", status: "applied", changes: [] }),
		}
		const note = { pending: false, message: { ts: 8, type: "say", say: "subagent_update", text: "<side_thread_update a>" } }
		// One process-wide minter, as in the extension: every id it gives out is new.
		const minter = new MessageIdMinter()
		const { history, readMessages } = makeHistory(
			[
				makeSessionRecord("root", {
					messagesPath,
					metadata: { taskGroupId: "group", notebookChangesMessages: [card], sideThreadNotes: [note] },
				}),
			],
			undefined,
			undefined,
			undefined,
			{ getMinter: () => minter },
		)
		readMessages.mockResolvedValue([
			{ role: "user", content: "First" },
			{ role: "assistant", content: "Done" },
		] as never)
		try {
			const first = await history.getClineMessages("root")
			const again = await history.getClineMessages("root")
			expect(first.some((message) => message.say === "notebook_changes")).toBe(true)
			expect(new Set(first.map((message) => message.ts)).size).toBe(first.length)
			expect(again.map((message) => message.ts)).toEqual(first.map((message) => message.ts))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("adds a tool warning to legacy initial messages when resuming", async () => {
		legacyStateReaderMock.taskHistory = [makeHistoryItem("legacy-task", { task: "legacy prompt" })]
		legacyStateReaderMock.apiConversationHistory = [
			{ role: "user", content: "legacy prompt" },
			{ role: "assistant", content: "legacy answer" },
		]
		const { history } = makeHistory([])

		const messages = await history.getLegacyResumeInitialMessages("legacy-task")

		expect(readApiConversationHistory).toHaveBeenCalledWith("legacy-task", undefined)
		expect(messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "user", content: "legacy prompt" }),
				expect.objectContaining({ role: "assistant", content: "legacy answer" }),
				expect.objectContaining({ role: "user", content: expect.stringContaining("tool names may have changed") }),
			]),
		)
	})

	it("uses pretty legacy UI messages plus resumed SDK messages when both stores exist", async () => {
		legacyStateReaderMock.taskHistory = [makeHistoryItem("legacy-task", { task: "legacy prompt" })]
		legacyStateReaderMock.uiMessages = [{ ts: 1, type: "say", say: "task", text: "old legacy UI" }]
		legacyStateReaderMock.apiConversationHistory = [{ role: "user", content: "old legacy API" }]
		const { history, readMessages } = makeHistory([makeSessionRecord("legacy-task", { metadata: { legacyTask: true } })])
		readMessages.mockResolvedValueOnce([
			{ role: "user", content: "raw legacy prompt with <task>tags</task>" },
			{
				role: "user",
				content:
					"Warning: this is a legacy conversation, which means tool names may have changed. Please use the most up-to-date tools you are aware of.",
			},
			{ role: "assistant", content: "new SDK answer" },
		] as never)
		const fallbackMessages = [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "Warning: this is a legacy conversation, which means tool names may have changed. Please use the most up-to-date tools you are aware of.",
					},
					{ type: "text", text: "new SDK history" },
				],
			},
		]

		const clineMessages = await history.getClineMessages("legacy-task")
		const resumeMessages = await history.getLegacyResumeInitialMessages("legacy-task", fallbackMessages)

		expect(readUiMessages).toHaveBeenCalledWith("legacy-task", undefined)
		expect(readApiConversationHistory).not.toHaveBeenCalled()
		expect(readMessages).toHaveBeenCalledWith("legacy-task")
		expect(clineMessages).toEqual([
			{ ts: 1, type: "say", say: "task", text: "old legacy UI" },
			expect.objectContaining({ text: "new SDK answer" }),
			expect.objectContaining({ type: "ask", ask: "completion_result" }),
		])
		expect(resumeMessages).toEqual(fallbackMessages)
	})

	it("emits backlog telemetry when legacy tasks are still pending migration", async () => {
		legacyStateReaderMock.taskHistory = [makeHistoryItem("legacy-task", { task: "legacy prompt" })]
		const telemetry = makeTelemetry()
		const { history } = makeHistory(
			[
				makeSessionRecord("sdk-task"),
				makeSessionRecord("migrated", {
					metadata: { migratedFromLegacyTask: true },
				}),
				// Resumed legacy sessions carry legacyTask metadata (stamped by
				// historyItemToSessionMetadata) and count as migrated too.
				makeSessionRecord("resumed-legacy", {
					metadata: { legacyTask: true },
				}),
			],
			telemetry,
		)

		await history.listHistory({ hydrate: false })

		expect(telemetry.captureLegacyTaskMigrationBacklog).toHaveBeenCalledWith({
			pendingLegacyTaskCount: 1,
			migratedSdkTaskCount: 2,
			visibleSdkTaskCount: 3,
			visibleTaskCount: 4,
		})
	})

	it("includes legacy tasks from VS Code extension storage", async () => {
		legacyStateReaderMock.taskHistory = [makeHistoryItem("cline-dir-task", { task: "~/.cline task" })]
		legacyStateReaderMock.taskHistoryByDataDir.set("/legacy/globalStorage", [
			makeHistoryItem("extension-storage-task", {
				task: "extension storage task",
			}),
		])
		const { history } = makeHistory([], undefined, "/legacy/globalStorage")

		const result = await history.listHistory({ hydrate: false })

		expect(readTaskHistory).toHaveBeenCalledWith(undefined)
		expect(readTaskHistory).toHaveBeenCalledWith("/legacy/globalStorage")
		expect(result.map((item) => item.sessionId)).toEqual(["cline-dir-task", "extension-storage-task"])
	})

	it("identifies legacy tasks from VS Code extension storage without migrating them", async () => {
		legacyStateReaderMock.taskHistoryByDataDir.set("/legacy/globalStorage", [
			makeHistoryItem("extension-storage-task", {
				task: "extension storage prompt",
				cwdOnTaskInitialization: "/legacy/repo",
			}),
		])
		const { history, startSession } = makeHistory([], undefined, "/legacy/globalStorage")

		await expect(history.isLegacyTask("extension-storage-task")).resolves.toBe(true)

		expect(startSession).not.toHaveBeenCalled()
	})

	it("updates usage for an existing SDK task", async () => {
		vi.spyOn(Date, "now").mockReturnValue(123_456)
		const { history, updateSession } = makeHistory([
			makeSessionRecord("task-1", {
				metadata: {
					tokensIn: 10,
					tokensOut: 20,
					totalCost: 0.01,
				},
			}),
		])

		await history.updateTaskUsage("task-1", {
			tokensIn: 100,
			tokensOut: 200,
			totalCost: 0.03,
		})

		expect(updateSession).toHaveBeenCalledWith(
			"task-1",
			expect.objectContaining({
				metadata: expect.objectContaining({
					tokensIn: 110,
					tokensOut: 220,
					totalCost: 0.04,
				}),
			}),
		)
	})

	it("patches cached history record in place without re-listing from host", async () => {
		const { history, listHistory } = makeHistory([
			makeSessionRecord("task-1", { updatedAt: "2026-01-01T00:00:00.000Z" }),
			makeSessionRecord("task-2", { updatedAt: "2026-01-02T00:00:00.000Z" }),
		])

		// Populate cache
		await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(1)

		// Update task-1
		await history.updateTaskHistoryItem(makeHistoryItem("task-1", { task: "new title" }))

		// Read again — should use cache, not re-list from host
		const result = await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(1)

		// Cached record should reflect the updated prompt and metadata
		const updated = result.find((r) => r.sessionId === "task-1")
		expect(updated?.prompt).toBe("new title")
		expect(updated?.metadata).toEqual(expect.objectContaining({ title: "new title" }))
		// updatedAt should be bumped, not the original "2026-01-01T00:00:00.000Z"
		expect(updated?.updatedAt).not.toBe("2026-01-01T00:00:00.000Z")
	})

	it("re-sorts cached history after patching so the updated record bubbles up", async () => {
		const { history } = makeHistory([
			makeSessionRecord("task-1", { updatedAt: "2026-01-01T00:00:00.000Z" }),
			makeSessionRecord("task-2", { updatedAt: "2026-01-02T00:00:00.000Z" }),
		])

		// Populate cache — task-2 (newer) should be first
		const initial = await history.listHistory({ hydrate: false })
		expect(initial[0].sessionId).toBe("task-2")
		expect(initial[1].sessionId).toBe("task-1")

		// Update task-1 with a timestamp newer than task-2
		await history.updateTaskHistoryItem(
			makeHistoryItem("task-1", { task: "updated", ts: Date.parse("2026-01-03T00:00:00.000Z") }),
		)

		// task-1 should now be first due to re-sort
		const result = await history.listHistory({ hydrate: false })
		expect(result[0].sessionId).toBe("task-1")
	})

	it("patches cache in place on per-turn usage updates", async () => {
		const { history, listHistory } = makeHistory([
			makeSessionRecord("task-1", {
				metadata: { tokensIn: 10, tokensOut: 20, totalCost: 0.01 },
			}),
		])

		// Populate cache
		await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(1)

		// Per-turn usage update (the streaming hot path)
		await history.updateTaskUsage("task-1", {
			tokensIn: 100,
			tokensOut: 200,
			totalCost: 0.03,
		})

		// Read again — should use cache, not re-list from host
		const result = await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(1)

		const updated = result.find((r) => r.sessionId === "task-1")
		expect(updated?.metadata).toEqual(
			expect.objectContaining({
				tokensIn: 110,
				tokensOut: 220,
				totalCost: 0.04,
			}),
		)
	})

	it("bumps cached updatedAt to the write time, not a stale HistoryItem.ts", async () => {
		// Simulates toggleTaskFavorite(), which reuses an existing HistoryItem
		// (with its original, possibly old, `ts`) to flip just `isFavorited`. The
		// persistence adapter always stamps `updatedAt` with the wall-clock write
		// time (nowIso()), so the cache patch must do the same rather than
		// deriving `updatedAt` from the stale `item.ts` — otherwise the cached
		// ordering would diverge from what's on disk until the TTL expires.
		const { history } = makeHistory([
			makeSessionRecord("task-1", { updatedAt: "2020-01-01T00:00:00.000Z" }),
			makeSessionRecord("task-2", { updatedAt: "2026-01-02T00:00:00.000Z" }),
		])

		const initial = await history.listHistory({ hydrate: false })
		expect(initial[0].sessionId).toBe("task-2")

		// Reuse task-1's original (stale) ts, as toggleTaskFavorite() does.
		await history.updateTaskHistoryItem(makeHistoryItem("task-1", { ts: Date.parse("2020-01-01T00:00:00.000Z") }))

		const result = await history.listHistory({ hydrate: false })
		const updated = result.find((r) => r.sessionId === "task-1")
		// updatedAt must reflect the write time, not the stale 2020 timestamp.
		expect(updated?.updatedAt).not.toBe("2020-01-01T00:00:00.000Z")
		expect(result[0].sessionId).toBe("task-1")
	})

	it("invalidates cache when updating a session not present in it", async () => {
		const { history, listHistory } = makeHistory([makeSessionRecord("task-1")])

		// Populate cache with just task-1
		await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(1)

		// Update task-2, which is NOT in the cache
		await history.updateTaskHistoryItem(makeHistoryItem("task-2", { task: "new" }))

		// Next read should re-list from host (cache was invalidated)
		await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(2)
	})

	it("invalidates rather than patches the cache when the underlying write didn't land", async () => {
		// host.update() resolves { updated: false } when the session was deleted
		// out from under the write, or an optimistic-concurrency retry was
		// exhausted by a racing writer. Patching the cache in that case would show
		// a fake "updated" record until the TTL expires.
		const { history, listHistory, updateSession } = makeHistory([
			makeSessionRecord("task-1", { prompt: "original", updatedAt: "2026-01-01T00:00:00.000Z" }),
		])

		// Populate cache
		await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(1)

		updateSession.mockResolvedValueOnce({ updated: false })
		await history.updateTaskHistoryItem(makeHistoryItem("task-1", { task: "should not stick" }))

		// Next read should re-list from host (cache was invalidated, not patched)
		const result = await history.listHistory({ hydrate: false })
		expect(listHistory).toHaveBeenCalledTimes(2)
		// The mock's underlying store was never touched since update() bailed early,
		// so the re-listed record still shows the original prompt/updatedAt.
		const record = result.find((r) => r.sessionId === "task-1")
		expect(record?.prompt).toBe("original")
		expect(record?.updatedAt).toBe("2026-01-01T00:00:00.000Z")
	})
})

function makeHistoryItem(id: string, overrides: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id,
		ts: 1,
		task: id,
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		...overrides,
	}
}

function makeSessionRecord(id: string, overrides: Partial<SessionHistoryRecord> = {}): SessionHistoryRecord {
	return {
		sessionId: id,
		source: "vscode",
		pid: 1,
		startedAt: "2026-01-01T00:00:00.000Z",
		endedAt: null,
		exitCode: null,
		status: "completed",
		interactive: true,
		provider: "anthropic",
		model: "claude-test",
		cwd: "/repo",
		workspaceRoot: "/repo",
		enableTools: true,
		enableSpawn: true,
		enableTeams: false,
		isSubagent: false,
		prompt: id,
		metadata: {},
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	}
}

function makeTelemetry(): TelemetryService {
	return {
		safeCapture: vi.fn((fn: () => void) => fn()),
		captureLegacyTaskMigration: vi.fn(),
		captureLegacyTaskMigrationBacklog: vi.fn(),
	} as unknown as TelemetryService
}

function makeHistory(
	records: SessionHistoryRecord[],
	telemetry?: TelemetryService,
	legacyExtensionStorageDir?: string,
	cloud?: CloudHistorySource,
	automation?: Pick<
		SdkTaskHistoryOptions,
		"stopAutomationForDeletion" | "automationDeleted" | "automationDeletionBlocked" | "getMinter"
	>,
) {
	let currentRecords = records
	const updateSession = vi.fn(
		async (
			sessionId: string,
			updates: {
				prompt?: string | null
				metadata?: Record<string, unknown> | null
				title?: string | null
			},
		) => {
			currentRecords = currentRecords.map((record) =>
				record.sessionId === sessionId
					? {
							...record,
							prompt: updates.prompt ?? record.prompt,
							metadata: updates.metadata ?? record.metadata,
						}
					: record,
			)
			return { updated: true }
		},
	)
	const deleteSession = vi.fn(async (sessionId: string) => {
		const exists = currentRecords.some((record) => record.sessionId === sessionId)
		if (!exists) {
			throw new Error(`Session not found: ${sessionId}`)
		}
		currentRecords = currentRecords.filter((record) => record.sessionId !== sessionId)
		return true
	})
	const getSession = vi.fn(async (sessionId: string) => currentRecords.find((record) => record.sessionId === sessionId))
	const listHistory = vi.fn(async () => currentRecords)
	const readMessages = vi.fn(async () => [])
	const startSession = vi.fn(async (input: { config: { sessionId?: string } }) => {
		currentRecords = [makeSessionRecord(input.config.sessionId ?? "started"), ...currentRecords]
		return { sessionId: input.config.sessionId }
	})
	const host = {
		get: getSession,
		listHistory,
		readMessages,
		start: startSession,
		update: updateSession,
		delete: deleteSession,
	} as unknown as VscodeSessionHost
	const removeSession = vi.fn().mockResolvedValue(undefined)
	const sessions = {
		removeSession,
		getActiveSession: () => ({ sdkHost: host }),
	} as unknown as SdkSessionLifecycle
	const history = new SdkTaskHistory({
		mcpHub: {} as McpHub,
		sessions,
		telemetry,
		legacyExtensionStorageDir,
		cloud,
		metadataLockDir: path.join(os.tmpdir(), "cline-history-test-locks"),
		...automation,
	})

	return {
		history,
		removeSession,
		getSession,
		listHistory,
		updateSession,
		deleteSession,
		readMessages,
		startSession,
	}
}

it("reopens a nested child with its immediate parent and separate runtime owner", () => {
	const record = makeSessionRecord("root__b", {
		sessionId: "root__b",
		parentSessionId: "root",
		isSubagent: true,
		agentId: "b",
		prompt: "B",
		startedAt: "2026-10-01T00:00:00Z",
		metadata: { immediateParentSessionId: "root__a", spawnToolCallId: "spawn-b" },
	})
	expect(sessionHistoryRecordToHistoryItem(record)).toMatchObject({
		id: "root__b",
		parentTaskId: "root__a",
		runtimeOwnerTaskId: "root",
		spawnToolCallId: "spawn-b",
	})
})

it("preserves ownership when resuming old nested subagent history", () => {
	const item = makeHistoryItem("grandchild", { isSubagent: true, parentTaskId: "child", runtimeOwnerTaskId: "main" })
	expect(historyItemToSessionMetadata(item)).toMatchObject({
		isSubagent: true,
		parentTaskId: "child",
		runtimeOwnerTaskId: "main",
	})
	const aside = historyItemToSessionMetadata(makeHistoryItem("aside", { parentTaskId: "main", forkedAtTs: 42 }))
	expect(aside).toMatchObject({ isSubagent: false, runtimeOwnerTaskId: "" })
})

it("mirrors exact configured picks between top-level metadata, apiSelection and HistoryItem", () => {
	const modelSelectionV1 = {
		version: 1 as const,
		ask: { modelId: "ask-row", levelId: "custom-low" },
		act: { modelId: "act-row", levelId: "custom-high" },
	}
	const metadata = historyItemToSessionMetadata(makeHistoryItem("task", { apiSelection: { modelSelectionV1 } }))
	expect(metadata.modelSelectionV1).toEqual(modelSelectionV1)
	const result = sessionHistoryRecordToHistoryItem(makeSessionRecord("task", { metadata: { modelSelectionV1 } }))
	expect(result.modelSelectionV1).toEqual(modelSelectionV1)
	expect(result.apiSelection?.modelSelectionV1).toEqual(modelSelectionV1)
})

it("persists side notes and visible rows, serializes concurrent notes, and consumes context once", async () => {
	const { history, getSession } = makeHistory([makeSessionRecord("main", { metadata: { threadTitle: "Keep" } })])
	const message = (text: string, ts: number) => ({
		ts,
		type: "say" as const,
		say: "subagent_update" as const,
		text: `<side_thread_update thread="side">\n${text}\n</side_thread_update>`,
		sdkMessageIndex: -1,
	})
	await Promise.all([
		history.saveSideThreadNote("main", message("one", 1)),
		history.saveSideThreadNote("main", message("two", 2)),
	])
	expect((await getSession("main"))?.metadata?.threadTitle).toBe("Keep")
	const pending = await getSession("main")
	expect(pending?.metadata?.sideThreadNotes).toHaveLength(2)
	const rows = await history.getClineMessages("main")
	expect(rows.filter((row) => row.say === "subagent_update").map((row) => row.text)).toEqual([
		message("one", 1).text,
		message("two", 2).text,
	])
	const context = await history.consumeSideThreadNotes("main")
	expect(context).toContain("one")
	expect(context).toContain("two")
	expect(await history.consumeSideThreadNotes("main")).toBeUndefined()
	expect((await history.getClineMessages("main")).filter((row) => row.say === "subagent_update")).toHaveLength(2)
	await history.dispose()
})

it("batches explicit state changes without losing concurrent metadata and can undo them", async () => {
	const {
		history,
		getSession,
		getSession: get,
		updateSession,
	} = makeHistory([
		makeSessionRecord("one", { metadata: { isSettled: false, taskGroupId: "keep", lastActivityTs: 42 } }),
		makeSessionRecord("two", { metadata: { isSettled: false } }),
	])
	await Promise.all([
		history.setTasksSettled(["one", "two", "one"], true),
		history.renameTask("one", "New title"),
		history.setTaskFavorite("one", true),
		history.setThreadTags("one", [{ kind: "label", value: "keep", source: "user" }], []),
	])
	expect((await get("one"))?.metadata).toMatchObject({
		isSettled: true,
		threadTitle: "New title",
		isFavorited: true,
		taskGroupId: "keep",
		lastActivityTs: 42,
		tags: [{ value: "keep" }],
	})
	expect((await getSession("two"))?.metadata?.isSettled).toBe(true)
	// Explicit retries don't flip it back; duplicates need only one write.
	await history.setTasksSettled(["one", "one"], true)
	await history.setTasksSettled(["one", "two"], false)
	expect((await get("one"))?.metadata?.isSettled).toBe(false)
	await history.setTasksStashed(["one", "two"], true)
	expect((await get("two"))?.metadata).toMatchObject({ isSettled: false, isStashed: true })
	await history.setTasksSettled(["one", "two"], true)
	expect((await get("two"))?.metadata).toMatchObject({ isSettled: true, isStashed: false })
	expect(updateSession).toHaveBeenCalledTimes(12)
	await history.dispose()
})

it("waits for all batch writes before reporting a partial failure", async () => {
	const { history, updateSession, getSession } = makeHistory([
		makeSessionRecord("one", { metadata: { isSettled: false } }),
		makeSessionRecord("two", { metadata: { isSettled: false } }),
	])
	const update = updateSession.getMockImplementation()!
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	updateSession.mockImplementation(async (id, patch) => {
		if (id === "one") throw new Error("write failed")
		await gate
		return update(id, patch)
	})
	let completed = false
	const batch = history.setTasksSettled(["one", "two"], true)
	const result = batch.catch(() => {
		completed = true
	})
	await vi.waitFor(() => expect(updateSession).toHaveBeenCalledTimes(2))
	expect(completed).toBe(false)
	release()
	await result
	expect((await getSession("two"))?.metadata?.isSettled).toBe(true)
	expect((await getSession("one"))?.metadata?.isSettled).toBe(false)
	await history.dispose()
})

it.each(["rejected", "thrown"])("keeps internal bookkeeping nonfatal after a %s write", async (failure) => {
	const { history, updateSession, getSession } = makeHistory([
		makeSessionRecord("one", {
			metadata: {
				sideThreadNotes: [
					{ pending: true, message: { ts: 1, type: "say", say: "subagent_update", text: "Read next turn" } },
				],
			},
		}),
	])
	if (failure === "rejected") updateSession.mockResolvedValue({ updated: false })
	else updateSession.mockRejectedValue(new Error("disk unavailable"))
	await expect(history.recordLastLine("one", { author: "agent", text: "Answer" })).resolves.toBeUndefined()
	await expect(history.saveThreadStatus("one", "running")).resolves.toBeUndefined()
	await expect(history.markTaskActive("one")).resolves.toBeUndefined()
	await expect(
		history.saveNotebookChangesMessage("one", {
			ts: 2,
			type: "say",
			say: "notebook_changes",
			text: '{"status":"pending"}',
			sdkMessageIndex: 0,
		}),
	).resolves.toBeUndefined()
	await expect(history.markUserMessage("one", "Hello")).resolves.toBeUndefined()
	await expect(history.applyGeneratedThreadTitle("one", "Generated")).resolves.toBe(false)
	await expect(history.addAutoTicketTags("one", "PROJ-142")).resolves.toBe(false)
	await expect(history.consumeSideThreadNotes("one")).resolves.toBeUndefined()
	expect((await getSession("one"))?.metadata?.sideThreadNotes).toMatchObject([{ pending: true }])
	expect((await getSession("one"))?.metadata?.lastActivityTs).toBeUndefined()
	updateSession.mockReset()
	updateSession.mockImplementation(async () => ({ updated: true }))
	await history.markTaskActive("one")
	expect(updateSession).toHaveBeenCalledWith(
		"one",
		expect.objectContaining({
			metadata: expect.objectContaining({ lastActivityTs: expect.any(Number) }),
		}),
	)
	await history.dispose()
})

it("retries a write the SDK refused while the thread's record was changing, then saves it", async () => {
	const { history, updateSession } = makeHistory([makeSessionRecord("one")])
	updateSession.mockResolvedValueOnce({ updated: false })
	updateSession.mockResolvedValueOnce({ updated: false })
	updateSession.mockResolvedValue({ updated: true })
	await expect(history.renameTask("one", "New")).resolves.toBeUndefined()
	expect(updateSession).toHaveBeenCalledTimes(3)
	expect(updateSession).toHaveBeenLastCalledWith(
		"one",
		expect.objectContaining({ metadata: expect.objectContaining({ threadTitle: "New" }) }),
	)
	await history.dispose()
})

it.each([
	"settle",
	"stash",
	"rename",
	"favorite",
	"tags",
	"task",
	"reference",
])("reports a rejected explicit %s write and invalidates the cached history", async (action) => {
	const { history, updateSession, listHistory } = makeHistory([makeSessionRecord("one")])
	await history.listHistory({ hydrate: false })
	updateSession.mockResolvedValue({ updated: false })
	const actions: Record<string, () => Promise<unknown>> = {
		settle: () => history.setTasksSettled(["one"], true),
		stash: () => history.setTasksStashed(["one"], true),
		rename: () => history.renameTask("one", "New"),
		favorite: () => history.setTaskFavorite("one", true),
		tags: () => history.setThreadTags("one", [], []),
		task: () => history.setTaskGroup("one", "group"),
		reference: () => history.addReferencedThreads("one", ["other"]),
	}
	await expect(actions[action]()).rejects.toThrow("The thread changed in another window")
	await history.listHistory({ hydrate: false })
	expect(listHistory).toHaveBeenCalledTimes(2)
	await history.dispose()
})
