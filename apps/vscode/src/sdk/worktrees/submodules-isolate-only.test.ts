import path from "node:path"
import { expect, it } from "vitest"
import * as repositoryTools from "./repositories"
import { fixture, git, read, setupSubmoduleTests, write } from "./submodules.test-support"
import { hasRealMm } from "./temp-project.test-support"

setupSubmoduleTests()

for (const mode of ["git", "mm"] as const) {
	const testForMode = it.skipIf(mode === "mm" && !hasRealMm)

	testForMode.each([false, true])(
		`${mode}: transfers parent edits with an isolate-only submodule (dirty: %s)`,
		async (dirty) => {
			const { workspace, root, manager } = await fixture(mode)
			git(root, "submodule", "deinit", "-f", "vendor")
			const mapping = await manager.create("isolate-only", "Isolate only", workspace)
			const parent = mapping.modules[0].path
			const child = path.join(parent, "vendor", "nested child")
			await write(parent, "file.txt", "parent edit\n")
			if (dirty) await write(child, "file.txt", "child edit\n")
			const copy = await manager.bring("isolate-only")
			expect(copy.files).toBe(1)
			expect(await read(root, "file.txt")).toBe("parent edit\n")
			expect((await manager.summary("isolate-only")).loseOnRemove > 0).toBe(dirty)
			await manager.undo("isolate-only")
			const takeover = await manager.takeOver("isolate-only")
			expect(takeover.mapping?.takenOver).toBe(true)
			expect(await read(root, "file.txt")).toBe("parent edit\n")
			expect(await repositoryTools.exists(path.join(root, "vendor", ".git"))).toBe(false)
			if (dirty) {
				for (const result of [copy, takeover])
					expect(result.warning).toMatch(/vendor.*only.*worktree.*git submodule update/)
				expect(await read(child, "file.txt")).toBe("child edit\n")
				expect((await manager.remove("isolate-only")).warning).toBeDefined()
			} else {
				for (const result of [copy, takeover]) expect(result.warning).toBeUndefined()
				expect((await manager.remove("isolate-only")).warning).toBeUndefined()
			}
		},
		120_000,
	)
}
