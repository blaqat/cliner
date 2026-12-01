import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerHandler } from "@cline/llms"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StateManager } from "@/core/storage/StateManager"
import { isDirectory } from "@/utils/fs"
import { ClineCore } from "../../../../sdk/packages/core/dist/index.js"
import { ticketToPr } from "./automations/automation-fixtures"
import { AutomationRunner } from "./automations/automation-runner"
import { PROVIDER_FAILURE_ERROR_TYPE, PROVIDER_FAILURE_PHASE } from "./provider-failure-telemetry"
import { Controller } from "./SdkController"
import { SdkTaskHistory } from "./sdk-task-history"
import { SdkTaskStartCoordinator, type SdkTaskStartCoordinatorOptions } from "./sdk-task-start-coordinator"
import { createTaskProxy } from "./task-proxy"

vi.mock("@/shared/services/Logger", () => ({
	Logger: {
		error: vi.fn(),
		log: vi.fn(),
		warn: vi.fn(),
	},
}))

vi.mock("@/utils/fs", () => ({
	isDirectory: vi.fn(),
}))

describe("SdkTaskStartCoordinator", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(isDirectory).mockResolvedValue(false)
	})

	it("keeps a slow start in the background after the user goes home", async () => {
		const { coordinator, options } = makeCoordinator()
		let superseded = false
		let finishBuild!: (config: any) => void
		options.sessionConfigBuilder.build.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishBuild = resolve
				}),
		)
		const backgroundMessages = { appendAndEmit: vi.fn(), emitHookMessage: vi.fn() }
		Object.assign(options, {
			createTaskContext: (id: string) => ({ task: createTaskProxy(id, vi.fn(), vi.fn()), messages: backgroundMessages }),
		})
		const starting = coordinator.initTask("hello", undefined, undefined, undefined, undefined, {
			isViewSuperseded: () => superseded,
		})
		await vi.waitFor(() => expect(options.sessionConfigBuilder.build).toHaveBeenCalled())
		superseded = true
		finishBuild({ providerId: "anthropic", modelId: "model", apiKey: "key" })
		await starting
		expect(options.setTask).not.toHaveBeenCalled()
		expect(options.sessions.startNewSession).toHaveBeenCalledWith(expect.anything(), { focus: false })
		expect(backgroundMessages.appendAndEmit).toHaveBeenCalled()
		expect(options.sessions.fireAndForgetSend).toHaveBeenCalled()
	})

	it("starts the session and sends the first prompt inside one tracked session start", async () => {
		const { coordinator, options } = makeCoordinator()
		let tracking = false
		options.sessions.trackSessionStart.mockImplementation(async (operation: () => Promise<unknown>) => {
			tracking = true
			try {
				return await operation()
			} finally {
				tracking = false
			}
		})
		const trackedCalls: string[] = []
		options.sessionConfigBuilder.build.mockImplementation(async () => {
			trackedCalls.push(`build:${tracking}`)
			return { providerId: "anthropic", modelId: "model", apiKey: "key" }
		})
		options.sessions.startNewSession.mockImplementation((startInput?: { config?: { sessionId?: string } }) => {
			trackedCalls.push(`start:${tracking}`)
			return { startResult: { sessionId: startInput?.config?.sessionId ?? "session-123" }, sdkHost: { send: vi.fn() } }
		})
		options.sessions.fireAndForgetSend.mockImplementation(() => {
			trackedCalls.push(`send:${tracking}`)
		})

		await coordinator.initTask("hello")

		// The mode is read when the config is built, so a toggle has to wait from
		// there until the session is active and its first turn is on its way.
		expect(trackedCalls).toEqual(["build:true", "start:true", "send:true"])
	})

	it("initializes a new task, emits the task message, and sends the resolved prompt", async () => {
		const { coordinator, options, state } = makeCoordinator()

		const sessionId = await coordinator.initTask("hello @file", ["image.png"], ["a.ts"])

		expect(sessionId).toEqual(expect.any(String))
		expect(options.clearTask).toHaveBeenCalledOnce()
		expect(options.sessionConfigBuilder.build).toHaveBeenCalledWith({
			prompt: "hello @file",
			images: ["image.png"],
			files: ["a.ts"],
			historyItem: undefined,
			taskSettings: undefined,
			cwd: "/workspace",
			mode: "act",
			apiSelection: {},
		})
		expect(options.buildStartSessionInput).toHaveBeenCalledWith(
			expect.objectContaining({ providerId: "anthropic", modelId: "model", sessionId }),
			expect.objectContaining({
				prompt: "hello @file",
				images: ["image.png"],
				files: ["a.ts"],
				cwd: "/workspace",
				mode: "act",
			}),
		)
		expect(state.task?.taskId).toBe(sessionId)
		expect(options.taskHistory.updateTaskHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({ id: sessionId, task: "hello @file", modelId: "model" }),
		)
		// Attachments must be on the authoritative task message so the webview's
		// optimistic pending copy (which carries them) gets confirmed and cleared.
		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[
				expect.objectContaining({
					type: "say",
					say: "task",
					text: "hello @file",
					images: ["image.png"],
					files: ["a.ts"],
				}),
			],
			{ type: "status", payload: { sessionId, status: "running" } },
		)
		expect(options.postStateToWebview).toHaveBeenCalledTimes(2)
		expect(options.messages.appendAndEmit.mock.invocationCallOrder[0]).toBeLessThan(
			options.sessions.startNewSession.mock.invocationCallOrder[0],
		)
		// The first state post carries the streaming TurnState to the webview (thinking
		// indicator) and must not wait for the potentially slow session startup.
		expect(options.postStateToWebview.mock.invocationCallOrder[0]).toBeLessThan(
			options.sessions.startNewSession.mock.invocationCallOrder[0],
		)
		expect(options.resolveContextMentions).toHaveBeenCalledWith("hello @file", state.task?.taskId, undefined)
		expect(options.sessions.fireAndForgetSend).toHaveBeenCalledWith(
			expect.objectContaining({ send: expect.any(Function) }),
			sessionId,
			"resolved: hello @file",
			["image.png"],
			["a.ts"],
		)
	})

	it("puts linked messages on the first message as chips once they're resolved", async () => {
		const { coordinator, options } = makeCoordinator()
		options.resolveContextMentions.mockResolvedValueOnce(
			'<message_reference thread_id="7_src" thread_title="Dev plan" author="user" message_index="2">\nCap exports\n</message_reference>\n\nuse this',
		)
		await coordinator.initTask("use this")
		const [first] = options.messages.appendAndEmit.mock.calls[0][0]
		expect(options.messages.emitHookMessage).toHaveBeenCalledWith({
			...first,
			messageReferences: [
				{ threadId: "7_src", threadTitle: "Dev plan", author: "user", text: "Cap exports", messageIndex: 2 },
			],
		})
	})

	it("leaves the first message alone when nothing was linked", async () => {
		const { coordinator, options } = makeCoordinator()
		await coordinator.initTask("hello")
		expect(options.messages.emitHookMessage).not.toHaveBeenCalled()
	})

	it("overrides SDK cwd and workspace root and persists the isolate cwd", async () => {
		const { options } = makeCoordinator()
		const prepareWorkspace = vi.fn().mockResolvedValue("/isolate")
		options.sessionConfigBuilder.build.mockImplementation(async (input) => ({
			providerId: "anthropic",
			modelId: "model",
			apiKey: "key",
			cwd: input.cwd,
			workspaceRoot: input.workspaceRoot ?? input.cwd,
		}))
		const coordinator = new SdkTaskStartCoordinator({ ...options, prepareWorkspace })
		const id = await coordinator.initTask("isolate me", undefined, undefined, undefined, undefined, { runInWorktree: true })
		expect(prepareWorkspace).toHaveBeenCalledWith(id, "isolate me", "/workspace", true)
		expect(options.sessions.startNewSession).toHaveBeenCalledWith(
			expect.objectContaining({ config: expect.objectContaining({ cwd: "/isolate", workspaceRoot: "/isolate" }) }),
		)
		expect(options.taskHistory.updateTaskHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({ cwdOnTaskInitialization: "/isolate" }),
		)
	})

	it("starts a chat in the background without clearing or focusing the view", async () => {
		const { options, state } = makeCoordinator()
		const contextTask = createTaskProxy("", vi.fn(), vi.fn())
		const contextMessages = { appendAndEmit: vi.fn(), emitHookMessage: vi.fn() }
		const createTaskContext = vi.fn((taskId: string) => {
			contextTask.taskId = taskId
			return { task: contextTask, messages: contextMessages }
		})
		const transferDraftModelPick = vi.fn()
		const coordinator = new SdkTaskStartCoordinator({ ...options, createTaskContext, transferDraftModelPick })

		const sessionId = await coordinator.initTask("quiet task", ["image.png"], [], undefined, undefined, {
			background: true,
		})

		expect(sessionId).toEqual(expect.any(String))
		// The view is untouched: no clear, no focused task, and the task message is
		// written into the background task's own transcript, not the visible one.
		expect(transferDraftModelPick).not.toHaveBeenCalled()
		expect(options.clearTask).not.toHaveBeenCalled()
		expect(options.setTask).not.toHaveBeenCalled()
		expect(state.task).toBeUndefined()
		expect(createTaskContext).toHaveBeenCalledWith(sessionId)
		expect(contextTask.taskId).toBe(sessionId)
		expect(options.sessions.startNewSession).toHaveBeenCalledWith(
			expect.objectContaining({ config: expect.objectContaining({ sessionId }) }),
			{ focus: false },
		)
		expect(contextMessages.appendAndEmit).toHaveBeenCalledWith(
			[expect.objectContaining({ type: "say", say: "task", text: "quiet task", images: ["image.png"] })],
			{ type: "status", payload: { sessionId, status: "running" } },
		)
		expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
		expect(options.taskHistory.updateTaskHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({ id: sessionId, task: "quiet task" }),
		)
		expect(options.sessions.fireAndForgetSend).toHaveBeenCalledWith(
			expect.anything(),
			sessionId,
			"resolved: quiet task",
			["image.png"],
			[],
		)
		expect(options.postStateToWebview).toHaveBeenCalled()
	})

	it("sends the first prompt if the initial history update throws", async () => {
		const { coordinator, options } = makeCoordinator()
		options.taskHistory.updateTaskHistoryItem.mockRejectedValueOnce(new Error("disk unavailable"))

		await expect(
			coordinator.initTask("hello", undefined, undefined, undefined, undefined, {
				rethrowStartFailure: true,
			}),
		).resolves.toEqual(expect.any(String))
		expect(options.sessions.fireAndForgetSend).toHaveBeenCalledOnce()
	})

	it("starts an automation against live unpersisted history and gets past step 1", async () => {
		const dir = mkdtempSync(join(tmpdir(), "automation-start-"))
		vi.stubEnv("CLINE_DATA_DIR", dir)
		vi.stubEnv("CLINE_HOOKS_LOG_PATH", join(dir, "hooks.jsonl"))
		let core: ClineCore | undefined
		let history: SdkTaskHistory | undefined
		try {
			registerHandler("automation-start-fixture", () => ({
				getMessages: (_system, messages) => messages,
				getModel: () => ({ id: "fixture", info: { id: "fixture", contextWindow: 100_000, maxTokens: 1000 } }),
				async *createMessage() {
					yield { type: "text", id: "answer", text: "The plan" } as const
					yield { type: "done", id: "done", success: true } as const
				},
			}))
			core = await ClineCore.create({ backendMode: "local", distinctId: "test" })
			history = new SdkTaskHistory({
				mcpHub: {} as never,
				sessions: { getActiveSession: () => ({ sdkHost: core }) } as never,
			})
			const { options } = makeCoordinator()
			const controller = Object.create(Controller.prototype)
			const contexts = new Map<string, { task: ReturnType<typeof createTaskProxy>; taskGroupId?: string }>()
			const live = new Map<string, { sessionId: string }>()
			Object.assign(options, {
				taskHistory: history,
				createTaskContext: (id: string) => {
					const task = createTaskProxy(id, vi.fn(), vi.fn())
					const messages = {
						...options.messages,
						appendAndEmit: (rows: ClineMessage[]) => task.messageStateHandler.addMessages(rows),
					}
					const context = { task, messages }
					contexts.set(id, context)
					return context
				},
				recordTaskGroup: (id: string, taskGroupId: string) => {
					contexts.get(id)!.taskGroupId = taskGroupId
				},
				getWorkspaceRoot: async () => dir,
				sessionConfigBuilder: {
					build: async () => ({
						providerId: "automation-start-fixture",
						modelId: "fixture",
						apiKey: "fake",
						cwd: dir,
						systemPrompt: "Test",
						enableTools: false,
						enableSpawnAgent: false,
						enableAgentTeams: false,
					}),
				},
			})
			// Match VS Code: start is interactive and prompt-free; send is asynchronous.
			options.sessions.startNewSession.mockImplementation(async (input) => {
				const startResult = await core!.start({ ...input, prompt: undefined })
				live.set(startResult.sessionId, startResult)
				return { startResult, sdkHost: core }
			})
			Object.assign(controller, {
				stateManager: options.stateManager,
				taskHistory: history,
				taskSessions: contexts,
				taskStart: new SdkTaskStartCoordinator(options),
				waitForInitialRemoteConfig: async () => {},
				taskGroupStore: { getGroup: async () => ({ id: "group" }) },
				notebookStore: { listNotes: async () => [], summarizeActivity: async () => new Map() },
				sessions: { getSessions: () => live, getSession: (id: string) => live.get(id) },
				subagentThreads: new Map(),
				postStateToWebview: async () => {},
			})
			const update = vi.spyOn(core, "update")
			const runner = new AutomationRunner({
				findOrCreateTask: async () => "group",
				createTask: async () => "group",
				startThread: (input) => controller.startAutomationThread(input),
				stopThread: async () => {},
				onChange: () => {},
			})
			await runner.start(ticketToPr(), { ticket: "PROJ-142" })
			await vi.waitFor(() => expect(runner.list()[0].steps[1].threads[0]).toMatchObject({ threadId: expect.any(String) }), {
				timeout: 10_000,
			})
			const first = runner.list()[0].steps[1].threads[0]
			const id = first.threadId!
			expect((await controller.getTaskGroup("group")).threads).toContainEqual(
				expect.objectContaining({
					threadId: id,
					title: "Research PROJ-142",
				}),
			)
			expect((await core.get(id))?.metadata).toMatchObject({ threadTitle: "Research PROJ-142", taskGroupId: "group" })
			expect(
				update.mock.calls.some(([, patch]) => patch.metadata?.threadTitle === "Research PROJ-142" && !patch.prompt),
			).toBe(false)
			// Before its first prompt the session isn't on disk yet. The host used to refuse updates then (which
			// turned a startup rename into a run failure); it now keeps them on the session it writes later.
			const before = (await core.get(id))?.metadata
			expect(await core.update(id, { metadata: { ...before, probe: true } })).toEqual({ updated: true })
			expect((await core.get(id))?.metadata).toMatchObject({ probe: true, threadTitle: "Research PROJ-142" })
			expect((await core.get(id))?.metadata?.tags).toContainEqual({
				kind: "ticket",
				value: "PROJ-142",
				source: "auto",
			})
			expect(options.sessions.fireAndForgetSend).toHaveBeenCalledWith(
				core,
				id,
				"resolved: Read PROJ-142 and the code it touches.",
				undefined,
				undefined,
			)
			const [, , prompt] = options.sessions.fireAndForgetSend.mock.calls[0]
			await core.send({ sessionId: id, prompt })
			expect(JSON.stringify(await core.readMessages(id))).toContain("The plan")
			expect((await core.get(id))?.metadata?.threadTitle).toBe("Research PROJ-142")
			runner.threadStatusChanged(id, "done", () => [{ ts: 1, type: "say", say: "completion_result", text: "The plan" }])
			await vi.waitFor(() => expect(runner.list()[0].steps[1].status).toBe("done"))
			await vi.waitFor(() => expect(runner.list()[0].steps[2].threads.every((thread) => !!thread.threadId)).toBe(true))
			expect(runner.list()[0].status).not.toBe("failed")
		} finally {
			await history?.dispose()
			await core?.dispose()
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("records the new thread's task group before the first state post", async () => {
		// Core persists the session record (and its taskGroupId) only when the first
		// send lands; the synthesized history row the early state post ships must
		// already know the task, or the thread shows as "no task" until it streams.
		const { options } = makeCoordinator()
		const recordTaskGroup = vi.fn()
		const coordinator = new SdkTaskStartCoordinator({ ...options, recordTaskGroup })

		const sessionId = await coordinator.initTask("in a task", [], [], undefined, undefined, { taskGroupId: "group-1" })

		expect(recordTaskGroup).toHaveBeenCalledWith(sessionId, "group-1")
		expect(recordTaskGroup.mock.invocationCallOrder[0]).toBeLessThan(options.postStateToWebview.mock.invocationCallOrder[0])
		expect(options.taskHistory.updateTaskHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({ id: sessionId, taskGroupId: "group-1" }),
		)
	})

	it("starts a new thread with the ticket tags its first message names", async () => {
		// The session record doesn't exist until the first send lands, so these can't be written after the start.
		const { coordinator, options } = makeCoordinator()

		await coordinator.initTask("Fix PROJ-123 and PROJ-124")

		const startInput = options.sessions.startNewSession.mock.calls[0][0]
		expect(startInput.sessionMetadata.tags).toEqual([
			{ kind: "ticket", value: "PROJ-123", source: "auto" },
			{ kind: "ticket", value: "PROJ-124", source: "auto" },
		])
	})

	it("adds no tags to a new thread whose first message names no ticket", async () => {
		const { coordinator, options } = makeCoordinator()

		await coordinator.initTask("no ticket here")

		expect(options.sessions.startNewSession.mock.calls[0][0].sessionMetadata).not.toHaveProperty("tags")
	})

	it("does not record a task group for an unfiled thread", async () => {
		const { options } = makeCoordinator()
		const recordTaskGroup = vi.fn()
		const coordinator = new SdkTaskStartCoordinator({ ...options, recordTaskGroup })

		await coordinator.initTask("unfiled")

		expect(recordTaskGroup).not.toHaveBeenCalled()
	})

	it("applies the home draft once, then starts the next chat from Settings defaults", async () => {
		const { options } = makeCoordinator()
		Object.assign(options.stateManager, {
			getGlobalStateKey: () => "P",
			getApiConfiguration: () => ({ actModeReasoningEffort: "low" }),
		})
		const draft = { actProfileId: "Q", actModeReasoningEffort: "high" as const }
		const consume = vi.fn().mockReturnValueOnce(draft).mockReturnValue(undefined)
		const coordinator = new SdkTaskStartCoordinator({ ...options, consumeDraftApiSelection: consume })
		await coordinator.initTask("draft chat")
		expect(options.sessionConfigBuilder.build).toHaveBeenLastCalledWith(expect.objectContaining({ apiSelection: draft }))
		await coordinator.initTask("default chat")
		expect(options.sessionConfigBuilder.build).toHaveBeenLastCalledWith(
			expect.objectContaining({
				apiSelection: { askProfileId: "P", actProfileId: "P", actModeReasoningEffort: "low" },
			}),
		)
	})

	it("pins the build selection through slow startup while another chat changes the picker", async () => {
		const { options } = makeCoordinator()
		let selected = "P"
		Object.assign(options.stateManager, {
			getGlobalStateKey: () => selected,
			getApiConfiguration: () => ({ actModeReasoningEffort: "low" }),
		})
		const record = vi.fn()
		const coordinatorWithRecord = new SdkTaskStartCoordinator({ ...options, recordTaskApiSelection: record })
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		options.sessions.startNewSession.mockImplementationOnce(async () => {
			selected = "Q"
			await gate
			return { startResult: { sessionId: "started" }, sdkHost: { send: vi.fn() } }
		})
		const start = coordinatorWithRecord.initTask("hello")
		await vi.waitFor(() => expect(options.sessions.startNewSession).toHaveBeenCalledOnce())
		expect(record).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ actProfileId: "P" }), "act")
		release()
		await start
		expect(options.taskHistory.updateTaskHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({
				apiSelection: expect.objectContaining({ actProfileId: "P", actModeReasoningEffort: "low" }),
			}),
		)
		expect(options.sessions.startNewSession).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionMetadata: expect.objectContaining({ apiSelection: expect.objectContaining({ actProfileId: "P" }) }),
			}),
		)
		expect(record).toHaveBeenLastCalledWith("started", expect.objectContaining({ actProfileId: "P" }), "act")
	})

	it("omits images/files from the task message when the task has no attachments", async () => {
		const { coordinator, options } = makeCoordinator()

		await coordinator.initTask("plain text task")

		const [emitted] = options.messages.appendAndEmit.mock.calls[0][0] as [Record<string, unknown>]
		expect(emitted).toMatchObject({ type: "say", say: "task", text: "plain text task" })
		expect(emitted).not.toHaveProperty("images")
		expect(emitted).not.toHaveProperty("files")
	})

	it("emits a Cline auth error instead of starting when the cline provider has no token", async () => {
		const { coordinator, options } = makeCoordinator({ config: { providerId: "cline", modelId: "model", apiKey: "" } })

		const sessionId = await coordinator.initTask("needs auth")

		expect(sessionId).toBeUndefined()
		expect(options.emitClineAuthError).toHaveBeenCalledWith("needs auth", undefined)
		expect(options.captureProviderApiError).not.toHaveBeenCalled()
		expect(options.sessions.startNewSession).not.toHaveBeenCalled()
	})

	it("emits a Cline auth error instead of starting when ClinePass has no token", async () => {
		const { coordinator, options } = makeCoordinator({ config: { providerId: "cline-pass", modelId: "model", apiKey: "" } })

		const sessionId = await coordinator.initTask("needs clinepass auth")

		expect(sessionId).toBeUndefined()
		expect(options.emitClineAuthError).toHaveBeenCalledWith("needs clinepass auth", undefined)
		expect(options.captureProviderApiError).not.toHaveBeenCalled()
		expect(options.sessions.startNewSession).not.toHaveBeenCalled()
	})

	it("emits a plain chat error when session start fails (e.g. provider misconfigured)", async () => {
		const { coordinator, options, state } = makeCoordinator()
		const error = new Error("No model configured for provider openai")
		options.sessions.startNewSession.mockRejectedValue(error)

		const sessionId = await coordinator.initTask("do something")

		expect(sessionId).toBeUndefined()
		expect(options.emitClineAuthError).not.toHaveBeenCalled()
		expect(options.captureProviderApiError).toHaveBeenCalledWith({
			sessionId: state.task?.taskId,
			error,
			providerId: "anthropic",
			modelId: "model",
			errorType: PROVIDER_FAILURE_ERROR_TYPE.TASK_INIT,
			failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
		})
		expect(state.task?.taskId).toEqual(expect.any(String))
		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[
				expect.objectContaining({
					type: "say",
					say: "error",
					text: expect.stringContaining("No model configured for provider openai"),
				}),
			],
			{ type: "status", payload: { sessionId: state.task?.taskId, status: "error" } },
		)
		// One early post before session startup, one after the failure.
		expect(options.postStateToWebview).toHaveBeenCalledTimes(2)
	})

	describe("a start that fails before the session exists", () => {
		const busy = new Error("Storage is busy in another window. Try again shortly.")

		it("shows the thread with the message and the reason, so nothing is left waiting", async () => {
			const { coordinator, options, state } = makeCoordinator()
			options.sessionConfigBuilder.build.mockRejectedValue(busy)
			options.onStartFailed = vi.fn()

			expect(await coordinator.initTask("hello", ["img"], ["file"])).toBeUndefined()

			expect(state.task?.taskId).toEqual(expect.any(String))
			const rows = options.messages.appendAndEmit.mock.calls.flatMap(
				(call: unknown[]) => call[0] as Array<{ say: string; text: string }>,
			)
			expect(rows[0]).toMatchObject({ say: "task", text: "hello", images: ["img"], files: ["file"] })
			expect(rows[1]).toMatchObject({ say: "error", text: expect.stringContaining("Storage is busy") })
			expect(options.messages.appendAndEmit.mock.calls.at(-1)?.[1]).toEqual({
				type: "status",
				payload: { sessionId: state.task?.taskId, status: "error" },
			})
			expect(options.onStartFailed).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					prompt: "hello",
					images: ["img"],
					files: ["file"],
					background: false,
					task: state.task,
				}),
			)
			expect(options.postStateToWebview).toHaveBeenCalled()
			expect(options.sessions.fireAndForgetSend).not.toHaveBeenCalled()
		})

		it("tells a caller that asked, once the row is up", async () => {
			const { coordinator, options } = makeCoordinator()
			options.sessionConfigBuilder.build.mockRejectedValue(busy)

			await expect(
				coordinator.initTask("hello", undefined, undefined, undefined, undefined, { rethrowStartFailure: true }),
			).rejects.toBe(busy)

			expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
				[expect.objectContaining({ say: "error", text: expect.stringContaining("Storage is busy") })],
				expect.anything(),
			)
		})

		it("keeps a background failure out of the focused thread", async () => {
			const { coordinator, options, state } = makeCoordinator()
			const messages = { appendAndEmit: vi.fn(), emitHookMessage: vi.fn() }
			const task = { taskId: "background" }
			options.createTaskContext = vi.fn(() => ({ task, messages })) as never
			options.sessionConfigBuilder.build.mockRejectedValue(busy)
			options.onStartFailed = vi.fn()

			await coordinator.initTask("hello", undefined, undefined, undefined, undefined, { background: true })

			expect(state.task).toBeUndefined()
			expect(options.messages.appendAndEmit).not.toHaveBeenCalled()
			expect(messages.appendAndEmit).toHaveBeenCalledWith([expect.objectContaining({ say: "error" })], expect.anything())
			expect(options.onStartFailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ task, background: true }))
		})
	})

	it("ends the session when the start fails after it was created, so Retry doesn't leave it running", async () => {
		const { coordinator, options, state } = makeCoordinator()
		options.resolveContextMentions.mockRejectedValue(new Error("Could not resolve the prompt."))
		options.sessions.startNewSession.mockImplementation(async ({ config }: { config: { sessionId: string } }) => ({
			startResult: { sessionId: config.sessionId },
			sdkHost: {},
		}))
		;(options.sessions as unknown as Record<string, unknown>).getActiveSession = vi.fn(() => ({
			sessionId: state.task?.taskId,
		}))
		const endActiveSession = vi.fn(async () => undefined)
		;(options.sessions as unknown as Record<string, unknown>).endActiveSession = endActiveSession

		expect(await coordinator.initTask("hello")).toBeUndefined()

		expect(endActiveSession).toHaveBeenCalledOnce()
		expect(options.sessions.fireAndForgetSend).not.toHaveBeenCalled()
		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[expect.objectContaining({ say: "error" })],
			expect.anything(),
		)
	})

	it.each([true, false])("forwards task useAutoCondense=%s into SDK session config inputs", async (useAutoCondense) => {
		const { coordinator, options } = makeCoordinator()
		const taskSettings = { useAutoCondense }

		await coordinator.initTask("hello", undefined, undefined, undefined, taskSettings)

		expect(options.sessionConfigBuilder.build).toHaveBeenCalledWith(
			expect.objectContaining({
				taskSettings,
			}),
		)
		expect(options.buildStartSessionInput).toHaveBeenCalledWith(
			expect.any(Object),
			expect.objectContaining({
				taskSettings,
			}),
		)
	})

	it("reinitializes an existing task with preserved initial messages", async () => {
		vi.mocked(isDirectory).mockResolvedValue(true)
		const historyItem: HistoryItem = {
			id: "task-1",
			task: "old task",
			ts: 1,
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			cwdOnTaskInitialization: "/task-cwd",
		}
		const { coordinator, options, state, tempHost } = makeCoordinator({ historyItem })

		await coordinator.reinitExistingTaskFromId("task-1")

		expect(options.clearTask).toHaveBeenCalledOnce()
		expect(options.taskHistory.findHistoryItem).toHaveBeenCalledWith("task-1")
		expect(isDirectory).toHaveBeenCalledWith("/task-cwd")
		expect(options.getWorkspaceRoot).not.toHaveBeenCalled()
		expect(options.sessionConfigBuilder.build).toHaveBeenCalledWith({ cwd: "/task-cwd", mode: "act", apiSelection: {} })
		expect(options.createTempSessionHost).toHaveBeenCalledOnce()
		expect(options.loadInitialMessages).toHaveBeenCalledWith(tempHost, "task-1")
		expect(tempHost.dispose).toHaveBeenCalledWith("readMessages")
		expect(options.sessions.startNewSession).toHaveBeenCalledWith({
			config: expect.objectContaining({ providerId: "anthropic", modelId: "model" }),
			interactive: true,
			initialMessages: [{ role: "user", content: "hello" }],
			sessionMetadata: expect.objectContaining({
				title: "old task",
				modelId: "model",
			}),
		})
		expect(state.task?.taskId).toBe("session-123")
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("falls back to the workspace root when a stored task cwd is unavailable", async () => {
		const historyItem: HistoryItem = {
			id: "task-1",
			task: "old task",
			ts: 1,
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			cwdOnTaskInitialization: "/missing-task-cwd",
		}
		const { coordinator, options } = makeCoordinator({ historyItem })

		await coordinator.reinitExistingTaskFromId("task-1")

		expect(isDirectory).toHaveBeenCalledWith("/missing-task-cwd")
		expect(options.getWorkspaceRoot).toHaveBeenCalledOnce()
		expect(options.sessionConfigBuilder.build).toHaveBeenCalledWith({ cwd: "/workspace", mode: "act", apiSelection: {} })
	})

	it("puts a failed resume back on screen with its reason", async () => {
		const { coordinator, options, state } = makeCoordinator()
		options.sessionConfigBuilder.build.mockRejectedValue(new Error("Storage is busy in another window. Try again shortly."))

		await coordinator.reinitExistingTaskFromId("task-1")

		expect(state.task?.taskId).toBe("task-1")
		const rows = options.messages.appendAndEmit.mock.calls.flatMap(
			(call: unknown[]) => call[0] as Array<{ say: string; text: string }>,
		)
		expect(rows[0]).toMatchObject({ say: "task", text: "old task" })
		expect(rows[1]).toMatchObject({ say: "error", text: expect.stringContaining("Storage is busy") })
		expect(options.postStateToWebview).toHaveBeenCalled()
	})

	it("emits Cline auth errors when reinitialization fails due auth", async () => {
		const { coordinator, options } = makeCoordinator()
		options.sessionConfigBuilder.build.mockRejectedValue(new Error("missing api key"))
		options.isClineManagedProviderActive.mockReturnValue(true)

		await coordinator.reinitExistingTaskFromId("task-1")

		expect(options.emitClineAuthError).toHaveBeenCalledWith()
		expect(options.messages.emitSessionEvents).not.toHaveBeenCalled()
	})
})

function makeCoordinator(input: Partial<MakeCoordinatorInput> = {}) {
	const state: { task?: { taskId: string } } = {}
	const config = input.config ?? {
		providerId: "anthropic",
		modelId: "model",
		apiKey: "key",
	}
	const historyItem = input.historyItem ?? {
		id: "task-1",
		task: "old task",
		ts: 1,
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
	}
	const tempHost = {
		readMessages: vi.fn().mockResolvedValue([{ role: "user", content: "hello" }]),
		dispose: vi.fn().mockResolvedValue(undefined),
	}
	const sdkHost = {
		send: vi.fn(),
	}
	const options = {
		stateManager: {
			getGlobalSettingsKey: vi.fn(() => input.mode ?? "act"),
			getGlobalStateKey: vi.fn(() => undefined),
			getApiConfiguration: vi.fn(() => ({})),
		} as unknown as StateManager,
		sessions: {
			startNewSession: vi.fn((startInput?: { config?: { sessionId?: string } }) => ({
				startResult: { sessionId: startInput?.config?.sessionId ?? "session-123" },
				sdkHost,
			})),
			fireAndForgetSend: vi.fn(),
			trackSessionStart: vi.fn((operation: () => Promise<unknown>) => operation()),
		},
		messages: {
			appendAndEmit: vi.fn(),
			emitHookMessage: vi.fn(),
			emitSessionEvents: vi.fn(),
		},
		taskHistory: {
			findHistoryItem: vi.fn(() => (input.hasHistoryItem === false ? undefined : historyItem)),
			updateTaskHistory: vi.fn().mockResolvedValue([]),
			updateTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
		},
		sessionConfigBuilder: {
			build: vi.fn().mockResolvedValue(config),
		},
		buildStartSessionInput: vi.fn((startConfig, startInput) => ({
			config: startConfig,
			interactive: true,
			prompt: startInput.prompt,
		})),
		createHistoryItemFromSession: vi.fn((sessionId, task, modelId, cwd) => ({
			id: sessionId,
			task,
			ts: 1,
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			modelId,
			cwdOnTaskInitialization: cwd,
		})),
		clearTask: vi.fn().mockResolvedValue(undefined),
		setTask: vi.fn((task) => {
			state.task = task as { taskId: string } | undefined
		}),
		onAskResponse: vi.fn().mockResolvedValue(undefined),
		onCancelTask: vi.fn().mockResolvedValue(undefined),
		getWorkspaceRoot: vi.fn().mockResolvedValue("/workspace"),
		createTempSessionHost: vi.fn().mockResolvedValue(tempHost),
		loadInitialMessages: vi.fn().mockResolvedValue([{ role: "user", content: "hello" }]),
		resolveContextMentions: vi.fn(async (text: string) => `resolved: ${text}`),
		isClineManagedProviderActive: vi.fn(() => false),
		emitClineAuthError: vi.fn(),
		captureProviderApiError: vi.fn(),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
	} as unknown as SdkTaskStartCoordinatorOptions & {
		sessions: SdkTaskStartCoordinatorOptions["sessions"] & {
			startNewSession: ReturnType<typeof vi.fn>
			fireAndForgetSend: ReturnType<typeof vi.fn>
			trackSessionStart: ReturnType<typeof vi.fn>
		}
		messages: SdkTaskStartCoordinatorOptions["messages"] & {
			appendAndEmit: ReturnType<typeof vi.fn>
			emitHookMessage: ReturnType<typeof vi.fn>
			emitSessionEvents: ReturnType<typeof vi.fn>
		}
		taskHistory: SdkTaskStartCoordinatorOptions["taskHistory"] & {
			findHistoryItem: ReturnType<typeof vi.fn>
			updateTaskHistory: ReturnType<typeof vi.fn>
			updateTaskHistoryItem: ReturnType<typeof vi.fn>
		}
		sessionConfigBuilder: SdkTaskStartCoordinatorOptions["sessionConfigBuilder"] & { build: ReturnType<typeof vi.fn> }
		buildStartSessionInput: ReturnType<typeof vi.fn>
		createHistoryItemFromSession: ReturnType<typeof vi.fn>
		clearTask: ReturnType<typeof vi.fn>
		createTempSessionHost: ReturnType<typeof vi.fn>
		loadInitialMessages: ReturnType<typeof vi.fn>
		resolveContextMentions: ReturnType<typeof vi.fn>
		isClineManagedProviderActive: ReturnType<typeof vi.fn>
		emitClineAuthError: ReturnType<typeof vi.fn>
		captureProviderApiError: ReturnType<typeof vi.fn>
		postStateToWebview: ReturnType<typeof vi.fn>
	}

	return {
		coordinator: new SdkTaskStartCoordinator(options),
		options,
		state,
		tempHost,
	}
}

interface MakeCoordinatorInput {
	mode: "act" | "plan"
	config: {
		providerId: string
		modelId: string
		apiKey: string
	}
	historyItem: HistoryItem
	hasHistoryItem: boolean
}
