import { execFileSync, spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { NO_COMMITS, NOT_A_REPOSITORY, WORKTREES_OFF, WORKTREES_OFF_HERE, worktreeFixFor } from "@shared/thread-worktrees"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteWorktree } from "@/core/controller/worktree/deleteWorktree"
import { mergeWorktree } from "@/core/controller/worktree/mergeWorktree"
import * as workspacePaths from "@/utils/path"
import { worktreeFix } from "../automations/automation-precheck"
import { submoduleRemovalWarning } from "./repositories"
import { alive, owner, storageLock } from "./storage-lock"
import { hasRealMm, mmPath, writeFakeMmModulesScript } from "./temp-project.test-support"
import { ThreadWorktreeManager, taskWorktreeKey } from "./thread-worktree-manager"

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim()
let temp: string
let workspace: string
let storage: string
let manager: ThreadWorktreeManager
const write = (dir: string, file: string, content: string) => fs.writeFile(path.join(dir, file), content)
const read = (dir: string, file = "file.txt") => fs.readFile(path.join(dir, file), "utf8")
async function repo(dir: string) {
	await fs.mkdir(dir, { recursive: true })
	git(dir, "init", "-b", "main")
	git(dir, "config", "user.name", "Worktree test")
	git(dir, "config", "user.email", "test@example.invalid")
	await write(dir, "file.txt", "base\n")
	git(dir, "add", ".")
	git(dir, "commit", "-m", "base")
}
beforeEach(async () => {
	temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cline-thread-worktrees-")))
	workspace = path.join(temp, "workspace")
	storage = path.join(temp, "storage")
	manager = new ThreadWorktreeManager(storage)
	await repo(workspace)
	await manager.configure({ mode: "git", mmPath: "", nodePath: "node" })
}, 60_000)
afterEach(async () => {
	await fs.rm(temp, { recursive: true, force: true })
}, 60_000)

it("reuses a task worktree across windows and waits for all its threads before cleanup", async () => {
	const other = new ThreadWorktreeManager(storage)
	const id = taskWorktreeKey("shared-task")
	const task = { id: "shared-task", beforeCreate: vi.fn(async () => {}) }
	const [mapping, same] = await Promise.all([
		manager.create(id, "Shared task", workspace, false, task),
		other.create(id, "Shared task", workspace, false, task),
	])
	expect(same).toEqual(mapping)
	expect(task.beforeCreate).toHaveBeenCalledOnce()
	expect((await other.get(id))?.taskGroupId).toBe(task.id)
	const releaseFirst = await manager.acquireSessionLease("first", async () => ({ mapping }))
	const releaseSecond = await other.acquireSessionLease("second", async () => ({ mapping }))
	try {
		await write(mapping.cwd, "first.txt", "first thread\n")
		await write(mapping.cwd, "second.txt", "second thread\n")
		expect(await other.summary(id)).toMatchObject({ changedFiles: 2 })
		await expect(manager.remove(id)).rejects.toThrow("every thread")
		await releaseFirst()
		await expect(manager.bring(id)).rejects.toThrow("every thread")
	} finally {
		await releaseFirst()
		await releaseSecond()
	}
	const reopened = new ThreadWorktreeManager(storage)
	expect(await reopened.workspaceRoute("second")).toEqual({ home: workspace })
	expect(await reopened.bring(id)).toMatchObject({ files: 2 })
	expect(await read(workspace, "second.txt")).toBe("second thread\n")
	await reopened.remove(id)
	expect(await manager.get(id)).toBeUndefined()
	const recreated = await manager.create(id, "Shared task", workspace, false, task)
	expect(recreated.branch).not.toBe(mapping.branch)
})

it.each([
	["prints the former text output", 'console.log("  1 api /workspace/api")'],
	["does not recognize the option", 'console.error("unknown option --json"); process.exitCode = 1'],
	["fails before reaching the command", 'console.error("mm: no .mm.json found"); process.exitCode = 1'],
])("blocks Git fallback when old mm %s", async (_label, source) => {
	const oldMm = path.join(temp, "old-mm.js")
	await fs.writeFile(oldMm, source)
	await manager.configure({ mode: "git", mmPath: oldMm, nodePath: "node" })
	const reason = `This mm doesn't list its modules yet. Update mm.js. mm.js path: ${oldMm}`
	expect(await manager.availability(workspace)).toMatchObject({ mode: "mm", available: false, reason })
	await expect(manager.create("old-mm", "Old mm", workspace)).rejects.toThrow(reason)
	expect(await manager.get("old-mm")).toBeUndefined()
})

it("reports unset mm, a missing mm script, and missing Node with paths to fix", async () => {
	await manager.configure({ mode: "mm", mmPath: "", nodePath: "node" })
	expect((await manager.availability(workspace)).reason).toBe(
		"Set the path to mm.js in Worktrees settings. mm.js path: (not set)",
	)
	const missingMm = path.join(temp, "missing.js")
	await manager.configure({ mode: "mm", mmPath: missingMm, nodePath: "node" })
	expect((await manager.availability(workspace)).reason).toContain(
		`Couldn't find mm.js. Check its path in Worktrees settings. mm.js path: ${missingMm}`,
	)
	const fakeMm = await writeFakeMmModulesScript(temp)
	const missingNode = path.join(temp, "missing-node")
	await manager.configure({ mode: "git", mmPath: fakeMm, nodePath: missingNode })
	expect((await manager.availability(workspace)).reason).toBe(
		`Couldn't run Node. Check its path in Worktrees settings. Node path: ${missingNode}. mm.js path: ${fakeMm}`,
	)
})

it("names the switch that's off, or the folder's git problem, and where each is fixed", async () => {
	const fakeMm = await writeFakeMmModulesScript(temp)
	await manager.configure({ mode: "off", mmPath: fakeMm, nodePath: "node" })
	expect(await manager.availability(workspace)).toMatchObject({
		available: false,
		fix: "mode",
		reason: "Worktrees are off. Choose Git worktree or mm.",
	})
	expect(await manager.availability(workspace, true)).toMatchObject({
		fix: "mode",
		reason: "Worktrees are off. Choose Git worktree or mm.",
	})
	await manager.configure({ mode: "git", mmPath: "", nodePath: "node" })
	expect(await manager.availability(workspace, true)).toMatchObject({
		available: false,
		fix: "workspace",
		reason: "Worktrees are off for this workspace. Turn on Use worktrees in this workspace.",
	})
	const plain = path.join(temp, "plain")
	await fs.mkdir(plain)
	expect(await manager.availability(plain)).toMatchObject({ available: false, fix: "repository" })
	expect((await manager.availability(plain)).reason).toContain("not a git repository")
	git(plain, "init", "-b", "main")
	expect(await manager.availability(plain)).toMatchObject({
		available: false,
		fix: "commit",
		reason: "This repository does not have any commits yet. Make a first commit.",
	})
	await manager.configure({ mode: "mm", mmPath: "", nodePath: "node" })
	expect(await manager.availability(workspace)).toMatchObject({ available: false, fix: "mm" })
})

it.each([
	[WORKTREES_OFF, "mode", "worktrees"],
	[WORKTREES_OFF_HERE, "workspace", "worktrees"],
	["Couldn't find mm.js. Check its path in Worktrees settings. mm.js path: /x/mm.js", "mm", "worktrees"],
	[NOT_A_REPOSITORY, "repository", "repository"],
	[NO_COMMITS, "commit", "commit"],
	// Reasons stored before this wording keep their fix.
	["Worktrees are off for this workspace", "workspace", "worktrees"],
])("links %s to its fix here and in automations", (reason, fix, automationFix) => {
	expect(worktreeFixFor(reason)).toBe(fix)
	expect(worktreeFix(reason)).toBe(automationFix)
})

it("hints at mm config in the folder, checks mm.js is there and expands ~ in paths", async () => {
	const fakeMm = await writeFakeMmModulesScript(temp)
	await manager.configure({ mode: "git", mmPath: fakeMm, nodePath: "node" })
	expect(await manager.setupHints(workspace)).toEqual({ mmConfigFile: undefined, mmFound: true })
	await write(workspace, ".mmrc", "api\n")
	expect((await manager.setupHints(workspace)).mmConfigFile).toBe(".mmrc")
	await write(workspace, ".mm.json", "{}")
	expect((await manager.setupHints(workspace)).mmConfigFile).toBe(".mm.json")
	await manager.configure({ mode: "mm", mmPath: path.join(temp, "missing.js"), nodePath: "node" })
	expect((await manager.setupHints(workspace)).mmFound).toBe(false)
	await manager.configure({ mode: "mm", mmPath: "", nodePath: "node" })
	expect((await manager.setupHints(workspace)).mmFound).toBeUndefined()
	await manager.configure({ mode: "mm", mmPath: " ~/tools/mm.js ", nodePath: "~" })
	expect(await manager.settings()).toEqual({
		mode: "mm",
		mmPath: path.join(os.homedir(), "tools/mm.js"),
		nodePath: os.homedir(),
	})
})

it("merges a changed field into what's saved, so two windows don't undo each other", async () => {
	// Another window shares this storage folder.
	const other = new ThreadWorktreeManager(storage)
	await manager.configure({ mmPath: path.join(temp, "window-b-mm.js") })
	// This window's next save changes only the Node path; it must not bring back the mm.js it last saw.
	await other.configure({ nodePath: "/window-a/node" })
	expect(await manager.settings()).toEqual({
		mode: "git",
		mmPath: path.join(temp, "window-b-mm.js"),
		nodePath: "/window-a/node",
	})
	await Promise.all([manager.configure({ mode: "mm" }), other.configure({ nodePath: "node" })])
	expect(await manager.settings()).toMatchObject({ mode: "mm", nodePath: "node" })
	await expect(manager.configure({ mode: "bogus" as never })).rejects.toThrow("Invalid worktree settings")
	await expect(manager.configure({ nodePath: 3 as never })).rejects.toThrow("Invalid worktree settings")
})

it("caches discovery until settings, an explicit refresh, or create request new results", async () => {
	const fakeMm = await writeFakeMmModulesScript(temp)
	await manager.configure({ mode: "git", mmPath: fakeMm, nodePath: "node" })
	expect(await manager.availability(workspace)).toMatchObject({ mode: "git", available: true })
	await write(workspace, ".mm.json", "{")
	expect(await manager.availability(workspace)).toMatchObject({ mode: "git", available: true })
	const fresh = await manager.availability(workspace, false, true)
	expect(fresh).toMatchObject({ mode: "mm", available: false })
	expect(fresh.reason).toContain(".mm.json is not valid JSON")
	expect(fresh.reason).toContain(`Config: ${path.join(workspace, ".mm.json")}`)
	expect(fresh.reason).toContain(`mm.js path: ${fakeMm}`)

	await fs.rm(path.join(workspace, ".mm.json"))
	expect(await manager.availability(workspace)).toEqual(fresh)
	await manager.configure(await manager.settings())
	expect(await manager.availability(workspace)).toMatchObject({ mode: "git", available: true })
	await write(workspace, ".mm.json", "{")
	await expect(manager.create("broken-mm", "Broken mm", workspace)).rejects.toThrow(".mm.json is not valid JSON")
	expect(await manager.get("broken-mm")).toBeUndefined()
})

it("rejects duplicate isolate folders and modules that escape the workspace", async () => {
	const fakeMm = await writeFakeMmModulesScript(temp)
	await manager.configure({ mode: "git", mmPath: fakeMm, nodePath: "node" })
	await repo(path.join(workspace, "a", "api"))
	await repo(path.join(workspace, "b", "api"))
	await write(workspace, ".mm.json", '["a/api","b/api"]')
	expect((await manager.availability(workspace)).reason).toContain("share the isolate folder name api")
	await write(workspace, ".mm.json", '["../outside"]')
	expect((await manager.availability(workspace, false, true)).reason).toContain("must be inside the workspace")
})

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
it("asks before removing a leftover folder that has edits of its own", async () => {
	const m = await manager.create("leftover", "Leftover", workspace)
	await manager.takeOver("leftover")
	await write(m.cwd, "file.txt", "edited after the switch\n")
	expect((await manager.remove("leftover")).warning).toContain("leftover worktree folder has edits")
	expect((await manager.summary("leftover")).loseOnRemove).toBe(1)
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
it("detects settled/done threads, persists settings, honors workspace off", async () => {
	await manager.create("settled", "Settled", workspace)
	await manager.create("active", "Active", workspace)
	expect((await manager.settled([{ id: "settled", isSettled: true }, { id: "active" }])).map((m) => m.threadId)).toEqual([
		"settled",
	])
	expect((await manager.settled([], ["active"])).map((m) => m.threadId)).toEqual(["active"])
	expect((await manager.availability(workspace, true)).available).toBe(false)
	await expect(manager.create("off", "Off", workspace, true)).rejects.toThrow("off")
	expect((await new ThreadWorktreeManager(storage).settings()).mode).toBe("git")
}, 60_000)
// Real mm is executed only against this temporary two-repo project.
describe("mm integration", () => {
	beforeEach(async () => {
		await fs.rm(workspace, { recursive: true, force: true })
		await repo(path.join(workspace, "api"))
		await repo(path.join(workspace, "web"))
		await write(workspace, ".mmrc", '{"modules":["api","web"]}')
	}, 60_000)
	it("keeps worktrees off when Mode is Off, even with mm.js set in an mm workspace", async () => {
		const fakeMm = await writeFakeMmModulesScript(temp)
		await manager.configure({ mode: "off", mmPath: fakeMm, nodePath: "node" })
		expect(await manager.availability(workspace)).toMatchObject({ mode: "off", available: false, fix: "mode" })
		await expect(manager.create("off", "Off", workspace)).rejects.toThrow("Worktrees are off.")
	})
	it.skipIf(!hasRealMm)(
		"auto-selects mm, creates both module worktrees and verifies real mm free",
		async () => {
			await manager.configure({ mode: "git", mmPath, nodePath: "node" })
			expect(await manager.availability(workspace)).toMatchObject({ mode: "mm", available: true, modules: ["api", "web"] })
			const m = await manager.create("mm", "Two modules", workspace)
			expect(m.mode).toBe("mm")
			for (const module of m.modules) expect(git(module.path, "branch", "--show-current")).toBe(m.branch)
			await manager.remove("mm")
			for (const module of m.modules) await expect(fs.access(module.path)).rejects.toThrow()
		},
		60_000,
	)
	it.skipIf(!hasRealMm)(
		"brings and undoes module-prefixed diffs, reporting later conflicts",
		async () => {
			await manager.configure({ mode: "git", mmPath, nodePath: "node" })
			const m = await manager.create("mm-bring", "Modules", workspace)
			for (const module of m.modules) await write(module.path, "file.txt", `${module.name} work\n`)
			expect((await manager.diffs("mm-bring")).flatMap((d) => d.paths)).toEqual(["api/file.txt", "web/file.txt"])
			await manager.bring("mm-bring")
			for (const module of m.modules) expect(await read(module.workspacePath)).toBe(`${module.name} work\n`)
			expect((await manager.undo("mm-bring")).conflicts).toEqual([])
			for (const module of m.modules) expect(await read(module.workspacePath)).toBe("base\n")
			await manager.bring("mm-bring")
			await write(workspace, "api/file.txt", "later user edit\n")
			expect((await manager.undo("mm-bring")).conflicts).toEqual(["api/file.txt"])
			expect(await read(path.join(workspace, "web"))).toBe("base\n")
		},
		60_000,
	)
})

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

it("preserves upstream .worktreeinclude copying for a thread isolate", async () => {
	await write(workspace, ".gitignore", "local.env\n")
	await write(workspace, ".worktreeinclude", "local.env\n")
	await write(workspace, "local.env", "LOCAL_TEST_VALUE=example\n")
	git(workspace, "add", ".gitignore", ".worktreeinclude")
	git(workspace, "commit", "-m", "worktree include")
	const mapping = await manager.create("include", "Include", workspace)
	expect(await read(mapping.cwd, "local.env")).toBe("LOCAL_TEST_VALUE=example\n")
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
		`${mode}: shared leases block every destructive action and serialize journals`,
		async () => {
			if (mode === "mm") {
				await manager.configure({ mode: "git", mmPath, nodePath: "node" })
				await fs.rm(workspace, { recursive: true, force: true })
				await repo(path.join(workspace, "api"))
				await repo(path.join(workspace, "web"))
				await write(workspace, ".mmrc", "api\nweb\n")
			}
			const mapping = await manager.create("shared", "Shared", workspace)
			const other = new ThreadWorktreeManager(storage)
			const release = await manager.acquireSessionLease("shared")
			try {
				await expect(other.acquireSessionLease("shared")).rejects.toThrow("active in another window")
				for (const action of [
					() => other.remove("shared"),
					() => other.bring("shared"),
					() => other.undo("shared"),
					() => other.takeOver("shared"),
				]) {
					await expect(action()).rejects.toThrow("active in another window")
				}
			} finally {
				await release()
			}
			for (const module of mapping.modules) await write(module.path, "file.txt", "shared\n")
			await Promise.all([manager.bring("shared"), other.bring("shared")])
			expect((await manager.get("shared"))!.bringIns).toHaveLength(1)
			await Promise.all([manager.undo("shared"), other.undo("shared")])
			for (const module of mapping.modules) expect(await read(module.workspacePath)).toBe("base\n")
		},
		60_000,
	)
}
it("serializes separate processes and recovers dead lock owners", async () => {
	const modulePath = path.resolve(import.meta.dirname, "storage-lock.ts")
	const child = spawn(
		"bun",
		[
			"-e",
			`import { alive, owner, storageLock } from ${JSON.stringify(modulePath)};
 const release = await storageLock(${JSON.stringify(storage)});
 console.log("locked");
 for await (const data of process.stdin) { break; }
 await release();`,
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	)
	const exited = new Promise<void>((resolve, reject) => {
		child.on("error", reject)
		child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))))
	})
	try {
		await new Promise<void>((resolve, reject) => {
			child.stdout.once("data", () => resolve())
			child.once("exit", () => reject(new Error("child exited before locking")))
		})
		const lock = path.join(storage, "mutation.lock")
		const old = new Date(Date.now() - 120_000)
		await fs.lutimes(lock, old, old)
		let entered = false
		const waiting = storageLock(storage).then(async (release) => {
			entered = true
			await release()
		})
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(entered).toBe(false)
		child.stdin.end("release")
		await exited
		await waiting
		expect(entered).toBe(true)
	} finally {
		child.kill()
	}
	const lock = path.join(storage, "mutation.lock")
	await fs.mkdir(lock)
	await fs.writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, timestamp: Date.now(), token: "dead" }))
	const release = await storageLock(storage)
	await release()
}, 60_000)
it("refreshes a session lease and recovers a dead owner", async () => {
	const fastManager = new ThreadWorktreeManager(storage, () => [], 50)
	const release = await fastManager.acquireSessionLease("heartbeat")
	const files = await fs.readdir(path.join(storage, "leases"))
	const file = path.join(storage, "leases", files[0])
	const before = JSON.parse(await fs.readFile(file, "utf8"))
	try {
		await vi.waitFor(
			async () => expect(JSON.parse(await fs.readFile(file, "utf8")).timestamp).toBeGreaterThan(before.timestamp),
			{ timeout: 5_000, interval: 20 },
		)
	} finally {
		await release()
	}
	await fs.writeFile(file, JSON.stringify({ ...before, pid: 2147483647, timestamp: Date.now() - 120_000 }))
	const recovered = await new ThreadWorktreeManager(storage).acquireSessionLease("heartbeat")
	await recovered()
}, 60_000)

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

it("renews and releases leases while a long mutation holds the global lock", async () => {
	const fastManager = new ThreadWorktreeManager(storage, () => [], 50)
	const release = await fastManager.acquireSessionLease("renewal")
	const file = path.join(storage, "leases", (await fs.readdir(path.join(storage, "leases")))[0])
	const before = JSON.parse(await fs.readFile(file, "utf8"))
	const unlock = await storageLock(storage)
	try {
		await vi.waitFor(
			async () => expect(JSON.parse(await fs.readFile(file, "utf8")).timestamp).toBeGreaterThan(before.timestamp),
			{ timeout: 5_000, interval: 20 },
		)
		await release()
		expect(await fs.readdir(path.join(storage, "leases"))).toEqual([])
	} finally {
		await unlock()
		await release()
	}
}, 60_000)

it("does not reclaim an old lease belonging to a live child process", async () => {
	const child = spawn("bun", ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'], { stdio: ["ignore", "pipe", "pipe"] })
	const exited = new Promise((resolve) => child.once("exit", resolve))
	await new Promise((resolve) => child.stdout.once("data", resolve))
	const release = await manager.acquireSessionLease("live-child")
	await release()
	const { createHash } = await import("node:crypto")
	const file = path.join(storage, "leases", `${createHash("sha256").update("live-child").digest("hex")}.json`)
	await fs.writeFile(file, JSON.stringify({ pid: child.pid, token: "child", timestamp: Date.now() - 120_000 }))
	try {
		await expect(manager.acquireSessionLease("live-child")).rejects.toThrow("active in another window")
		await expect(manager.assertIdle("live-child")).rejects.toThrow("active in another window")
	} finally {
		child.kill()
		await exited
	}
	const recovered = await manager.acquireSessionLease("live-child")
	await recovered()
}, 60_000)

it("recognizes PID reuse and fences a replaced lock owner", async () => {
	expect(await alive({ ...owner(), processStart: `${process.platform === "win32" ? "ticks" : "ps-utc"}:different` })).toBe(
		false,
	)
	const release = await storageLock(storage)
	await fs.rm(path.join(storage, "mutation.lock"), { recursive: true })
	const successor = await storageLock(storage)
	expect(() => release.assertOwned()).toThrow("ownership was lost")
	await release()
	await successor.assertOwned()
	await successor()
}, 60_000)

it("fences removal if ownership changes during worktree inspection", async () => {
	const mapping = await manager.create("fenced", "Fenced", workspace)
	const original = manager.diffs.bind(manager)
	let successor: Awaited<ReturnType<typeof storageLock>> | undefined
	vi.spyOn(manager, "diffs").mockImplementationOnce(async (...args) => {
		const captured = await original(...args)
		await fs.rm(path.join(storage, "mutation.lock"), { recursive: true })
		successor = await storageLock(storage)
		return captured
	})
	try {
		await expect(manager.remove("fenced")).rejects.toThrow("ownership was lost")
		await fs.access(mapping.cwd)
		expect(await manager.get("fenced")).toEqual(mapping)
		await successor?.assertOwned()
	} finally {
		await successor?.()
	}
}, 60_000)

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
