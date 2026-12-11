import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ticketToPr } from "./automation-fixtures"
import { AutomationsHost } from "./automation-host"
import { AutomationRunFiles } from "./automation-run-files"
import type { StoredAutomationRun } from "./automation-runner"

describe("AutomationsHost.start", () => {
	let root: string
	let started: string[]
	const hosts: AutomationsHost[] = []
	const makeHost = () => {
		const host = new AutomationsHost({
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
		for (const host of hosts.splice(0)) await host.flushed()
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

	it("resumes an interrupted run after reopening its saved files", async () => {
		const host = makeHost()
		const saved = await host.store.save(ticketToPr(), "workspace")
		const run = await host.start("ticket-to-pr", { ticket: "P-2" }, { fingerprint: saved.fingerprint })
		await vi.waitFor(() => expect(started).toHaveLength(1))
		await host.flushed()

		const reopened = makeHost()
		await reopened.runner.load()
		expect(reopened.runner.list()).toHaveLength(1)
		expect(reopened.runner.list()[0]).toMatchObject({ automation: "ticket-to-pr", status: "stopped" })
		expect(await reopened.resume(run.id, {})).toMatchObject({ id: run.id, status: "running" })
		await vi.waitFor(() => expect(started).toHaveLength(2))
	})

	const oldRun: StoredAutomationRun = {
		id: "old-run",
		automation: "ticket-to-pr",
		title: "Old",
		values: {},
		taskGroupId: "g",
		status: "done",
		steps: [],
		startedAt: 1,
	}

	it("migrates the original run history file and keeps deletions across restarts", async () => {
		const storage = path.join(root, "storage")
		await fs.mkdir(storage, { recursive: true })
		await fs.writeFile(path.join(storage, "automation-runs.json"), JSON.stringify([oldRun]))

		const host = makeHost()
		await host.runner.load()
		expect(host.runner.list()).toMatchObject([oldRun])
		expect(await fs.readFile(path.join(storage, "automation-runs.json.migrated"), "utf8")).toBe(JSON.stringify([oldRun]))

		host.runner.remove(oldRun.id)
		await host.flushed()
		const reopened = makeHost()
		await reopened.runner.load()
		expect(reopened.runner.list()).toEqual([])
	})

	it("reads old per-run files and keeps a complete snapshot when writes overlap", async () => {
		const storage = path.join(root, "storage")
		const dir = path.join(storage, "automation-runs")
		const file = path.join(dir, "old-run.json")
		await fs.mkdir(dir, { recursive: true })
		await fs.writeFile(file, JSON.stringify({ rev: 4, owner: "closed-window", run: oldRun }))
		const first = new AutomationRunFiles(() => storage)
		const second = new AutomationRunFiles(() => storage)
		expect(await first.readAll()).toEqual([oldRun])
		expect(await second.readAll()).toEqual([oldRun])

		const firstVersion = { ...oldRun, title: "First write", seenAt: 2 }
		const secondVersion = { ...oldRun, title: "Second write", seenAt: 3 }
		await Promise.all([first.save([firstVersion]), second.save([secondVersion])])
		expect([{ run: firstVersion }, { run: secondVersion }]).toContainEqual(JSON.parse(await fs.readFile(file, "utf8")))
		expect(await fs.readdir(dir)).toEqual(["old-run.json"])
	})
})
