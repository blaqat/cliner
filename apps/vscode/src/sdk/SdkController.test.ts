import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import type { TaskApiSelection } from "@shared/api-profiles"
import { CLOUD_CREATION_UNCONFIRMED_ERROR_CODE } from "@shared/cloud/cloud-sessions"
import type { ComposerProvenance } from "@shared/composer-provenance"
import type { ClineMessage, TurnState } from "@shared/ExtensionMessage"
import { GetTaskHistoryRequest } from "@shared/proto/cline/task"
import { ShowMessageType } from "@shared/proto/host/window"
import { SKILL_DRAFTS_ID } from "@shared/skillsets"
import { afterEach, describe, expect, it, vi } from "vitest"
import { HostProvider } from "@/hosts/host-provider"
import { ClineError } from "@/services/error/ClineError"
import { telemetryService } from "@/services/telemetry"
import { isClineManagedProvider } from "@/shared/utils/cline"
import { LocalRuntimeHost } from "../../../../sdk/packages/core/dist/index.js"
import { AutomationsHost } from "./automations/automation-host"
import type { StartThreadInput } from "./automations/automation-runner"
import { MessageTranslatorState } from "./message-translator"
import { openedTranscript } from "./opened-transcript"
import { Controller as SdkController } from "./SdkController"
import { SdkDiffEditCoordinator } from "./sdk-diff-edit-coordinator"
import type { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import type { SdkSessionEventCoordinator } from "./sdk-session-event-coordinator"
import { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import { SdkTaskControlCoordinator } from "./sdk-task-control-coordinator"
import { createTaskProxy, type TaskProxy } from "./task-proxy"
import { resolveWorkspaceManagerPaths, resolveWorkspaceRootPath } from "./workspace-root"
import { hasRealMm, worktreeProject } from "./worktrees/temp-project.test-support"
import { taskWorktreeKey } from "./worktrees/thread-worktree-manager"

describe("isClineManagedProvider", () => {
	it("treats both Cline account providers as Cline providers", () => {
		expect(isClineManagedProvider("cline")).toBe(true)
		expect(isClineManagedProvider("cline-pass")).toBe(true)
		expect(isClineManagedProvider("anthropic")).toBe(false)
		expect(isClineManagedProvider(undefined)).toBe(false)
	})
})

describe("resolveWorkspaceRootPath", () => {
	it("uses the first non-empty workspace path when available", () => {
		expect(resolveWorkspaceRootPath(["", "/workspace"], "/Users/tester/Desktop")).toBe("/workspace")
	})

	it("falls back to Desktop when no workspace folder is open", () => {
		expect(resolveWorkspaceRootPath([], "/Users/tester/Desktop")).toBe("/Users/tester/Desktop")
	})
})

vi.mock("@/services/telemetry", () => ({
	telemetryService: {
		captureRemoteConfigSessionGate: vi.fn(),
		captureMentionUsed: vi.fn(),
		captureMentionFailed: vi.fn(),
	},
}))

const { buildBaseStateMock } = vi.hoisted(() => ({
	buildBaseStateMock: vi.fn(async () => ({ taskHistory: [] })),
}))
vi.mock("@core/controller/state/getStateToPostToWebview", () => ({
	getStateToPostToWebview: buildBaseStateMock,
}))

describe("SDK remote-config coordination", () => {
	it("includes the remote-config revision and restored draft in the webview state", async () => {
		const checkpointRestoreInput = { sessionId: "restored", text: "Try again", files: [], images: [] }
		const controller = {
			stateManager: {
				getGlobalSettingsKey: () => undefined,
				getGlobalStateKey: () => undefined,
				getRemoteConfigSettings: () => ({}),
				setGlobalState: vi.fn(),
			},
			backgroundCommandRunning: false,
			backgroundCommandTaskId: undefined,
			foregroundCommands: { isRunning: false },
			isRemoteConfigAvailable: true,
			currentRemoteConfigRevision: 7,
			checkpointRestoreInput,
			ensureWorkspaceManager: async () => undefined,
			taskHistory: { listHistory: async () => [] },
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			cloud: { getCurrentTaskInfo: () => undefined },
			turnStateTracker: { get: () => undefined },
			messageTranslatorState: { getMinter: () => ({ epoch: 1, nextSeq: () => 1 }) },
		}

		await SdkController.prototype.getStateToPostToWebview.call(controller as never)

		expect(buildBaseStateMock).toHaveBeenCalledWith(
			expect.objectContaining({ isRemoteConfigAvailable: true, currentRemoteConfigRevision: 7, checkpointRestoreInput }),
		)
	})

	it("rebuilds the snapshot when the epoch moves while the state is being built", async () => {
		buildBaseStateMock.mockClear()
		const minter = { epoch: 1, nextSeq: () => 1 }
		const controller = {
			stateManager: {
				getGlobalSettingsKey: () => undefined,
				getGlobalStateKey: () => undefined,
				getRemoteConfigSettings: () => ({}),
				setGlobalState: vi.fn(),
			},
			backgroundCommandRunning: false,
			backgroundCommandTaskId: undefined,
			foregroundCommands: { isRunning: false },
			isRemoteConfigAvailable: false,
			currentRemoteConfigRevision: undefined,
			ensureWorkspaceManager: async () => undefined,
			taskHistory: {
				listHistory: async () => {
					// A conversation boundary (follow-up on an idle session) bumps the
					// epoch while this snapshot's transcript copy is already taken.
					minter.epoch = 2
					return []
				},
			},
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			cloud: {
				getCurrentTaskInfo: () => undefined,
				getCloudModelId: () => "cloud-model",
				nextCloudModelId: () => "cloud-model",
				clinePassSubscribed: () => undefined,
			},
			turnStateTracker: { get: () => undefined },
			messageTranslatorState: { getMinter: () => minter },
			getStateToPostToWebview: SdkController.prototype.getStateToPostToWebview,
		}

		const state = await SdkController.prototype.getStateToPostToWebview.call(controller as never)

		expect(buildBaseStateMock).toHaveBeenCalledTimes(2)
		expect(state.epoch).toBe(2)
	})

	it("keys refreshes by the current user and organization", async () => {
		const refresh = vi.fn().mockResolvedValue(true)
		const controller = {
			authService: {
				getInfo: () => ({ user: { uid: "user-1" } }),
				getActiveOrganizationId: () => "org-1",
			},
			remoteConfigRefreshCoordinator: { refresh },
		}

		await SdkController.prototype.refreshRemoteConfig.call(controller as never)

		expect(refresh).toHaveBeenCalledWith("user-1:org-1", {})
	})

	it("uses a stable signed-out identity so startup refresh can settle", async () => {
		const refresh = vi.fn().mockResolvedValue(true)
		const controller = {
			authService: {
				getInfo: () => ({}),
				getActiveOrganizationId: () => null,
			},
			remoteConfigRefreshCoordinator: { refresh },
		}

		await SdkController.prototype.refreshRemoteConfig.call(controller as never)

		expect(refresh).toHaveBeenCalledWith("signed-out:no-org", {})
	})

	it("refreshes remote config after login before posting authenticated state", async () => {
		const events: string[] = []
		const controller = {
			authService: { handleAuthCallback: vi.fn(async () => events.push("auth")) },
			refreshRemoteConfig: vi.fn(async () => {
				events.push("refresh")
				return true
			}),
			postStateToWebview: vi.fn(async () => events.push("post")),
		}

		await SdkController.prototype.handleAuthCallback.call(controller as never, "token", "cline")

		expect(events).toEqual(["auth", "refresh", "post"])
	})

	it("rematerializes policy and ends the active session after a managed toggle", async () => {
		const events: string[] = []
		const controller = {
			refreshRemoteConfig: vi.fn(async () => {
				events.push("refresh")
				return true
			}),
			sessions: {
				assertTaskAvailable: vi.fn(),
				endActiveSession: vi.fn(async () => {
					events.push("end")
				}),
			},
			postStateToWebview: vi.fn(async () => events.push("post")),
		}

		await SdkController.prototype.rematerializeRemoteConfig.call(controller as never)

		expect(events).toEqual(["refresh", "end", "post"])
		expect(controller.sessions.endActiveSession).toHaveBeenCalledWith("remoteConfigToggle", { awaitStop: true })
	})

	it("allows the current organization to start with its last known-good policy after a transient failure", async () => {
		const controller = {
			waitForInitialRemoteConfig: vi.fn().mockResolvedValue(undefined),
			refreshRemoteConfig: vi.fn().mockResolvedValue(false),
			authService: { getActiveOrganizationId: () => "org-current" },
			remoteConfigBundle: { metadata: { organizationId: "org-current" } },
		}

		await expect(
			SdkController.prototype["ensureRemoteConfigForSessionStart"].call(controller as never),
		).resolves.toBeUndefined()
		expect(telemetryService.captureRemoteConfigSessionGate).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: "last_known_good", managed: true }),
		)
	})

	it("does not block session start for users without an active organization when refresh fails", async () => {
		const controller = {
			waitForInitialRemoteConfig: vi.fn().mockResolvedValue(undefined),
			refreshRemoteConfig: vi.fn().mockResolvedValue(false),
			authService: { getActiveOrganizationId: () => null },
			stateManager: { getGlobalStateKey: () => undefined },
			remoteConfigBundle: undefined,
		}

		await expect(
			SdkController.prototype["ensureRemoteConfigForSessionStart"].call(controller as never),
		).resolves.toBeUndefined()
		expect(telemetryService.captureRemoteConfigSessionGate).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: "unmanaged", managed: false }),
		)
	})

	it("does not block unmanaged session start when the refresh rejects instead of returning false", async () => {
		const controller = {
			waitForInitialRemoteConfig: vi.fn().mockResolvedValue(undefined),
			refreshRemoteConfig: vi.fn().mockRejectedValue(new Error("EACCES: permission denied")),
			authService: { getActiveOrganizationId: () => null },
			stateManager: { getGlobalStateKey: () => undefined },
			remoteConfigBundle: undefined,
		}

		await expect(
			SdkController.prototype["ensureRemoteConfigForSessionStart"].call(controller as never),
		).resolves.toBeUndefined()
		expect(telemetryService.captureRemoteConfigSessionGate).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: "unmanaged", managed: false }),
		)
	})

	it("blocks session start when the install was managed but the identity cannot be resolved", async () => {
		const controller = {
			waitForInitialRemoteConfig: vi.fn().mockResolvedValue(undefined),
			refreshRemoteConfig: vi.fn().mockResolvedValue(false),
			authService: { getActiveOrganizationId: () => null },
			stateManager: { getGlobalStateKey: () => "org-previous" },
			remoteConfigBundle: undefined,
		}

		await expect(SdkController.prototype["ensureRemoteConfigForSessionStart"].call(controller as never)).rejects.toThrow(
			"Could not verify organization policy",
		)
		expect(telemetryService.captureRemoteConfigSessionGate).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: "blocked", managed: true }),
		)
	})

	it("blocks session start when current organization policy cannot be verified", async () => {
		const controller = {
			waitForInitialRemoteConfig: vi.fn().mockResolvedValue(undefined),
			refreshRemoteConfig: vi.fn().mockResolvedValue(false),
			authService: { getActiveOrganizationId: () => "org-new" },
			remoteConfigBundle: { metadata: { organizationId: "org-old" } },
		}

		await expect(SdkController.prototype["ensureRemoteConfigForSessionStart"].call(controller as never)).rejects.toThrow(
			"Could not verify organization policy",
		)
		expect(telemetryService.captureRemoteConfigSessionGate).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: "blocked", managed: true }),
		)
	})

	it("does not enter task startup until initial remote config is ready", async () => {
		let finishPolicyCheck!: () => void
		const policyReady = new Promise<void>((resolve) => {
			finishPolicyCheck = resolve
		})
		const events: string[] = []
		const initTask = vi.fn(async () => {
			events.push("task")
			return "task-id"
		})
		const controller = {
			waitForInitialRemoteConfig: vi.fn(async () => {
				await policyReady
				events.push("policy")
			}),
			turnStateTracker: { set: vi.fn() },
			messageTranslatorState: { clearTurnOutcome: vi.fn() },
			taskStart: { initTask },
			generateThreadTitle: vi.fn(),
		}

		const taskPromise = SdkController.prototype.initTask.call(controller as never, "start immediately")
		await Promise.resolve()
		expect(initTask).not.toHaveBeenCalled()
		expect(controller.turnStateTracker.set).not.toHaveBeenCalled()

		finishPolicyCheck()
		const taskId = await taskPromise

		expect(taskId).toBe("task-id")
		expect(events).toEqual(["policy", "task"])
		expect(initTask).toHaveBeenCalledWith("start immediately", undefined, undefined, undefined, undefined, {
			isViewSuperseded: expect.any(Function),
		})
	})

	it("hands thread-title generation the new thread's captured mode and selection", async () => {
		const selection = { askProfileId: "ask-a", actProfileId: "composer-pick", actModeReasoningEffort: "high" }
		const generateThreadTitle = vi.fn()
		const controller = {
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			taskStart: { initTask: vi.fn(async () => "task-id") },
			taskSessions: new Map([["task-id", { mode: "plan", apiSelection: selection }]]),
			// Global Act/Ask state differs; it must not leak into the title call.
			stateManager: { getGlobalSettingsKey: () => "act" },
			generateThreadTitle,
		}

		await SdkController.prototype.initTask.call(controller as never, "name this thread")
		// The captured selection is a copy: later composer edits can't change it.
		selection.actProfileId = "changed-later"

		expect(generateThreadTitle).toHaveBeenCalledWith("task-id", "name this thread", {
			mode: "plan",
			selection: { askProfileId: "ask-a", actProfileId: "composer-pick", actModeReasoningEffort: "high" },
		})
	})

	describe("after a thread fails to start or to resume", () => {
		function controllerWithFailedTask() {
			const controller = {
				task: undefined as TaskProxy | undefined,
				turnStateTracker: { set: vi.fn(), get: () => ({ phase: "error" }) },
				messageTranslatorState: { clearTurnOutcome: vi.fn() },
				messages: { appendAndEmit: vi.fn() },
				sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
				postStateToWebview: vi.fn(async () => {}),
				initTask: vi.fn(async () => "task-id"),
				followups: { askResponse: vi.fn(async () => {}) },
				taskHistory: { markTaskActive: vi.fn(async () => {}), markUserMessage: vi.fn(async () => {}) },
				cancelTask: vi.fn(async () => {}),
				failedStarts: new WeakMap(),
				failedFollowUps: new WeakMap(),
				askResponse(prompt?: string, images?: string[], files?: string[]) {
					return SdkController.prototype.askResponse.call(controller as never, prompt, images, files)
				},
			}
			const task = createTaskProxy("failed", controller.askResponse, controller.cancelTask)
			controller.task = task
			return { controller, task }
		}
		const startFailure = { prompt: "first message", images: ["img"], files: ["file"], hasConversation: false }

		it("Retry starts the thread again with its first message and attachments, not a resume with nothing", async () => {
			const { controller, task } = controllerWithFailedTask()
			controller.failedStarts.set(task, { ...startFailure, task })
			await task.handleWebviewAskResponse("yesButtonClicked")
			expect(controller.initTask).toHaveBeenCalledWith("first message", ["img"], ["file"], undefined, undefined, {
				provenance: undefined,
				rethrowStartFailure: true,
			})
			expect(controller.followups.askResponse).not.toHaveBeenCalled()
			// Only the first response answers the failure.
			await task.handleWebviewAskResponse("messageResponse", "and then")
			expect(controller.followups.askResponse).toHaveBeenCalledOnce()
		})

		it("a message typed in the composer starts it instead", async () => {
			const { controller, task } = controllerWithFailedTask()
			controller.failedStarts.set(task, { ...startFailure, task })
			await task.handleWebviewAskResponse("messageResponse", "revised")
			expect(controller.initTask).toHaveBeenCalledWith("revised", undefined, undefined, undefined, undefined, {
				provenance: undefined,
				rethrowStartFailure: true,
			})
		})

		it("Retry sends the follow-up that never got through; a typed message replaces it", async () => {
			const { controller, task } = controllerWithFailedTask()
			controller.failedFollowUps.set(task, { prompt: "lost", images: ["img"], files: [] })
			await task.handleWebviewAskResponse("yesButtonClicked")
			expect((controller.followups.askResponse.mock.calls[0] as unknown[]).slice(0, 3)).toEqual(["lost", ["img"], []])
			controller.followups.askResponse.mockClear()

			controller.failedFollowUps.set(task, { prompt: "lost" })
			await task.handleWebviewAskResponse("messageResponse", "typed")
			expect((controller.followups.askResponse.mock.calls[0] as unknown[])[0]).toBe("typed")
		})

		it("reports a failed follow-up once, to the RPC that hands the draft back", async () => {
			const { controller, task } = controllerWithFailedTask()
			controller.followups.askResponse.mockImplementation(async () => {
				;(controller as unknown as { followUpFailure: string }).followUpFailure = "Storage is busy"
			})
			await task.handleWebviewAskResponse("messageResponse", "hello")
			const take = SdkController.prototype.takeFollowUpFailure
			expect(take.call(controller as never)).toBe("Storage is busy")
			expect(take.call(controller as never)).toBeUndefined()
			// A later send doesn't inherit a failure nobody read.
			;(controller as unknown as { followUpFailure: string }).followUpFailure = "stale"
			controller.followups.askResponse.mockImplementation(async () => {})
			await task.handleWebviewAskResponse("messageResponse", "hello again")
			expect(take.call(controller as never)).toBeUndefined()
		})
	})

	describe("after a Cline sign-in error offers to retry a prompt", () => {
		function controllerShowingSignInError(options: { existingTask?: boolean } = {}) {
			const controller = {
				task: undefined as TaskProxy | undefined,
				turnStateTracker: { set: vi.fn(), get: () => ({ phase: "error" }) },
				messageTranslatorState: { clearTurnOutcome: vi.fn() },
				messages: { appendAndEmit: vi.fn() },
				sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
				cloud: { isCloudSessionId: () => false },
				postStateToWebview: vi.fn(async () => {}),
				initTask: vi.fn(async () => "task-id"),
				followups: { askResponse: vi.fn(async () => {}) },
				taskHistory: { markTaskActive: vi.fn(async () => {}), markUserMessage: vi.fn(async () => {}) },
				cancelTask: vi.fn(async () => {}),
				askResponse(prompt?: string, images?: string[], files?: string[]) {
					return SdkController.prototype.askResponse.call(controller as never, prompt, images, files)
				},
			}
			const openTask = (taskId: string) => {
				controller.task = createTaskProxy(taskId, controller.askResponse, controller.cancelTask)
				return controller.task
			}
			if (options.existingTask) {
				openTask("existing-task")
			}
			SdkController.prototype["emitClineAuthError"].call(controller as never, "original prompt")
			const errorTask = controller.task
			if (!errorTask) {
				throw new Error("The sign-in error did not leave a task to answer")
			}
			return { controller, errorTask, openTask }
		}

		it("restarts a new task with the original prompt when Retry is clicked", async () => {
			const { controller, errorTask } = controllerShowingSignInError()
			await errorTask.handleWebviewAskResponse("yesButtonClicked")
			expect(controller.initTask).toHaveBeenCalledWith("original prompt", undefined, undefined, undefined, undefined, {
				provenance: undefined,
			})
			expect(controller.followups.askResponse).not.toHaveBeenCalled()
		})

		it("restarts a new task with a revised prompt submitted from the composer", async () => {
			const { controller, errorTask } = controllerShowingSignInError()
			await errorTask.handleWebviewAskResponse("messageResponse", "revised prompt", ["img"])
			expect(controller.initTask).toHaveBeenCalledWith("revised prompt", ["img"], undefined, undefined, undefined, {
				provenance: undefined,
			})
			expect(controller.followups.askResponse).not.toHaveBeenCalled()
		})

		it("keeps the original prompt when the revised submission has attachments but no text", async () => {
			const { controller, errorTask } = controllerShowingSignInError()
			await errorTask.handleWebviewAskResponse("messageResponse", "  ", ["img"])
			expect(controller.initTask).toHaveBeenCalledWith("original prompt", ["img"], undefined, undefined, undefined, {
				provenance: undefined,
			})
		})

		it("continues an existing conversation with a message submitted from the composer", async () => {
			const { controller, errorTask } = controllerShowingSignInError({ existingTask: true })
			await errorTask.handleWebviewAskResponse("messageResponse", "follow-up")
			expect(controller.initTask).not.toHaveBeenCalled()
			expect(controller.task).toBe(errorTask)
			expect(controller.followups.askResponse).toHaveBeenCalledWith(
				"follow-up",
				undefined,
				undefined,
				"messageResponse",
				"error",
				undefined,
				undefined,
				undefined,
			)

			// The follow-up answered the error, so a later approval continues the conversation.
			await errorTask.handleWebviewAskResponse("yesButtonClicked")
			expect(controller.initTask).not.toHaveBeenCalled()
		})

		it("does not restart the failed prompt from a task opened afterwards", async () => {
			const { controller, openTask } = controllerShowingSignInError()
			const historyTask = openTask("history-task")
			await historyTask.handleWebviewAskResponse("yesButtonClicked", "resume here")
			expect(controller.initTask).not.toHaveBeenCalled()
			expect(controller.followups.askResponse).toHaveBeenCalledWith(
				"resume here",
				undefined,
				undefined,
				"yesButtonClicked",
				"error",
				undefined,
				undefined,
				undefined,
			)
		})
	})

	describe("after a cloud start fails before it has a session", () => {
		const input = { prompt: "cloud prompt", images: ["img"], repoUrl: "https://github.com/cline/fixture", branch: "main" }
		const cloudTarget = { repoUrl: input.repoUrl, branch: input.branch }

		function controllerShowingCloudStartError(unconfirmedAsk?: ClineMessage) {
			const controller = {
				task: undefined as TaskProxy | undefined,
				turnStateTracker: {
					set: vi.fn(),
					get: (): TurnState => ({ phase: "error", anchorTs: unconfirmedAsk?.ts, seq: 1 }),
				},
				messageTranslatorState: { clearTurnOutcome: vi.fn() },
				messages: { appendAndEmit: vi.fn() },
				sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
				cloud: { isCloudSessionId: () => true, getCurrentTaskInfo: () => ({ status: "unknown" }) },
				postStateToWebview: vi.fn(async () => {}),
				initTask: vi.fn(async () => "ses-retried"),
				followups: { askResponse: vi.fn(async () => {}) },
				cancelTask: vi.fn(async () => {}),
				askResponse(prompt?: string, images?: string[], files?: string[]) {
					return SdkController.prototype.askResponse.call(controller as never, prompt, images, files)
				},
			}
			const errorTask = createTaskProxy("cloud-provisioning-1", controller.askResponse, controller.cancelTask)
			controller.task = errorTask
			if (unconfirmedAsk) errorTask.messageStateHandler.addMessages([unconfirmedAsk])
			else SdkController.prototype["offerCloudStartRetry"].call(controller as never, errorTask, input)
			return { controller, errorTask }
		}

		it("keeps unconfirmed-create guidance and its anchor when a stale Retry reaches the controller", async () => {
			const message = "Cloud session creation could not be confirmed. Check History or the cloud dashboard."
			const ask: ClineMessage = {
				ts: Date.now() + 1_000,
				type: "ask",
				ask: "api_req_failed",
				text: new ClineError({ message, code: CLOUD_CREATION_UNCONFIRMED_ERROR_CODE }).serialize(),
			}
			const { controller, errorTask } = controllerShowingCloudStartError(ask)
			await errorTask.handleWebviewAskResponse("yesButtonClicked")
			expect(controller.initTask).not.toHaveBeenCalled()
			expect(controller.followups.askResponse).not.toHaveBeenCalled()
			expect(controller.messages.appendAndEmit).toHaveBeenCalledWith(
				[expect.objectContaining({ say: "error", text: message })],
				expect.objectContaining({ type: "status" }),
			)
			expect(controller.messages.appendAndEmit.mock.calls[0]?.[0][0].ts).toBeGreaterThan(ask.ts)
			expect(controller.turnStateTracker.set).toHaveBeenCalledWith("error", ask.ts)
		})

		it("starts the same cloud task again when Retry is clicked", async () => {
			const { controller, errorTask } = controllerShowingCloudStartError()
			await errorTask.handleWebviewAskResponse("yesButtonClicked")
			expect(controller.initTask).toHaveBeenCalledWith("cloud prompt", ["img"], undefined, undefined, undefined, {
				...cloudTarget,
				provenance: undefined,
			})
			expect(controller.messages.appendAndEmit).not.toHaveBeenCalled()
		})

		it("keeps the original attachments when Retry arrives with the webview's empty image list", async () => {
			const { controller, errorTask } = controllerShowingCloudStartError()
			// Protobuf decodes the Retry request's omitted repeated images field as an empty array.
			await errorTask.handleWebviewAskResponse("yesButtonClicked", "", [])
			expect(controller.initTask).toHaveBeenCalledWith("cloud prompt", ["img"], undefined, undefined, undefined, {
				...cloudTarget,
				provenance: undefined,
			})
		})

		it("starts a cloud task on the same target with a prompt typed into the composer", async () => {
			const { controller, errorTask } = controllerShowingCloudStartError()
			await errorTask.handleWebviewAskResponse("messageResponse", "revised prompt")
			expect(controller.initTask).toHaveBeenCalledWith("revised prompt", undefined, undefined, undefined, undefined, {
				...cloudTarget,
				provenance: undefined,
			})
		})

		it("advances the turn phase when it refuses a response to a session that is gone", async () => {
			const { controller, errorTask } = controllerShowingCloudStartError()
			// The retry is consumed by the first response; a second one finds no session to send to.
			await errorTask.handleWebviewAskResponse("yesButtonClicked")
			controller.initTask.mockClear()

			await errorTask.handleWebviewAskResponse("yesButtonClicked")

			expect(controller.initTask).not.toHaveBeenCalled()
			expect(controller.messages.appendAndEmit).toHaveBeenCalledOnce()
			expect(controller.turnStateTracker.set).toHaveBeenCalledWith("error")
			expect(controller.turnStateTracker.set.mock.invocationCallOrder[0]).toBeLessThan(
				controller.postStateToWebview.mock.invocationCallOrder.at(-1)!,
			)
		})
	})

	it("lists a live background session in taskHistory before its record persists", async () => {
		const controller = Object.create(SdkController.prototype)
		const bgTask = createTaskProxy("bg-1", vi.fn(), vi.fn())
		bgTask.messageStateHandler.addMessages([{ ts: 42, type: "say", say: "task", text: "quiet work" }])
		const session = {
			sessionId: "bg-1",
			isRunning: true,
			startConfig: { modelId: "bg-model" },
			sdkHost: { pendingPrompts: async () => [] },
		}
		const liveSessions = new Map([["bg-1", session]])
		Object.assign(controller, {
			lastKnownWorkspaceRoot: "/workspace",
			taskSessions: new Map([["bg-1", { task: bgTask }]]),
			stateManager: {
				getGlobalSettingsKey: () => undefined,
				getRemoteConfigSettings: () => ({}),
				setGlobalState: vi.fn(),
			},
			backgroundCommandRunning: false,
			backgroundCommandTaskId: undefined,
			foregroundCommands: { isRunning: false },
			ensureWorkspaceManager: async () => undefined,
			getWorkspaceRoot: async () => "/workspace",
			taskHistory: { listHistory: async () => [] },
			sessions: {
				getActiveSession: () => undefined,
				getSessions: () => liveSessions,
				getSession: (id: string) => liveSessions.get(id),
				sessionStatuses: { "bg-1": "running" },
				subagentCounts: {},
			},
			turnStateTracker: { get: () => undefined },
			messageTranslatorState: { getMinter: () => ({ epoch: 1, nextSeq: () => 1 }) },
		})

		const state = await controller.getStateToPostToWebview()

		// No focused task and no persisted record — the running chat must still
		// surface in the inbox instead of looking deleted.
		expect(state.currentTaskItem).toBeUndefined()
		const row = state.taskHistory.find((item: { id: string }) => item.id === "bg-1")
		expect(row).toMatchObject({ task: "quiet work", modelId: "bg-model", cwdOnTaskInitialization: "/workspace" })
		expect(state.sessionStatuses["bg-1"]).toBe("running")
	})

	it("files a just-started thread into its task before its record persists", async () => {
		// Core writes the session record (with taskGroupId metadata) only when the
		// first send lands. Until then the synthesized rows must carry the task, or
		// the breadcrumb, composer pill and inbox show "no task" until it streams.
		const controller = Object.create(SdkController.prototype)
		const focused = createTaskProxy("fg-1", vi.fn(), vi.fn())
		focused.messageStateHandler.addMessages([{ ts: 41, type: "say", say: "task", text: "focused work" }])
		const bgTask = createTaskProxy("bg-1", vi.fn(), vi.fn())
		bgTask.messageStateHandler.addMessages([{ ts: 42, type: "say", say: "task", text: "quiet work" }])
		const bgSession = {
			sessionId: "bg-1",
			isRunning: true,
			startConfig: { modelId: "bg-model" },
			sdkHost: { pendingPrompts: async () => [] },
		}
		const liveSessions = new Map([["bg-1", bgSession]])
		Object.assign(controller, {
			lastKnownWorkspaceRoot: "/workspace",
			focusedTask: focused,
			taskSessions: new Map<string, unknown>([
				["fg-1", { task: focused, taskGroupId: "group-1" }],
				["bg-1", { task: bgTask, taskGroupId: "group-2" }],
			]),
			stateManager: {
				getGlobalSettingsKey: () => undefined,
				getRemoteConfigSettings: () => ({}),
				setGlobalState: vi.fn(),
			},
			backgroundCommandRunning: false,
			backgroundCommandTaskId: undefined,
			foregroundCommands: { isRunning: false },
			ensureWorkspaceManager: async () => undefined,
			getWorkspaceRoot: async () => "/workspace",
			taskHistory: { listHistory: async () => [] },
			sessions: {
				getActiveSession: () => undefined,
				getSessions: () => liveSessions,
				getSession: (id: string) => liveSessions.get(id),
				sessionStatuses: { "fg-1": "running", "bg-1": "running" },
				subagentCounts: {},
			},
			turnStateTracker: { get: () => undefined },
			messageTranslatorState: { getMinter: () => ({ epoch: 1, nextSeq: () => 1 }) },
		})

		const state = await controller.getStateToPostToWebview()

		expect(state.currentTaskItem).toMatchObject({ id: "fg-1", task: "focused work", taskGroupId: "group-1" })
		expect(state.taskHistory.find((item: { id: string }) => item.id === "bg-1")).toMatchObject({ taskGroupId: "group-2" })
	})

	it("waits for initial remote config before resuming an existing task", async () => {
		const events: string[] = []
		const controller = {
			waitForInitialRemoteConfig: vi.fn(async () => events.push("policy")),
			turnStateTracker: { set: vi.fn() },
			messageTranslatorState: { clearTurnOutcome: vi.fn() },
			taskStart: { reinitExistingTaskFromId: vi.fn(async () => events.push("resume")) },
		}

		await SdkController.prototype.reinitExistingTaskFromId.call(controller as never, "task-id")

		expect(events).toEqual(["policy", "resume"])
	})
})

describe("hasWorkspaceCheckpointForMessage", () => {
	const messages = [
		{ ts: 1, type: "say", say: "task", text: "start" },
		{ ts: 2, type: "say", say: "text", text: "done" },
		{ ts: 3, type: "say", say: "user_feedback", text: "continue" },
	]
	const sdkMessages = [
		{ role: "user", content: "start" },
		{ role: "assistant", content: "done" },
		{ role: "user", content: "continue" },
	]

	it("reads the live conversation of the active session", async () => {
		const readLiveMessages = vi.fn().mockResolvedValue(sdkMessages)
		const readMessages = vi.fn().mockResolvedValue([])
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => messages } },
			sessions: {
				assertTaskAvailable: vi.fn(),
				getActiveSession: () => ({
					sessionId: "task-a",
					sdkHost: {
						get: async () => ({
							metadata: { checkpoint: { history: [{ ref: "checkpoint-b", createdAt: 1, runCount: 2 }] } },
						}),
						readLiveMessages,
						readMessages,
					},
				}),
			},
		})

		await expect(SdkController.prototype.hasWorkspaceCheckpointForMessage.call(controller as never, 3)).resolves.toBe(true)
		await expect(SdkController.prototype.hasWorkspaceCheckpointForMessage.call(controller as never, 1)).resolves.toBe(false)
		expect(readLiveMessages).toHaveBeenCalledWith("task-a")
		expect(readMessages).not.toHaveBeenCalled()
	})

	it("agrees with editMessageAndRegenerate on which messages exist while the transcript lags", async () => {
		// The persisted transcript is written after Core reports the turn done,
		// so it can still lack the newest user message while its checkpoint exists.
		const readLiveMessages = vi.fn().mockResolvedValue(sdkMessages)
		const readMessages = vi.fn().mockResolvedValue(sdkMessages.slice(0, 2))
		const restore = vi.fn().mockRejectedValue(new Error("stop at restore"))
		const selection = { actProfileId: "Q" }
		const configuration = { actModeApiProvider: "anthropic" }
		const build = vi.fn(async () => ({ providerId: "anthropic", apiKey: "key", modelId: "model" }))
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => messages } },
			sessions: {
				assertTaskAvailable: vi.fn(),
				trackSessionStart: (operation: () => Promise<unknown>) => operation(),
				getActiveSession: () => ({
					sessionId: "task-a",
					apiSnapshot: { selection, configuration },
					isRunning: false,
					sdkHost: {
						get: async () => ({
							cwd: "C:/work",
							metadata: { checkpoint: { history: [{ ref: "checkpoint-b", createdAt: 1, runCount: 2 }] } },
						}),
						readLiveMessages,
						readMessages,
						restore,
					},
				}),
			},
			taskHistory: { findHistoryItem: async () => undefined },
			getWorkspaceRoot: async () => "C:/work",
			stateManager: { getGlobalSettingsKey: () => "act" },
			sessionConfigBuilder: { build },
			resolveContextMentions: async (text: string) => text,
		})

		await expect(SdkController.prototype.hasWorkspaceCheckpointForMessage.call(controller as never, 3)).resolves.toBe(true)
		await expect(
			SdkController.prototype.editMessageAndRegenerate.call(controller as never, {
				messageTs: 3,
				text: "continue, edited",
				restoreWorkspace: true,
			}),
		).rejects.toThrow("stop at restore")
		expect(build).toHaveBeenCalledWith(expect.objectContaining({ apiSelection: selection, apiConfiguration: configuration }))
		expect(restore).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "task-a", checkpointRunCount: 2 }))
		expect(readMessages).not.toHaveBeenCalled()
	})

	it("runs message edits and checkpoint restores inside a tracked session start", async () => {
		// Both read the mode setting and swap the session outside the rebuild
		// lock, so a mode toggle must be able to wait for them to finish.
		let tracking = false
		const trackedRestores: boolean[] = []
		const restore = vi.fn(async () => {
			trackedRestores.push(tracking)
			throw new Error("stop at restore")
		})
		const restoreActiveSession = vi.fn(async () => {
			trackedRestores.push(tracking)
			return {}
		})
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => messages } },
			sessions: {
				trackSessionStart: async (operation: () => Promise<unknown>) => {
					tracking = true
					try {
						return await operation()
					} finally {
						tracking = false
					}
				},
				restoreActiveSession,
				getActiveSession: () => ({
					sessionId: "task-a",
					isRunning: false,
					sdkHost: {
						get: async () => ({
							cwd: "C:/work",
							metadata: { checkpoint: { history: [{ ref: "checkpoint-b", createdAt: 1, runCount: 2 }] } },
						}),
						readLiveMessages: vi.fn().mockResolvedValue(sdkMessages),
						readMessages: vi.fn().mockResolvedValue(sdkMessages),
						restore,
					},
				}),
			},
			taskHistory: { findHistoryItem: async () => undefined },
			getWorkspaceRoot: async () => "C:/work",
			stateManager: { getGlobalSettingsKey: () => "act" },
			sessionConfigBuilder: { build: async () => ({ providerId: "anthropic", apiKey: "key", modelId: "model" }) },
			resolveContextMentions: async (text: string) => text,
			postStateToWebview: async () => undefined,
		})

		await expect(
			SdkController.prototype.editMessageAndRegenerate.call(controller as never, {
				messageTs: 3,
				text: "continue, edited",
				restoreWorkspace: true,
			}),
		).rejects.toThrow("stop at restore")
		await SdkController.prototype.restoreCheckpoint.call(controller as never, {
			checkpointRunCount: 2,
			restoreType: "workspace",
		})

		expect(trackedRestores).toEqual([true, true])
	})

	it("starts a conversation-only restore in the shared thread's current folder", async () => {
		const cwd = "/workspace/.worktrees/shared"
		const restoreActiveSession = vi.fn().mockRejectedValue(new Error("stop at restore"))
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => messages } },
			sessions: {
				trackSessionStart: (operation: () => Promise<unknown>) => operation(),
				restoreActiveSession,
				getActiveSession: () => ({ sessionId: "task-a", startConfig: { cwd }, sdkHost: {} }),
			},
			getWorkspaceRoot: async () => "/workspace",
			taskHistory: { findHistoryItem: async () => ({ id: "task-a", taskGroupId: "shared" }) },
			stateManager: { getGlobalSettingsKey: () => "act" },
			sessionConfigBuilder: { build: async (input: { cwd: string }) => ({ ...input, providerId: "openai" }) },
		})
		await expect(
			(controller as SdkController).restoreCheckpoint({ checkpointRunCount: 2, restoreType: "task" }),
		).rejects.toThrow("stop at restore")
		expect(restoreActiveSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd, start: expect.objectContaining({ config: expect.objectContaining({ cwd }) }) }),
		)
	})

	it("blocks workspace restore in the former task worktree after a thread is unfiled", async () => {
		const cwd = "/workspace/.worktrees/shared"
		const mapping = { threadId: taskWorktreeKey("shared"), taskGroupId: "shared", cwd, workspace: "/workspace", modules: [] }
		const restore = vi.fn().mockRejectedValue(new Error("files would be restored"))
		const restoreActiveSession = vi.fn().mockRejectedValue(new Error("files would be restored"))
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => messages } },
			threadWorktrees: {
				get: async () => undefined,
				workspaceRoute: async () => ({ home: "/workspace" }),
				removedWorkspace: async () => undefined,
				findByPath: async (folder: string) => (folder === cwd ? mapping : undefined),
			},
			sessions: {
				trackSessionStart: (operation: () => Promise<unknown>) => operation(),
				restoreActiveSession,
				getActiveSession: () => ({
					sessionId: "task-a",
					startConfig: { cwd },
					sdkHost: {
						get: async () => ({ cwd, metadata: { checkpoint: { history: [{ ref: "cp", runCount: 2 }] } } }),
						readLiveMessages: async () => sdkMessages,
						restore,
					},
				}),
			},
			taskHistory: { findHistoryItem: async () => ({ id: "task-a", cwdOnTaskInitialization: cwd }) },
			getWorkspaceRoot: async () => "/workspace",
			stateManager: { getGlobalSettingsKey: () => "act" },
			sessionConfigBuilder: { build: async () => ({ providerId: "openai" }) },
			resolveContextMentions: async (text: string) => text,
		})
		await expect((controller as SdkController).hasWorkspaceCheckpointForMessage(3)).resolves.toBe(false)
		await expect(
			(controller as SdkController).restoreCheckpoint({ checkpointRunCount: 2, restoreType: "workspace" }),
		).rejects.toThrow("shares a task worktree")
		await expect(
			(controller as SdkController).editMessageAndRegenerate({ messageTs: 3, text: "edited", restoreWorkspace: true }),
		).rejects.toThrow("shares a task worktree")
		expect(restore).not.toHaveBeenCalled()
		expect(restoreActiveSession).not.toHaveBeenCalled()
	})

	it("uses and disposes a temporary host for a history task", async () => {
		const tempHost = {
			get: vi.fn().mockResolvedValue({
				metadata: { checkpoint: { history: [{ ref: "checkpoint-a", createdAt: 1, runCount: 1 }] } },
			}),
			readMessages: vi.fn().mockResolvedValue(sdkMessages),
			dispose: vi.fn().mockRejectedValue(new Error("cleanup failed")),
		}
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => messages } },
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			createRemoteConfigAwareSessionHost: vi.fn().mockResolvedValue(tempHost),
		})

		await expect(SdkController.prototype.hasWorkspaceCheckpointForMessage.call(controller as never, 1)).resolves.toBe(true)
		expect(tempHost.get).toHaveBeenCalledWith("task-a")
		expect(tempHost.dispose).toHaveBeenCalledWith("workspaceCheckpointForMessage")
	})

	it("reports no checkpoint when the host cannot be read", async () => {
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => messages } },
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			createRemoteConfigAwareSessionHost: vi.fn().mockRejectedValue(new Error("host unavailable")),
		})

		await expect(SdkController.prototype.hasWorkspaceCheckpointForMessage.call(controller as never, 1)).resolves.toBe(false)
	})

	it("reports no checkpoint for messages that did not start a run", async () => {
		const answerMessages = [
			{ ts: 1, type: "say", say: "task", text: "start" },
			{ ts: 2, type: "ask", ask: "followup", text: "which file?" },
			{ ts: 3, type: "say", say: "user_feedback", text: "src/index.ts" },
		]
		const createRemoteConfigAwareSessionHost = vi.fn()
		const controller = controllerFixture({
			task: { taskId: "task-a", messageStateHandler: { getClineMessages: () => answerMessages } },
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			createRemoteConfigAwareSessionHost,
		})

		await expect(SdkController.prototype.hasWorkspaceCheckpointForMessage.call(controller as never, 3)).resolves.toBe(false)
		expect(createRemoteConfigAwareSessionHost).not.toHaveBeenCalled()
	})
})

describe("resolveWorkspaceManagerPaths", () => {
	it("returns the host's workspace folder paths, dropping blank entries", () => {
		expect(resolveWorkspaceManagerPaths(["/workspace", "  ", "/other"], "/Users/tester/Desktop")).toEqual([
			"/workspace",
			"/other",
		])
	})

	it("falls back to a single root when no workspace folder is open", () => {
		// Legacy-parity: an empty VS Code window must still yield a usable root
		// so @-mention file search doesn't fail with workspace_unavailable.
		expect(resolveWorkspaceManagerPaths([], "/Users/tester/Desktop")).toEqual(["/Users/tester/Desktop"])
		expect(resolveWorkspaceManagerPaths(undefined, "/Users/tester/Desktop")).toEqual(["/Users/tester/Desktop"])
		expect(resolveWorkspaceManagerPaths(["", "   "], "/Users/tester/Desktop")).toEqual(["/Users/tester/Desktop"])
	})

	it("prefers real workspace folders over the fallback", () => {
		expect(resolveWorkspaceManagerPaths(["/workspace"], "/Users/tester/Desktop")).toEqual(["/workspace"])
	})

	it("returns no roots when the fallback is also unavailable", () => {
		expect(resolveWorkspaceManagerPaths([], undefined)).toEqual([])
		expect(resolveWorkspaceManagerPaths([], "  ")).toEqual([])
	})
})

describe("starting a cloud task", () => {
	it("leaves the turn phase to the coordinator so a start cancelled during policy loading stays idle", async () => {
		const run = vi.fn(async () => undefined)
		const controller = {
			cloud: { beginCloudTask: vi.fn(() => run) },
			waitForInitialRemoteConfig: vi.fn(async () => undefined),
			turnStateTracker: { set: vi.fn() },
			messageTranslatorState: { clearTurnOutcome: vi.fn() },
		}

		await SdkController.prototype.initTask.call(controller as never, "prompt", undefined, undefined, undefined, undefined, {
			repoUrl: "https://github.com/cline/fixture",
		})

		expect(controller.cloud.beginCloudTask.mock.invocationCallOrder[0]).toBeLessThan(
			controller.waitForInitialRemoteConfig.mock.invocationCallOrder[0],
		)
		expect(run).toHaveBeenCalledOnce()
		expect(controller.turnStateTracker.set).not.toHaveBeenCalled()
		expect(controller.messageTranslatorState.clearTurnOutcome).not.toHaveBeenCalled()
	})
})

describe("cancelling a provisioning cloud task", () => {
	it("returns to the home view instead of offering Resume Task", async () => {
		const phases: string[] = []
		const controller = {
			turnStateTracker: { set: (phase: string) => phases.push(phase) },
			cloud: { cancelPendingStartFor: vi.fn(() => true) },
			clearTask: vi.fn(async () => phases.push("cleared")),
			taskControl: { cancelTask: vi.fn() },
		}

		await SdkController.prototype.cancelTask.call(controller as never)

		expect(phases).toEqual(["resumable", "cleared"])
		expect(controller.taskControl.cancelTask).not.toHaveBeenCalled()
	})

	it("cancels the pending cloud start when the user starts a new task", async () => {
		const cancelPendingStart = vi.fn(() => true)
		const controller = {
			turnStateTracker: { set: vi.fn() },
			cloud: { cancelPendingStart },
			taskControl: { clearTask: vi.fn(async () => undefined) },
			postStateToWebview: vi.fn(async () => undefined),
		}

		await SdkController.prototype.clearTask.call(controller as never)

		expect(cancelPendingStart).toHaveBeenCalledOnce()
		expect(controller.taskControl.clearTask).toHaveBeenCalledOnce()
	})
})

describe("getTaskHistory with Cloud Only", () => {
	function record(sessionId: string, updatedAt: number, executionTarget?: "cloud") {
		return {
			sessionId,
			prompt: `task ${sessionId}`,
			startedAt: new Date(updatedAt).toISOString(),
			updatedAt: new Date(updatedAt).toISOString(),
			metadata: executionTarget ? { executionTarget } : {},
		}
	}

	it("finds cloud tasks that sit behind a full page of newer local tasks", async () => {
		// 60 local tasks are newer than the 2 cloud tasks, so a page of 50 merged
		// records holds no cloud task at all.
		const history = [
			...Array.from({ length: 60 }, (_, i) => record(`local-${i}`, 2_000_000 - i)),
			record("ses-a", 1_000_000, "cloud"),
			record("ses-b", 999_999, "cloud"),
		]
		const listHistory = vi.fn(async ({ limit = history.length, offset = 0 }: { limit?: number; offset?: number }) =>
			history.slice(offset, offset + limit),
		)
		const controller = {
			task: undefined,
			taskHistory: { listHistory },
			cloud: { getCurrentTaskInfo: () => undefined },
			getWorkspaceRoot: async () => "/workspace",
		}

		const page = await SdkController.prototype.getTaskHistory.call(
			controller as never,
			GetTaskHistoryRequest.create({ cloudOnly: true, limit: 50, offset: 0 }),
		)

		expect(page.tasks.map((task) => task.id)).toEqual(["ses-a", "ses-b"])
		expect(page.hasMore).toBe(false)
	})

	it("pages the filtered cloud tasks, not the merged list", async () => {
		const history = [
			...Array.from({ length: 5 }, (_, i) => record(`local-${i}`, 2_000_000 - i)),
			...Array.from({ length: 3 }, (_, i) => record(`ses-${i}`, 1_000_000 - i, "cloud")),
		]
		const listHistory = vi.fn(async ({ limit = history.length, offset = 0 }: { limit?: number; offset?: number }) =>
			history.slice(offset, offset + limit),
		)
		const controller = {
			task: undefined,
			taskHistory: { listHistory },
			cloud: { getCurrentTaskInfo: () => undefined },
			getWorkspaceRoot: async () => "/workspace",
		}
		const page = (offset: number) =>
			SdkController.prototype.getTaskHistory.call(
				controller as never,
				GetTaskHistoryRequest.create({ cloudOnly: true, limit: 2, offset }),
			)

		const first = await page(0)
		const second = await page(2)

		expect(first.tasks.map((task) => task.id)).toEqual(["ses-0", "ses-1"])
		expect(first.hasMore).toBe(true)
		expect(second.tasks.map((task) => task.id)).toEqual(["ses-2"])
		expect(second.hasMore).toBe(false)
	})
})

describe("cloud tasks stay in the cloud", () => {
	const stateManager = { getGlobalSettingsKey: (key: string) => (key === "mode" ? "plan" : undefined) }

	it("refuses to rebuild a cloud task's conversation as a local session", async () => {
		const startNewSession = vi.fn()
		// The prototype supplies the private implementation the public method delegates to.
		const controller = controllerFixture({
			task: { taskId: "ses-cloud", messageStateHandler: { getClineMessages: () => [] } },
			sessions: {
				getActiveSession: () => undefined,
				startNewSession,
				trackSessionStart: (operation: () => Promise<unknown>) => operation(),
			},
			stateManager,
		})

		await expect(
			SdkController.prototype.editMessageAndRegenerate.call(controller as never, { messageTs: 1, text: "edited" }),
		).rejects.toThrow("not available for cloud tasks")
		expect(startNewSession).not.toHaveBeenCalled()
	})

	it("renders a displayed cloud task in Act while the saved local mode is Plan", () => {
		const mode = (taskId: string | undefined) =>
			SdkController.prototype["getDisplayedTaskMode"].call({
				task: taskId ? { taskId } : undefined,
				stateManager,
			} as never)

		expect(mode("ses-cloud")).toBe("act")
		expect(mode("local-task")).toBe("plan")
		expect(mode(undefined)).toBe("plan")
	})
})

describe("interject ordering", () => {
	it("refuses when focus moved off the thread the draft came from, so the draft goes back", async () => {
		const cancelTask = vi.fn()
		const controller = {
			task: { taskId: "other" },
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			taskControl: { cancelTask },
		}
		await expect(
			SdkController.prototype.interjectPrompt.call(controller as never, "Now", [], [], undefined, "parent"),
		).rejects.toThrow("switched threads")
		expect(cancelTask).not.toHaveBeenCalled()
	})

	it("never starts a model turn in an automation thread", async () => {
		const cancelTask = vi.fn()
		const controller = {
			task: { taskId: "auto-root" },
			automations: {},
			focusedAutomation: async () => ({ runId: "run-1", name: "ship" }),
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			taskControl: { cancelTask },
		}
		await expect(
			SdkController.prototype.interjectPrompt.call(controller as never, "Now", [], [], undefined, "auto-root"),
		).rejects.toThrow("never talks to a model")
		expect(cancelTask).not.toHaveBeenCalled()
	})

	it("hands an automation thread's send to its run even after focus moved on", async () => {
		const submitToRun = vi.fn(async () => {})
		const controller = {
			task: { taskId: "somewhere-else" },
			automationForThread: async (id: string) => (id === "auto-root" ? { runId: "run-1", name: "ship" } : undefined),
			automations: { runner: { submitToRun }, flushed: async () => {} },
		}
		expect(
			await SdkController.prototype.submitAutomationResponse.call(controller as never, "auto-root", { text: "More" }),
		).toBe(true)
		expect(submitToRun).toHaveBeenCalledWith("run-1", { text: "More" }, undefined, undefined)
	})

	it("looks a plain thread up in history once, not on every send", async () => {
		const findHistoryItem = vi.fn(async (id: string) => ({ id, task: id, ts: 1 }))
		const controller = {
			automationThreadStatuses: {},
			automations: { runner: { list: () => [] } },
			taskHistory: { findHistoryItem },
			plainThreads: new Set<string>(),
		}
		const lookup = (SdkController.prototype as never as Record<string, (id: string) => Promise<unknown>>).automationForThread
		for (let send = 0; send < 3; send++) expect(await lookup.call(controller, "plain")).toBeUndefined()
		expect(findHistoryItem).toHaveBeenCalledTimes(1)
	})

	it("waits for abort before sending the next turn with attachments", async () => {
		const order: string[] = []
		let releaseAbort: () => void = () => {}
		const controller = {
			task: { taskId: "parent" },
			sessions: { assertTaskAvailable: vi.fn(), getActiveSession: () => undefined },
			turnStateTracker: { set: vi.fn() },
			taskControl: {
				cancelTask: vi.fn(async (resume: boolean) => {
					expect(resume).toBe(false)
					order.push("abort")
					await new Promise<void>((resolve) => {
						releaseAbort = resolve
					})
				}),
			},
			askResponse: vi.fn(async () => {
				order.push("send")
			}),
		}
		const sending = SdkController.prototype.interjectPrompt.call(controller as never, "Now", ["image"], ["file"])
		expect(order).toEqual(["abort"])
		expect(controller.askResponse).not.toHaveBeenCalled()
		releaseAbort()
		await sending
		expect(order).toEqual(["abort", "send"])
		expect(controller.askResponse).toHaveBeenCalledWith("Now", ["image"], ["file"], undefined, undefined)
	})
})

describe("task session contexts", () => {
	it.each([false, true])("reconciles a background automation reply during startup, cancelled=%s", async (cancelled) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "cline-automation-start-"))
		type Context = {
			task: TaskProxy
			events: SdkSessionEventCoordinator
			cancelled: boolean
			messages: SdkMessageCoordinator
			watchdog: { stop: () => void }
		}
		const internals = SdkController.prototype as unknown as {
			getTaskSessionContext: (id: string) => Context
			startAutomationThread: (input: StartThreadInput) => Promise<string>
		}
		const controller = {
			getTaskSessionContext: internals.getTaskSessionContext,
			initTask: SdkController.prototype.initTask,
			startAutomationThread: internals.startAutomationThread,
			sessions: undefined! as SdkSessionLifecycle,
			automations: undefined! as AutomationsHost,
			task: { taskId: "other-focused-thread" },
			taskSessions: new Map<string, Context>(),
			homeContext: { translator: new MessageTranslatorState() },
			sessionEventStream: { emitSessionEvents: vi.fn() },
			stateManager: { getGlobalSettingsKey: () => undefined, getGlobalStateKey: () => undefined },
			taskHistory: {
				recordLastLine: vi.fn(async () => {}),
				markTaskActive: vi.fn(async () => {}),
			},
			postStateToWebview: vi.fn(async () => {}),
			completeNotebookTurn: vi.fn(async () => {}),
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			taskGroupStore: { getGroup: async () => ({ id: "group" }) },
			taskStart: { initTask: vi.fn() },
		}
		const sessions = new SdkSessionLifecycle({
			onStatusChange: (id, status) =>
				controller.automations.runner.threadStatusChanged(
					id,
					status,
					() => controller.taskSessions.get(id)?.task.messageStateHandler.getClineMessages() ?? [],
					() => controller.taskSessions.get(id)?.cancelled === true,
				),
		} as ConstructorParameters<typeof SdkSessionLifecycle>[0])
		controller.sessions = sessions
		// A real background session, with another thread still focused.
		const session = { sessionId: "background", isRunning: true, startConfig: { mode: "plan" } }
		;(sessions as unknown as { liveSessions: Map<string, unknown> }).liveSessions.set("background", session)
		const context = controller.getTaskSessionContext("background") as Context
		context.cancelled = cancelled
		const finish = async () => {
			for (const event of [
				{ type: "content_end", contentType: "text", text: "Plain Ask reply" },
				{ type: "done", reason: "completed", text: "", iterations: 1 },
			])
				await context.events.handleSessionEvent({
					type: "agent_event",
					payload: { sessionId: "background", event },
				} as never)
		}
		controller.taskStart.initTask.mockImplementation(async () => {
			// The turn can finish before the startup promise returns its thread id.
			await finish()
			return "background"
		})
		const host = new AutomationsHost({
			getWorkspaceRoot: () => root,
			getStorageDir: () => path.join(root, "storage"),
			createTask: async () => "group",
			findOrCreateTask: async () => "group",
			startThread: (input) => controller.startAutomationThread(input),
			readThreadState: (id) => ({
				status: sessions.sessionStatuses[id],
				messages: context.task.messageStateHandler.getClineMessages(),
				cancelled: context.cancelled,
			}),
			stopThread: async () => {},
			onRunsChanged: () => {},
		})
		controller.automations = host
		try {
			const saved = await host.store.save(
				{
					name: "quick-reply",
					title: "Quick reply",
					description: "Reply in Ask mode",
					arguments: [],
					steps: [
						{
							kind: "thread",
							id: "reply",
							title: "Reply",
							prompt: "Say hello",
							model: "",
							level: "",
							mode: "ask",
							worktree: false,
						},
					],
				},
				"workspace",
			)
			// The same trusted start-form entry point used by /name.
			await host.start("quick-reply", {}, { fingerprint: saved.fingerprint, taskGroupId: "group" })
			await vi.waitFor(() => expect(host.runner.list()[0].steps[0].threads[0].status).toBe(cancelled ? "waiting" : "done"))
			if (cancelled) {
				// A turn the user stopped waits for them, so the run says it's waiting.
				expect(host.runner.list()[0].status).toBe("waiting")
				context.cancelled = false
				sessions.setRunning(true, "background")
				await finish()
			}
			await vi.waitFor(() => expect(host.runner.list()[0].status).toBe("done"))
			expect(host.runner.list()[0].steps[0].threads[0].reply).toBe("Plain Ask reply")
			expect(controller.sessionEventStream.emitSessionEvents).not.toHaveBeenCalled()
		} finally {
			context.watchdog.stop()
			context.messages.dispose()
			await host.flushed()
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it.each([
		"streaming",
		"awaiting_approval",
	])("shows a retryable chat error for a silent %s turn with no decision", async (phase) => {
		vi.useFakeTimers()
		type Context = {
			task: TaskProxy
			turn: { set: (phase: string) => void; currentPhase: string }
			watchdog: { activity: () => void; stop: () => void }
			cancelled: boolean
		}
		const abort = vi.fn(async () => {})
		const controller = {
			task: { taskId: "stalled" },
			taskSessions: new Map<string, Context>(),
			homeContext: { translator: new MessageTranslatorState() },
			sessionEventStream: { emitSessionEvents: vi.fn() },
			stateManager: { getGlobalSettingsKey: () => undefined },
			sessions: {
				getSession: () => ({ isRunning: true, sdkHost: { abort } }),
				setStatus: vi.fn(),
				setRunning: vi.fn(),
			},
			taskHistory: {},
			postStateToWebview: vi.fn(async () => {}),
		}
		try {
			const factory = (SdkController.prototype as unknown as { getTaskSessionContext: (id: string) => Context })
				.getTaskSessionContext
			const context = factory.call(controller, "stalled")
			context.turn.set(phase)
			context.watchdog.activity()
			await vi.advanceTimersByTimeAsync(120_000)
			expect(context.turn.currentPhase).toBe("error")
			expect(context.task.messageStateHandler.getClineMessages()).toContainEqual(
				expect.objectContaining({
					ask: "api_req_failed",
					text: expect.stringContaining("Retry to continue"),
				}),
			)
			expect(abort).toHaveBeenCalledWith("stalled")
			expect(context.cancelled).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	it("isolates messages and approvals, streams only focus, and marks background asks waiting", async () => {
		type Context = { task: TaskProxy; interactions: SdkInteractionCoordinator; messages: SdkMessageCoordinator }
		const statuses: Record<string, string> = {}
		const stream = { emitSessionEvents: vi.fn() }
		const controller = {
			task: { taskId: "b" },
			taskSessions: new Map<string, Context>(),
			homeContext: { translator: new MessageTranslatorState() },
			sessionEventStream: stream,
			stateManager: { getGlobalSettingsKey: () => undefined },
			sessions: {
				assertTaskAvailable: vi.fn(),
				getSession: () => ({ isRunning: true }),
				setStatus: (id: string, status: string) => {
					statuses[id] = status
				},
			},
			taskHistory: {},
			postStateToWebview: vi.fn(async () => {}),
			diffEdits: { discardPreview: vi.fn() },
		}
		const factory = (SdkController.prototype as unknown as { getTaskSessionContext: (id: string) => Context })
			.getTaskSessionContext
		const a = factory.call(controller, "a")
		const b = factory.call(controller, "b")
		const answer = a.interactions.handleAskQuestion("Background question", [], {})
		await vi.waitFor(() => expect(statuses.a).toBe("waiting"))
		expect(a.task.messageStateHandler.getClineMessages()).toHaveLength(1)
		expect(b.task.messageStateHandler.getClineMessages()).toHaveLength(0)
		expect(stream.emitSessionEvents).not.toHaveBeenCalled()
		expect(b.interactions.resolvePendingAskQuestion("wrong session", b.interactions.getPendingDecision()?.id)).toBe(false)
		controller.task = { taskId: "a" }
		expect(a.interactions.resolvePendingAskQuestion("Answer", a.interactions.getPendingDecision()?.id)).toBe(true)
		await expect(answer).resolves.toBe("Answer")
		expect(statuses.a).toBe("running")
		expect(stream.emitSessionEvents).toHaveBeenCalledOnce()
	})
})

describe("child approval task ownership", () => {
	it("keeps concurrent approvals waiting on the background owner", async () => {
		type Context = { mode: "plan" | "act"; task: TaskProxy; interactions: SdkInteractionCoordinator }
		const statuses: Record<string, string> = {}
		let focusedMode = "plan"
		const stream = { emitSessionEvents: vi.fn() }
		const controller = controllerFixture({
			task: { taskId: "focused-act" },
			taskSessions: new Map<string, Context>(),
			homeContext: { translator: new MessageTranslatorState() },
			sessionEventStream: stream,
			stateManager: {
				getGlobalSettingsKey: (key: string) =>
					key === "mode" ? focusedMode : key === "autoApprovalSettings" ? { actions: { useMcp: false } } : undefined,
			},
			sessions: {
				assertTaskAvailable: vi.fn(),
				getSession: () => ({ isRunning: true }),
				setStatus: (id: string, status: string) => {
					statuses[id] = status
				},
			},
			taskHistory: {},
			postStateToWebview: vi.fn(async () => {}),
			diffEdits: { discardPreview: vi.fn() },
		})

		const factory = (SdkController.prototype as unknown as { getTaskSessionContext: (id: string) => Context })
			.getTaskSessionContext
		const owner = factory.call(controller, "background-ask")
		focusedMode = "act"
		const focus = factory.call(controller, "focused-act")
		const request = {
			agentId: "child",
			conversationId: "child-conversation",
			iteration: 1,
			toolCallId: "call-1",
			toolName: "s__write",
			input: {},
			policy: { autoApprove: false },
		}
		const first = owner.interactions.handleRequestToolApproval(request)
		const second = owner.interactions.handleRequestToolApproval({ ...request, toolCallId: "call-2" })
		await vi.waitFor(() => expect(statuses["background-ask"]).toBe("waiting"))
		expect(focus.task.messageStateHandler.getClineMessages()).toHaveLength(0)
		expect(stream.emitSessionEvents).not.toHaveBeenCalled()
		owner.interactions.resolvePendingToolApproval(
			undefined,
			"yesButtonClicked",
			undefined,
			undefined,
			owner.interactions.getPendingDecision()?.id,
		)
		await expect(first).resolves.toEqual({ approved: true })
		await vi.waitFor(() => expect(owner.task.messageStateHandler.getClineMessages()).toHaveLength(2))
		expect(statuses["background-ask"]).toBe("waiting")
		owner.interactions.resolvePendingToolApproval(
			undefined,
			"noButtonClicked",
			undefined,
			undefined,
			owner.interactions.getPendingDecision()?.id,
		)
		await expect(second).resolves.toMatchObject({ approved: false })
		expect(statuses["background-ask"]).toBe("running")
	})
})

describe("tool approval through a symlink", () => {
	type Context = { task: TaskProxy; interactions: SdkInteractionCoordinator }
	const roots: string[] = []

	afterEach(async () => {
		await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
	})

	async function approvalFixture(automation: boolean, autoApprovalSettings?: object) {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cline-symlink-approval-")))
		roots.push(root)
		const workspace = path.join(root, "ws")
		const worktree = path.join(workspace, ".worktrees", "step")
		const outside = path.join(root, "outside")
		await fs.mkdir(worktree, { recursive: true })
		await fs.mkdir(outside)
		await fs.writeFile(path.join(outside, "x.txt"), "outside\n")
		const cwd = automation ? worktree : workspace
		await fs.symlink(outside, path.join(cwd, "link"), "dir")
		const run = {
			status: "running",
			steps: [{ threads: [{ threadId: "thread", worktree: automation ? "step" : undefined, mode: "act" }] }],
		}
		const newSession = () => ({ isRunning: true, startConfig: { cwd } })
		const liveSessions = new Map([
			["thread", newSession()],
			["other", newSession()],
		])
		const outsideEditsApprovals = new WeakMap<object, string>()
		const diffEdits = new SdkDiffEditCoordinator({
			getCwd: async () => cwd,
			isBackgroundEditEnabled: () => true,
			isSessionVisible: () => false,
		})
		const controller = controllerFixture({
			task: { taskId: "thread" },
			taskSessions: new Map<string, Context>(),
			outsideEditsApprovals,
			homeContext: { translator: new MessageTranslatorState() },
			sessionEventStream: { emitSessionEvents: vi.fn() },
			stateManager: {
				getGlobalSettingsKey: (key: string) =>
					key === "autoApprovalSettings" ? (autoApprovalSettings ?? DEFAULT_AUTO_APPROVAL_SETTINGS) : undefined,
			},
			sessions: {
				assertTaskAvailable: vi.fn(),
				getSession: (id: string) => liveSessions.get(id),
				setStatus: vi.fn(),
			},
			lastKnownWorkspaceRoot: workspace,
			automations: { runner: { runForThread: () => (automation ? run : undefined) } },
			taskHistory: {},
			postStateToWebview: vi.fn(async () => {}),
			diffEdits,
		})
		const contextFor = (id: string) =>
			(controller as unknown as { getTaskSessionContext: (id: string) => Context }).getTaskSessionContext(id)
		const approve = (toolCallId: string, toolName: string, input: unknown, sessionId = "thread", agentId = "agent") =>
			contextFor(sessionId).interactions.handleRequestToolApproval({
				sessionId,
				agentId,
				conversationId: "conversation",
				iteration: 1,
				toolCallId,
				toolName,
				input,
				policy: { autoApprove: false },
			})
		return {
			context: contextFor("thread"),
			contextFor,
			approve,
			cwd,
			diffEdits,
			outside,
			controller: controller as SdkController,
			approvalId: () => outsideEditsApprovals.get(liveSessions.get("thread")!)!,
			resume: () => liveSessions.set("thread", newSession()),
		}
	}

	async function asks(context: Context, approval: Promise<{ approved: boolean }>) {
		await vi.waitFor(() => expect(context.interactions.getPendingDecision()).toBeDefined())
		context.interactions.resolvePendingToolApproval(
			undefined,
			"noButtonClicked",
			undefined,
			undefined,
			context.interactions.getPendingDecision()?.id,
		)
		return (await approval).approved
	}

	it.each([
		{ automation: true, label: "an automation step in its worktree" },
		{ automation: false, label: "a thread in the workspace" },
	])("asks before $label edits through a symlink that leaves its folder", async ({ automation }) => {
		const { context, approve, outside } = await approvalFixture(automation)
		await expect(approve("inside", "editor", { path: "feature.txt", new_text: "ok" })).resolves.toEqual({ approved: true })
		expect(await asks(context, approve("link", "editor", { path: "link/x.txt", new_text: "changed" }))).toBe(false)
		expect(
			await asks(
				context,
				approve("patch", "apply_patch", { input: "*** Begin Patch\n*** Add File: link/new.txt\n+x\n*** End Patch" }),
			),
		).toBe(false)
		expect(await asks(context, approve("absolute", "editor", { path: path.join(outside, "y.txt"), new_text: "y" }))).toBe(
			false,
		)
		expect(await fs.readFile(path.join(outside, "x.txt"), "utf8")).toBe("outside\n")
	})

	it("holds an automation step's reads to its worktree but leaves a workspace thread's reads to the toggle", async () => {
		const step = await approvalFixture(true)
		expect(await asks(step.context, step.approve("read", "read_files", { files: [{ path: "link/x.txt" }] }))).toBe(false)
		await expect(step.approve("read-in", "read_files", { files: [{ path: "README.md" }] })).resolves.toEqual({
			approved: true,
		})
		const thread = await approvalFixture(false)
		await expect(thread.approve("read", "read_files", { files: [{ path: "link/x.txt" }] })).resolves.toEqual({
			approved: true,
		})
	})

	it("still asks for workspace edits when Edit files is off", async () => {
		const settings = {
			...DEFAULT_AUTO_APPROVAL_SETTINGS,
			actions: { ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions, editFiles: false },
		}
		const { context, approve } = await approvalFixture(false, settings)
		expect(await asks(context, approve("inside", "editor", { path: "feature.txt", new_text: "ok" }))).toBe(false)
	})

	it("approves the current outside edit and queued and later writes, including a subagent's write", async () => {
		const { context, approve, cwd, diffEdits, outside, controller, approvalId } = await approvalFixture(false)
		const editInput = { path: "link/x.txt", old_text: "outside", new_text: "changed" }
		const edit = approve("link", "editor", editInput)
		await vi.waitFor(() =>
			expect(context.interactions.getPendingDecision()?.message.canApproveOutsideEditsForSession).toBe(true),
		)
		const decisionId = context.interactions.getPendingDecision()!.id
		const patchInput = { input: "*** Begin Patch\n*** Add File: link/new.txt\n+x\n*** End Patch" }
		const patch = approve("patch", "apply_patch", patchInput)

		await expect(controller.setOutsideEditsApproval("other", decisionId)).rejects.toThrow("no longer waiting")
		expect(approvalId()).toBeUndefined()
		await controller.setOutsideEditsApproval("thread", decisionId)
		expect(approvalId()).toBeTruthy()
		await expect(edit).resolves.toEqual({ approved: true })
		await expect(patch).resolves.toEqual({ approved: true })
		const toolContext = { agentId: "agent", iteration: 1, sessionId: "thread" }
		await diffEdits.executeEditorTool(editInput, cwd, { ...toolContext, toolCallId: "link" })
		await diffEdits.executeApplyPatchTool(patchInput, cwd, { ...toolContext, toolCallId: "patch" })
		expect(await fs.readFile(path.join(outside, "x.txt"), "utf8")).toBe("changed\n")
		expect(await fs.readFile(path.join(outside, "new.txt"), "utf8")).toBe("x")
		await expect(approve("child", "editor", { path: path.join(outside, "y.txt") }, "thread", "child")).resolves.toEqual({
			approved: true,
		})
		expect(context.interactions.getPendingDecision()).toBeUndefined()
	})

	it("keeps approval in the live session and asks again after Turn off or session replacement", async () => {
		const { context, contextFor, approve, controller, approvalId, resume } = await approvalFixture(false)
		const input = { path: "link/x.txt", new_text: "changed" }
		const grant = async (id: string) => {
			const result = approve(id, "editor", input)
			await vi.waitFor(() => expect(context.interactions.getPendingDecision()).toBeDefined())
			await controller.setOutsideEditsApproval("thread", context.interactions.getPendingDecision()!.id)
			expect((await result).approved).toBe(true)
		}
		await grant("grant")
		expect(await asks(contextFor("other"), approve("other", "editor", input, "other"))).toBe(false)
		const firstApprovalId = approvalId()
		await controller.setOutsideEditsApproval("thread", undefined, firstApprovalId)
		expect(await asks(context, approve("revoked", "editor", input))).toBe(false)

		await grant("grant-again")
		await controller.setOutsideEditsApproval("thread", undefined, firstApprovalId)
		await expect(approve("old-revoke", "editor", input)).resolves.toEqual({ approved: true })
		resume()
		expect(await asks(context, approve("resumed", "editor", input))).toBe(false)
	})

	it("keeps commands and in-folder edits subject to their own approval settings", async () => {
		const settings = {
			...DEFAULT_AUTO_APPROVAL_SETTINGS,
			actions: { ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions, editFiles: false, executeSafeCommands: false },
		}
		const { approve, context, controller, cwd, diffEdits, outside } = await approvalFixture(false, settings)
		const input = { path: "link/x.txt", new_text: "changed" }
		const edit = approve("external", "editor", input)
		await vi.waitFor(() =>
			expect(context.interactions.getPendingDecision()?.message.canApproveOutsideEditsForSession).toBe(true),
		)
		await controller.setOutsideEditsApproval("thread", context.interactions.getPendingDecision()!.id)
		await expect(edit).resolves.toEqual({ approved: true })
		await expect(approve("external-again", "editor", input)).resolves.toEqual({ approved: true })
		await fs.symlink(cwd, path.join(outside, "back"), "dir")
		expect(await asks(context, approve("back", "editor", { ...input, path: "link/back/x.txt" }))).toBe(false)
		await fs.unlink(path.join(cwd, "link"))
		await fs.symlink(cwd, path.join(cwd, "link"), "dir")
		await expect(
			diffEdits.executeEditorTool(input, cwd, {
				sessionId: "thread",
				agentId: "agent",
				iteration: 1,
				toolCallId: "external-again",
			}),
		).rejects.toThrow("now points inside the workspace")
		await fs.unlink(path.join(cwd, "link"))
		await fs.symlink(outside, path.join(cwd, "link"), "dir")
		const command = approve("command", "run_commands", { commands: ["touch link/command.txt"] })
		await vi.waitFor(() => expect(context.interactions.getPendingDecision()).toBeDefined())
		expect(context.interactions.getPendingDecision()?.message.canApproveOutsideEditsForSession).toBeUndefined()
		await expect(
			controller.setOutsideEditsApproval("thread", context.interactions.getPendingDecision()!.id),
		).rejects.toThrow()
		expect(await asks(context, command)).toBe(false)
		expect(await asks(context, approve("inside", "editor", { path: "x.txt", new_text: "changed" }))).toBe(false)
		expect(
			await asks(
				context,
				approve("mixed", "apply_patch", {
					input: "*** Begin Patch\n*** Add File: link/new.txt\n+x\n*** Add File: new.txt\n+y\n*** End Patch",
				}),
			),
		).toBe(false)
	})
})

describe("automation workspace fixes", () => {
	it("initializes git only in an open folder that isn't a repository yet", async () => {
		const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cline-git-init-")))
		const getWorkspacePaths = vi.fn(async () => ({ paths: [folder] }))
		const workspace = vi
			.spyOn(HostProvider, "workspace", "get")
			.mockReturnValue({ getWorkspacePaths } as unknown as typeof HostProvider.workspace)
		const availability = vi.fn(async (dir: string) =>
			(await fs.stat(path.join(dir, ".git")).catch(() => undefined))
				? { mode: "git", available: false, reason: "fatal: ambiguous argument 'HEAD': unknown revision" }
				: {
						mode: "git",
						available: false,
						reason: "fatal: not a git repository (or any of the parent directories): .git",
					},
		)
		const controller = controllerFixture({
			getWorkspaceRoot: async () => folder,
			sessions: { getSession: () => undefined },
			stateManager: { getWorkspaceStateKey: () => undefined },
			threadWorktrees: { availability },
		})
		const init = () =>
			(controller as unknown as SdkController).threadWorktreeAction({
				action: "initRepository",
				threadId: "",
				json: "",
				confirmed: false,
			})
		try {
			await init()
			const head = await fs.readFile(path.join(folder, ".git", "HEAD"), "utf8")
			// Already a repository: a second click changes nothing.
			await fs.writeFile(path.join(folder, ".git", "HEAD"), "ref: refs/heads/kept\n")
			await init()
			expect(head).toMatch(/^ref: /)
			expect(await fs.readFile(path.join(folder, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/kept\n")
			// No folder open: it says so instead of making the fallback folder a repository.
			getWorkspacePaths.mockResolvedValueOnce({ paths: [] })
			await expect(init()).rejects.toThrow("Open a folder first.")
		} finally {
			workspace.mockRestore()
			await fs.rm(folder, { recursive: true, force: true })
		}
	})
})

describe("aside session creation", () => {
	it("persists fork fields in Ask mode and keeps the parent focused without restoring files", async () => {
		const raw = [
			{ role: "user", content: "Parent question" },
			{ role: "assistant", content: "Answer" },
		]
		const visible = [{ ts: 10, type: "say", say: "task", text: "Parent question", sdkMessageIndex: 0 }]
		const task = createTaskProxy("parent", vi.fn(), vi.fn())
		task.messageStateHandler.addMessages(visible as never)
		const context = { mode: "act", task: createTaskProxy("aside", vi.fn(), vi.fn()), turn: { set: vi.fn() } }
		const host = { readLiveMessages: vi.fn(async () => raw), restore: vi.fn() }
		const controller = {
			stateManager: { getGlobalStateKey: () => undefined, getApiConfiguration: () => ({}) },
			task,
			taskSessions: new Map([["parent", { task }]]),
			sessionRebuilds: { runExclusive: async (run: () => Promise<void>) => run() },
			taskHistory: {
				findHistoryItem: async () => ({ id: "parent", task: "Parent question", cwdOnTaskInitialization: "/repo" }),
				updateTaskHistoryItem: vi.fn(async () => {}),
				getClineMessages: async () => visible,
			},
			sessions: {
				assertTaskAvailable: vi.fn(),
				getSession: () => ({ sdkHost: host }),
				startNewSession: vi.fn(async () => ({ startResult: { sessionId: "aside" } })),
				focusSession: vi.fn(),
				setRunning: vi.fn(),
			},
			sessionConfigBuilder: {
				build: vi.fn(async () => ({ providerId: "anthropic", modelId: "model", cwd: "/repo", mode: "plan" })),
			},
			getTaskSessionContext: () => context,
			postStateToWebview: vi.fn(async () => {}),
		}
		await expect(SdkController.prototype.forkTaskAt.call(controller as never, "parent", 10)).resolves.toBe("aside")
		expect(controller.sessions.startNewSession).toHaveBeenCalledWith(
			expect.objectContaining({
				initialMessages: [raw[0]],
				sessionMetadata: expect.objectContaining({ taskMode: "plan", parentTaskId: "parent", forkedAtTs: 10 }),
			}),
		)
		expect(controller.taskHistory.updateTaskHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({ parentTaskId: "parent", forkedAtTs: 10 }),
		)
		expect(context.mode).toBe("plan")
		expect(controller.sessions.focusSession).toHaveBeenCalledWith("parent")
		expect(controller.task).toBe(task)
		expect(host.restore).not.toHaveBeenCalled()
	})
})

describe("aside task membership", () => {
	const record = (id: string, metadata: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
		({
			sessionId: id,
			prompt: id,
			status: "completed",
			startedAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			isSubagent: false,
			metadata,
			...extra,
		}) as never

	function makeFilingController(records: unknown[]) {
		const stored = new Map<string, string | undefined>()
		const controller = {
			threadWorktrees: {
				exclusive: (action: () => Promise<unknown>) => action(),
				get: vi.fn(async () => undefined),
			},
			taskGroupStore: { getGroup: vi.fn(async (id: string) => ({ id })) },
			taskHistory: {
				listHistory: vi.fn(async () =>
					(records as { sessionId: string; metadata: Record<string, unknown> }[]).map((entry) =>
						stored.has(entry.sessionId)
							? { ...entry, metadata: { ...entry.metadata, taskGroupId: stored.get(entry.sessionId) ?? "" } }
							: entry,
					),
				),
				setTaskGroup: vi.fn(async (id: string, group: string | undefined) => void stored.set(id, group)),
			},
			sessionConfigChanges: { handleTaskGroupChanged: vi.fn() },
			postStateToWebview: vi.fn(async () => {}),
			fileThread: (SdkController.prototype as never as Record<string, unknown>).fileThread,
		}
		return { controller, stored }
	}
	const family = [
		record("parent"),
		record("aside", { parentTaskId: "parent", forkedAtTs: 1 }),
		record("nested", { parentTaskId: "aside", forkedAtTs: 2 }),
		record("agent", { parentTaskId: "parent" }, { isSubagent: true, parentSessionId: "parent" }),
		record("unrelated"),
		record("unrelatedAside", { parentTaskId: "unrelated" }),
	]

	it("filing, moving and unfiling a parent carries its asides, nested ones included", async () => {
		const { controller, stored } = makeFilingController(family)
		const call = (group: string) => SdkController.prototype.setThreadTaskGroup.call(controller as never, "parent", group)

		await call("A")
		expect(Object.fromEntries(stored)).toEqual({ parent: "A", aside: "A", nested: "A" })
		expect(controller.sessionConfigChanges.handleTaskGroupChanged.mock.calls.map(([id]) => id).sort()).toEqual([
			"aside",
			"nested",
			"parent",
		])

		await call("B")
		expect(Object.fromEntries(stored)).toEqual({ parent: "B", aside: "B", nested: "B" })

		await call("")
		expect(Object.fromEntries(stored)).toEqual({ parent: undefined, aside: undefined, nested: undefined })
		expect(controller.taskGroupStore.getGroup).toHaveBeenCalledTimes(2)
		expect(controller.postStateToWebview).toHaveBeenCalledTimes(3)
	})

	it("leaves a subagent record and unrelated threads alone", async () => {
		const { controller, stored } = makeFilingController(family)
		await SdkController.prototype.setThreadTaskGroup.call(controller as never, "parent", "A")
		expect(stored.has("agent")).toBe(false)
		expect(stored.has("unrelated")).toBe(false)
		expect(stored.has("unrelatedAside")).toBe(false)
	})

	it("picks up asides filed wrongly before: a stray task is overwritten with the parent's", async () => {
		const { controller, stored } = makeFilingController([
			record("parent", { taskGroupId: "A" }),
			record("aside", { parentTaskId: "parent", taskGroupId: "B" }),
		])
		await SdkController.prototype.setThreadTaskGroup.call(controller as never, "parent", "A")
		expect(stored.get("aside")).toBe("A")
	})

	it("a step moved on its own leaves its automation, so deleting or moving the automation no longer takes it", async () => {
		const { controller, stored } = makeFilingController([
			record("auto", { taskGroupId: "A", automation: { runId: "r", name: "x" } }),
			record("step", { taskGroupId: "A", parentTaskId: "auto", automationStep: { runId: "r", stepId: "s", specId: "s" } }),
			record("stepAside", { taskGroupId: "A", parentTaskId: "step", forkedAtTs: 1 }),
		])
		await SdkController.prototype.setThreadTaskGroup.call(controller as never, "step", "B")
		expect(Object.fromEntries(stored)).toEqual({ step: "B", stepAside: "B" })
		expect(controller.taskHistory.setTaskGroup.mock.calls).toEqual(
			expect.arrayContaining([
				["step", "B", { detachFromAutomation: true }],
				["stepAside", "B", { detachFromAutomation: false }],
			]),
		)
	})

	it("moving an automation thread keeps its steps attached", async () => {
		const { controller } = makeFilingController([
			record("auto", { taskGroupId: "A", automation: { runId: "r", name: "x" } }),
			record("step", { taskGroupId: "A", parentTaskId: "auto", automationStep: { runId: "r", stepId: "s", specId: "s" } }),
		])
		await SdkController.prototype.setThreadTaskGroup.call(
			{ ...controller, automations: { runner: { load: vi.fn(async () => {}), moveThread: vi.fn() } } } as never,
			"auto",
			"B",
		)
		expect(controller.taskHistory.setTaskGroup.mock.calls).toEqual(
			expect.arrayContaining([
				["auto", "B", { detachFromAutomation: false }],
				["step", "B", { detachFromAutomation: false }],
			]),
		)
	})

	it("filing an aside files the thread it was forked from, so the family never splits", async () => {
		const { controller, stored } = makeFilingController(family)
		await SdkController.prototype.setThreadTaskGroup.call(controller as never, "nested", "A")
		expect(Object.fromEntries(stored)).toEqual({ parent: "A", aside: "A", nested: "A" })
	})

	it("creating a task with a thread files its asides too", async () => {
		const { controller, stored } = makeFilingController(family)
		const createGroup = vi.fn(async () => ({ id: "NEW" }))
		await SdkController.prototype.createTaskGroup.call(
			{ ...controller, taskGroupStore: { ...controller.taskGroupStore, createGroup } } as never,
			{
				title: "T",
				tags: [],
				threadId: "parent",
			},
		)
		expect(Object.fromEntries(stored)).toEqual({ parent: "NEW", aside: "NEW", nested: "NEW" })
	})

	it("a new aside starts in its parent's task, even when the parent is a legacy aside stored unfiled", async () => {
		const items = new Map([
			["root", { id: "root", task: "Root", taskGroupId: "A", cwdOnTaskInitialization: "/repo" }],
			["legacy", { id: "legacy", task: "Legacy", parentTaskId: "root", cwdOnTaskInitialization: "/repo" }],
		])
		const visible = [{ ts: 10, type: "say", say: "task", text: "Q", sdkMessageIndex: 0 }]
		const task = createTaskProxy("legacy", vi.fn(), vi.fn())
		task.messageStateHandler.addMessages(visible as never)
		const context = { mode: "act", task: createTaskProxy("aside", vi.fn(), vi.fn()), turn: { set: vi.fn() } }
		const controller = {
			stateManager: { getGlobalStateKey: () => undefined, getApiConfiguration: () => ({}) },
			task,
			taskSessions: new Map([["legacy", { task }]]),
			sessionRebuilds: { runExclusive: async (run: () => Promise<void>) => run() },
			taskHistory: {
				findHistoryItem: async (id: string) => items.get(id),
				updateTaskHistoryItem: vi.fn(async () => {}),
				getClineMessages: async () => visible,
			},
			sessions: {
				assertTaskAvailable: vi.fn(),
				getSession: () => ({ sdkHost: { readLiveMessages: vi.fn(async () => [{ role: "user", content: "Q" }]) } }),
				startNewSession: vi.fn(async () => ({ startResult: { sessionId: "aside" } })),
				focusSession: vi.fn(),
				setRunning: vi.fn(),
			},
			sessionConfigBuilder: {
				build: vi.fn(async () => ({ providerId: "anthropic", modelId: "model", cwd: "/repo", mode: "plan" })),
			},
			getTaskSessionContext: () => context,
			postStateToWebview: vi.fn(async () => {}),
		}
		await SdkController.prototype.forkTaskAt.call(controller as never, "legacy", 10)
		expect(controller.sessions.startNewSession).toHaveBeenCalledWith(
			expect.objectContaining({ sessionMetadata: expect.objectContaining({ taskGroupId: "A", parentTaskId: "legacy" }) }),
		)
		expect(controller.taskHistory.updateTaskHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({ parentTaskId: "legacy", taskGroupId: "A" }),
		)
	})
})

describe("stopSubagent", () => {
	it("aborts the child run, marks it stopped, and emits an updated status row", async () => {
		const translator = new MessageTranslatorState()
		translator.addSpawnAgent("call-1", "research", "read")
		translator.addSpawnAgent("call-2", "write", "write")
		const statusTs = translator.getSpawnAgentStatusTs()
		const emitHookMessage = vi.fn()
		const stopSubagent = vi.fn(async () => true)
		const setSubagentCounts = vi.fn()
		const controller = {
			taskSessions: new Map([["task-1", { translator, messages: { emitHookMessage } }]]),
			sessions: {
				assertTaskAvailable: vi.fn(),
				getSession: () => ({ sessionId: "task-1", sdkHost: { stopSubagent } }),
				setSubagentCounts,
			},
			postStateToWebview: vi.fn(async () => {}),
		}

		await expect(SdkController.prototype.stopSubagent.call(controller as never, "task-1", `${statusTs}:1`)).resolves.toBe(
			true,
		)

		expect(stopSubagent).toHaveBeenCalledWith("task-1", "call-1")
		expect(translator.getSpawnAgent("call-1")?.status).toBe("stopped")
		expect(translator.getSpawnAgent("call-2")?.status).toBe("running")
		const emitted = emitHookMessage.mock.calls[0][0]
		expect(emitted.ts).toBe(statusTs)
		expect(emitted.say).toBe("subagent")
		expect(emitted.partial).toBe(true)
		expect(JSON.parse(emitted.text).items.map((i: { status: string }) => i.status)).toEqual(["stopped", "running"])
		expect(setSubagentCounts).toHaveBeenCalledWith("task-1", { total: 2, live: 1 })
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("stops one saved child so the parent's spawn wait resolves and siblings keep running", async () => {
		// Real per-call abort registry from core; each controller stands in for one in-flight spawn_agent call.
		const runtime = Object.create(LocalRuntimeHost.prototype)
		const handles = new Map<string, AbortController>()
		runtime.subAgentAbortHandles = handles
		const spawnWait = (toolCallId: string) => {
			const controller = new AbortController()
			handles.set(`root:${toolCallId}`, controller)
			const result = new Promise<string>((resolve) =>
				controller.signal.addEventListener("abort", () => resolve("Stopped by user before finishing."), { once: true }),
			)
			return { controller, result }
		}
		const first = spawnWait("call-1")
		const second = spawnWait("call-2")
		const parentTranslator = new MessageTranslatorState()
		parentTranslator.addSpawnAgent("call-1", "research", "read")
		parentTranslator.addSpawnAgent("call-2", "audit", "read")
		const clearPending = vi.fn()
		const abort = vi.fn()
		const child = (id: string, toolCallId: string, agentId: string) => ({
			id,
			ts: 1,
			task: id,
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			isSubagent: true,
			parentTaskId: "root",
			runtimeOwnerTaskId: "root",
			agentId,
			spawnToolCallId: toolCallId,
		})
		const controller = {
			subagentThreads: new Map([
				["child-1", child("child-1", "call-1", "agent-1")],
				["child-2", child("child-2", "call-2", "agent-2")],
			]),
			taskSessions: new Map([["root", { translator: parentTranslator, interactions: { clearPending } }]]),
			sessions: {
				getSession: () => ({
					sessionId: "root",
					sdkHost: { abort, stopSubagent: (id: string, call: string) => runtime.abortSubAgent(id, call) },
				}),
			},
			postStateToWebview: vi.fn(async () => {}),
		}

		await expect(SdkController.prototype.stopSubagent.call(controller as never, "root", "child-1")).resolves.toBe(true)

		await expect(first.result).resolves.toBe("Stopped by user before finishing.")
		expect(second.controller.signal.aborted).toBe(false)
		expect(abort).not.toHaveBeenCalled()
		expect(clearPending).toHaveBeenCalledWith("Subagent stopped", "agent-1")
		expect(parentTranslator.getSpawnAgent("call-1")?.status).toBe("stopped")
		expect(parentTranslator.getSpawnAgent("call-2")?.status).toBe("running")

		// Stop all is one stop per running child; an already-stopped child is a no-op.
		await expect(SdkController.prototype.stopSubagent.call(controller as never, "root", "child-2")).resolves.toBe(true)
		await expect(second.result).resolves.toBe("Stopped by user before finishing.")
		handles.delete("root:call-1")
		await expect(SdkController.prototype.stopSubagent.call(controller as never, "root", "child-1")).resolves.toBe(false)
		expect(abort).not.toHaveBeenCalled()
	})

	it("returns false for stale chips, unknown tasks, or missing abort support", async () => {
		const translator = new MessageTranslatorState()
		translator.addSpawnAgent("call-1", "research", "read")
		const statusTs = translator.getSpawnAgentStatusTs()
		const stopSubagent = vi.fn(async () => true)
		const controller = {
			taskSessions: new Map([["task-1", { translator, messages: { emitHookMessage: vi.fn() } }]]),
			sessions: {
				assertTaskAvailable: vi.fn(),
				getSession: () => ({ sessionId: "task-1", sdkHost: { stopSubagent } }),
				setSubagentCounts: vi.fn(),
			},
			postStateToWebview: vi.fn(async () => {}),
		}

		await expect(SdkController.prototype.stopSubagent.call(controller as never, "task-1", "999:1")).resolves.toBe(false)
		await expect(SdkController.prototype.stopSubagent.call(controller as never, "task-1", `${statusTs}:9`)).resolves.toBe(
			false,
		)
		await expect(SdkController.prototype.stopSubagent.call(controller as never, "gone", `${statusTs}:1`)).resolves.toBe(false)
		expect(stopSubagent).not.toHaveBeenCalled()
	})
})

describe("task deletion fence", () => {
	it.each([
		"askResponse",
		"showTaskWithId",
		"forkTaskAt",
		"interjectPrompt",
	] as const)("rejects %s for a deleting task", async (method) => {
		const controller = {
			task: { taskId: "deleting" },
			sessions: {
				assertTaskAvailable: vi.fn(() => {
					throw new Error("Task is being deleted")
				}),
			},
		}
		await expect(Reflect.apply(SdkController.prototype[method], controller, ["deleting", 10])).rejects.toThrow(
			"Task is being deleted",
		)
		expect(controller.sessions.assertTaskAvailable).toHaveBeenCalledWith("deleting")
	})
})

describe("deleting the open thread", () => {
	const proto = SdkController.prototype as unknown as {
		openThreadClosedBy: (ids: readonly string[]) => Promise<unknown>
	}
	/** Stands in for a Controller whose delete clears the open task the way beforeDeleteSession does. */
	function makeController(options: {
		openId?: string
		items?: Record<string, { id: string; taskGroupId?: string; parentTaskId?: string; isSubagent?: boolean }>
		subagentThreads?: Map<string, unknown>
		clearsTask?: boolean
	}) {
		const controller: Record<string, unknown> = {
			task: options.openId ? { taskId: options.openId } : undefined,
			subagentThreads: options.subagentThreads ?? new Map(),
			taskSessions: new Map(),
			deletedOpenThread: undefined,
			openThreadClosedBy: proto.openThreadClosedBy,
			taskHistory: {
				findHistoryItem: async (id: string) => options.items?.[id],
				deleteTasksFromState: vi.fn(async () => {
					if (options.clearsTask !== false) controller.task = undefined
					return []
				}),
			},
		}
		return controller
	}
	const remove = (controller: Record<string, unknown>, ids: string[]) =>
		SdkController.prototype.deleteTasksFromState.call(controller as never, ids)

	it("records the open thread and its task so the webview can leave it", async () => {
		const controller = makeController({ openId: "t1", items: { t1: { id: "t1", taskGroupId: "g1" } } })
		await remove(controller, ["t1"])
		expect(controller.deletedOpenThread).toEqual({ id: "t1", taskGroupId: "g1", seq: 1 })
	})

	it("bumps seq on every such delete", async () => {
		const controller = makeController({ openId: "t1", items: { t1: { id: "t1" }, t2: { id: "t2" } } })
		await remove(controller, ["t1"])
		controller.task = { taskId: "t2" }
		await remove(controller, ["t2"])
		expect(controller.deletedOpenThread).toEqual({ id: "t2", taskGroupId: undefined, seq: 2 })
	})

	it("records nothing when a different thread is deleted", async () => {
		const controller = makeController({ openId: "t1", items: { t1: { id: "t1", taskGroupId: "g1" } }, clearsTask: false })
		await remove(controller, ["other"])
		expect(controller.deletedOpenThread).toBeUndefined()
	})

	it("records nothing when no thread is open", async () => {
		const controller = makeController({})
		await remove(controller, ["t1"])
		expect(controller.deletedOpenThread).toBeUndefined()
	})

	it("records an open subagent thread when its owning parent is deleted, filed under the parent's task", async () => {
		const child = { id: "child", parentTaskId: "parent", isSubagent: true }
		const controller = makeController({
			openId: "child",
			subagentThreads: new Map([["child", child]]),
			items: { child, parent: { id: "parent", taskGroupId: "g9" } },
		})
		await remove(controller, ["parent"])
		expect(controller.deletedOpenThread).toEqual({ id: "child", taskGroupId: "g9", seq: 1 })
	})

	it("resolves a live subagent's task through its runtime owner when it has no history row", async () => {
		const child = { id: "child", parentTaskId: "ancestor", runtimeOwnerTaskId: "owner", isSubagent: true }
		const controller = makeController({
			openId: "child",
			subagentThreads: new Map([["child", child]]),
			items: { owner: { id: "owner", taskGroupId: "g9" } },
		})
		await remove(controller, ["owner"])
		expect(controller.deletedOpenThread).toEqual({ id: "child", taskGroupId: "g9", seq: 1 })
	})

	it("keeps the event sequence unchanged when deleting another thread later", async () => {
		const controller = makeController({ openId: "t1", items: { t1: { id: "t1" } }, clearsTask: false })
		controller.deletedOpenThread = { id: "older", seq: 5 }
		await remove(controller, ["other"])
		expect(controller.deletedOpenThread).toEqual({ id: "older", seq: 5 })
	})

	it("records nothing when the delete left the thread open", async () => {
		const controller = makeController({ openId: "t1", items: { t1: { id: "t1" } }, clearsTask: false })
		await remove(controller, ["t1"])
		expect(controller.deletedOpenThread).toBeUndefined()
	})
})

describe("task configuration races", () => {
	it("uses live selection when history was read before a picker change inside the transition lock", async () => {
		const controller = Object.create(SdkController.prototype)
		const profiles = ["P", "Q"].map((id) => ({ id, name: id, provider: "openai", modelId: id }))
		const globals: Record<string, unknown> = { apiConfigProfiles: profiles, askProfileId: "P", actProfileId: "P" }
		const config: Record<string, unknown> = { actModeReasoningEffort: "low" }
		const context = {
			mode: "act",
			apiSelection: { actProfileId: "P", actModeReasoningEffort: "low" },
			task: createTaskProxy("live", vi.fn(), vi.fn()),
		}
		Object.assign(controller, {
			stateManager: {
				getGlobalStateKey: (key: string) => globals[key],
				getGlobalSettingsKey: () => "act",
				getApiConfiguration: () => config,
				setGlobalStateBatch: (updates: object) => Object.assign(globals, updates),
				setApiConfiguration: (updates: object) => Object.assign(config, updates),
				getSecretForKey: () => undefined,
				listSecretStorageKeys: () => [],
			},
			taskSessions: new Map([["live", context]]),
			sessions: { getSession: () => ({}) },
			taskHistory: { setTaskApiSelection: vi.fn(async () => {}) },
		})
		const stale = { id: "live", apiSelection: { actProfileId: "P", actModeReasoningEffort: "low" } }
		const control = new SdkTaskControlCoordinator({
			taskHistory: { findHistoryItem: async () => stale },
			sessions: {},
			clearTaskSettings: async () => {},
			rebuilds: {
				runTaskTransition: async (run: () => Promise<void>) => {
					// A picker change lands after history lookup but before focus restoration.
					context.apiSelection = { actProfileId: "Q", actModeReasoningEffort: "high" }
					await run()
				},
			},
			focusLiveTask: (_id: string, item: unknown) => {
				controller.restoreTaskApiSelection(item, "act")
				return true
			},
			postStateToWebview: async () => {},
		} as never)
		await control.showTaskWithId("live")
		expect(globals.actProfileId).toBe("P")
		expect(config.actModeReasoningEffort).toBe("low")
		expect(context.apiSelection).toEqual({ actProfileId: "Q", actModeReasoningEffort: "high" })
	})

	it("keeps pending picker changes separate from the live selection and posts the live build snapshot", async () => {
		const controller = Object.create(SdkController.prototype)
		const selection = { askProfileId: "P", actProfileId: "P", actModeReasoningEffort: "low" }
		const context = { apiSelection: selection, pendingApiSelection: undefined as TaskApiSelection | undefined }
		const task = { taskId: "live", messageStateHandler: { getClineMessages: () => [] } }
		Object.defineProperty(controller, "task", { value: task, writable: true })
		const session = {
			sessionId: "live",
			apiSnapshot: {
				selection,
				configuration: { actModeApiProvider: "openai", actModeOpenAiModelId: "p-model", actModeReasoningEffort: "low" },
			},
			sdkHost: { pendingPrompts: async () => [] },
		}
		Object.assign(controller, {
			task,
			taskSessions: new Map([["live", context]]),
			getTaskSessionContext: () => context,
			stateManager: {
				getGlobalStateKey: (key: string) =>
					key === "apiConfigProfiles"
						? ["P", "Q"].map((id) => ({ id, name: id, provider: "openai", modelId: `${id.toLowerCase()}-model` }))
						: "Q",
				getApiConfiguration: () => ({ actModeReasoningEffort: "high" }),
				getGlobalSettingsKey: () => undefined,
				listSecretStorageKeys: () => [],
				getSecretForKey: () => undefined,
				getRemoteConfigSettings: () => ({}),
				setGlobalState: vi.fn(),
			},
			providerChanges: { handleApiConfigurationChanged: vi.fn() },
			sessions: { getSession: () => session, getActiveSession: () => session, sessionStatuses: {} },
			foregroundCommands: { isRunning: false },
			ensureWorkspaceManager: async () => undefined,
			taskHistory: { listHistory: async () => [] },
			turnStateTracker: { get: () => undefined },
			messageTranslatorState: { getMinter: () => ({ epoch: 1, nextSeq: () => 1 }) },
		})
		context.pendingApiSelection = { ...selection, actProfileId: "Q", actModeReasoningEffort: "high" }
		buildBaseStateMock.mockResolvedValueOnce({
			taskHistory: [],
			mode: "act",
			actProfileId: "Q",
			apiConfiguration: { actModeReasoningEffort: "high" },
		} as never)
		const state = await controller.getStateToPostToWebview()
		expect(state.actProfileId).toBe("Q")
		expect(state.apiConfiguration).toMatchObject({ actModeReasoningEffort: "high" })
		expect(state.apiConfiguration.actModeOpenAiModelId).toBeUndefined()
		expect(state.composerApiSelection).toMatchObject({ actProfileId: "Q", actModeReasoningEffort: "high" })
		expect(state.composerApiConfiguration).toMatchObject({ actModeOpenAiModelId: "q-model", actModeReasoningEffort: "high" })
		expect(state.focusedSessionModels.act).toEqual({
			profileId: "P",
			provider: "openai",
			modelId: "p-model",
			reasoningEffort: "low",
		})
		// A background profile edit cannot change the displayed live model on refocus.
		controller.stateManager.getApiConfiguration = () => ({ actModeOpenAiModelId: "edited-p-model" })
		buildBaseStateMock.mockResolvedValueOnce({
			taskHistory: [],
			mode: "act",
			actProfileId: "Q",
			apiConfiguration: { actModeOpenAiModelId: "edited-p-model" },
		} as never)
		const editedState = await controller.getStateToPostToWebview()
		expect(editedState.focusedSessionModels.act.modelId).toBe("p-model")
		// An armed next-message pick is what the composer shows, until its message has gone.
		const pick = { modelId: "next", levelId: "high" }
		const armed = { current: pick as typeof pick | undefined }
		controller.configuredNextMessageSelections = { peek: () => armed.current }
		const base = { taskHistory: [], mode: "act", apiConfiguration: {} } as never
		buildBaseStateMock.mockResolvedValueOnce(base)
		const armedState = await controller.getStateToPostToWebview()
		expect(armedState.composerNextMessageOnly).toBe(true)
		expect(armedState.composerApiSelection.modelSelectionV1.act).toEqual(pick)
		armed.current = undefined
		buildBaseStateMock.mockResolvedValueOnce(base)
		expect((await controller.getStateToPostToWebview()).composerNextMessageOnly).toBe(false)
	})

	it("commits mode and selection for a history-only chat after switching completes", async () => {
		const context = { mode: "plan" }
		const controller = {
			task: { taskId: "history" },
			getTaskSessionContext: () => context,
			sessions: { getSession: () => undefined },
			stateManager: { getGlobalSettingsKey: () => "act" },
			mode: { togglePlanActMode: vi.fn(async () => false) },
			recordTaskApiSelection: vi.fn(),
			taskHistory: { setTaskMode: vi.fn(async () => {}) },
		}
		await SdkController.prototype.togglePlanActMode.call(controller as never, "act")
		expect(context.mode).toBe("act")
		expect(controller.recordTaskApiSelection).toHaveBeenCalledWith("history")
		expect(controller.taskHistory.setTaskMode).toHaveBeenCalledWith("history", "act")
		expect(controller.taskHistory.setTaskMode.mock.invocationCallOrder[0]).toBeGreaterThan(
			controller.mode.togglePlanActMode.mock.invocationCallOrder[0],
		)
	})

	it("does not mutate the live mode snapshot before a failed rebuild", async () => {
		const session = { startConfig: { mode: "plan" } }
		const context = { mode: "plan" }
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const controller = {
			task: { taskId: "live" },
			getTaskSessionContext: () => context,
			sessions: { getSession: () => session },
			mode: {
				togglePlanActMode: async () => {
					await gate
					return false
				},
			},
		}
		const switchMode = SdkController.prototype.togglePlanActMode.call(controller as never, "act")
		expect(session.startConfig.mode).toBe("plan")
		expect(context.mode).toBe("plan")
		release()
		await switchMode
		expect(session.startConfig.mode).toBe("plan")
		expect(context.mode).toBe("plan")
	})
})

describe("subagent thread routing", () => {
	const route = (controller: unknown, event: import("@cline/core").CoreSessionEvent): boolean =>
		Reflect.apply(Reflect.get(SdkController.prototype, "handleSubagentEvent"), controller, [event])

	it("retains independent live transcripts for two children and links their spawn calls", () => {
		const parentTranslator = new MessageTranslatorState()
		parentTranslator.addSpawnAgent("spawn-a", "Report A")
		parentTranslator.addSpawnAgent("spawn-b", "Report B")
		const contexts = new Map<
			string,
			{ translator: MessageTranslatorState; messages: SdkMessageCoordinator; turn: { set: ReturnType<typeof vi.fn> } }
		>()
		const childTasks = new Map<string, TaskProxy>()
		const controller = {
			subagentThreads: new Map(),
			taskSessions: new Map([["parent", { translator: parentTranslator }]]),
			sessions: { getSession: () => ({}), setStatus: vi.fn() },
			taskHistory: { invalidateMetadataHistoryCache: vi.fn() },
			postStateToWebview: vi.fn(async () => {}),
			getTaskSessionContext: (id: string) => {
				if (!contexts.has(id)) {
					const task = createTaskProxy(
						id,
						async () => {},
						async () => {},
					)
					childTasks.set(id, task)
					const append = (messages: import("@shared/ExtensionMessage").ClineMessage[]) =>
						task.messageStateHandler.addMessages(messages)
					contexts.set(id, {
						translator: new MessageTranslatorState(),
						messages: { appendMessages: append, appendAndEmit: append } as unknown as SdkMessageCoordinator,
						turn: { set: vi.fn() },
					})
				}
				return contexts.get(id)!
			},
		}
		for (const child of ["a", "b"]) {
			expect(
				route(controller, {
					type: "subagent",
					payload: {
						sessionId: "parent",
						childSessionId: `parent__${child}`,
						agentId: child,
						parentAgentId: "lead",
						toolCallId: `spawn-${child}`,
						prompt: `Report ${child.toUpperCase()}`,
						access: "read",
						status: "running",
					},
				}),
			).toBe(true)
			route(controller, {
				type: "agent_event",
				payload: {
					sessionId: "parent",
					event: {
						type: "content_start",
						agentId: child,
						parentAgentId: "lead",
						contentType: "text",
						text: `Report from ${child}`,
					} as import("@cline/core").AgentEvent,
				},
			})
		}
		expect(parentTranslator.getSpawnAgent("spawn-a")?.childSessionId).toBe("parent__a")
		expect(
			childTasks
				.get("parent__a")
				?.messageStateHandler.getClineMessages()
				.map((message) => message.text),
		).toEqual(["Report A", "Report from a"])
		expect(
			childTasks
				.get("parent__b")
				?.messageStateHandler.getClineMessages()
				.map((message) => message.text),
		).toEqual(["Report B", "Report from b"])
	})

	it("forwards only the selected child's approval to the parent's queue and blocks followups", async () => {
		const resolvePendingToolApproval = vi.fn()
		const child = { parentTaskId: "parent", agentId: "a" }
		const parent = {
			interactions: {
				getPendingDecision: vi.fn(() => ({ id: "decision-a", kind: "approval" })),
				resolvePendingToolApproval,
			},
		}
		const controller = {
			task: { taskId: "child", taskState: { askResponse: "yesButtonClicked" } },
			subagentThreads: new Map([["child", child]]),
			taskSessions: new Map([["parent", parent]]),
			postStateToWebview: vi.fn(async () => {}),
		}
		await SdkController.prototype.askResponse.call(controller as never, undefined, undefined, undefined, "decision-a")
		expect(parent.interactions.getPendingDecision).toHaveBeenCalledWith("a")
		expect(resolvePendingToolApproval).toHaveBeenCalledWith(undefined, "yesButtonClicked", undefined, undefined, "decision-a")
		controller.task.taskState.askResponse = "messageResponse"
		await expect(SdkController.prototype.askResponse.call(controller as never, "Follow up")).rejects.toThrow("read-only")
		expect(resolvePendingToolApproval).toHaveBeenCalledTimes(1)
	})

	it("publishes a newer streaming phase when a child's projected approval resolves", async () => {
		const translator = new MessageTranslatorState()
		const minter = translator.getMinter()
		const task = createTaskProxy("child", vi.fn(), vi.fn())
		const ask = { ts: 5, type: "ask", ask: "tool", text: "{}" } as const
		let pending = true
		const controller = {
			task,
			subagentThreads: new Map([
				["child", { id: "child", task: "Report", ts: 1, isSubagent: true, parentTaskId: "parent", agentId: "a" }],
			]),
			taskSessions: new Map<string, unknown>([
				["child", {}],
				[
					"parent",
					{ interactions: { getPendingDecision: () => (pending ? { message: ask, kind: "approval" } : undefined) } },
				],
			]),
			stateManager: { getGlobalSettingsKey: () => undefined, getRemoteConfigSettings: () => ({}), setGlobalState: vi.fn() },
			foregroundCommands: { isRunning: false },
			ensureWorkspaceManager: async () => undefined,
			taskHistory: {
				listHistory: async () => [
					{ sessionId: "parent", prompt: "Parent", startedAt: "2026-10-01T00:00:00Z" },
					{
						sessionId: "child",
						prompt: "Report",
						startedAt: "2026-10-01T00:00:00Z",
						parentSessionId: "parent",
						isSubagent: true,
					},
				],
			},
			sessions: { getActiveSession: () => undefined, sessionStatuses: { child: "running" } },
			messageTranslatorState: translator,
			turnStateTracker: { get: () => ({ phase: "streaming", seq: 1 }) },
		}
		buildBaseStateMock.mockResolvedValueOnce({ taskHistory: [], clineMessages: [] } as never)
		const waiting = await SdkController.prototype.getStateToPostToWebview.call(controller as never)
		expect(waiting.turnState?.phase).toBe("awaiting_approval")
		pending = false
		buildBaseStateMock.mockResolvedValueOnce({ taskHistory: [], clineMessages: [] } as never)
		const streaming = await SdkController.prototype.getStateToPostToWebview.call(controller as never)
		expect(streaming.turnState?.phase).toBe("streaming")
		expect(streaming.turnState!.seq).toBeGreaterThan(waiting.turnState!.seq)
		expect(streaming.subagentView?.pendingDecision).toBeUndefined()
		expect(minter.seq).toBeGreaterThan(streaming.turnState!.seq)
	})

	it("stops the selected child by its saved spawn call without aborting its parent", async () => {
		const stopSubagent = vi.fn(async () => true)
		const controller = {
			subagentThreads: new Map([["child", { parentTaskId: "parent", spawnToolCallId: "spawn-a" }]]),
			taskSessions: new Map([["parent", { translator: new MessageTranslatorState() }]]),
			sessions: { getSession: () => ({ sdkHost: { stopSubagent } }) },
			postStateToWebview: vi.fn(async () => {}),
		}
		await expect(SdkController.prototype.stopSubagent.call(controller as never, "parent", "child")).resolves.toBe(true)
		expect(stopSubagent).toHaveBeenCalledWith("parent", "spawn-a")
	})
})

describe("nested subagent conversation parents", () => {
	it.each(["live", "reopened"])("keeps nested children in %s state when A is focused and B returns to A", async (source) => {
		const a = {
			id: "root__a",
			task: "A",
			ts: 2,
			isSubagent: true,
			parentTaskId: "root",
			runtimeOwnerTaskId: "root",
			agentId: "a",
		}
		const b = {
			id: "root__b",
			task: "B",
			ts: 3,
			isSubagent: true,
			parentTaskId: a.id,
			runtimeOwnerTaskId: "root",
			agentId: "b",
		}
		const records = [
			{ sessionId: "root", prompt: "Root", startedAt: "2026-10-01T00:00:00Z" },
			...(source === "reopened"
				? [a, b].map((child) => ({
						sessionId: child.id,
						prompt: child.task,
						startedAt: "2026-10-01T00:00:01Z",
						isSubagent: true,
						parentSessionId: "root",
						agentId: child.agentId,
						metadata: { immediateParentSessionId: child.parentTaskId },
					}))
				: []),
		]
		const controller = {
			task: createTaskProxy(a.id, vi.fn(), vi.fn()),
			// Reverse insertion order to cover live children before their parents.
			subagentThreads: new Map(
				source === "live"
					? [
							[b.id, b],
							[a.id, a],
						]
					: [[a.id, a]],
			),
			taskSessions: new Map<string, unknown>([["root", { interactions: { getPendingDecision: () => undefined } }]]),
			stateManager: { getGlobalSettingsKey: () => undefined, getRemoteConfigSettings: () => ({}), setGlobalState: vi.fn() },
			foregroundCommands: { isRunning: false },
			ensureWorkspaceManager: async () => undefined,
			taskHistory: { listHistory: async () => records },
			sessions: { getActiveSession: () => undefined, sessionStatuses: { [b.id]: "waiting" } },
			messageTranslatorState: new MessageTranslatorState(),
			turnStateTracker: { get: () => ({ phase: "streaming", seq: 1 }) },
		}
		const state = await SdkController.prototype.getStateToPostToWebview.call(controller as never)
		expect(state.currentTaskItem?.id).toBe(a.id)
		expect(state.taskHistory.map((item) => item.id)).toEqual(expect.arrayContaining(["root", a.id, b.id]))
		expect(state.taskHistory.filter((item) => item.id === a.id)).toHaveLength(1)
		expect(state.sessionStatuses?.[b.id]).toBe("waiting")
		controller.task = createTaskProxy(b.id, vi.fn(), vi.fn())
		controller.subagentThreads.set(b.id, b)
		const childState = await SdkController.prototype.getStateToPostToWebview.call(controller as never)
		expect(childState.subagentView?.parentTaskId).toBe(a.id)
		expect(childState.taskHistory.filter((item) => item.id === a.id)).toHaveLength(1)
	})

	it("links B in A's translator, streams into B, and routes B's approval and Stop through root", async () => {
		const rootTranslator = new MessageTranslatorState()
		rootTranslator.addSpawnAgent("spawn-a", "A")
		const aTranslator = new MessageTranslatorState()
		aTranslator.addSpawnAgent("spawn-b", "B")
		const resolvePendingToolApproval = vi.fn()
		const clearPending = vi.fn()
		const stopSubagent = vi.fn(async () => true)
		const root = {
			translator: rootTranslator,
			interactions: {
				getPendingDecision: () => ({ id: "b-approval", kind: "approval" }),
				resolvePendingToolApproval,
				clearPending,
			},
		}
		const aTask = createTaskProxy("root__a", vi.fn(), vi.fn())
		const bTask = createTaskProxy("root__b", vi.fn(), vi.fn())
		const context = (task: TaskProxy, translator: MessageTranslatorState) => ({
			translator,
			messages: {
				appendMessages: (messages: import("@shared/ExtensionMessage").ClineMessage[]) =>
					task.messageStateHandler.addMessages(messages),
				appendAndEmit: (messages: import("@shared/ExtensionMessage").ClineMessage[]) =>
					task.messageStateHandler.addMessages(messages),
			},
			turn: { set: vi.fn() },
		})
		const contexts = new Map<string, unknown>([
			["root", root],
			["root__a", context(aTask, aTranslator)],
			["root__b", context(bTask, new MessageTranslatorState())],
		])
		const threads = new Map<string, import("@shared/HistoryItem").HistoryItem>()
		const controller = {
			task: bTask,
			taskSessions: contexts,
			subagentThreads: threads,
			sessions: {
				getSession: (id: string) => (id === "root" ? { sdkHost: { stopSubagent } } : undefined),
				setStatus: vi.fn(),
			},
			taskHistory: { invalidateMetadataHistoryCache: vi.fn() },
			postStateToWebview: vi.fn(async () => {}),
			getTaskSessionContext: (id: string) => contexts.get(id),
		}
		const route = (event: import("@cline/core").CoreSessionEvent) =>
			Reflect.apply(Reflect.get(SdkController.prototype, "handleSubagentEvent"), controller, [event])
		for (const [agentId, parentAgentId] of [
			["a", "lead"],
			["b", "a"],
		])
			route({
				type: "subagent",
				payload: {
					sessionId: "root",
					childSessionId: `root__${agentId}`,
					agentId,
					parentAgentId,
					toolCallId: `spawn-${agentId}`,
					prompt: agentId,
					access: "read",
					status: "running",
				},
			})
		expect(threads.get("root__b")).toMatchObject({ parentTaskId: "root__a", runtimeOwnerTaskId: "root" })
		expect(aTranslator.getSpawnAgent("spawn-b")?.childSessionId).toBe("root__b")
		expect(rootTranslator.getSpawnAgent("spawn-b")).toBeUndefined()
		route({
			type: "agent_event",
			payload: {
				sessionId: "root",
				event: {
					type: "content_start",
					agentId: "b",
					parentAgentId: "a",
					contentType: "text",
					text: "Nested report",
				} as import("@cline/core").AgentEvent,
			},
		})
		expect(bTask.messageStateHandler.getClineMessages().at(-1)?.text).toBe("Nested report")
		expect(aTask.messageStateHandler.getClineMessages().filter((message) => message.say !== "subagent")).toHaveLength(1)
		bTask.taskState.askResponse = "yesButtonClicked"
		await SdkController.prototype.askResponse.call(controller as never, undefined, undefined, undefined, "b-approval")
		expect(resolvePendingToolApproval).toHaveBeenCalledWith(undefined, "yesButtonClicked", undefined, undefined, "b-approval")
		await expect(SdkController.prototype.stopSubagent.call(controller as never, "root__a", "root__b")).resolves.toBe(true)
		expect(stopSubagent).toHaveBeenCalledWith("root", "spawn-b")
		expect(clearPending).toHaveBeenCalledWith("Subagent stopped", "b")
	})
})

it("marks live descendants stopped with a clear status when their root runtime is replaced", () => {
	const task = createTaskProxy("root__b", vi.fn(), vi.fn())
	const clearPending = vi.fn()
	const context = {
		translator: new MessageTranslatorState(),
		messages: {
			appendMessages: (messages: import("@shared/ExtensionMessage").ClineMessage[]) =>
				task.messageStateHandler.addMessages(messages),
		},
		turn: { set: vi.fn() },
	}
	const controller = {
		taskSessions: new Map([["root", { interactions: { clearPending } }]]),
		subagentThreads: new Map([
			["root__b", { id: "root__b", parentTaskId: "root__a", runtimeOwnerTaskId: "root" }],
			["other__c", { id: "other__c", parentTaskId: "other", runtimeOwnerTaskId: "other" }],
		]),
		sessions: { sessionStatuses: { root__b: "waiting", other__c: "running" }, setStatus: vi.fn() },
		getTaskSessionContext: () => context,
		postStateToWebview: vi.fn(async () => {}),
	}
	Reflect.apply(Reflect.get(SdkController.prototype, "handleParentSessionReplaced"), controller, ["root"])
	expect(clearPending).toHaveBeenCalledWith("Parent session replaced")
	expect(task.messageStateHandler.getClineMessages()).toMatchObject([
		{ say: "error", text: "Subagent stopped because its parent session was rebuilt." },
	])
	expect(controller.sessions.setStatus).toHaveBeenCalledWith("root__b", "error")
	expect(controller.sessions.setStatus).toHaveBeenCalledWith("root", "done")
})

describe("task notebook fix round", () => {
	it("uses the parent's group for an aside in timeline and history search, whatever the aside stores", () => {
		const controller = Object.create(SdkController.prototype)
		const parent = { id: "parent", taskGroupId: "A" }
		const aside = { id: "aside", parentTaskId: "parent" }
		const child = { id: "child", isSubagent: true, runtimeOwnerTaskId: "aside" }
		const byId = new Map([parent, aside, child].map((item) => [item.id, item]))
		expect(controller.effectiveTaskGroupId(aside, byId)).toBe("A")
		expect(controller.effectiveTaskGroupId(child, byId)).toBe("A")
		byId.set("aside", { ...aside, taskGroupId: "B" } as typeof aside)
		expect(controller.effectiveTaskGroupId(byId.get("aside"), byId)).toBe("A")
		expect(controller.effectiveTaskGroupId(child, byId)).toBe("A")
		byId.set("parent", { id: "parent" } as typeof parent)
		expect(controller.effectiveTaskGroupId(byId.get("aside"), byId)).toBeUndefined()
	})

	it("emits a review card for every pending group owned by an aside", async () => {
		const controller = Object.create(SdkController.prototype)
		const aside = { id: "aside", parentTaskId: "parent", taskGroupId: "B" }
		const reviews = ["A", "B"].map((groupId) => ({
			groupId,
			revision: `r-${groupId}`,
			changes: [{ op: "create", slug: "plan", name: "Plan", description: "", content: groupId }],
		}))
		controller.taskHistory = { findHistoryItem: vi.fn(async () => aside), saveNotebookChangesMessage: vi.fn() }
		controller.notebookStore = { listPending: vi.fn(async () => reviews), reviewDiffs: vi.fn(async (review) => review) }
		let ts = 10
		const emitHookMessage = vi.fn()
		controller.getTaskSessionContext = vi.fn(() => ({
			task: { messageStateHandler: { getClineMessages: () => [{ ts: 1, type: "say", say: "task" }] } },
			messages: { emitHookMessage },
			translator: { nextTs: () => ++ts },
		}))
		await controller.emitNotebookChanges("aside")
		expect(controller.notebookStore.listPending).toHaveBeenCalledWith("aside")
		expect(emitHookMessage.mock.calls.map(([message]) => JSON.parse(message.text))).toEqual(
			reviews.map((review) => ({
				taskGroupId: review.groupId,
				revision: review.revision,
				threadId: "aside",
				status: "pending",
				changes: review.changes,
				turns: 1,
			})),
		)
	})

	it("moves an unanswered review row to the newest turn, and updates it in place otherwise", async () => {
		const controller = Object.create(SdkController.prototype)
		const changes = [{ op: "create", slug: "plan", name: "Plan", description: "", content: "v2" }]
		const earlier = {
			ts: 5,
			type: "say",
			say: "notebook_changes",
			sdkMessageIndex: 3,
			text: JSON.stringify({ taskGroupId: "A", threadId: "t", revision: "r1", status: "pending", changes }),
		}
		let messages: unknown[] = [{ ts: 1, type: "say", say: "task" }, earlier]
		let review = { groupId: "A", revision: "r2", changes }
		controller.taskHistory = { findHistoryItem: vi.fn(async () => ({ id: "t" })), saveNotebookChangesMessage: vi.fn() }
		controller.notebookStore = { listPending: vi.fn(async () => [review]), reviewDiffs: vi.fn(async (pending) => pending) }
		controller.postStateToWebview = vi.fn()
		let ts = 10
		const emitHookMessage = vi.fn()
		const removeMessage = vi.fn()
		controller.getTaskSessionContext = vi.fn(() => ({
			task: { messageStateHandler: { getClineMessages: () => messages } },
			messages: { emitHookMessage, removeMessage },
			translator: { nextTs: () => ++ts },
		}))
		await controller.emitNotebookChanges("t", { newTurn: true })
		// r2 staged more in a later turn: the old row goes away and one row at the end carries both turns.
		expect(removeMessage).toHaveBeenCalledWith(5)
		expect(emitHookMessage.mock.calls[0][0].ts).toBe(11)
		expect(JSON.parse(emitHookMessage.mock.calls[0][0].text)).toMatchObject({ revision: "r2", turns: 2 })

		// A refresh after a user action (the revision changed too) keeps the row where it is.
		messages = [{ ts: 1, type: "say", say: "task" }, earlier]
		review = { groupId: "A", revision: "r3", changes }
		await controller.emitNotebookChanges("t")
		expect(removeMessage).toHaveBeenCalledTimes(1)
		expect(emitHookMessage.mock.calls[1][0]).toMatchObject({ ts: 5, sdkMessageIndex: 3 })
	})

	it("refreshes branch on focus or HEAD events and posts only changes", async () => {
		const git = await import("@/utils/git-worktree")
		const getBranch = vi.spyOn(git, "getCurrentBranch").mockResolvedValue("new-branch")
		try {
			const controller = Object.create(SdkController.prototype)
			controller.getWorkspaceRoot = vi.fn(async () => "/workspace")
			controller.currentBranchCache = { cwd: "/workspace", branch: "old-branch", at: Date.now() }
			controller.postStateToWebview = vi.fn()
			await controller.refreshCurrentBranch()
			expect(controller.currentBranchCache.branch).toBe("new-branch")
			expect(controller.postStateToWebview).toHaveBeenCalledTimes(1)
			await controller.refreshCurrentBranch()
			expect(getBranch).toHaveBeenCalledTimes(2)
			expect(controller.postStateToWebview).toHaveBeenCalledTimes(1)
			controller.isDisposed = true
			await controller.refreshCurrentBranch()
			expect(getBranch).toHaveBeenCalledTimes(2)
		} finally {
			getBranch.mockRestore()
		}
	})
})

it("settles only the addressed group's row, live while anything is still staged", async () => {
	const controller = Object.create(SdkController.prototype)
	const plan = { op: "create", slug: "plan", name: "Plan", description: "", content: "Reviewed" }
	const other = { ...plan, slug: "other", name: "Other" }
	const messages = ["A", "B"].map((taskGroupId, index) => ({
		ts: index + 1,
		type: "say",
		say: "notebook_changes",
		sdkMessageIndex: 10,
		text: JSON.stringify({
			taskGroupId,
			threadId: "thread",
			revision: `r-${taskGroupId}`,
			status: "pending",
			changes: [plan, other],
		}),
	}))
	const emitHookMessage = vi.fn()
	let pending: unknown = { groupId: "A", revision: "r-A2", changes: [other] }
	controller.taskHistory = { saveNotebookChangesMessage: vi.fn() }
	controller.notebookStore = { readPendingReview: vi.fn(async () => pending), reviewDiffs: vi.fn(async (review) => review) }
	controller.getTaskSessionContext = vi.fn(() => ({
		task: { messageStateHandler: { getClineMessages: () => messages } },
		messages: { emitHookMessage },
		translator: { nextTs: () => 3 },
	}))
	await controller.settleNotebookReview("thread", "A", { kept: [plan] })
	const live = emitHookMessage.mock.calls[0][0]
	expect(live.ts).toBe(1)
	expect(JSON.parse(live.text)).toMatchObject({ status: "pending", revision: "r-A2", kept: [{ slug: "plan" }] })
	expect(JSON.parse(live.text).kept[0].content).toBeUndefined()

	messages[0] = { ...messages[0], text: live.text }
	pending = undefined
	await controller.settleNotebookReview("thread", "A", { dropped: [other] })
	const resolved = emitHookMessage.mock.calls[1][0]
	expect(resolved.ts).toBe(1)
	expect(JSON.parse(resolved.text)).toMatchObject({
		taskGroupId: "A",
		status: "applied",
		appliedSlugs: ["plan"],
		dropped: [{ slug: "other" }],
	})
	expect(JSON.parse(messages[1].text).status).toBe("pending")
})

it("saves the final kind when a staged skill is kept as a workflow", async () => {
	const controller = Object.create(SdkController.prototype)
	const change = {
		op: "create",
		slug: "skill-deploy",
		name: "deploy",
		description: "Deploy",
		content: "Steps",
		skill: { kind: "skill", scope: "global" },
	}
	const message = {
		ts: 1,
		type: "say",
		say: "notebook_changes",
		text: JSON.stringify({
			taskGroupId: SKILL_DRAFTS_ID,
			threadId: "thread",
			revision: "r1",
			status: "pending",
			changes: [change],
		}),
	}
	const saveNotebookChangesMessage = vi.fn()
	controller.taskHistory = { saveNotebookChangesMessage }
	controller.notebookStore = { readPendingReview: vi.fn(async () => undefined) }
	controller.getTaskSessionContext = vi.fn(() => ({
		task: { messageStateHandler: { getClineMessages: () => [message] } },
		messages: { emitHookMessage: vi.fn() },
	}))
	await controller.settleNotebookReview("thread", SKILL_DRAFTS_ID, {
		kept: [{ ...change, skill: { kind: "workflow", scope: "workspace", baseContent: "omit from summary" } }],
	})
	const { kept } = JSON.parse(saveNotebookChangesMessage.mock.calls[0][1].text)
	expect(kept[0].skill).toEqual({ kind: "workflow", scope: "workspace" })
})

it("refuses task worktree mutations from another workspace", async () => {
	const mapping = {
		threadId: taskWorktreeKey("task"),
		taskGroupId: "task",
		workspace: "/workspace-a",
		cwd: "/workspace-a/.worktrees/task",
		modules: [],
	}
	const bring = vi.fn()
	const controller = controllerFixture({
		threadWorktrees: { get: async () => mapping, bring },
		getWorkspaceRoot: async () => "/workspace-b",
		stateManager: { getWorkspaceStateKey: () => undefined },
	})
	await expect(
		controller.threadWorktreeAction({ action: "bring", taskGroupId: "task", threadId: "", json: "", confirmed: false }),
	).rejects.toThrow("Open the task's workspace")
	expect(bring).not.toHaveBeenCalled()
})

for (const mode of ["git", "mm"] as const) {
	it.skipIf(mode === "mm" && !hasRealMm)(
		`${mode}: Remove retires the local idle runtime and records the original workspace`,
		async () => {
			const temp = await fs.mkdtemp(path.join(os.tmpdir(), "cline-controller-remove-"))
			try {
				const { manager, workspace } = await worktreeProject(temp, mode)
				const mapping = await manager.create("idle", "Idle", workspace)
				let resident = { isRunning: false, cwd: mapping.cwd } as { isRunning: boolean; cwd: string } | undefined
				const release = vi.fn()
				const workspaceNotices = new Map<string, string>()
				const controller = controllerFixture({
					threadWorktrees: manager,
					getWorkspaceRoot: async () => workspace,
					taskHistory: { findHistoryItem: async () => undefined },
					stateManager: { getWorkspaceStateKey: () => undefined },
					sessions: {
						getSession: () => resident,
						beginTaskDeletion: () => release,
						removeSession: vi.fn(async () => {
							await fs.access(mapping.cwd)
							resident = undefined
						}),
					},
					resolveSlashCommands: async (text: string) => text,
					resolveReferenceMentions: async (text: string) => text,
					workspaceNotices,
					seenWorktreeRemovals: new Map<string, number>(),
					sessionWorktrees: new Map(),
				})
				const result = await SdkController.prototype.threadWorktreeAction.call(controller as never, {
					action: "remove",
					threadId: "idle",
					json: "",
					confirmed: false,
				})
				expect(resident).toBeUndefined()
				expect(result.message).toContain("next turn runs in your workspace")
				expect(release).toHaveBeenCalledOnce()
				const resolveWorkspace = Reflect.get(SdkController.prototype, "resolveSessionWorkspace")
				expect(await resolveWorkspace.call(controller, "idle")).toBe(workspace)
				expect(workspaceNotices.get("idle")).toContain(workspace)
				workspaceNotices.clear()
				await resolveWorkspace.call(controller, "idle")
				expect(workspaceNotices.size).toBe(0)
				const relative = mode === "mm" ? "api/file.txt" : "file.txt"
				await fs.writeFile(path.join(workspace, relative), "Original workspace context\n")
				const resolveMentions = Reflect.get(SdkController.prototype, "resolveContextMentions")
				expect(await resolveMentions.call(controller, `@/${relative}`, "idle")).toContain("Original workspace context")
			} finally {
				await fs.rm(temp, { recursive: true, force: true })
			}
		},
		60_000,
	)
}

describe("thread reference authorization", () => {
	function referenceController() {
		const controller = Object.create(SdkController.prototype)
		Object.defineProperty(controller, "task", { value: { taskId: "current" } })
		controller.referencedThreads = new Map<string, Set<string>>()
		controller.resolveSlashCommands = async (text: string) => text
		controller.resolveAllowListOwner = async (id: string) => id
		controller.taskHistory = {
			findHistoryItem: vi.fn(async (id: string) => ({ id, title: `Title ${id}`, task: id })),
			addReferencedThreads: vi.fn(async () => {}),
		}
		return controller
	}
	const resolve = (controller: object, text: string, provenance?: ComposerProvenance) =>
		Reflect.get(SdkController.prototype, "resolveContextMentions").call(
			controller,
			text,
			undefined,
			provenance,
		) as Promise<string>

	it("never authorizes a thread id that only appears in a walkthrough note's hunk", async () => {
		const controller = referenceController()
		// What WalkthroughService.sendNotes sends: quoted hunks, no composer provenance.
		const notes = "> src/a.ts\n> +see thread:9_secret for details\n\nPlease explain this."
		expect(await resolve(controller, notes)).toBe(notes)
		expect(controller.referencedThreads.size).toBe(0)
		expect(controller.taskHistory.addReferencedThreads).not.toHaveBeenCalled()
	})

	it("never authorizes a thread id that only appears in a quote chip", async () => {
		const controller = referenceController()
		const message = "> **Assistant**\n> the old plan lives in thread:9_secret\n\nWhat do you think?"
		expect(await resolve(controller, message, { authorizedThreadIds: [] })).toBe(message)
		expect(controller.referencedThreads.size).toBe(0)
	})

	it("authorizes only the thread ids the user picked, not other thread: text in the message", async () => {
		const controller = referenceController()
		const message = "> quoted thread:9_secret\n\ncompare with thread:1_picked"
		const resolved = await resolve(controller, message, { authorizedThreadIds: ["1_picked"] })
		expect(resolved).toContain('<thread_reference id="1_picked"')
		expect(resolved).toContain("quoted thread:9_secret")
		expect([...(controller.referencedThreads.get("current") ?? [])]).toEqual(["1_picked"])
	})

	it("ignores thread: text that Add to Cline or a restored draft put in the composer when nothing was picked", async () => {
		const controller = referenceController()
		const message = "from the editor: thread:9_secret"
		expect(await resolve(controller, message, undefined)).toBe(message)
		expect(controller.referencedThreads.size).toBe(0)
	})

	it("authorizes a picked thread that exists even when its token is not in the final text", async () => {
		const controller = referenceController()
		expect(await resolve(controller, "no token here", { authorizedThreadIds: ["1_picked"] })).toBe("no token here")
		expect([...(controller.referencedThreads.get("current") ?? [])]).toEqual(["1_picked"])
	})

	it("does not authorize a picked id that is not a known thread", async () => {
		const controller = referenceController()
		controller.taskHistory.findHistoryItem = vi.fn(async () => undefined)
		const message = "see thread:7_gone"
		expect(await resolve(controller, message, { authorizedThreadIds: ["7_gone"] })).toBe(message)
		expect(controller.referencedThreads.size).toBe(0)
	})
})

function controllerFixture<T extends object>(properties: T): T & SdkController {
	return Object.defineProperties(Object.create(SdkController.prototype), Object.getOwnPropertyDescriptors(properties))
}

it("sends a side thread's first message when saving its automatic title fails", async () => {
	const side = { id: "side", parentTaskId: "main", task: "Forked message" }
	const updateTaskHistoryItem = vi.fn().mockRejectedValue(new Error("disk unavailable"))
	const askResponse = vi.fn().mockResolvedValue(undefined)
	const controller = controllerFixture({
		task: { taskId: side.id },
		taskHistory: { findHistoryItem: async () => side, updateTaskHistoryItem },
		askResponse,
	})
	await (controller as SdkController).sendToSideThread(side.id, "How does this work?")
	expect(updateTaskHistoryItem).toHaveBeenCalledWith({ ...side, task: "How does this work?" })
	expect(askResponse).toHaveBeenCalledWith("How does this work?", undefined, undefined, undefined, undefined)
})

describe("explicit thread edits", () => {
	it("binds agent tag edits to the originating thread and refreshes the live view", async () => {
		const editThreadTags = vi.fn().mockResolvedValue(undefined)
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)
		const controller = controllerFixture({ taskHistory: { editThreadTags }, postStateToWebview })
		const resolve = (
			SdkController.prototype as unknown as {
				resolveThreadTags: (id?: string) => import("./task-groups/thread-tags-tool").ThreadTagsContext | undefined
			}
		).resolveThreadTags
		const side = resolve.call(controller, "side")!
		const main = resolve.call(controller, "main")!
		expect(resolve.call(controller)).toBeUndefined()
		const edits = { add: [{ kind: "label" as const, value: "release-5" }], remove: [] }
		await side.update(edits)
		expect(editThreadTags).toHaveBeenLastCalledWith("side", edits)
		await main.update(edits)
		expect(editThreadTags).toHaveBeenLastCalledWith("main", edits)
		expect(postStateToWebview).toHaveBeenCalledTimes(2)
		expect(postStateToWebview).toHaveBeenLastCalledWith(true)
	})

	it.each([
		["settle", "toggleTaskSettled", (controller: SdkController) => controller.toggleTaskSettled("thread")],
		["stash", "toggleTaskStashed", (controller: SdkController) => controller.toggleTaskStashed("thread")],
		["rename", "renameTask", (controller: SdkController) => controller.renameTask("thread", "New title")],
		["tags", "setThreadTags", (controller: SdkController) => controller.setThreadTags("thread", [], [])],
	] as const)("reports a %s conflict and refreshes the saved thread", async (_action, method, edit) => {
		const showMessage = vi.fn<typeof HostProvider.window.showMessage>().mockResolvedValue({})
		const window = vi
			.spyOn(HostProvider, "window", "get")
			.mockReturnValue({ showMessage } as unknown as typeof HostProvider.window)
		const conflict = new Error("The thread changed in another window. Try again.")
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)
		const controller = controllerFixture({
			taskHistory: { [method]: vi.fn().mockRejectedValue(conflict) },
			postStateToWebview,
		})
		try {
			await expect(edit(controller as SdkController)).rejects.toBe(conflict)
			expect(showMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: ShowMessageType.ERROR, message: conflict.message }),
			)
			expect(postStateToWebview).toHaveBeenCalledWith(true)
		} finally {
			window.mockRestore()
		}
	})
})

describe("task timeline history", () => {
	it("includes unpersisted background threads and subagents, and follows moves", async () => {
		const controller = Object.create(SdkController.prototype)
		const task = createTaskProxy("automation", vi.fn(), vi.fn())
		task.messageStateHandler.addMessages([{ ts: 42, type: "say", say: "task", text: "Automation step" }])
		const live = new Map([["automation", { sessionId: "automation", startConfig: {} }]])
		Object.assign(controller, {
			taskGroupStore: { getGroup: async (id: string) => ({ id }) },
			notebookStore: { listNotes: async () => [], summarizeActivity: async () => new Map() },
			taskHistory: { listHistory: async () => [] },
			taskSessions: new Map([["automation", { task, taskGroupId: "g1" }]]),
			sessions: { getSessions: () => live, getSession: (id: string) => live.get(id) },
			subagentThreads: new Map([
				["child", { id: "child", ts: 43, task: "Child step", isSubagent: true, parentTaskId: "automation" }],
				["aside", { id: "aside", ts: 44, task: "Side step", parentTaskId: "automation" }],
			]),
		})
		expect((await controller.getTaskGroup("g1")).threads.map((item: { threadId: string }) => item.threadId)).toEqual([
			"automation",
			"child",
			"aside",
		])
		controller.taskSessions.get("automation").taskGroupId = "g2"
		expect((await controller.getTaskGroup("g1")).threads).toEqual([])
		expect((await controller.getTaskGroup("g2")).threads).toHaveLength(3)
	})
})

describe("edit editor visibility", () => {
	it("matches the visible subagent rather than its shared runtime owner", () => {
		const controller = Object.create(SdkController.prototype)
		Object.assign(controller, {
			focusedTask: { taskId: "parent" },
			subagentThreads: new Map([
				["child", { id: "child", agentId: "child-agent", runtimeOwnerTaskId: "parent" }],
				["sibling", { id: "sibling", agentId: "sibling-agent", runtimeOwnerTaskId: "parent" }],
			]),
		})
		expect(controller.isEditSessionVisible("parent", "parent-agent")).toBe(true)
		expect(controller.isEditSessionVisible("parent", "child-agent")).toBe(false)
		expect(controller.isEditSessionVisible("automation", "automation-agent")).toBe(false)
		controller.focusedTask = { taskId: "child" }
		expect(controller.isEditSessionVisible("parent", "child-agent")).toBe(true)
		expect(controller.isEditSessionVisible("parent", "sibling-agent")).toBe(false)
		expect(controller.isEditSessionVisible("parent", "parent-agent")).toBe(false)
		controller.focusedTask = undefined
		expect(controller.isEditSessionVisible("parent", "child-agent")).toBe(false)
		expect(controller.isEditSessionVisible(undefined, "child-agent")).toBe(false)
	})
})

it("keeps a focused automation thread out of the model path when its history record disappears", async () => {
	const submitToRun = vi.fn().mockResolvedValue(undefined)
	const controller = Object.assign(Object.create(SdkController.prototype), {
		focusedTask: { taskId: "automation-thread" },
		taskHistory: { findHistoryItem: vi.fn().mockResolvedValue(undefined) },
		automationThreadStatuses: { "automation-thread": "waiting" },
		automations: {
			runner: {
				list: () => [{ id: "run", automation: "review", threadId: "automation-thread" }],
				submitToRun,
			},
			flushed: vi.fn().mockResolvedValue(undefined),
		},
	})
	await controller.askResponse("Include the logs.")
	expect(submitToRun).toHaveBeenCalledExactlyOnceWith("run", { text: "Include the logs." }, undefined, undefined)
})

describe("focusing a live automation thread", () => {
	it("says the live item is an automation thread, so focusing it keeps the user's mode", () => {
		const controller = Object.create(SdkController.prototype)
		const task = createTaskProxy("auto-1", vi.fn(), vi.fn())
		task.messageStateHandler.addMessages([{ ts: 1, type: "say", say: "task", text: "/qa-ask" }])
		Object.assign(controller, {
			sessions: { getSession: () => ({ startConfig: { modelId: "m" } }) },
			taskSessions: new Map([["auto-1", { task, mode: "plan" }]]),
			automations: { runner: { list: () => [{ id: "run-1", threadId: "auto-1", automation: "qa-ask", title: "QA ask" }] } },
		})
		expect(controller.liveTaskHistoryItem("auto-1")).toMatchObject({
			id: "auto-1",
			automation: { runId: "run-1", name: "qa-ask" },
		})
		Object.assign(controller, { automations: { runner: { list: () => [] } } })
		expect(controller.liveTaskHistoryItem("auto-1")?.automation).toBeUndefined()
	})
})

/** A history double whose saved threads open from `getClineMessages`, as a completed thread. */
function withOpenData(history: any) {
	if (!history || history.getTaskOpenData || !history.getClineMessages) return history
	return Object.assign(history, {
		findHistoryItem: history.findHistoryItem ?? (async (id: string) => ({ id })),
		getTaskOpenData: async (id: string, item: unknown) => ({
			historyItem: item,
			isLegacyTask: false,
			sessionStatus: "completed",
			rawMessages: await history.getClineMessages(id),
			taskMode: undefined,
		}),
	})
}

describe("SdkController watched threads", () => {
	const message = (ts: number, text: string, seq?: number): ClineMessage => ({ ts, type: "say", say: "text", text, seq })

	function paneController(overrides: Record<string, unknown> = {}) {
		withOpenData(overrides.taskHistory)
		const controller = Object.create(SdkController.prototype)
		Object.assign(controller, {
			messages: { finalizeMessagesForSave: (rows: ClineMessage[]) => rows },
			watchedPaneThreads: new Set<string>(),
			paneWindows: new Map(),
			paneViews: new Map(),
			taskSessions: new Map(),
			sessions: { getSession: () => undefined, sessionStatuses: {} },
			postStateToWebview: vi.fn(async () => {}),
			...overrides,
		})
		return controller
	}

	it("gives each pane thread the focused view's transcript window, not a cut of its latest rows", async () => {
		const long = Array.from({ length: 250 }, (_, index) => message(index + 1, `row ${index}`))
		const controller = paneController({
			taskHistory: { revision: 1, getClineMessages: async (id: string) => (id === "plain" ? long : []) },
		})
		const window = controller.windowForThread("plain")
		const initial = window.project("plain", long)
		window.load("plain", long, { beforeTs: initial.transcriptWindow.beforeTs })
		controller.watchPaneThreads(["plain", "gone"])
		const views = await controller.buildPaneThreadViews()
		expect(views.map((view: { id: string }) => view.id)).toEqual(["plain"])
		const [view] = views
		// The same window the focused view would show (with its Resume row), with Load earlier for the rest.
		const resume = view.clineMessages.at(-1)
		expect(resume).toMatchObject({ type: "ask", ask: "resume_completed_task" })
		expect(controller.windowForThread("plain")).toBe(window)
		const focused = window.project("plain", [...long, resume])
		expect(view.clineMessages).toEqual(focused.clineMessages)
		expect(view.transcriptWindow).toEqual(focused.transcriptWindow)
		expect(view.transcriptWindow.start).toBeLessThan(initial.transcriptWindow.start)
		expect(view.subagentView).toBeNull()
		expect(view.key).toMatch(/^saved:1:/)
	})

	it("shows a saved pane thread as opening it would, so focusing the pane doesn't swap its rows", async () => {
		// A thread's subagent status rows share one ts (history repeats it per spawn batch).
		const status = (text: string): ClineMessage => ({ ts: 3, type: "say", say: "subagent", text })
		const raw = [
			message(1, "task"),
			message(2, "first spawn"),
			status("first batch"),
			message(4, "second spawn"),
			status("second batch"),
			{ ...message(5, "cut off"), partial: true },
		]
		const finalize = vi.fn((rows: ClineMessage[]) => rows.map(({ partial: _partial, ...row }) => row as ClineMessage))
		const controller = paneController({
			messages: { finalizeMessagesForSave: finalize },
			taskHistory: {
				revision: 1,
				findHistoryItem: async (id: string) => ({ id }),
				getTaskOpenData: async (_id: string, item: unknown) => ({
					historyItem: item,
					isLegacyTask: false,
					sessionStatus: "failed",
					rawMessages: raw,
					taskMode: undefined,
				}),
			},
		})
		controller.watchPaneThreads(["saved"])
		const [view] = await controller.buildPaneThreadViews()
		const opened = openedTranscript({
			rawMessages: raw,
			isLegacyTask: false,
			sessionStatus: "failed",
			historyItem: {},
			finalize,
		})
		// The same rows the focused view loads: one status row (the latest), no partial row, Resume last.
		expect(view.clineMessages.slice(0, -1)).toEqual(opened.rows.slice(0, -1))
		expect(view.clineMessages.filter((row: ClineMessage) => row.say === "subagent")).toEqual([status("second batch")])
		expect(view.clineMessages.some((row: ClineMessage) => row.partial)).toBe(false)
		expect(view.clineMessages.at(-1)).toMatchObject({ type: "ask", ask: "resume_task" })
		// And the same turn phase, so its Resume footer doesn't appear only once it's focused.
		expect(view.turnState).toMatchObject({ phase: "resumable", anchorTs: view.clineMessages.at(-1).ts })
	})

	it("shows a saved subagent thread as a child before it's ever focused, so focusing its pane changes nothing (round 18)", async () => {
		const child = { id: "child", isSubagent: true, parentTaskId: "parent", agentId: "agent-1" }
		const restoredStatus = vi.fn(async () => "error" as const)
		const controller = paneController({
			taskHistory: {
				revision: 1,
				findHistoryItem: async (id: string) => (id === "child" ? child : { id }),
				getClineMessages: async () => [message(1, "task"), message(2, "report")],
				restoredStatus,
			},
		})
		controller.watchPaneThreads(["child", "plain"])
		const views = await controller.buildPaneThreadViews()
		const byId = Object.fromEntries(views.map((view: { id: string }) => [view.id, view]))
		// The header, status and read-only footer the focused view shows for it.
		expect(byId.child.subagentView).toEqual({ parentTaskId: "parent", agentId: "agent-1", status: "error" })
		expect(restoredStatus).toHaveBeenCalledWith("child")
		expect(byId.plain.subagentView).toBeNull()
		// A live status wins over the saved one.
		controller.sessions.sessionStatuses = { child: "running" }
		controller.taskHistory.revision = 2
		const [again] = await controller.buildPaneThreadViews()
		expect(again.subagentView).toMatchObject({ status: "running" })
	})

	it("reads a saved pane thread once per history revision", async () => {
		const getClineMessages = vi.fn(async (_id: string) => [message(1, "saved row")])
		const history = { revision: 1, getClineMessages }
		const controller = paneController({ taskHistory: history })
		controller.watchPaneThreads(["plain"])
		const first = await controller.buildPaneThreadViews()
		const again = await controller.buildPaneThreadViews()
		expect(again[0]).toBe(first[0])
		expect(getClineMessages).toHaveBeenCalledTimes(1)
		history.revision = 2
		const next = await controller.buildPaneThreadViews()
		expect(getClineMessages).toHaveBeenCalledTimes(2)
		expect(next[0].key).not.toBe(first[0].key)
		// Unwatching forgets its window and cache.
		controller.watchPaneThreads([])
		expect(controller.paneWindows.size).toBe(0)
		expect(controller.paneViews.size).toBe(0)
	})

	it("shows a live subagent's pending question with its turn state, and keys change with its rows", async () => {
		const rows = [message(1, "task", 1), message(2, "working", 2)]
		const question = { ts: 3, type: "ask", ask: "followup", text: "Which file?" } as ClineMessage
		const decision = { kind: "question", message: question }
		const controller = paneController({
			subagentThreads: new Map([["sub", { id: "sub", isSubagent: true, parentTaskId: "main", agentId: "a1", task: "s" }]]),
			taskSessions: new Map([
				[
					"sub",
					{
						task: { messageStateHandler: { getClineMessages: () => rows } },
						turn: { get: () => ({ phase: "streaming", seq: 7 }) },
					},
				],
				[
					"main",
					{ interactions: { getPendingDecision: (agentId: string) => (agentId === "a1" ? decision : undefined) } },
				],
			]),
			taskHistory: { revision: 1, getClineMessages: async () => [] },
		})
		controller.watchPaneThreads(["sub"])
		const [view] = await controller.buildPaneThreadViews()
		expect(view.clineMessages.at(-1)).toBe(question)
		expect(view.turnState).toMatchObject({ phase: "awaiting_followup", anchorTs: 3 })
		expect(view.subagentView).toEqual({ parentTaskId: "main", agentId: "a1", status: "waiting", pendingDecision: "question" })
		const firstKey = view.key
		rows.push(message(4, "more", 3))
		const [after] = await controller.buildPaneThreadViews()
		expect(after.key).not.toBe(firstKey)
	})
})

describe("SdkController pane actions reach only their own thread", () => {
	it("Stop stops the thread it came from even when focus moves while the host looks it up (race)", async () => {
		let release!: () => void
		const lookup = new Promise<void>((resolve) => {
			release = resolve
		})
		const stopBackgroundThread = vi.fn(async () => {})
		const controller = {
			task: { taskId: "a" } as { taskId: string },
			automations: { runner: { stop: vi.fn() } },
			automationForThread: vi.fn(async () => {
				await lookup
				return undefined
			}),
			stopBackgroundThread,
			turnStateTracker: { set: vi.fn() },
			taskControl: { cancelTask: vi.fn() },
			configuredDeferredSends: new Map(),
		}
		const stopping = SdkController.prototype.cancelTask.call(controller as never)
		// Pane B takes focus while A's Stop is still looking A up.
		controller.task = { taskId: "b" }
		release()
		await stopping
		expect(controller.automationForThread).toHaveBeenCalledWith("a")
		expect(stopBackgroundThread).toHaveBeenCalledWith("a")
		// B keeps running.
		expect(controller.taskControl.cancelTask).not.toHaveBeenCalled()
		expect(controller.turnStateTracker.set).not.toHaveBeenCalled()
	})

	it("refuses a Stop that names a thread no longer focused", async () => {
		const controller = {
			task: { taskId: "b" },
			automations: undefined,
			taskControl: { cancelTask: vi.fn() },
			turnStateTracker: { set: vi.fn() },
		}
		await expect(SdkController.prototype.cancelTask.call(controller as never, "a")).rejects.toThrow("isn't the focused one")
		expect(controller.taskControl.cancelTask).not.toHaveBeenCalled()
	})

	it("refuses a send whose thread lost focus during the automation lookup instead of dropping it silently (race)", async () => {
		let release!: () => void
		const lookup = new Promise<void>((resolve) => {
			release = resolve
		})
		const controller = {
			task: { taskId: "a", taskState: {} } as { taskId: string; taskState: object },
			submitAutomationResponse: vi.fn(async () => {
				await lookup
				return false
			}),
		}
		const sending = SdkController.prototype.askResponse.call(controller as never, "for a")
		controller.task = { taskId: "b", taskState: {} }
		release()
		await expect(sending).rejects.toThrow("isn't the focused one")
	})
})

describe("SdkController pane thread views carry the thread's own composer and child decisions", () => {
	const message = (ts: number, text: string, seq?: number): ClineMessage => ({ ts, type: "say", say: "text", text, seq })

	function controllerWith(overrides: Record<string, unknown>) {
		withOpenData(overrides.taskHistory)
		const controller = Object.create(SdkController.prototype)
		Object.assign(controller, {
			messages: { finalizeMessagesForSave: (rows: ClineMessage[]) => rows },
			watchedPaneThreads: new Set<string>(),
			paneWindows: new Map(),
			paneViews: new Map(),
			taskSessions: new Map(),
			sessions: { getSession: () => undefined, sessionStatuses: {} },
			postStateToWebview: vi.fn(async () => {}),
			...overrides,
		})
		return controller
	}

	it("a parent thread in a pane gets its subagents' pending decisions, and its own mode", async () => {
		const question = { ts: 5, type: "ask", ask: "followup", text: "Which?" } as ClineMessage
		const rows = [message(1, "task", 1)]
		const controller = controllerWith({
			subagentThreads: new Map([["child", { id: "child", parentTaskId: "parent", agentId: "a1", task: "Look around" }]]),
			taskSessions: new Map([
				[
					"parent",
					{
						mode: "plan",
						task: { messageStateHandler: { getClineMessages: () => rows } },
						turn: { get: () => ({ phase: "streaming", seq: 1 }) },
						interactions: {
							getPendingDecisions: () => [{ id: "d1", agentId: "a1", kind: "question", message: question }],
						},
					},
				],
			]),
			taskHistory: { revision: 1, getClineMessages: async () => [], getTaskMode: async () => undefined },
			stateManager: {
				getGlobalSettingsKey: () => "act",
				getGlobalStateKey: () => undefined,
				getApiConfiguration: () => ({}),
			},
		})
		controller.watchPaneThreads(["parent"])
		const [view] = await controller.buildPaneThreadViews()
		expect(view.pendingSubagentDecisions).toEqual([
			{ taskId: "child", name: "Look around", kind: "question", message: question },
		])
		expect(view.composer?.mode).toBe("plan")
	})

	it("an unchanged live thread isn't rebuilt (no row copy, no queue read); unwatching drops it", async () => {
		const rows = [message(1, "task", 1)]
		const pendingPrompts = vi.fn(async () => [])
		const controller = controllerWith({
			taskSessions: new Map([
				[
					"t",
					{
						task: { messageStateHandler: { getClineMessages: () => rows } },
						turn: { get: () => ({ phase: "completed", seq: 1 }) },
					},
				],
			]),
			sessions: {
				getSession: () => ({ sessionId: "t", isRunning: false, sdkHost: { pendingPrompts } }),
				sessionStatuses: {},
			},
			taskHistory: { revision: 1, getClineMessages: async () => [] },
		})
		controller.watchPaneThreads(["t"])
		const [first] = await controller.buildPaneThreadViews()
		const [again] = await controller.buildPaneThreadViews()
		expect(again).toBe(first)
		expect(pendingPrompts).not.toHaveBeenCalled()
		rows.push(message(2, "more", 2))
		const [after] = await controller.buildPaneThreadViews()
		expect(after).not.toBe(first)
		controller.watchPaneThreads([])
		expect(controller.paneViews.size).toBe(0)
		expect(controller.paneWindows.size).toBe(0)
	})

	it("a saved thread's window lets go of the rows before it", async () => {
		const long = Array.from({ length: 250 }, (_, index) => message(index + 1, `row ${index}`))
		const controller = controllerWith({ taskHistory: { revision: 1, getClineMessages: async () => long } })
		controller.watchPaneThreads(["saved"])
		await controller.buildPaneThreadViews()
		const window = controller.paneWindows.get("saved")
		expect(window.prefix).toBeUndefined()
	})
})
