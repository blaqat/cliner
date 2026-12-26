import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"
import { fixture, git, identity, read, setupSubmoduleTests, write } from "./submodules.test-support"
import { hasRealMm, mmPath } from "./temp-project.test-support"

setupSubmoduleTests()

for (const mode of ["git", "mm"] as const) {
	const testForMode = it.skipIf(mode === "mm" && !hasRealMm)

	testForMode(
		`${mode}: create, diff, bring, undo, try and remove nested relative-URL submodules`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			const mapping = await manager.create("nested", "Nested", workspace)
			const module = mapping.modules[0]
			const child = path.join(module.path, "vendor", "nested child")
			const home = path.join(root, "vendor", "nested child")
			const originalHead = git(home, "rev-parse", "HEAD")
			expect(git(child, "branch", "--show-current")).toBe("")
			expect(git(module.path, "submodule", "status", "--recursive").split("\n")).toHaveLength(2)
			identity(child)
			await write(child, "committed.txt", "committed\n")
			git(child, "add", "committed.txt")
			git(child, "commit", "-m", "child commit")
			const head = git(child, "rev-parse", "HEAD")
			const middle = path.dirname(child)
			identity(middle)
			git(middle, "add", "nested child")
			git(middle, "commit", "-m", "move nested gitlink")
			git(module.path, "add", "vendor")
			git(module.path, "commit", "-m", "move vendor gitlink")
			await write(child, "staged.txt", "staged\n")
			git(child, "add", "staged.txt")
			await write(child, "file.txt", "working\n")
			await write(child, "new.txt", "untracked\n")
			git(module.path, "config", "diff.ignoreSubmodules", "all")
			git(module.path, "config", "submodule.vendor.ignore", "all")
			const index = git(child, "diff", "--cached")
			const diffs = await manager.diffs("nested")
			const descendant = diffs.find((diff) => diff.worktreePath === child)!
			expect(descendant.paths).toHaveLength(4)
			expect(descendant.patch).toContain("+committed")
			expect(git(child, "diff", "--cached")).toBe(index)
			expect((await manager.remove("nested")).warning).toContain("never copied here")
			expect((await manager.summary("nested")).loseOnRemove).toBeGreaterThan(0)
			await manager.bring("nested")
			expect(await read(home, "file.txt")).toBe("working\n")
			expect(await read(home, "staged.txt")).toBe("staged\n")
			expect(await read(home, "new.txt")).toBe("untracked\n")
			expect(git(home, "rev-parse", "HEAD")).toBe(head)
			expect((await manager.diffs("nested", true)).every((diff) => !diff.patch)).toBe(true)
			expect((await manager.undo("nested")).conflicts).toEqual([])
			expect(await read(home, "file.txt")).toBe("base\n")
			expect(git(home, "rev-parse", "HEAD")).toBe(originalHead)
			await expect(fs.access(path.join(home, "committed.txt"))).rejects.toThrow()
			if (mode === "mm") {
				execFileSync("node", [mmPath, "try", mapping.branch], { cwd: workspace, stdio: "pipe" })
				expect(await read(home, "file.txt")).toBe("working\n")
				execFileSync("node", [mmPath, "try"], { cwd: workspace, stdio: "pipe" })
				expect(await read(home, "file.txt")).toBe("base\n")
				await manager.assertPresent(mapping)
			}
			const result = await manager.takeOver("nested")
			expect(result.warning).toBeUndefined()
			expect(git(root, "branch", "--show-current")).toBe(mapping.branch)
			expect(git(home, "rev-parse", "HEAD")).toBe(head)
			expect(git(home, "show", ":staged.txt")).toBe("staged")
			expect(await read(home, "file.txt")).toBe("working\n")
			expect(await read(home, "new.txt")).toBe("untracked\n")
			expect((await manager.summary("nested")).loseOnRemove).toBe(0)
			expect((await manager.remove("nested")).warning).toBeUndefined()
			expect(await read(home, "new.txt")).toBe("untracked\n")
			expect(await manager.get("nested")).toBeUndefined()
		},
		120_000,
	)
	testForMode(
		`${mode}: copied nested edits remove safely, but later edits and commits in the leftover folder warn`,
		async () => {
			const { workspace, manager } = await fixture(mode)
			const mapping = await manager.create("later", "Later", workspace)
			const child = path.join(mapping.modules[0].path, "vendor", "nested child")
			await write(child, "file.txt", "copied\n")
			await manager.bring("later")
			expect((await manager.summary("later")).loseOnRemove).toBe(0)
			await write(child, "file.txt", "later\n")
			expect((await manager.remove("later")).warning).toContain("never copied here")
			await manager.undo("later")
			await manager.takeOver("later")
			identity(child)
			git(child, "commit", "--allow-empty", "-m", "leftover commit")
			expect((await manager.remove("later")).warning).toContain("leftover")
		},
		120_000,
	)
}
