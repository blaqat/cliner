import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type SessionHistoryRecord, SqliteSessionStore } from "@cline/core"
import { readPersistedMessagesFile } from "@cline/core/transcript-display"
import type { MessageWithMetadata } from "@cline/llms"
import { expect, it, vi } from "vitest"
import { SessionManifestSchema } from "../../../sdk/packages/core/src/session/models/session-manifest"
import { MessageIdMinter } from "../src/sdk/message-id-minter"
import * as translator from "../src/sdk/message-translator"
import { SdkMessageCoordinator } from "../src/sdk/sdk-message-coordinator"
import { SdkSessionRebuildScheduler } from "../src/sdk/sdk-session-rebuild-scheduler"
import { SdkTaskControlCoordinator } from "../src/sdk/sdk-task-control-coordinator"
import { SdkTaskHistory } from "../src/sdk/sdk-task-history"
import { StatePostDebouncer } from "../src/sdk/state-post-debouncer"
import { notebookChangesMessage, restoreNotebookChanges } from "../src/sdk/task-groups/notebook-changes"
import type { TaskProxy } from "../src/sdk/task-proxy"

function transcript(count: number, cwd: string): MessageWithMetadata[] {
	const messages: MessageWithMetadata[] = []
	const file = Array.from({ length: 420 }, (_, i) => `export const label${i} = "a value from this file"`).join("\n")
	const diff = `*** Begin Patch\n*** Update File: ${cwd}/src/main.ts\n@@\n${file
		.split("\n")
		.map((line) => `-${line}\n+${line.toUpperCase()}`)
		.join("\n")}\n*** End Patch`
	for (let turn = 0; turn < count; turn++) {
		const id = `tool-${turn}`
		const name = ["read_files", "apply_patch", "spawn_agent", "run_commands"][turn % 4]
		const input = [
			{ path: `${cwd}/src/main.ts` },
			{ input: diff },
			{ task: "Review the updated main module" },
			{ command: "git status --short" },
		][turn % 4]
		messages.push(
			{ role: "user", content: `<user_input mode="act">Please review part ${turn + 1}.</user_input>` },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I will check the main module." },
					{ type: "tool_use", id, name, input },
				],
			},
			{
				role: "user",
				content: [{ type: "tool_result", tool_use_id: id, name, content: turn % 4 === 0 ? file : "Finished." }],
			},
			{ role: "assistant", content: "I checked the main module and updated the declarations." },
		)
	}
	return messages
}

const outputDir = process.env.CLINE_OPEN_BENCH_DIR
it.skipIf(!outputDir)("measures cold and warm thread opens", async () => {
	const home = await mkdtemp(path.join(os.tmpdir(), "cline-open-bench-"))
	vi.stubEnv("HOME", home)
	vi.stubEnv("CLINE_DATA_DIR", path.join(home, ".cline", "data"))
	const dir = path.join(home, ".cline", "data", "sessions")
	const store = new SqliteSessionStore({ sessionsDir: dir })
	let stages: Record<string, number> = {}
	const add = (name: string, start: number) => {
		stages[name] = (stages[name] ?? 0) + performance.now() - start
	}
	const measure = <T>(name: string, fn: () => T): T => {
		const start = performance.now()
		try {
			return fn()
		} finally {
			add(name, start)
		}
	}
	const measureAsync = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
		const start = performance.now()
		try {
			return await fn()
		} finally {
			add(name, start)
		}
	}
	const get = (id: string) => store.get(id) as SessionHistoryRecord | undefined
	const host = {
		get: async (id: string) => measure("record", () => get(id)),
		listHistory: async () => measure("store list", () => store.list(10000)),
		readMessages: (id: string) => measureAsync("read and parse", () => readPersistedMessagesFile(get(id)?.messagesPath)),
	}
	const sessions = { getActiveSession: () => ({ sdkHost: host }), focusSession() {} }
	const minter = new MessageIdMinter()
	const history = new SdkTaskHistory({
		databaseDir: dir,
		getMinter: () => minter,
		sessions,
		resolveNotebookChanges: async (id: string, rows: import("@shared/ExtensionMessage").ClineMessage[]) =>
			measure("resolve notebook", () => restoreNotebookChanges(rows, id, [], () => minter.nextId())),
	} as never)
	for (const [name, method] of [
		["find history", "findHistoryItem"],
		["legacy", "isLegacyTask"],
		["status", "getSessionStatus"],
		["mode", "getTaskMode"],
		["list history", "listHistory"],
		["transcript", "getTaskOpenData"],
	] as const) {
		const original = history[method].bind(history) as (...args: unknown[]) => Promise<unknown>
		vi.spyOn(history, method).mockImplementation(((...args: unknown[]) =>
			measureAsync(name, () => original(...args))) as never)
	}
	const translate = translator.sdkMessagesToClineMessages
	vi.spyOn(translator, "sdkMessagesToClineMessages").mockImplementation((...args) =>
		measure("translate", () => translate(...args)),
	)
	let task: TaskProxy | undefined
	let phase: string
	let stateJson = ""
	const messages = new SdkMessageCoordinator({ getTask: () => task })
	const finalize = messages.finalizeMessagesForSave.bind(messages)
	vi.spyOn(messages, "finalizeMessagesForSave").mockImplementation((rows) => measure("finalize", () => finalize(rows)))
	let item: ReturnType<SdkTaskHistory["findHistoryItem"]> extends Promise<infer T> ? T : never
	const debouncer = new StatePostDebouncer({
		debounceMs: 50,
		flush: async () => {
			stateJson = measure("state serialization", () =>
				JSON.stringify({
					clineMessages: task?.messageStateHandler.getClineMessages(),
					currentTaskItem: item,
					turnState: { phase, seq: 1 },
				}),
			)
		},
	})
	const rebuilds = new SdkSessionRebuildScheduler({ sessions: sessions as never })
	const coordinator = new SdkTaskControlCoordinator({
		sessions: sessions as never,
		interactions: {} as never,
		taskHistory: history,
		messages,
		getTask: () => task,
		setTask: (next) => {
			task = next
		},
		onAskResponse: async () => {},
		resetMessageTranslator: () => {},
		postStateToWebview: (immediate?: boolean) => measureAsync("state post", () => debouncer.post(immediate)),
		rebuilds,
		clearTaskSettings: async () => {},
		setTurnPhase: (next) => {
			phase = next
		},
	})
	try {
		for (const turns of [25, 125, 500]) {
			const id = `thread-${turns}`
			const sessionDir = path.join(dir, id)
			const messagesPath = path.join(sessionDir, `${id}.messages.json`)
			await mkdir(sessionDir, { recursive: true })
			const startedAt = new Date().toISOString()
			const prompt = "Review the main module"
			const metadata = {
				size: 1,
				taskMode: "act",
				notebookChangesMessages: [1, 2, 3].map((revision) => ({
					...notebookChangesMessage(
						{ threadId: id, taskGroupId: "test", revision: String(revision), status: "discarded", changes: [] },
						revision,
					),
					sdkMessageIndex: revision * 3,
				})),
			}
			store.create({
				sessionId: id,
				source: "vscode",
				pid: 0,
				startedAt,
				updatedAt: startedAt,
				status: "completed",
				interactive: true,
				provider: "test",
				model: "test",
				cwd: home,
				workspaceRoot: home,
				prompt,
				metadata,
				messagesPath,
				teamName: "",
				enableTools: true,
				enableSpawn: true,
				enableTeams: false,
				isSubagent: false,
			})
			await writeFile(messagesPath, JSON.stringify(transcript(turns, home)))
			await writeFile(
				path.join(sessionDir, `${id}.json`),
				JSON.stringify(
					SessionManifestSchema.parse({
						version: 1,
						session_id: id,
						source: "vscode",
						pid: 0,
						started_at: startedAt,
						status: "completed",
						interactive: true,
						provider: "test",
						model: "test",
						cwd: home,
						workspace_root: home,
						enable_tools: true,
						enable_spawn: true,
						enable_teams: false,
						prompt,
						metadata,
						messages_path: messagesPath,
					}),
				),
			)
			for (let turn = 2; turn < turns; turn += 4) {
				store.create({
					...get(id)!,
					sessionId: `${id}-child-${turn}`,
					isSubagent: true,
					parentSessionId: id,
					prompt: "Review a module",
					metadata: { spawnToolCallId: `tool-${turn}` },
					messagesPath: undefined,
				})
			}
			item = await history.findHistoryItem(id)
			for (let attempt = 0; attempt < 6; attempt++) {
				stages = {}
				await measureAsync("open", () => coordinator.showTaskWithId(id))
				const rows = task?.messageStateHandler.getClineMessages() ?? []
				expect(rows.some((row) => row.say === "subagent")).toBe(true)
				const results = Object.fromEntries(Object.entries(stages).map(([stage, ms]) => [stage, Number(ms.toFixed(2))]))
				console.log(
					JSON.stringify({ turns, attempt, rows: rows.length, bytes: Buffer.byteLength(stateJson), ...results }),
				)
			}
			await writeFile(path.join(outputDir!, `${turns}.json`), stateJson)
		}
	} finally {
		await debouncer.dispose()
		await history.dispose()
		store.close()
		vi.unstubAllEnvs()
		await rm(home, { recursive: true, force: true })
	}
})
