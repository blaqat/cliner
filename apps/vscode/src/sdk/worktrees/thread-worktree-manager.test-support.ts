import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach } from "vitest"
import { ThreadWorktreeManager } from "./thread-worktree-manager"

/** The current test's paths and manager, set by the hooks in `setupThreadWorktreeTests`. */
export let temp: string
export let workspace: string
export let storage: string
export let manager: ThreadWorktreeManager

export const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim()

export const write = (dir: string, file: string, content: string) => fs.writeFile(path.join(dir, file), content)

export const read = (dir: string, file = "file.txt") => fs.readFile(path.join(dir, file), "utf8")

export async function repo(dir: string) {
	await fs.mkdir(dir, { recursive: true })
	git(dir, "init", "-b", "main")
	git(dir, "config", "user.name", "Worktree test")
	git(dir, "config", "user.email", "test@example.invalid")
	await write(dir, "file.txt", "base\n")
	git(dir, "add", ".")
	git(dir, "commit", "-m", "base")
}

/** Gives each test in the calling file its own repository, storage and manager. */
export function setupThreadWorktreeTests() {
	beforeEach(async () => {
		temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cline-thread-worktrees-")))
		workspace = path.join(temp, "workspace")
		storage = path.join(temp, "storage")
		manager = new ThreadWorktreeManager(storage)
		await repo(workspace)
		await manager.configure({ mode: "git", mmPath: "", nodePath: "node" })
	}, 60_000)
	afterEach(async () => {
		await fs.rm(temp, { recursive: true, force: true })
	}, 60_000)
}
