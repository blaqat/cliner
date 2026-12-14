import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { withFileLock, writeFileAtomic } from "./file-lock"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("withFileLock", () => {
	let root: string
	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "cline-file-lock-"))
	})
	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	it("keeps a slow holder's lock: no one else gets in, and no one's lock is removed by another", async () => {
		const lock = path.join(root, "locks", "metadata-x")
		const options = { staleMs: 200, refreshMs: 40, waitMs: 5_000 }
		let inside = 0
		let most = 0
		const hold = (ms: number) => async () => {
			inside++
			most = Math.max(most, inside)
			await sleep(ms)
			inside--
		}
		// A holds it for longer than a lock goes stale; B and C wait on it.
		const a = withFileLock(lock, hold(500), options)
		await sleep(20)
		const b = withFileLock(lock, hold(300), options)
		await sleep(400)
		const c = withFileLock(lock, hold(20), options)
		await Promise.all([a, b, c])
		expect(most).toBe(1)
		await expect(fs.stat(lock)).rejects.toMatchObject({ code: "ENOENT" })
	})

	it("breaks a lock a crashed window left behind", async () => {
		const lock = path.join(root, "locks", "left")
		await fs.mkdir(lock, { recursive: true })
		const old = new Date(Date.now() - 10_000)
		await fs.utimes(lock, old, old)
		await expect(withFileLock(lock, async () => "in", { staleMs: 200, waitMs: 2_000 })).resolves.toBe("in")
	})

	it("doesn't remove a lock another window took after breaking this one", async () => {
		const lock = path.join(root, "locks", "taken")
		await withFileLock(
			lock,
			async () => {
				// Another window broke the lock and took it while this one was stalled.
				await fs.rm(lock, { recursive: true, force: true })
				await fs.mkdir(lock)
				await fs.writeFile(path.join(lock, "owner"), "someone-else")
			},
			{ staleMs: 200 },
		)
		expect(await fs.readFile(path.join(lock, "owner"), "utf8")).toBe("someone-else")
	})
})

describe("writeFileAtomic", () => {
	it("writes the whole file", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "cline-file-atomic-"))
		const file = path.join(root, "a", "b.json")
		await writeFileAtomic(file, "{}")
		expect(await fs.readFile(file, "utf8")).toBe("{}")
		expect(await fs.readdir(path.dirname(file))).toEqual(["b.json"])
		await fs.rm(root, { recursive: true, force: true })
	})
})
