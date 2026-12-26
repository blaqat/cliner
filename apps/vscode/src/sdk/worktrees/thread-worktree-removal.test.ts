import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { deleteWorktree } from "@/core/controller/worktree/deleteWorktree"
import { mergeWorktree } from "@/core/controller/worktree/mergeWorktree"
import * as workspacePaths from "@/utils/path"
import { hasRealMm, mmPath } from "./temp-project.test-support"
import { ThreadWorktreeManager, taskWorktreeKey } from "./thread-worktree-manager"
import {
	git,
	manager,
	read,
	repo,
	setupThreadWorktreeTests,
	storage,
	temp,
	workspace,
	write,
} from "./thread-worktree-manager.test-support"

setupThreadWorktreeTests()

it("asks before removing a leftover folder that has edits of its own", async () => {
	const m = await manager.create("leftover", "Leftover", workspace)
	await manager.takeOver("leftover")
	await write(m.cwd, "file.txt", "edited after the switch\n")
	expect((await manager.remove("leftover")).warning).toContain("leftover worktree folder has edits")
	expect((await manager.summary("leftover")).loseOnRemove).toBe(1)
}, 60_000)
it("warns on removal of changes never copied here, including later changes", async () => {
	const m = await manager.create("remove", "Remove", workspace)
	await write(m.cwd, "file.txt", "first\n")
	expect((await manager.remove("remove")).warning).toContain("never copied here")
	await manager.bring("remove")
	await write(m.cwd, "file.txt", "later\n")
	const { warning, removalConfirmation } = await manager.remove("remove")
	expect(warning).toContain("never copied here")
	await manager.remove("remove", removalConfirmation)
	expect(await manager.get("remove")).toBeUndefined()
}, 60_000)

it("reinspects when another window replaces a task worktree after a removal warning", async () => {
	const other = new ThreadWorktreeManager(storage)
	const task = { id: "replace", beforeCreate: async () => {} }
	const id = taskWorktreeKey(task.id)
	const first = await manager.create(id, "Replace", workspace, false, task)
	await write(first.cwd, "file.txt", "first edits\n")
	const original = await manager.remove(id)
	expect(original.warning).toContain("never copied here")
	await other.bring(id)
	await other.remove(id)
	const replacement = await other.create(id, "Replace", workspace, false, task)
	await write(replacement.cwd, "file.txt", "replacement edits\n")

	const retry = await manager.remove(id, original.removalConfirmation)
	expect(retry.warning).toContain("changed since")
	expect(await read(replacement.cwd)).toBe("replacement edits\n")
	expect(retry.removalConfirmation).not.toBe(original.removalConfirmation)
}, 60_000)

it("reinspects when newer edits arrive in the same worktree after a warning", async () => {
	const mapping = await manager.create("newer", "Newer", workspace)
	await write(mapping.cwd, "file.txt", "old edits\n")
	const original = await manager.remove("newer")
	await write(mapping.cwd, "file.txt", "new edits\n")
	const retry = await manager.remove("newer", original.removalConfirmation)
	expect(retry.warning).toContain("changed since")
	expect(await read(mapping.cwd)).toBe("new edits\n")
	await manager.remove("newer", retry.removalConfirmation)
	expect(await manager.get("newer")).toBeUndefined()
}, 60_000)

it("warns about dirty editors even when the task worktree is clean on disk", async () => {
	const task = { id: "dirty-editor", beforeCreate: async () => {} }
	const mapping = await manager.create(taskWorktreeKey(task.id), "Dirty editor", workspace, false, task)
	const withEditors = new ThreadWorktreeManager(storage, () => [{ path: path.join(mapping.cwd, "file.txt"), version: 2 }])
	const result = await withEditors.remove(mapping.threadId)
	expect(result.warning).toContain("unsaved")
	expect(result.warning).toContain("file.txt")
	expect(result.warning).toContain("other windows")
	expect(await read(mapping.cwd)).toBe("base\n")
}, 60_000)

it.each(["delete", "merge"] as const)("honors a running task thread when general Worktrees requests %s", async (action) => {
	const task = { id: "general", beforeCreate: async () => {} }
	const mapping = await manager.create(taskWorktreeKey(task.id), "General", workspace, false, task)
	await fs.appendFile(path.join(workspace, ".git", "info", "exclude"), "\n.worktrees/\n")
	const cwd = vi.spyOn(workspacePaths, "getWorkspacePath").mockResolvedValue(workspace)
	const release = await manager.acquireSessionLease("member", async () => ({ mapping }))
	try {
		const controller = { removeGitWorktree: manager.removeCheckout.bind(manager) } as never
		const result =
			action === "delete"
				? await deleteWorktree(controller, {
						metadata: undefined,
						path: mapping.cwd,
						force: true,
						deleteBranch: false,
						branchName: mapping.branch,
					})
				: await mergeWorktree(controller, {
						metadata: undefined,
						worktreePath: mapping.cwd,
						targetBranch: "main",
						deleteAfterMerge: true,
					})
		expect(result.message).toContain("every thread")
		expect(await read(mapping.cwd)).toBe("base\n")
		expect(await manager.get(mapping.threadId)).toEqual(mapping)
	} finally {
		await release()
		cwd.mockRestore()
	}
}, 60_000)

it("general Worktrees deletes a Cline worktree through its own review and confirmation", async () => {
	const mapping = await manager.create("general-delete", "General delete", workspace)
	await write(mapping.cwd, "file.txt", "uncopied\n")
	const cwd = vi.spyOn(workspacePaths, "getWorkspacePath").mockResolvedValue(workspace)
	const controller = { removeGitWorktree: manager.removeCheckout.bind(manager) } as never
	const request = (removalConfirmation?: string) => ({
		metadata: undefined,
		path: mapping.cwd,
		force: true,
		deleteBranch: false,
		branchName: mapping.branch,
		...(removalConfirmation ? { removalConfirmation } : {}),
	})
	try {
		// Force in the general view doesn't skip Cline's checks.
		const first = await deleteWorktree(controller, request())
		expect(first).toMatchObject({ success: false, message: expect.stringContaining("never copied here") })
		expect(first.removalConfirmation).toBeTruthy()
		await write(mapping.cwd, "file.txt", "newer\n")
		const stale = await deleteWorktree(controller, request(first.removalConfirmation))
		expect(stale).toMatchObject({ success: false, message: expect.stringContaining("changed since") })
		expect(await read(mapping.cwd)).toBe("newer\n")
		const done = await deleteWorktree(controller, request(stale.removalConfirmation))
		expect(done.success).toBe(true)
		expect(await manager.get(mapping.threadId)).toBeUndefined()
		expect(git(workspace, "worktree", "list")).not.toContain(mapping.cwd)
	} finally {
		cwd.mockRestore()
	}
}, 60_000)

it("warns about disappearing Git refs when general Worktrees deletes an unmanaged checkout", async () => {
	const checkout = path.join(temp, "unmanaged")
	git(workspace, "worktree", "add", "-b", "unmanaged", checkout)
	const nested = path.join(checkout, "nested")
	await repo(nested)
	const oid = git(nested, "rev-parse", "HEAD")
	const cwd = vi.spyOn(workspacePaths, "getWorkspacePath").mockResolvedValue(workspace)
	try {
		const result = await deleteWorktree({ removeGitWorktree: manager.removeCheckout.bind(manager) } as never, {
			metadata: undefined,
			path: checkout,
			force: true,
			deleteBranch: false,
			branchName: "unmanaged",
		})
		expect(result.message).toContain(oid.slice(0, 7))
		expect(result.success).toBe(false)
		expect(await read(nested)).toBe("base\n")
	} finally {
		cwd.mockRestore()
	}
}, 60_000)

// Mutate after capture to model an editor changing the isolate mid-bring.
for (const mode of ["git", "mm"] as const) {
	it.skipIf(mode === "mm" && !hasRealMm)(
		`${mode}: removal checks the exact trees captured by bring`,
		async () => {
			if (mode === "mm") {
				await manager.configure({ mode: "git", mmPath, nodePath: "node" })
				await fs.rm(workspace, { recursive: true, force: true })
				await repo(path.join(workspace, "api"))
				await repo(path.join(workspace, "web"))
				await write(workspace, ".mmrc", "api\nweb\n")
			}
			const mapping = await manager.create("capture", "Capture", workspace)
			for (const module of mapping.modules) await write(module.path, "file.txt", "captured\n")
			const original = manager.diffs.bind(manager)
			const spy = vi.spyOn(manager, "diffs").mockImplementationOnce(async (...args) => {
				const captured = await original(...args)
				for (const module of mapping.modules) await write(module.path, "file.txt", "later\n")
				return captured
			})
			await manager.bring("capture")
			spy.mockRestore()
			for (const module of mapping.modules) expect(await read(module.workspacePath)).toBe("captured\n")
			expect((await manager.remove("capture")).warning).toContain("never copied here")
			for (const module of mapping.modules) expect(await read(module.path)).toBe("later\n")
		},
		60_000,
	)
}

for (const mode of ["git", "mm"] as const) {
	it.skipIf(mode === "mm" && !hasRealMm)(
		`${mode}: removal preserves staged-only versions even after bringing working files`,
		async () => {
			if (mode === "mm") {
				await manager.configure({ mode: "git", mmPath, nodePath: "node" })
				await fs.rm(workspace, { recursive: true, force: true })
				await repo(path.join(workspace, "api"))
				await repo(path.join(workspace, "web"))
				await write(workspace, ".mmrc", "api\nweb\n")
			}
			const mapping = await manager.create("staged-only", "Staged", workspace)
			for (const module of mapping.modules) {
				await write(module.path, "file.txt", "staged only\n")
				git(module.path, "add", "file.txt")
				await write(module.path, "file.txt", "base\n")
			}
			expect((await manager.remove("staged-only")).warning).toContain("never copied here")
			for (const module of mapping.modules) await write(module.path, "file.txt", "working files\n")
			await manager.bring("staged-only")
			expect((await manager.remove("staged-only")).warning).toContain("never copied here")
			for (const module of mapping.modules) expect(git(module.path, "show", ":file.txt")).toBe("staged only")
		},
		60_000,
	)
}

for (const mode of ["git", "mm"] as const) {
	it.skipIf(mode === "mm" && !hasRealMm)(
		`${mode}: removal requires confirmation when the real index cannot be inspected`,
		async () => {
			if (mode === "mm") {
				await manager.configure({ mode: "git", mmPath, nodePath: "node" })
				await fs.rm(workspace, { recursive: true, force: true })
				await repo(path.join(workspace, "api"))
				await repo(path.join(workspace, "web"))
				await write(workspace, ".mmrc", "api\nweb\n")
			}
			const mapping = await manager.create("index-error", "Index error", workspace)
			for (const module of mapping.modules) await write(module.path, "file.txt", "brought\n")
			await manager.bring("index-error")
			const module = mapping.modules[0]
			await fs.writeFile(path.resolve(module.path, git(module.path, "rev-parse", "--git-path", "index")), "invalid index")
			expect((await manager.remove("index-error")).warning).toContain("never copied here")
			expect(await manager.get("index-error")).toBeDefined()
			await fs.access(mapping.cwd)
		},
		60_000,
	)
}
