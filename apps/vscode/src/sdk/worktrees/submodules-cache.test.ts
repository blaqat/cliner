import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"
import * as repositoryTools from "./repositories"
import { fixture, git, identity, leaveVendorUnset, read, setupSubmoduleTests, temp } from "./submodules.test-support"
import { hasRealMm } from "./temp-project.test-support"

setupSubmoduleTests()

it("git: initializes a deinitialized descendant from its local cache", async () => {
	const { workspace, root, manager } = await fixture("git")
	git(root, "submodule", "deinit", "-f", "vendor")
	const mapping = await manager.create("deinitialized", "Deinitialized", workspace)
	const child = path.join(mapping.modules[0].path, "vendor", "nested child")
	expect(await read(child, "file.txt")).toBe("base\n")
	expect(git(child, "branch", "--show-current")).toBe("")
	await manager.remove("deinitialized")
}, 120_000)

for (const mode of ["git", "mm"] as const) {
	const testForMode = it.skipIf(mode === "mm" && !hasRealMm)
	testForMode(
		`${mode}: protects local branches in a deinitialized worktree cache`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			await leaveVendorUnset(root)
			const mapping = await manager.create("cache-branch", "Cache branch", workspace)
			const parent = mapping.modules[0].path
			const child = path.join(parent, "vendor")
			git(parent, "submodule", "update", "--init", "vendor")
			const base = git(child, "rev-parse", "HEAD")
			const cache = git(child, "rev-parse", "--absolute-git-dir")
			identity(child)
			git(child, "switch", "-c", "local-only")
			git(child, "commit", "--allow-empty", "-m", "local submodule work")
			const commit = git(child, "rev-parse", "HEAD")
			git(child, "checkout", "--detach", base)
			git(parent, "submodule", "deinit", "-f", "vendor")
			expect((await manager.remove("cache-branch")).warning).toMatch(
				/branch `local-only` \([0-9a-f]{7}\).* in `[^`]*vendor`/,
			)
			expect(git(parent, `--git-dir=${cache}`, "rev-parse", "refs/heads/local-only")).toBe(commit)
			expect(
				(await manager.remove("cache-branch", (await manager.remove("cache-branch")).removalConfirmation)).message,
			).toContain("Worktree removed")
			expect(await repositoryTools.exists(cache)).toBe(false)
		},
		120_000,
	)

	testForMode(
		`${mode}: retries creation when the mapping was saved before unset submodule metadata`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			await leaveVendorUnset(root)
			const first = await manager.create("resume-unset", "Resume unset", workspace)
			const entry = await fs.readdir(path.join(manager.storageDir, "threads"))
			const file = path.join(manager.storageDir, "threads", entry[0])
			const persisted = JSON.parse(await fs.readFile(file, "utf8"))
			delete persisted.unsetSubmodules
			await fs.writeFile(file, JSON.stringify(persisted))
			const resumed = await manager.create("resume-unset", "Resume unset", workspace)
			expect(resumed.cwd).toBe(first.cwd)
			expect((await manager.summary("resume-unset")).changedFiles).toBe(0)
		},
		120_000,
	)
}

it("git: finds a configured deinitialized cache that Git restores offline", async (ctx) => {
	if (!git(temp, "help", "--config").split("\n").includes("init.defaultSubmodulePathConfig"))
		ctx.skip("Git does not support configured submodule paths")
	const { workspace, root, manager } = await fixture("git")
	const child = path.join(root, "vendor")
	const cache = git(child, "rev-parse", "--absolute-git-dir")
	const custom = ".git/modules/alternate"
	git(root, "submodule", "set-url", "vendor", path.join(temp, "unreachable"))
	git(root, "commit", "-am", "offline URL")
	git(root, "submodule", "deinit", "-f", "vendor")
	await fs.mkdir(path.dirname(path.join(root, custom)), { recursive: true })
	await fs.rename(cache, path.join(root, custom))
	git(root, "config", "core.repositoryformatversion", "1")
	git(root, "config", "extensions.submodulePathConfig", "true")
	git(root, "config", "submodule.vendor.gitdir", custom)
	git(root, "submodule", "update", "--init", "vendor")
	git(root, "submodule", "deinit", "-f", "vendor")
	git(root, "config", "submodule.vendor.gitdir", custom)
	const mapping = await manager.create("custom-cache", "Custom cache", workspace)
	expect(await read(path.join(mapping.cwd, "vendor"), "file.txt")).toBe("base\n")
	expect(await repositoryTools.exists(path.join(child, ".git"))).toBe(false)
}, 120_000)
