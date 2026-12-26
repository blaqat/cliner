import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { Logger } from "@/shared/services/Logger"
import { fixture, git, leaveVendorUnset, read, setupSubmoduleTests, temp, write } from "./submodules.test-support"
import { hasRealMm } from "./temp-project.test-support"

setupSubmoduleTests()

for (const mode of ["git", "mm"] as const) {
	const testForMode = it.skipIf(mode === "mm" && !hasRealMm)
	testForMode(
		`${mode}: leaves unavailable uncached submodules unset through diff, copy, takeover and removal`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			const original = path.join(root, "vendor", "nested child")
			const parent = path.dirname(original)
			const logs = vi.spyOn(Logger, "log")
			git(parent, "submodule", "deinit", "-f", "--", "nested child")
			const metadata = git(parent, "rev-parse", "--absolute-git-dir")
			await fs.rm(path.join(metadata, "modules", "nested child"), { recursive: true })
			git(parent, "config", "submodule.nested child.url", path.join(temp, "unavailable"))
			const mapping = await manager.create("skip", "Skipped submodule", workspace)
			const child = path.join(mapping.modules[0].path, "vendor", "nested child")
			expect(logs).toHaveBeenCalledWith(expect.stringMatching(/left nested child unset, like your workspace/i))
			await expect(fs.access(path.join(child, ".git"))).rejects.toThrow()
			expect((await manager.summary("skip")).changedFiles).toBe(0)
			await write(mapping.modules[0].path, "file.txt", "thread change\n")
			expect((await manager.diffs("skip")).flatMap((diff) => diff.paths)).toEqual([
				[mapping.modules[0].name, "file.txt"].filter(Boolean).join("/"),
			])
			expect((await manager.summary("skip")).changedFiles).toBe(1)
			expect((await manager.remove("skip")).warning).toContain("never copied here")
			await manager.bring("skip")
			expect(await read(root, "file.txt")).toBe("thread change\n")
			expect((await manager.summary("skip")).loseOnRemove).toBe(0)
			expect(await manager.settled([{ id: "skip", isSettled: true }])).toHaveLength(1)
			await manager.undo("skip")
			expect((await manager.takeOver("skip")).warning).toBeUndefined()
			expect(await read(root, "file.txt")).toBe("thread change\n")
			await expect(fs.access(path.join(original, ".git"))).rejects.toThrow()
			expect((await manager.remove("skip")).warning).toBeUndefined()
			await expect(fs.access(mapping.cwd)).rejects.toThrow()
		},
		120_000,
	)

	testForMode(
		`${mode}: warns and finishes when a checked-out submodule cannot fetch the recorded commit`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			const source = path.join(root, "vendor")
			const original = git(source, "rev-parse", "HEAD")
			const unavailable = "1".repeat(original.length)
			git(root, "submodule", "set-url", "vendor", path.join(temp, "unavailable"))
			git(root, "add", ".gitmodules")
			git(root, "update-index", "--cacheinfo", `160000,${unavailable},vendor`)
			git(root, "commit", "-m", "record unavailable gitlink")
			const warnings = vi.spyOn(Logger, "warn")
			const mapping = await manager.create("fetch", "Unavailable commit", workspace)
			expect(warnings).toHaveBeenCalledWith(expect.stringContaining("Git couldn't fetch"))
			expect(warnings).toHaveBeenCalledWith(expect.stringMatching(/left vendor unset\./i))
			await expect(fs.access(path.join(mapping.modules[0].path, "vendor", ".git"))).rejects.toThrow()
			expect(git(source, "rev-parse", "HEAD")).toBe(original)
			expect((await manager.summary("fetch")).changedFiles).toBe(0)
			expect((await manager.remove("fetch")).warning).toBeUndefined()
		},
		120_000,
	)

	testForMode(
		`${mode}: fetches a missing submodule commit under Git's submodule transport policy`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			const middle = path.join(temp, "middle")
			git(middle, "commit", "--allow-empty", "-m", "only upstream")
			const upstreamOnly = git(middle, "rev-parse", "HEAD")
			git(root, "update-index", "--cacheinfo", `160000,${upstreamOnly},vendor`)
			git(root, "commit", "-m", "record upstream-only gitlink")
			const warnings = vi.spyOn(Logger, "warn")
			const mapping = await manager.create("policy", "Transport policy", workspace)
			expect(warnings).toHaveBeenCalledWith(expect.stringMatching(/left vendor unset\./i))
			await expect(fs.access(path.join(mapping.modules[0].path, "vendor", ".git"))).rejects.toThrow()
		},
		120_000,
	)
}

for (const mode of ["git", "mm"] as const) {
	const testForMode = it.skipIf(mode === "mm" && !hasRealMm)

	testForMode(
		`${mode}: retains a missing unset gitlink in the temporary diff index`,
		async () => {
			const { workspace, root, manager } = await fixture(mode)
			await leaveVendorUnset(root)
			const mapping = await manager.create("missing-unset", "Missing unset", workspace)
			const parent = mapping.modules[0].path
			const index = git(parent, "ls-files", "--stage", "vendor")
			await fs.rm(path.join(parent, "vendor"), { recursive: true })
			await write(parent, "file.txt", "parent edit\n")
			const [diff] = await manager.diffs("missing-unset")
			expect(diff.patch).toContain("+parent edit")
			expect(diff.patch).not.toContain("vendor")
			expect(git(parent, "ls-files", "--stage", "vendor")).toBe(index)
		},
		120_000,
	)
}
