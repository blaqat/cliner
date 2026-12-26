import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, vi } from "vitest"
import { mmPath } from "./temp-project.test-support"
import { ThreadWorktreeManager } from "./thread-worktree-manager"

/** The current test's temporary directory, set by the hooks in `setupSubmoduleTests`. */
export let temp: string

export const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
		stdio: ["pipe", "pipe", "pipe"],
	}).trim()

export const write = (dir: string, file: string, text: string) => fs.writeFile(path.join(dir, file), text)

export const read = (dir: string, file: string) => fs.readFile(path.join(dir, file), "utf8")

export function identity(dir: string) {
	git(dir, "config", "user.name", "Submodule test")
	git(dir, "config", "user.email", "test@example.invalid")
}

export async function repo(dir: string) {
	await fs.mkdir(dir, { recursive: true })
	git(dir, "init", "-b", "main")
	identity(dir)
	await write(dir, "file.txt", "base\n")
	git(dir, "add", ".")
	git(dir, "commit", "-m", "base")
}

export async function fixture(mode: "git" | "mm", configuredSubmodule = false, configuredMmPath?: string) {
	const leaf = path.join(temp, "leaf")
	const middle = path.join(temp, "middle")
	const source = path.join(temp, "source")
	await repo(leaf)
	await repo(middle)
	git(middle, "submodule", "add", "../leaf", "nested child")
	git(middle, "commit", "-am", "nested")
	await repo(source)
	git(source, "submodule", "add", "../middle", "vendor")
	git(source, "commit", "-am", "vendor")
	const workspace = path.join(temp, "workspace")
	const root = mode === "git" ? workspace : path.join(workspace, "api")
	await fs.mkdir(path.dirname(root), { recursive: true })
	if (configuredSubmodule) {
		await repo(workspace)
		git(workspace, "submodule", "add", "../source", "api")
		git(workspace, "commit", "-am", "configured module")
	} else git(temp, "clone", source, root)
	git(root, "submodule", "update", "--init", "--recursive")
	identity(root)
	if (mode === "mm") {
		await write(workspace, ".mmrc", "wrong-module\n")
		await write(workspace, ".mm.json", JSON.stringify({ modules: [{ path: "api", name: "API" }] }))
	}
	const manager = new ThreadWorktreeManager(path.join(temp, "storage"))
	await manager.configure({ mode: "git", mmPath: configuredMmPath ?? (mode === "mm" ? mmPath : ""), nodePath: "node" })
	return { workspace, root, manager }
}

export async function leaveVendorUnset(root: string) {
	const child = path.join(root, "vendor")
	const cache = git(child, "rev-parse", "--absolute-git-dir")
	git(root, "submodule", "deinit", "-f", "vendor")
	await fs.rm(cache, { recursive: true })
}

/** Gives each test in the calling file its own temporary directory. */
export function setupSubmoduleTests() {
	beforeEach(async () => {
		temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cline-nested-submodules-")))
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(temp, { force: true, recursive: true })
	}, 60_000)
}
