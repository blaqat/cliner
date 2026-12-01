import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ticketToPr } from "./automation-fixtures"
import { AutomationsHost } from "./automation-host"

describe("AutomationsHost.start", () => {
	let root: string
	let started: string[]
	const hosts: AutomationsHost[] = []
	const makeHost = (options: { leaseStaleMs?: number } = {}) => {
		const host = new AutomationsHost({
			...options,
			getWorkspaceRoot: () => path.join(root, "repo"),
			getStorageDir: () => path.join(root, "storage"),
			findOrCreateTask: async (ticket) => `group-${ticket}`,
			createTask: async () => "group-new",
			startThread: async (input) => {
				started.push(input.title)
				return `thread-${started.length}`
			},
			stopThread: async () => {},
			onRunsChanged: () => {},
		})
		hosts.push(host)
		return host
	}

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "cline-automation-host-"))
		started = []
	})
	afterEach(async () => {
		for (const host of hosts.splice(0)) await host.dispose()
		await fs.rm(root, { recursive: true, force: true })
	})

	it("runs only the trusted version the start form showed", async () => {
		const host = makeHost()
		const saved = await host.store.save(ticketToPr(), "workspace")
		await expect(host.start("ticket-to-pr", { ticket: "P-1" }, { fingerprint: "old" })).rejects.toThrow(
			"changed since the start form opened",
		)
		await fs.writeFile(saved.filePath, saved.content.replace("Read {{ticket}}", "Read {{ticket}} now"))
		const changed = await host.store.findByPath(saved.filePath)
		await expect(host.start("ticket-to-pr", { ticket: "P-1" }, { fingerprint: changed?.fingerprint ?? "" })).rejects.toThrow(
			"changed since you last trusted it",
		)
		await host.store.trustVersion(saved.filePath, changed?.fingerprint ?? "")
		const run = await host.start("ticket-to-pr", { ticket: "P-1" }, { fingerprint: changed?.fingerprint ?? "" })
		expect(run.automation).toBe("ticket-to-pr")
		await expect(host.start("nope", {}, { fingerprint: "" })).rejects.toThrow("no automation called nope")
		// The run persists asynchronously; finish its writes before afterEach removes storage.
		await host.flushed()
	})

	it("keeps runs in extension storage across restarts", async () => {
		const host = makeHost()
		const saved = await host.store.save(ticketToPr(), "workspace")
		await host.start("ticket-to-pr", { ticket: "P-2" }, { fingerprint: saved.fingerprint })
		await new Promise((resolve) => setTimeout(resolve, 0))
		await host.flushed()
		// The window closes: its lease goes, so the next window treats the run as interrupted.
		await host.dispose()
		const again = makeHost()
		await again.runner.load()
		expect(again.runner.list()).toHaveLength(1)
		expect(again.runner.list()[0]).toMatchObject({ automation: "ticket-to-pr", status: "stopped" })
	})
})

describe("AutomationsHost across windows", () => {
	let root: string
	const hosts: AutomationsHost[] = []
	const makeWindow = (options: { leaseStaleMs?: number } = {}): AutomationsHost => {
		let n = 0
		const window = hosts.length
		const host: AutomationsHost = new AutomationsHost({
			...options,
			getWorkspaceRoot: () => path.join(root, "repo"),
			getStorageDir: () => path.join(root, "storage"),
			findOrCreateTask: async (ticket) => `group-${ticket}`,
			createTask: async () => "group-new",
			startThread: async () => `thread-${window}-${++n}`,
			stopThread: async () => {},
			onRunsChanged: () => {},
		})
		hosts.push(host)
		return host
	}
	const settle = async (...windows: AutomationsHost[]) => {
		await new Promise((resolve) => setTimeout(resolve, 0))
		for (const window of windows) await window.flushed()
	}
	const runFiles = async () =>
		(await fs.readdir(path.join(root, "storage", "automation-runs"))).filter((name) => name.endsWith(".json"))

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "cline-automation-windows-"))
	})
	afterEach(async () => {
		for (const host of hosts.splice(0)) await host.dispose()
		await fs.rm(root, { recursive: true, force: true })
	})

	it("keeps both windows' runs when either one saves", async () => {
		const a = makeWindow()
		const b = makeWindow()
		const saved = await a.store.save(ticketToPr(), "workspace")
		const runA = await a.start("ticket-to-pr", { ticket: "A-1" }, { fingerprint: saved.fingerprint })
		await b.runner.load()
		const runB = await b.start("ticket-to-pr", { ticket: "B-1" }, { fingerprint: saved.fingerprint })
		await settle(a, b)
		// A knows only its own run; saving must not drop B's.
		await a.runner.markSeen(runA.id)
		await settle(a, b)
		expect(await runFiles()).toHaveLength(2)
		const fresh = makeWindow()
		await fresh.runner.load()
		expect(
			fresh.runner
				.list()
				.map((run) => run.id)
				.sort(),
		).toEqual([runA.id, runB.id].sort())
		expect(fresh.runner.list().find((run) => run.id === runA.id)?.seenAt).toBeDefined()
	})

	it("never stops a run another open window is running, and takes it over once that window closes", async () => {
		const a = makeWindow()
		const saved = await a.store.save(ticketToPr(), "workspace")
		const run = await a.start("ticket-to-pr", { ticket: "A-2" }, { fingerprint: saved.fingerprint })
		await settle(a)
		const b = makeWindow()
		await b.runner.load()
		expect(b.runner.list().find((entry) => entry.id === run.id)?.status).toBe("running")
		await expect(b.runner.stopForDeletion(run.id)).rejects.toThrow("running in another VS Code window")
		await expect(b.resume(run.id, {})).rejects.toThrow("running in another VS Code window")
		await a.dispose()
		await b.refresh()
		expect(b.runner.list().find((entry) => entry.id === run.id)).toMatchObject({
			status: "stopped",
			error: expect.stringContaining("VS Code closed"),
		})
	})

	it("takes over a run whose window crashed once its lease runs out", async () => {
		const a = makeWindow()
		const saved = await a.store.save(ticketToPr(), "workspace")
		const run = await a.start("ticket-to-pr", { ticket: "A-3" }, { fingerprint: saved.fingerprint })
		await settle(a)
		const b = makeWindow({ leaseStaleMs: 1 })
		await new Promise((resolve) => setTimeout(resolve, 20))
		await b.runner.load()
		expect(b.runner.list().find((entry) => entry.id === run.id)?.status).toBe("stopped")
	})

	it("merges another window's change into a run this window is running", async () => {
		const a = makeWindow()
		const saved = await a.store.save(ticketToPr(), "workspace")
		const run = await a.start("ticket-to-pr", { ticket: "A-4" }, { fingerprint: saved.fingerprint })
		await settle(a)
		const b = makeWindow()
		await b.runner.load()
		await b.runner.markSeen(run.id)
		await settle(b)
		// A writes again without knowing about B's change: the run keeps both.
		await a.runner.pause(run.id)
		await settle(a)
		const fresh = makeWindow()
		await fresh.runner.load()
		expect(fresh.runner.list().find((entry) => entry.id === run.id)).toMatchObject({
			status: "paused",
			seenAt: expect.any(Number),
		})
	})

	it("moves runs from the single file earlier builds kept", async () => {
		const storage = path.join(root, "storage")
		await fs.mkdir(storage, { recursive: true })
		const old = { ...ticketToPr(), id: "old-run" }
		await fs.writeFile(
			path.join(storage, "automation-runs.json"),
			JSON.stringify([
				{
					id: "old-run",
					automation: old.name,
					title: "Old",
					values: {},
					taskGroupId: "g",
					status: "done",
					steps: [],
					startedAt: 1,
				},
			]),
		)
		const host = makeWindow()
		await host.runner.load()
		expect(host.runner.list().map((run) => run.id)).toEqual(["old-run"])
		expect(await runFiles()).toEqual(["old-run.json"])
		await expect(fs.stat(path.join(storage, "automation-runs.json"))).rejects.toThrow()
	})
})
