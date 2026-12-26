import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { NO_COMMITS, NOT_A_REPOSITORY, WORKTREES_OFF, WORKTREES_OFF_HERE, worktreeFixFor } from "@shared/thread-worktrees"
import { beforeEach, describe, expect, it } from "vitest"
import { worktreeFix } from "../automations/automation-precheck"
import { hasRealMm, mmPath, writeFakeMmModulesScript } from "./temp-project.test-support"
import { ThreadWorktreeManager } from "./thread-worktree-manager"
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

it("preserves upstream .worktreeinclude copying for a thread isolate", async () => {
	await write(workspace, ".gitignore", "local.env\n")
	await write(workspace, ".worktreeinclude", "local.env\n")
	await write(workspace, "local.env", "LOCAL_TEST_VALUE=example\n")
	git(workspace, "add", ".gitignore", ".worktreeinclude")
	git(workspace, "commit", "-m", "worktree include")
	const mapping = await manager.create("include", "Include", workspace)
	expect(await read(mapping.cwd, "local.env")).toBe("LOCAL_TEST_VALUE=example\n")
}, 60_000)
