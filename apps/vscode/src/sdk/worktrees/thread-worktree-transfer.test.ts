import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"
import { ThreadWorktreeManager } from "./thread-worktree-manager"
import { git, manager, read, setupThreadWorktreeTests, storage, workspace, write } from "./thread-worktree-manager.test-support"

setupThreadWorktreeTests()

it("creates a git worktree, persists its mapping, reuses it and removes it", async () => {
	const mapping = await manager.create("thread-1", "Fix the login", workspace)
	expect(git(mapping.cwd, "branch", "--show-current")).toBe(mapping.branch)
	expect(mapping.branch).toMatch(/^cline\/fix-the-login-/)
	const reloaded = new ThreadWorktreeManager(storage)
	expect(await reloaded.get("thread-1")).toEqual(mapping)
	expect(await reloaded.create("thread-1", "renamed", workspace)).toEqual(mapping)
	await reloaded.remove("thread-1")
	expect(await reloaded.get("thread-1")).toBeUndefined()
	expect(git(workspace, "worktree", "list")).not.toContain(mapping.cwd)
}, 60_000)
it("diffs committed, staged, unstaged and untracked files without changing the index", async () => {
	const m = await manager.create("diff", "Diff", workspace)
	await write(m.cwd, "file.txt", "commit\n")
	git(m.cwd, "commit", "-am", "change")
	await write(m.cwd, "staged.txt", "staged\n")
	git(m.cwd, "add", "staged.txt")
	await write(m.cwd, "file.txt", "unstaged\n")
	await write(m.cwd, "new.txt", "new\n")
	const before = git(m.cwd, "diff", "--cached")
	const [diff] = await manager.diffs("diff")
	expect(diff.paths.sort()).toEqual(["file.txt", "new.txt", "staged.txt"])
	expect(diff.patch).toContain("+unstaged")
	expect(git(m.cwd, "diff", "--cached")).toBe(before)
}, 60_000)
it("brings changes here, saves the patch and undoes a clean bring-in", async () => {
	const m = await manager.create("bring", "Bring", workspace)
	await write(m.cwd, "file.txt", "brought\n")
	await write(m.cwd, "new.txt", "new\n")
	await manager.bring("bring")
	expect(await read(workspace)).toBe("brought\n")
	const saved = (await manager.get("bring"))!.bringIns[0].patches[0].file
	expect(await fs.readFile(saved, "utf8")).toContain("+brought")
	expect((await manager.undo("bring")).conflicts).toEqual([])
	expect(await read(workspace)).toBe("base\n")
	await expect(fs.access(path.join(workspace, "new.txt"))).rejects.toThrow()
}, 60_000)
it("explains a bring-in that clashes with the workspace's own uncommitted edits, and changes nothing", async () => {
	const m = await manager.create("clash", "Clash", workspace)
	await write(m.cwd, "file.txt", "from the thread\n")
	await write(workspace, "file.txt", "edited in the workspace\n")
	await expect(manager.bring("clash")).rejects.toThrow(
		"Your workspace has its own changes to `file.txt` that clash with this thread's. Commit, stash or undo them in your workspace, then copy again.",
	)
	expect(await read(workspace)).toBe("edited in the workspace\n")
	expect((await manager.get("clash"))!.bringIns).toEqual([])
}, 60_000)
it("undo reports overlapping later edits as conflicts and preserves the real index", async () => {
	const m = await manager.create("conflict", "Conflict", workspace)
	await write(m.cwd, "file.txt", "brought\n")
	await manager.bring("conflict")
	await write(workspace, "file.txt", "later edit\n")
	await write(workspace, "user-staged.txt", "staged by user\n")
	git(workspace, "add", "user-staged.txt")
	const before = git(workspace, "diff", "--cached")
	const result = await manager.undo("conflict")
	expect(result.conflicts).toEqual(["file.txt"])
	expect(await read(workspace)).toContain("<<<<<<<")
	expect(await read(workspace)).toContain("later edit")
	expect(git(workspace, "diff", "--cached")).toBe(before)
}, 60_000)
it("warns before taking over a dirty workspace and leaves both branches attached", async () => {
	const m = await manager.create("dirty", "Dirty", workspace)
	await write(workspace, "file.txt", "user change\n")
	expect((await manager.takeOver("dirty")).warning).toContain("workspace has uncommitted changes")
	expect(git(workspace, "branch", "--show-current")).toBe("main")
	expect(git(m.cwd, "branch", "--show-current")).toBe(m.branch)
}, 60_000)
it("takes over a committed branch without deleting the isolate", async () => {
	const m = await manager.create("take", "Take", workspace)
	await write(m.cwd, "file.txt", "committed\n")
	git(m.cwd, "commit", "-am", "change")
	expect((await manager.takeOver("take")).warning).toBeUndefined()
	expect(git(workspace, "branch", "--show-current")).toBe(m.branch)
	expect(await read(workspace)).toBe("committed\n")
	await fs.access(m.cwd)
}, 60_000)
it("switches the workspace to the branch carrying the worktree's uncommitted edits along", async () => {
	const m = await manager.create("carry", "Carry", workspace)
	await write(m.cwd, "file.txt", "committed\n")
	git(m.cwd, "commit", "-am", "change")
	await write(m.cwd, "file.txt", "committed\nand edited\n")
	await write(m.cwd, "untracked.txt", "new\n")
	const result = await manager.takeOver("carry")
	expect(result.warning).toBeUndefined()
	expect(result.files).toBe(2)
	expect(result.message).toBe("Your workspace is on this branch now, with its 2 uncommitted files")
	expect(git(workspace, "branch", "--show-current")).toBe(m.branch)
	expect(await read(workspace)).toBe("committed\nand edited\n")
	expect(await read(workspace, "untracked.txt")).toBe("new\n")
	// The carrier stash is gone and the leftover folder is clean and detached.
	expect(git(workspace, "stash", "list")).toBe("")
	expect(git(m.cwd, "status", "--porcelain")).toBe("")
	expect(git(m.cwd, "branch", "--show-current")).toBe("")
	const summary = await manager.summary("carry")
	expect(summary).toMatchObject({ takenOver: true, loseOnRemove: 0, workspaceDirty: true })
	// Nothing would be lost, so the leftover folder goes without asking.
	expect((await manager.remove("carry")).message).toBe("Removed the leftover worktree folder")
	expect(await manager.get("carry")).toBeUndefined()
	expect(await read(workspace)).toBe("committed\nand edited\n")
}, 60_000)
it("keeps the .worktrees folder out of the workspace's changes and lists it in the local exclude file", async () => {
	const exclude = () => fs.readFile(path.join(workspace, ".git", "info", "exclude"), "utf8").catch(() => "")
	await manager.create("clean", "Clean", workspace)
	expect(await exclude()).toContain("/.worktrees/\n")
	expect(git(workspace, "status", "--porcelain")).toBe("")
	expect(await manager.summary("clean")).toMatchObject({ workspaceDirty: false })
	// Already ignored: the line isn't added twice.
	await manager.create("again", "Again", workspace)
	expect((await exclude()).split("/.worktrees/").length).toBe(2)
	// Opened on a subfolder of the repository: its .worktrees folder isn't a change either.
	const sub = path.join(workspace, "pkg")
	await fs.mkdir(sub)
	await write(sub, "a.txt", "a\n")
	git(workspace, "add", ".")
	git(workspace, "commit", "-m", "pkg")
	const nested = await manager.create("nested", "Nested", sub)
	expect(nested.cwd.startsWith(path.join(sub, ".worktrees"))).toBe(true)
	expect(await exclude()).toContain("/pkg/.worktrees/\n")
	// Even without the exclude line (a user removed it).
	await fs.writeFile(path.join(workspace, ".git", "info", "exclude"), "")
	expect(git(workspace, "status", "--porcelain")).toContain(".worktrees/")
	expect(await manager.summary("nested")).toMatchObject({ workspaceDirty: false })
	expect((await manager.takeOver("nested")).warning).toBeUndefined()
	// The workspace's own files still count.
	await write(workspace, "mine.txt", "mine\n")
	expect(await manager.summary("clean")).toMatchObject({ workspaceDirty: true, workspaceChanges: ["mine.txt"] })
}, 60_000)
it("summarizes what changed, what's copied and what removal would lose", async () => {
	const m = await manager.create("sum", "Sum", workspace)
	expect(await manager.summary("sum")).toMatchObject({
		changedFiles: 0,
		commits: 0,
		uncopiedFiles: 0,
		canUndo: false,
		loseOnRemove: 0,
		workspaceDirty: false,
		takenOver: false,
	})
	await write(m.cwd, "file.txt", "committed\n")
	git(m.cwd, "commit", "-am", "change")
	await write(m.cwd, "new.txt", "new\n")
	expect(await manager.summary("sum")).toMatchObject({
		changedFiles: 2,
		commits: 1,
		uncommittedFiles: 1,
		uncopiedFiles: 2,
		copied: false,
		canUndo: false,
		loseOnRemove: 2,
	})
	expect(await manager.bring("sum")).toMatchObject({ files: 2, message: "Copied 2 files into your workspace" })
	expect(await manager.summary("sum")).toMatchObject({
		changedFiles: 2,
		uncopiedFiles: 0,
		copied: true,
		canUndo: true,
		loseOnRemove: 0,
		workspaceDirty: true,
	})
	await write(m.cwd, "new.txt", "newer\n")
	expect(await manager.summary("sum")).toMatchObject({ uncopiedFiles: 1, loseOnRemove: 1 })
	await manager.undo("sum")
	expect(await manager.summary("sum")).toMatchObject({ copied: false, canUndo: false, workspaceDirty: false })
}, 60_000)

it("brings successive edits as separate saved patches and undoes them in order", async () => {
	const mapping = await manager.create("successive", "Successive", workspace)
	await write(mapping.cwd, "file.txt", "first\n")
	await manager.bring("successive")
	await write(mapping.cwd, "file.txt", "second\n")
	await manager.bring("successive")
	expect(await read(workspace)).toBe("second\n")
	expect((await manager.get("successive"))!.bringIns).toHaveLength(2)
	await manager.undo("successive")
	expect(await read(workspace)).toBe("first\n")
	await manager.undo("successive")
	expect(await read(workspace)).toBe("base\n")
}, 60_000)
it("refuses stale mappings instead of using the original workspace", async () => {
	const mapping = await manager.create("missing", "Missing", workspace)
	git(workspace, "worktree", "remove", mapping.cwd)
	await expect(manager.create("missing", "Missing", workspace)).rejects.toThrow("Worktree missing")
}, 60_000)
