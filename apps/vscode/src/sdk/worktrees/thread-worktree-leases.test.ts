import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { storageLock } from "./storage-lock"
import { hasRealMm, mmPath } from "./temp-project.test-support"
import { ThreadWorktreeManager, taskWorktreeKey } from "./thread-worktree-manager"
import { manager, read, repo, setupThreadWorktreeTests, storage, workspace, write } from "./thread-worktree-manager.test-support"

setupThreadWorktreeTests()

it("reuses a task worktree across windows and waits for all its threads before cleanup", async () => {
	const other = new ThreadWorktreeManager(storage)
	const id = taskWorktreeKey("shared-task")
	const task = { id: "shared-task", beforeCreate: vi.fn(async () => {}) }
	const [mapping, same] = await Promise.all([
		manager.create(id, "Shared task", workspace, false, task),
		other.create(id, "Shared task", workspace, false, task),
	])
	expect(same).toEqual(mapping)
	expect(task.beforeCreate).toHaveBeenCalledOnce()
	expect((await other.get(id))?.taskGroupId).toBe(task.id)
	const releaseFirst = await manager.acquireSessionLease("first", async () => ({ mapping }))
	const releaseSecond = await other.acquireSessionLease("second", async () => ({ mapping }))
	try {
		await write(mapping.cwd, "first.txt", "first thread\n")
		await write(mapping.cwd, "second.txt", "second thread\n")
		expect(await other.summary(id)).toMatchObject({ changedFiles: 2 })
		await expect(manager.remove(id)).rejects.toThrow("every thread")
		await releaseFirst()
		await expect(manager.bring(id)).rejects.toThrow("every thread")
	} finally {
		await releaseFirst()
		await releaseSecond()
	}
	const reopened = new ThreadWorktreeManager(storage)
	expect(await reopened.workspaceRoute("second")).toEqual({ home: workspace })
	expect(await reopened.bring(id)).toMatchObject({ files: 2 })
	expect(await read(workspace, "second.txt")).toBe("second thread\n")
	await reopened.remove(id)
	expect(await manager.get(id)).toBeUndefined()
	const recreated = await manager.create(id, "Shared task", workspace, false, task)
	expect(recreated.branch).not.toBe(mapping.branch)
})

for (const mode of ["git", "mm"] as const) {
	it.skipIf(mode === "mm" && !hasRealMm)(
		`${mode}: shared leases block every destructive action and serialize journals`,
		async () => {
			if (mode === "mm") {
				await manager.configure({ mode: "git", mmPath, nodePath: "node" })
				await fs.rm(workspace, { recursive: true, force: true })
				await repo(path.join(workspace, "api"))
				await repo(path.join(workspace, "web"))
				await write(workspace, ".mmrc", "api\nweb\n")
			}
			const mapping = await manager.create("shared", "Shared", workspace)
			const other = new ThreadWorktreeManager(storage)
			const release = await manager.acquireSessionLease("shared")
			try {
				await expect(other.acquireSessionLease("shared")).rejects.toThrow("active in another window")
				for (const action of [
					() => other.remove("shared"),
					() => other.bring("shared"),
					() => other.undo("shared"),
					() => other.takeOver("shared"),
				]) {
					await expect(action()).rejects.toThrow("active in another window")
				}
			} finally {
				await release()
			}
			for (const module of mapping.modules) await write(module.path, "file.txt", "shared\n")
			await Promise.all([manager.bring("shared"), other.bring("shared")])
			expect((await manager.get("shared"))!.bringIns).toHaveLength(1)
			await Promise.all([manager.undo("shared"), other.undo("shared")])
			for (const module of mapping.modules) expect(await read(module.workspacePath)).toBe("base\n")
		},
		60_000,
	)
}
it("serializes separate processes and recovers dead lock owners", async () => {
	const modulePath = path.resolve(import.meta.dirname, "storage-lock.ts")
	const child = spawn(
		"bun",
		[
			"-e",
			`import { alive, owner, storageLock } from ${JSON.stringify(modulePath)};
 const release = await storageLock(${JSON.stringify(storage)});
 console.log("locked");
 for await (const data of process.stdin) { break; }
 await release();`,
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	)
	const exited = new Promise<void>((resolve, reject) => {
		child.on("error", reject)
		child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))))
	})
	try {
		await new Promise<void>((resolve, reject) => {
			child.stdout.once("data", () => resolve())
			child.once("exit", () => reject(new Error("child exited before locking")))
		})
		const lock = path.join(storage, "mutation.lock")
		const old = new Date(Date.now() - 120_000)
		await fs.lutimes(lock, old, old)
		let entered = false
		const waiting = storageLock(storage).then(async (release) => {
			entered = true
			await release()
		})
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(entered).toBe(false)
		child.stdin.end("release")
		await exited
		await waiting
		expect(entered).toBe(true)
	} finally {
		child.kill()
	}
	const lock = path.join(storage, "mutation.lock")
	await fs.mkdir(lock)
	await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, timestamp: Date.now(), token: "dead" }))
	const release = await storageLock(storage)
	await release()
}, 60_000)
it("refreshes a session lease and recovers a dead owner", async () => {
	const fastManager = new ThreadWorktreeManager(storage, () => [], 50)
	const release = await fastManager.acquireSessionLease("heartbeat")
	const files = await fs.readdir(path.join(storage, "leases"))
	const file = path.join(storage, "leases", files[0])
	const before = JSON.parse(await fs.readFile(file, "utf8"))
	try {
		await vi.waitFor(
			async () => expect(JSON.parse(await fs.readFile(file, "utf8")).timestamp).toBeGreaterThan(before.timestamp),
			{ timeout: 5_000, interval: 20 },
		)
	} finally {
		await release()
	}
	await fs.writeFile(file, JSON.stringify({ ...before, pid: 2147483647, timestamp: Date.now() - 120_000 }))
	const recovered = await new ThreadWorktreeManager(storage).acquireSessionLease("heartbeat")
	await recovered()
}, 60_000)

it("renews and releases leases while a long mutation holds the global lock", async () => {
	const fastManager = new ThreadWorktreeManager(storage, () => [], 50)
	const release = await fastManager.acquireSessionLease("renewal")
	const file = path.join(storage, "leases", (await fs.readdir(path.join(storage, "leases")))[0])
	const before = JSON.parse(await fs.readFile(file, "utf8"))
	const unlock = await storageLock(storage)
	try {
		await vi.waitFor(
			async () => expect(JSON.parse(await fs.readFile(file, "utf8")).timestamp).toBeGreaterThan(before.timestamp),
			{ timeout: 5_000, interval: 20 },
		)
		await release()
		expect(await fs.readdir(path.join(storage, "leases"))).toEqual([])
	} finally {
		await unlock()
		await release()
	}
}, 60_000)

it("does not reclaim an old lease belonging to a live child process", async () => {
	const child = spawn("bun", ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'], { stdio: ["ignore", "pipe", "pipe"] })
	const exited = new Promise((resolve) => child.once("exit", resolve))
	await new Promise((resolve) => child.stdout.once("data", resolve))
	const release = await manager.acquireSessionLease("live-child")
	await release()
	const { createHash } = await import("node:crypto")
	const file = path.join(storage, "leases", `${createHash("sha256").update("live-child").digest("hex")}.json`)
	await fs.writeFile(file, JSON.stringify({ pid: child.pid, token: "child", timestamp: Date.now() - 120_000 }))
	try {
		await expect(manager.acquireSessionLease("live-child")).rejects.toThrow("active in another window")
		await expect(manager.assertIdle("live-child")).rejects.toThrow("active in another window")
	} finally {
		child.kill()
		await exited
	}
	const recovered = await manager.acquireSessionLease("live-child")
	await recovered()
}, 60_000)

it("fences removal if ownership changes during worktree inspection", async () => {
	const mapping = await manager.create("fenced", "Fenced", workspace)
	const original = manager.diffs.bind(manager)
	let successor: Awaited<ReturnType<typeof storageLock>> | undefined
	vi.spyOn(manager, "diffs").mockImplementationOnce(async (...args) => {
		const captured = await original(...args)
		await fs.rm(path.join(storage, "mutation.lock"), { recursive: true })
		successor = await storageLock(storage)
		return captured
	})
	try {
		await expect(manager.remove("fenced")).rejects.toThrow("ownership was lost")
		await fs.access(mapping.cwd)
		expect(await manager.get("fenced")).toEqual(mapping)
		await successor?.assertOwned()
	} finally {
		await successor?.()
	}
}, 60_000)
