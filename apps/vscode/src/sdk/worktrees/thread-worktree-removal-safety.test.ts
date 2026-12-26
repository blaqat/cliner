import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { submoduleRemovalWarning } from "./repositories"
import {
	git,
	manager,
	read,
	repo,
	setupThreadWorktreeTests,
	temp,
	workspace,
	write,
} from "./thread-worktree-manager.test-support"

setupThreadWorktreeTests()

describe("worktree removal safety", () => {
	async function withSubmodule() {
		const upstream = path.join(temp, "upstream")
		await repo(upstream)
		git(workspace, "-c", "protocol.file.allow=always", "submodule", "add", upstream, "vendor/lib")
		git(workspace, "commit", "-am", "Add submodule")
		const mapping = await manager.create("safety", "Safety", workspace)
		return { mapping, child: path.join(mapping.cwd, "vendor/lib"), source: path.join(workspace, "vendor/lib") }
	}

	it("keeps a symlinked destination out of the failed-creation journal", async () => {
		const existing = path.join(temp, "other-worktree")
		git(workspace, "worktree", "add", "-b", "other", existing)
		await write(existing, "file.txt", "dirty\n")
		const dest = path.join(workspace, ".worktrees", "reuse-d9c0d34144")
		await fs.mkdir(path.dirname(dest))
		await fs.symlink(existing, dest, "junction")
		await expect(manager.create("reuse", "Reuse", workspace)).rejects.toThrow(/symlink/i)
		expect(await manager.get("reuse")).toBeUndefined()
		expect(await read(existing)).toBe("dirty\n")
	})

	it("refuses to remove a previously recorded worktree on a different branch", async () => {
		const mapping = await manager.create("changed", "Changed", workspace)
		git(mapping.cwd, "switch", "-c", "other-branch")
		await write(mapping.cwd, "file.txt", "dirty\n")
		await expect(manager.remove("changed")).rejects.toThrow(/branch/)
		expect(await read(mapping.cwd)).toBe("dirty\n")
	})

	it("finds bare and non-bare repositories anywhere in the worktree admin directory", async () => {
		const mapping = await manager.create("backup", "Backup", workspace)
		const admin = git(mapping.cwd, "rev-parse", "--absolute-git-dir")
		const backup = path.join(admin, "backup.git")
		git(workspace, "clone", "--bare", workspace, backup)
		git(backup, "branch", "backup-only")
		const embedded = path.join(backup, "objects", "embedded")
		git(workspace, "clone", workspace, embedded)
		git(embedded, "branch", "embedded-only")
		const { warning } = await manager.remove("backup")
		for (const item of ["`backup.git`", "branch `backup-only`", "`backup.git/objects/embedded`", "branch `embedded-only`"]) {
			expect(warning).toContain(item)
		}
		await expect(fs.access(mapping.cwd)).resolves.toBeUndefined()
	})

	it("takes the admin directory from the source registry, never from the checkout", async () => {
		const mapping = await manager.create("swapped", "Swapped", workspace)
		const admin = git(mapping.cwd, "rev-parse", "--absolute-git-dir")
		git(workspace, "clone", "--bare", workspace, path.join(admin, "backup.git"))
		git(path.join(admin, "backup.git"), "branch", "backup-only")
		const other = path.join(temp, "other")
		await repo(other)
		const decoy = path.join(temp, "decoy")
		git(other, "worktree", "add", "-b", "decoy", decoy)
		await fs.writeFile(path.join(mapping.cwd, ".git"), `gitdir: ${git(decoy, "rev-parse", "--absolute-git-dir")}\n`)
		expect(await submoduleRemovalWarning(mapping)).toContain(`The worktree repository changed at ${mapping.cwd}`)
	})

	it("counts matching source tracking refs, never tracking refs inside the worktree", async () => {
		const { mapping, child, source } = await withSubmodule()
		git(child, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Detached")
		const oid = git(child, "rev-parse", "HEAD")
		git(child, "branch", "review")
		git(child, "update-ref", "refs/remotes/origin/review", oid)
		const warning = await submoduleRemovalWarning(mapping)
		expect(warning).toContain(`branch \`review\` (${oid.slice(0, 7)})`)
		expect(warning).toContain(`commits on no branch (${oid.slice(0, 7)}) in \`vendor/lib\``)
		expect(warning).not.toContain(oid)
		git(child, "branch", "-D", "review")
		expect(await submoduleRemovalWarning(mapping)).toContain(`commits on no branch (${oid.slice(0, 7)}) in \`vendor/lib\``)
		git(source, "fetch", "--no-tags", child, "HEAD:refs/remotes/origin/review")
		git(child, "branch", "review")
		expect(await submoduleRemovalWarning(mapping)).toBeUndefined()
	})

	it("reinspects when a new stash appears after the removal warning", async () => {
		const { mapping, child } = await withSubmodule()
		await write(mapping.cwd, "file.txt", "uncopied\n")
		const original = await manager.remove("safety")
		expect(original.warning).toContain("never copied here")
		expect(original.warning).not.toContain("a stash")
		// The submodule's repository lives in the worktree's admin folder, so its stash goes with it.
		await write(child, "file.txt", "stashed\n")
		git(child, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "stash")
		const stash = git(child, "rev-parse", "refs/stash")
		const retry = await manager.remove("safety", original.removalConfirmation)
		expect(retry.warning).toContain("changed since")
		expect(retry.warning).toContain(`a stash (${stash.slice(0, 7)}) in \`vendor/lib\``)
		expect(git(child, "rev-parse", "refs/stash")).toBe(stash)
		// A caller's own review (the task delete's) binds the same state as Remove's warning.
		const review = await manager.reviewRemoval("safety")
		expect(review).toMatchObject({ removalConfirmation: retry.removalConfirmation })
		expect(review.refs).toContain(stash.slice(0, 7))
		await manager.remove("safety", review.removalConfirmation)
		expect(await manager.get("safety")).toBeUndefined()
	}, 60_000)

	it("reads each directory in an initialized submodule chain once", async () => {
		const { mapping, child } = await withSubmodule()
		const third = path.join(temp, "third")
		await repo(third)
		git(child, "-c", "protocol.file.allow=always", "submodule", "add", third, "nested")
		const nested = path.join(child, "nested")
		git(nested, "-c", "protocol.file.allow=always", "submodule", "add", workspace, "leaf")
		const modules = git(nested, "rev-parse", "--path-format=absolute", "--git-path", "modules")
		const calls = vi.spyOn(fs, "readdir")
		try {
			await submoduleRemovalWarning(mapping)
			const reads = calls.mock.calls.map(([dir]) => dir)
			expect(reads.filter((dir) => dir === modules)).toHaveLength(1)
			expect(reads.length).toBe(new Set(reads).size)
		} finally {
			calls.mockRestore()
		}
	})

	it("finds a cache moved under the admin directory and deinitialized", async ({ skip }) => {
		if (!git(temp, "help", "--config").includes("init.defaultSubmodulePathConfig")) skip()
		const { mapping, child } = await withSubmodule()
		const oid = git(child, "rev-parse", "HEAD")
		git(child, "branch", "alternate-only")
		const admin = git(mapping.cwd, "rev-parse", "--absolute-git-dir")
		const cache = path.join(admin, "modules", "alternate")
		await fs.mkdir(path.dirname(cache), { recursive: true })
		await fs.rename(path.join(child, ".git"), cache)
		await write(child, ".git", `gitdir: ${cache}\n`)
		git(child, "config", "core.worktree", child)
		git(mapping.cwd, "config", "core.repositoryformatversion", "1")
		git(mapping.cwd, "config", "extensions.submodulePathConfig", "true")
		git(mapping.cwd, "config", "submodule.vendor/lib.gitdir", cache)
		git(mapping.cwd, "submodule", "deinit", "-f", "--", "vendor/lib")
		expect(() => git(mapping.cwd, "config", "--get", "submodule.vendor/lib.gitdir")).toThrow()
		const { warning, removalConfirmation } = await manager.remove("safety")
		for (const item of ["`modules/alternate`", "branch `alternate-only`", oid.slice(0, 7)]) expect(warning).toContain(item)
		await manager.remove("safety", removalConfirmation)
		await expect(fs.access(cache)).rejects.toThrow()
	})

	it("checks the registered admin directory even when the checkout is missing", async () => {
		const { mapping, child } = await withSubmodule()
		const cache = git(mapping.cwd, "rev-parse", "--path-format=absolute", "--git-path", "modules/left/behind")
		const oid = git(child, "rev-parse", "HEAD")
		git(child, "branch", "left-behind")
		await fs.mkdir(path.dirname(cache), { recursive: true })
		await fs.rename(path.join(child, ".git"), cache)
		await fs.rm(mapping.cwd, { recursive: true })
		const { warning, removalConfirmation } = await manager.remove("safety")
		for (const item of ["`modules/left/behind`", "branch `left-behind`", oid.slice(0, 7)]) expect(warning).toContain(item)
		await manager.remove("safety", removalConfirmation)
		await expect(fs.access(cache)).rejects.toThrow()
	})

	it("lists a checked-out stash before removing the repository", async () => {
		const { mapping, child } = await withSubmodule()
		await write(child, "file.txt", "stashed\n")
		git(child, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "stash", "push")
		const oid = git(child, "rev-parse", "refs/stash")
		const { warning, removalConfirmation } = await manager.remove("safety")
		expect(warning).toContain(`Git work only this worktree has: a stash (${oid.slice(0, 7)}) in \`vendor/lib\`.`)
		expect(git(child, "rev-parse", "refs/stash")).toBe(oid)
		await manager.remove("safety", removalConfirmation)
		await expect(fs.access(mapping.cwd)).rejects.toThrow()
	})

	it("matches the full branch name and accepts a matching source branch that is ahead", async () => {
		const { mapping, child, source } = await withSubmodule()
		const oid = git(child, "rev-parse", "HEAD")
		git(child, "branch", "topic")
		git(child, "update-ref", "refs/remotes/origin/feature/topic", oid)
		expect((await manager.remove("safety")).warning).toContain("branch `topic`")
		git(source, "switch", "-c", "topic")
		git(source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Ahead")
		expect(await submoduleRemovalWarning(mapping)).toContain("`origin/feature/topic`")
		git(child, "update-ref", "-d", "refs/remotes/origin/feature/topic")
		expect((await manager.remove("safety")).message).toContain("Worktree removed")
	})

	it("names a repository it could not inspect and how to continue", async () => {
		const mapping = await manager.create("broken-child", "Broken child", workspace)
		const child = path.join(mapping.cwd, "missing-gitdir")
		await fs.mkdir(child)
		await write(child, ".git", "gitdir: missing\n")
		const { warning, removalConfirmation } = await manager.remove("broken-child")
		for (const item of ["`missing-gitdir/.git`", "Look by hand, or remove anyway"]) expect(warning).toContain(item)
		await manager.remove("broken-child", removalConfirmation)
		await expect(fs.access(mapping.cwd)).rejects.toThrow()
	})
})
