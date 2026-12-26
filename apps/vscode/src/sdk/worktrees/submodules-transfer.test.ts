import path from "node:path"
import { expect, it, vi } from "vitest"
import * as repositoryTools from "./repositories"
import { fixture, git, identity, read, setupSubmoduleTests, write } from "./submodules.test-support"
import { hasRealMm } from "./temp-project.test-support"

setupSubmoduleTests()

for (const mode of ["git", "mm"] as const) {
	const testForMode = it.skipIf(mode === "mm" && !hasRealMm)

	testForMode(
		`${mode}: detects staged-only data that differs from copied working files at any depth`,
		async () => {
			const { workspace, manager } = await fixture(mode)
			const mapping = await manager.create("staged", "Staged", workspace)
			const child = path.join(mapping.modules[0].path, "vendor", "nested child")
			await write(child, "file.txt", "staged version\n")
			git(child, "add", "file.txt")
			await write(child, "file.txt", "working version\n")
			await manager.bring("staged")
			expect((await manager.remove("staged")).warning).toContain("never copied here")
			expect((await manager.summary("staged")).loseOnRemove).toBeGreaterThan(0)
			expect(git(child, "show", ":file.txt")).toBe("staged version")
		},
		120_000,
	)

	testForMode(
		`${mode}: three-way undo in a descendant preserves later edits and its real index`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			const mapping = await manager.create("conflict", "Conflict", workspace)
			const child = path.join(mapping.modules[0].path, "vendor", "nested child")
			const home = path.join(root, "vendor", "nested child")
			await write(child, "file.txt", "copied\n")
			await manager.bring("conflict")
			await write(home, "file.txt", "later home edit\n")
			await write(home, "staged.txt", "staged by user\n")
			git(home, "add", "staged.txt")
			const before = git(home, "diff", "--cached")
			const result = await manager.undo("conflict")
			expect(result.conflicts).toEqual([
				[mapping.modules[0].name, "vendor/nested child/file.txt"].filter(Boolean).join("/"),
			])
			expect(await read(home, "file.txt")).toContain("<<<<<<<")
			expect(await read(home, "file.txt")).toContain("later home edit")
			expect(git(home, "diff", "--cached")).toBe(before)
		},
		120_000,
	)
	testForMode(
		`${mode}: a failed descendant transfer restores all repositories and their staged data`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			const mapping = await manager.create("rollback", "Rollback", workspace)
			const child = path.join(mapping.modules[0].path, "vendor", "nested child")
			const home = path.join(root, "vendor", "nested child")
			identity(child)
			await write(mapping.modules[0].path, "file.txt", "parent edits\n")
			await write(child, "file.txt", "staged child\n")
			git(child, "add", "file.txt")
			await write(child, "file.txt", "working child\n")
			await write(child, "new.txt", "untracked child\n")
			const original = repositoryTools.git
			let failed = false
			vi.spyOn(repositoryTools, "git").mockImplementation(async (cwd, args, ...rest) => {
				if (
					!failed &&
					cwd === path.join(mapping.modules[0].workspacePath, "vendor", "nested child") &&
					args[0] === "stash" &&
					args[1] === "apply"
				) {
					failed = true
					throw new Error("injected descendant transfer failure")
				}
				return original(cwd, args, ...rest)
			})
			await expect(manager.takeOver("rollback")).rejects.toThrow("injected descendant transfer failure")
			expect(git(root, "branch", "--show-current")).toBe("main")
			expect(git(mapping.modules[0].path, "branch", "--show-current")).toBe(mapping.branch)
			expect(await read(mapping.modules[0].path, "file.txt")).toBe("parent edits\n")
			expect(await read(child, "file.txt")).toBe("working child\n")
			expect(git(child, "show", ":file.txt")).toBe("staged child")
			expect(await read(child, "new.txt")).toBe("untracked child\n")
			expect(await read(home, "file.txt")).toBe("base\n")
			expect(git(home, "status", "--porcelain")).toBe("")
		},
		120_000,
	)
}

for (const mode of ["git", "mm"] as const) {
	it.skipIf(mode === "mm" && !hasRealMm)(
		`${mode}: takeover carries staged gitlinks even when the child is checked back out at HEAD`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			const mapping = await manager.create("staged-link", "Staged link", workspace)
			const parent = mapping.modules[0].path
			const child = path.join(parent, "vendor")
			const original = git(child, "rev-parse", "HEAD")
			identity(child)
			git(child, "commit", "--allow-empty", "-m", "gitlink B")
			const staged = git(child, "rev-parse", "HEAD")
			git(parent, "add", "vendor")
			git(child, "checkout", "--detach", original)
			git(parent, "config", "submodule.vendor.ignore", "all")
			git(parent, "config", "diff.ignoreSubmodules", "all")
			expect(git(parent, "status", "--porcelain", "--ignore-submodules=none")).toContain("MM vendor")
			expect((await manager.summary("staged-link")).uncommittedFiles).toBeGreaterThan(0)
			const result = await manager.takeOver("staged-link")
			expect(result.warning).toBeUndefined()
			expect(git(root, "rev-parse", ":vendor")).toBe(staged)
			expect(git(path.join(root, "vendor"), "cat-file", "-t", staged)).toBe("commit")
			expect(git(path.join(root, "vendor"), "rev-parse", "HEAD")).toBe(original)
			expect(git(parent, "diff", "--cached", "--ignore-submodules=none")).toBe("")
			expect((await manager.summary("staged-link")).loseOnRemove).toBe(0)
			expect(git(parent, "config", "submodule.vendor.ignore")).toBe("all")
		},
		120_000,
	)
}
