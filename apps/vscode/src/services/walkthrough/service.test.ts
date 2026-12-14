import { afterEach, beforeEach, describe, expect, it, mock, setDefaultTimeout } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Message } from "@cline/shared"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { createCompatibleConnection, createDefaultModelSettings } from "@shared/model-settings"
import type { Controller } from "@/core/controller"
import type { CollectionInput } from "./collection"
import { git } from "./collection"

setDefaultTimeout(30000)
let directory = ""
let requests = 0
let input: CollectionInput
let rejectGeneration = false
let asking = false
let roundupArgs: unknown
const modelRequests: unknown[][] = []
const threadPick = { modelId: "thread-model", levelId: "default" }
const generatePick = { modelId: "generated-model", levelId: "default" }
let settings = createDefaultModelSettings()
const askResponse = mock(async (_text: string) => {})
let askResponseArgs: unknown[] = []
const openMultiFileDiff = mock(async (_input: unknown) => ({}))
mock.module("@/core/storage/disk", () => ({ ensureTaskDirectoryExists: async () => directory }))
mock.module("@/hosts/host-provider", () => ({ HostProvider: { diff: { openMultiFileDiff } } }))
mock.module("@/sdk/sdk-api-handler", () => ({
	buildApiHandler: () => ({
		async *createMessage(...args: unknown[]) {
			modelRequests.push(args)
			requests++
			if (rejectGeneration) throw new Error("Provider failed")
			if (asking) {
				yield { type: "text", text: "The guard rejects empty input." }
				return
			}
			if (roundupArgs) {
				yield {
					type: "tool_calls",
					id: "response",
					tool_call: { call_id: "call", function: { name: "submit_comments", arguments: roundupArgs } },
				}
				return
			}
			yield {
				type: "tool_calls",
				id: "response",
				tool_call: {
					call_id: "call",
					function: {
						name: "submit_walkthrough",
						arguments: {
							title: "Validate input",
							focus: "Reject empty input.",
							review: {
								notes: [
									{
										kind: "risk",
										title: "Guard the value",
										text: "The value is used directly.",
										stop: "Reject empty input",
										path: "a.ts",
										lines: "new",
									},
								],
							},
							chapters: [
								{
									title: "Parser",
									stops: [{ title: "Reject empty input", prose: "The input is validated.", hunkIds: ["h1"] }],
								},
							],
							support: [],
						},
					},
				},
			}
		},
	}),
}))
let configuredSettingsEnabled = true
const actionPicks: unknown[] = []
mock.module("@/sdk/model-settings/background", () => ({
	useModelSettings: () => configuredSettingsEnabled,
	backgroundHandler: async (_state: unknown, _use: string, pick: unknown) => {
		actionPicks.push(pick)
		const { buildApiHandler } = await import("@/sdk/sdk-api-handler")
		return buildApiHandler({} as never, "act")
	},
}))
const { WalkthroughService } = await import("./service")

beforeEach(async () => {
	asking = false
	roundupArgs = undefined
	modelRequests.length = 0
	settings = createDefaultModelSettings()
	settings.connections = [{ ...createCompatibleConnection("test"), auth: { kind: "none" } }]
	settings.models = [threadPick.modelId, generatePick.modelId, "override-model"].map((id) => ({
		id,
		connectionId: "test",
		upstreamId: id,
		name: id,
		kind: "chat",
		overrides: {},
		providerOptions: {},
	}))
	settings.roles.chat = threadPick
	settings.roles.background.pick = generatePick
	configuredSettingsEnabled = true
	actionPicks.length = 0
	directory = await realpath(await mkdtemp(path.join(tmpdir(), "walkthrough-service-")))
	requests = 0
	rejectGeneration = false
	askResponse.mockClear()
	openMultiFileDiff.mockClear()
	await git(directory, ["init", "-q"])
	await writeFile(path.join(directory, "a.ts"), "new\n")
	input = {
		taskId: "task",
		scope: "thread",
		roots: [directory],
		checkpointRoot: directory,
		checkpoints: [],
		runSpans: [1, 0, 0],
		messages: [
			{ role: "user", content: "Validate input" },
			{ role: "assistant", content: [{ type: "tool_use", id: "edit", name: "editor", input: { path: "a.ts" } }] },
			{ role: "assistant", content: "Validated input." },
		],
		edits: [
			{
				filePath: path.join(directory, "a.ts"),
				before: "old\n",
				after: "new\n",
				beforeExists: true,
				afterExists: true,
				toolCallId: "edit",
				runId: "run",
			},
		],
	}
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})
function controller() {
	return {
		task: {
			taskId: "task",
			messageStateHandler: {
				getClineMessages: (): ClineMessage[] => [{ ts: 100, type: "say", say: "task", text: "Validate input" }],
			},
			handleWebviewAskResponse: async (type: string, text: string, ...rest: unknown[]) => {
				askResponseArgs = rest
				expect(type).toBe("messageResponse")
				await askResponse(text)
			},
		},
		stateManager: {
			getGlobalStateKey: (key: string) => (key === "modelSettings" ? settings : undefined),
			getRemoteConfigSettings: () => ({}),
		},
		postStateToWebview: async () => {},
		getWalkthroughAskModel: async () => threadPick,
		getWalkthroughAskContext: async () => ({
			messages: input.messages,
			prefix: { systemPrompt: "Thread system", tools: [] },
		}),
		getWalkthroughCollectionInput: async (_taskId: string, scope: CollectionInput["scope"]) => ({ ...input, scope }),
		askResponse,
	} as unknown as Controller
}
function service() {
	return new WalkthroughService(controller())
}
const request = { taskId: "task", scope: "thread" as const }

describe("walkthrough service", () => {
	it("keeps the requested thread's prompt timestamps when focus changes during collection", async () => {
		const host = controller()
		const { promise, resolve } = Promise.withResolvers<CollectionInput>()
		host.getWalkthroughCollectionInput = () => promise
		const listing = new WalkthroughService(host).turnFiles("task")
		Object.assign(host, {
			task: {
				taskId: "other",
				messageStateHandler: { getClineMessages: () => [{ ts: 200, type: "say", say: "task" }] },
			},
		})
		resolve(input)
		expect(await listing).toEqual({
			taskId: "task",
			turns: [{ ts: 100, files: [{ path: "a.ts", status: "modified", added: 1, removed: 1 }] }],
		})
	})

	it("labels a diff that uses current files when the response has no ending snapshot", async () => {
		await writeFile(path.join(directory, "a.ts"), "updated after settling\n")
		await service().openTurnDiff({ taskId: "task", ts: 100, path: "a.ts" })
		expect(openMultiFileDiff).toHaveBeenCalledWith({
			title: "a.ts · compared with the current files",
			diffs: [{ filePath: path.join(directory, "a.ts"), leftContent: "old\n", rightContent: "updated after settling\n" }],
		})
	})

	it("uses each Generate action pick without remembering it or changing the next action", async () => {
		const { generateChangeWalkthrough } = await import("@/core/controller/task/generateChangeWalkthrough")
		const host = controller()
		const first = { modelId: "first", levelId: "high" }
		const second = { modelId: "second", levelId: "default" }
		await generateChangeWalkthrough(host, { value: JSON.stringify({ ...request, pick: first }) })
		await generateChangeWalkthrough(host, { value: JSON.stringify({ ...request, pick: second }) })
		await generateChangeWalkthrough(host, { value: JSON.stringify(request) })
		expect(actionPicks).toEqual([first, second, undefined])
		expect(requests).toBe(3)
	})

	it("rejects a malformed action pick before Generate starts", async () => {
		const { generateChangeWalkthrough } = await import("@/core/controller/task/generateChangeWalkthrough")
		await expect(
			generateChangeWalkthrough(controller(), { value: JSON.stringify({ ...request, pick: { modelId: "m" } }) }),
		).rejects.toThrow()
		expect(actionPicks).toEqual([])
	})

	it("keys generated caches by review mode", async () => {
		const host = service()
		await host.generate(request)
		const reviewed = await host.generate({ ...request, reviewNotes: true })
		expect(requests).toBe(2)
		const reopened = service()
		const cached = await reopened.generate({ ...request, reviewNotes: true })
		expect(requests).toBe(2)
		expect(cached.review).toEqual(reviewed.review)
		const id = cached.review!.notes[0].id
		await reopened.sendNotes({
			...request,
			fingerprint: cached.fingerprint,
			reviewResponses: { [id]: { fix: true, reply: "Keep this API." } },
		})
		expect(askResponse.mock.calls[0][0]).toContain("Please fix this.")
		expect(askResponse.mock.calls[0][0]).toContain("Reply: Keep this API.")
	})
	it("opens the free walkthrough without constructing a model request", async () => {
		const walk = await service().get(request)
		expect(walk.source).toBe("fallback")
		expect(requests).toBe(0)
	})
	it("won't generate before the setup has moved, and says where to look", async () => {
		configuredSettingsEnabled = false
		await expect(service().generate(request)).rejects.toThrow("Open Settings")
		expect(requests).toBe(0)
	})
	it("caches one paid request, reloads it across services and regenerates only explicitly", async () => {
		const host = service()
		const first = await host.generate(request)
		expect(first.cacheHit).toBe(false)
		const cached = await service().generate(request)
		expect(cached.cacheHit).toBe(true)
		expect(requests).toBe(1)
		await host.generate({ ...request, regenerate: true })
		expect(requests).toBe(2)
	})
	it("sends one normal user message quoting the host's stops and hunks", async () => {
		const host = service()
		const walk = await host.get(request)
		await host.sendNotes({
			...request,
			fingerprint: walk.fingerprint,
			stopNotes: { s1: "Explain this." },
			overallNote: "Add tests.",
		})
		expect(askResponse).toHaveBeenCalledTimes(1)
		expect(askResponse.mock.calls[0][0]).toContain("> a.ts")
		expect(askResponse.mock.calls[0][0]).toContain("> +new")
		expect(askResponse.mock.calls[0][0]).toEndWith("Add tests.")
		expect(requests).toBe(0)
	})
	it("sends no composer-typed text, so thread: ids inside quoted hunks never authorize", async () => {
		await writeFile(path.join(directory, "a.ts"), "see thread:9_secret\n")
		input.edits[0].after = "see thread:9_secret\n"
		const host = service()
		const walk = await host.get(request)
		await host.sendNotes({ ...request, fingerprint: walk.fingerprint, stopNotes: { s1: "Explain." } })
		expect(askResponse.mock.calls[0][0]).toContain("thread:9_secret")
		// (images, files) only: no provenance argument.
		expect(askResponseArgs).toEqual([[], []])
	})
	it("opens a host-resolved diff and rejects unknown file IDs", async () => {
		const host = service()
		const walk = await host.get(request)
		await host.openDiff({ ...request, fingerprint: walk.fingerprint, fileId: walk.hunks[0].fileId })
		expect(openMultiFileDiff).toHaveBeenCalledTimes(1)
		await expect(host.openDiff({ ...request, fingerprint: walk.fingerprint, fileId: "forged" })).rejects.toThrow(
			"Unknown walkthrough file",
		)
	})
	it("requires inline confirmation and removes reverted edits from the live walkthrough", async () => {
		const host = service()
		const walk = await host.get(request)
		const action = { ...request, fingerprint: walk.fingerprint, hunkId: "h1" }
		await expect(host.revert(action)).rejects.toThrow("Confirm this revert inline")
		const updated = await host.revert({ ...action, confirmed: true })
		expect(await readFile(path.join(directory, "a.ts"), "utf8")).toBe("old\n")
		expect(updated.hunks).toEqual([])
	})
	it("rejects stale review notes and actions after external file edits", async () => {
		const host = service()
		const walk = await host.get(request)
		await writeFile(path.join(directory, "a.ts"), "manual\n")
		await expect(host.sendNotes({ ...request, fingerprint: walk.fingerprint, stopNotes: { s1: "Note" } })).rejects.toThrow(
			"Changes moved",
		)
		await expect(host.revert({ ...request, fingerprint: walk.fingerprint, hunkId: "h1", confirmed: true })).rejects.toThrow(
			"Changes moved",
		)
		expect(askResponse).not.toHaveBeenCalled()
	})
	it("leaves the fallback usable after generation fails without retrying", async () => {
		const host = service()
		rejectGeneration = true
		await expect(host.generate(request)).rejects.toThrow("Provider failed")
		expect((await host.get(request)).source).toBe("fallback")
		expect(requests).toBe(1)
	})
	it("rejects a different thread before any model call", async () => {
		await expect(service().get({ ...request, taskId: "other" })).rejects.toThrow("Open the requested thread")
		expect(requests).toBe(0)
	})
})

describe("authored walkthrough RPCs", () => {
	it("loads the saved document and sends notes with origin without collecting local files", async () => {
		const { saveAuthoredWalkthrough } = await import("./authored")
		const { getChangeWalkthrough } = await import("@/core/controller/task/getChangeWalkthrough")
		const { sendWalkthroughNotes } = await import("@/core/controller/task/sendWalkthroughNotes")
		const walk = await saveAuthoredWalkthrough("task", {
			title: "Remote review",
			origin: { label: "MR !12", url: "https://example.com/mr/12" },
			chapters: [
				{
					title: "Parser",
					stops: [
						{
							title: "Validate remote input",
							prose: "Validate input.",
							hunks: [{ path: "remote.ts", patch: "@@ -1 +1 @@\n-old\n+remote\n" }],
						},
					],
				},
			],
		})
		const host = controller()
		host.getWalkthroughCollectionInput = async () => {
			throw new Error("Must not collect git")
		}
		const request = {
			taskId: "task",
			scope: "authored" as const,
			authoredId: walk.authoredId,
			fingerprint: walk.fingerprint,
			stopNotes: { s1: "Explain remote." },
		}
		const rpc = { value: JSON.stringify(request) }
		expect(JSON.parse((await getChangeWalkthrough(host, rpc)).value)).toMatchObject(walk)
		await sendWalkthroughNotes(host, rpc)
		expect(askResponse.mock.calls[0][0]).toContain("Origin: MR !12 (https://example.com/mr/12)")
		expect(askResponse.mock.calls[0][0]).toContain("> Stop: Validate remote input")
		expect(askResponse.mock.calls[0][0]).toContain("> +remote")
		await expect(sendWalkthroughNotes(host, { value: JSON.stringify({ ...request, fingerprint: "stale" }) })).rejects.toThrow(
			"Changes moved",
		)
		await expect(getChangeWalkthrough(host, { value: JSON.stringify({ ...request, taskId: "other" }) })).rejects.toThrow(
			"Open the requested thread",
		)
		expect(requests).toBe(0)
	})
	it("refuses local diff, revert and generation for authored documents", async () => {
		const { openWalkthroughDiff } = await import("@/core/controller/task/openWalkthroughDiff")
		const { revertWalkthroughChange } = await import("@/core/controller/task/revertWalkthroughChange")
		const { generateChangeWalkthrough } = await import("@/core/controller/task/generateChangeWalkthrough")
		const rpc = { value: JSON.stringify({ taskId: "task", scope: "authored", confirmed: true }) }
		const host = controller()
		await expect(openWalkthroughDiff(host, rpc)).rejects.toThrow("no local diff")
		await expect(revertWalkthroughChange(host, rpc)).rejects.toThrow("cannot revert")
		await expect(generateChangeWalkthrough(host, rpc)).rejects.toThrow("cannot collect local changes or Generate")
		expect(openMultiFileDiff).not.toHaveBeenCalled()
		expect(requests).toBe(0)
	})
})

describe("walkthrough Ask", () => {
	it("builds a host-resolved request, persists answers across services and keeps the thread untouched", async () => {
		input.messages.splice(2, 0, {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "edit", name: "editor", content: "Saved" }],
		})
		input.runSpans.push(0)
		const host = controller()
		const service = new WalkthroughService(host)
		const walk = await service.get(request)
		expect(requests).toBe(0)
		expect(walk.askConfig?.pick).toEqual(threadPick)
		asking = true
		const original = structuredClone(input.messages)
		const action = {
			...request,
			fingerprint: walk.fingerprint,
			hunkId: walk.hunks[0].id,
			line: 0,
			endLine: 1,
			question: "Why reject this?",
		}
		const result = await service.ask(action)
		expect(modelRequests[0][0]).toBe("Thread system")
		const built = modelRequests[0][1] as Message[]
		expect(built.slice(0, original.length)).toEqual(original)
		expect(built.at(-1)?.content).toContain("a.ts, lines")
		expect(built.at(-1)?.content).toContain("-old\n+new")
		expect(built.at(-1)?.content).toContain(action.question)
		expect(input.messages).toEqual(original)
		expect(askResponse).not.toHaveBeenCalled()
		expect(result.turns[0].pick).toEqual(threadPick)
		const reopened = new WalkthroughService(host)
		const loaded = await reopened.get(request)
		expect(loaded.askThreads).toEqual([result])
		const followup = await reopened.ask({ ...action, askId: result.id, question: "What about whitespace?" })
		expect(followup.turns).toHaveLength(2)
		const continued = modelRequests[1][1] as Message[]
		expect(continued).toContainEqual({ role: "assistant", content: result.turns[0].answer })
		expect(continued.at(-1)?.content).toBe("What about whitespace?")
		expect((await new WalkthroughService(host).get(request)).askThreads).toEqual([followup])
		expect(requests).toBe(2)
	})

	it("uses Ask settings before the exact generation pick, then the thread model", async () => {
		const host = service()
		const walk = await host.generate(request, generatePick)
		expect(walk.generationPick).toEqual(generatePick)
		asking = true
		const action = { ...request, fingerprint: walk.fingerprint, hunkId: walk.hunks[0].id, line: 0, question: "Why?" }
		await host.ask(action)
		expect(actionPicks.at(-1)).toEqual(generatePick)
		settings.roles.walkthroughAsk = { context: "selection", pick: { modelId: "override-model", levelId: "default" } }
		await host.ask(action)
		expect(actionPicks.at(-1)).toEqual(settings.roles.walkthroughAsk.pick)
		const messages = modelRequests.at(-1)![1] as Message[]
		expect(messages).toHaveLength(1)
		expect(modelRequests.at(-1)![0]).not.toBe("Thread system")
	})

	it("rejects stale, forged and invalid selections before a model call", async () => {
		const host = service()
		const walk = await host.get(request)
		const action = { ...request, fingerprint: walk.fingerprint, hunkId: walk.hunks[0].id, line: 0, question: "Why?" }
		for (const extra of [
			{ line: -1 },
			{ line: 100 },
			{ line: 1, endLine: 0 },
			{ line: 0.5 },
			{ hunkId: "forged" },
			{ question: " " },
			{ askId: "missing" },
			{ reviewNoteId: "missing" },
			{ reviewNoteId: 7 as unknown as string },
			{ fingerprint: "stale" },
		]) {
			await expect(host.ask({ ...action, ...extra })).rejects.toThrow()
		}
		expect(requests).toBe(0)
	})

	it("explains unavailable models and never silently changes an explicit choice", async () => {
		const host = service()
		settings.roles.walkthroughAsk = { context: "thread", pick: { modelId: "removed", levelId: "high" } }
		const walk = await host.get(request)
		expect(walk.askConfig?.unavailable).toContain("removed")
		await expect(
			host.ask({ ...request, fingerprint: walk.fingerprint, hunkId: "h1", line: 0, question: "Why?" }),
		).rejects.toThrow("removed")
		expect(actionPicks).toEqual([])
		expect(requests).toBe(0)
	})

	it("leaves saved answers intact when a follow-up fails and permits a deliberate retry", async () => {
		const host = service()
		const walk = await host.get(request)
		asking = true
		const action = { ...request, fingerprint: walk.fingerprint, hunkId: "h1", line: 0, question: "Why?" }
		const first = await host.ask(action)
		rejectGeneration = true
		await expect(host.ask({ ...action, askId: first.id })).rejects.toThrow("Provider failed")
		expect((await host.get(request)).askThreads).toEqual([first])
		rejectGeneration = false
		expect((await host.ask({ ...action, askId: first.id })).turns).toHaveLength(2)
	})
})

describe("walkthrough updates and round-ups", () => {
	it("Update from chat saves the layout, Cline revises it in place and notes for the old revision are refused", async () => {
		const { createUpdateWalkthroughTool } = await import("./update-tool")
		const host = service()
		const walk = await host.get(request)
		const stop = walk.chapters[0].stops[0]
		await host.requestUpdate({ ...request, fingerprint: walk.fingerprint, revision: 0, instruction: "Say why" })
		const sent = askResponse.mock.calls[0][0] as string
		expect(sent).toContain('walkthroughId: "local:thread"')
		expect(sent).toContain("What to change:\nSay why")
		expect(requests).toBe(0)
		await createUpdateWalkthroughTool().execute(
			{
				walkthroughId: "local:thread",
				summary: "Explain the guard",
				chapters: [{ title: "Parser", stops: [{ id: stop.id, prose: "The guard rejects empty input." }] }],
			},
			{ sessionId: "task" } as never,
		)
		const updated = await service().get(request)
		expect(updated.revision).toMatchObject({ number: 1, changedStopIds: [stop.id] })
		expect(updated.chapters[0].stops[0]).toMatchObject({ id: stop.id, prose: "The guard rejects empty input." })
		expect(updated.fingerprint).toBe(walk.fingerprint)
		// The page loads the new revision; notes still meant for revision 0 are refused.
		await host.get(request)
		await expect(
			host.sendNotes({ ...request, fingerprint: walk.fingerprint, revision: 0, stopNotes: { [stop.id]: "x" } }),
		).rejects.toThrow("Cline updated this walkthrough")
		expect((await host.get({ ...request, dropUpdates: true })).revision).toBeUndefined()
		expect((await service().get(request)).revision).toBeUndefined()
	})

	it("Generate replaces a layout Cline updated", async () => {
		const host = service()
		const walk = await host.get(request)
		await host.requestUpdate({ ...request, fingerprint: walk.fingerprint })
		const { readLocalWalkthrough } = await import("./update")
		expect(await readLocalWalkthrough("task", "thread")).toBeDefined()
		await host.generate(request)
		expect(await readLocalWalkthrough("task", "thread")).toBeUndefined()
	})

	it("rounds up comments in one call, keeps the user's edits and posts the exact texts", async () => {
		const host = service()
		const walk = await host.get(request)
		await expect(host.roundUp({ ...request, fingerprint: "stale" })).rejects.toThrow("Changes moved")
		roundupArgs = { comments: [{ body: "Please guard the value.", from: ["n1"] }] }
		const roundup = await host.roundUp({
			...request,
			fingerprint: walk.fingerprint,
			lineNotes: [{ hunkId: walk.hunks[0].id, line: 1, note: "guard this" }],
		})
		expect(requests).toBe(1)
		expect(roundup.comments[0]).toMatchObject({ body: "Please guard the value.", path: "a.ts", startLine: 1 })
		expect(roundup.comments[0].sources[0].text).toBe("guard this")
		const edited = [{ ...roundup.comments[0], body: "Guard the value, please.", edited: true }]
		await host.saveRoundup({ ...request, fingerprint: walk.fingerprint, comments: edited })
		expect((await service().get(request)).roundup?.comments[0].body).toBe("Guard the value, please.")
		const posted = await host.postRoundup({ ...request, fingerprint: walk.fingerprint, comments: edited })
		expect(posted.postedAt).toBeNumber()
		const message = askResponse.mock.calls.at(-1)![0] as string
		expect(message).toContain("exactly as written")
		expect(message).toContain("1. a.ts:1\n   Guard the value, please.")
		expect(requests).toBe(1)
	})

	it("explains an empty round-up and a missing model before any call", async () => {
		const host = service()
		input.messages = []
		const walk = await host.get(request)
		await expect(host.roundUp({ ...request, fingerprint: walk.fingerprint })).rejects.toThrow("Nothing to round up yet")
		configuredSettingsEnabled = false
		await expect(host.roundUp({ ...request, fingerprint: walk.fingerprint, overallNote: "Looks fine" })).rejects.toThrow(
			"Open Settings",
		)
		expect(requests).toBe(0)
	})
})
