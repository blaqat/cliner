import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"
import { fixture, git, identity, setupSubmoduleTests, temp, write } from "./submodules.test-support"
import { hasRealMm } from "./temp-project.test-support"

setupSubmoduleTests()

for (const mode of ["git", "mm"] as const) {
	const testForMode = it.skipIf(mode === "mm" && !hasRealMm)

	testForMode(
		`${mode}: treats a missing descendant as unsafe instead of reading the enclosing repository`,
		async () => {
			const { workspace, manager } = await fixture(mode)
			const mapping = await manager.create("missing-child", "Missing child", workspace)
			await fs.rm(path.join(mapping.modules[0].path, "vendor", "nested child", ".git"), { force: true, recursive: true })
			await expect(manager.assertPresent(mapping)).rejects.toThrow("not a repository root")
			expect((await manager.remove("missing-child")).warning).toContain("never copied here")
		},
		120_000,
	)
}

it("never treats a new embedded repository as a copied file", async () => {
	const { workspace, manager } = await fixture("git")
	const mapping = await manager.create("embedded", "Embedded", workspace)
	git(temp, "clone", path.join(temp, "leaf"), path.join(mapping.cwd, "extra"))
	await expect(manager.diffs("embedded")).rejects.toThrow("`extra` is a Git repository added or removed inside the worktree")
	expect(await manager.summary("embedded")).toMatchObject({ changedFiles: 1, uncopiedFiles: 1, loseOnRemove: 1 })
	await write(mapping.cwd, "new.txt", "new\n")
	expect(await manager.summary("embedded")).toMatchObject({ changedFiles: 2, loseOnRemove: 2 })
	await expect(manager.bring("embedded")).rejects.toThrow("Open the worktree and move it by hand")
	const { warning } = await manager.remove("embedded")
	expect(warning).toContain("Changes were never copied here, including `extra`, a Git repository added inside the worktree.")
	expect(warning).not.toContain("Couldn't check")
	expect(warning).not.toContain(mapping.cwd)
	await fs.access(path.join(mapping.cwd, "extra", "file.txt"))
}, 120_000)

it("protects descendant commits with no net file changes even when Git ignores submodules", async () => {
	const { workspace, manager } = await fixture("git")
	const mapping = await manager.create("empty-child", "Empty child commit", workspace)
	const child = path.join(mapping.modules[0].path, "vendor", "nested child")
	identity(child)
	git(child, "commit", "--allow-empty", "-m", "unpublished child commit")
	git(path.dirname(child), "config", "submodule.nested child.ignore", "all")
	git(mapping.modules[0].path, "config", "submodule.vendor.ignore", "all")
	expect((await manager.summary("empty-child")).loseOnRemove).toBeGreaterThan(0)
	expect((await manager.remove("empty-child")).warning).toContain("never copied here")
	await manager.bring("empty-child")
	expect((await manager.summary("empty-child")).loseOnRemove).toBe(0)
	expect((await manager.remove("empty-child")).warning).toBeUndefined()
}, 120_000)
