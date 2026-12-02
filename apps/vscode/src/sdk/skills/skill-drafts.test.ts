import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AgentToolContext } from "@cline/shared"
import { readSdkEnabledState } from "@core/context/instructions/user-instructions/frontmatter"
import { HookFactory } from "@core/hooks/hook-factory"
import { hookFileEnabled, hookFileName } from "@core/hooks/utils"
import { SKILL_DRAFTS_ID } from "@shared/skillsets"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AutomationStore } from "../automations/automation-store"
import { NotebookStore } from "../task-groups/notebook-store"
import { applySkillDraft, createSkillDraftTool, type SkillDraftPlaces } from "./skill-drafts"
import { parseSkillMarkdown } from "./skill-files"

// Volumes without hard links: a test can make fs.link fail the way exFAT or a network share does.
const linkFailure = vi.hoisted(() => ({ code: undefined as string | undefined }))
vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	const link: typeof actual.link = async (existing, target) => {
		if (linkFailure.code) throw Object.assign(new Error(`link failed: ${linkFailure.code}`), { code: linkFailure.code })
		return actual.link(existing, target)
	}
	return { ...actual, link, default: { ...actual, link } }
})

describe("skill drafts", () => {
	let root: string
	let store: NotebookStore
	let places: SkillDraftPlaces
	let enabled: string[]
	const context = {} as AgentToolContext
	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "cline-skill-drafts-"))
		store = new NotebookStore(path.join(root, "task-groups"))
		const workspace = path.join(root, "workspace")
		await fs.mkdir(workspace, { recursive: true })
		enabled = []
		places = {
			workspaceRoot: workspace,
			skillScanDirs: () => [
				{ path: path.join(workspace, ".agents", "skills"), isGlobal: false },
				{ path: path.join(root, "global-skills"), isGlobal: true },
			],
			skillsDir: async (scope) =>
				scope === "global" ? path.join(root, "global-skills") : path.join(workspace, ".agents", "skills"),
			workflowsDir: async (scope) =>
				scope === "global" ? path.join(root, "workflows") : path.join(workspace, ".clinerules", "workflows"),
			workflowDirs: async () => [{ path: path.join(root, "workflows"), isGlobal: true }],
		}
	})
	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	const execute = async (input: Record<string, unknown>) => {
		const tool = await createSkillDraftTool({ rootThreadId: "t1", store, places })
		return tool.execute(input as never, context)
	}
	const keep = async (slug: string, enableHook = false) => {
		const pending = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!
		slug =
			pending.changes.find((change) => change.slug === slug)?.slug ??
			pending.changes.find((change) => change.name === slug.replace(/^(skill|workflow)-/, ""))?.slug ??
			slug
		const applied = await store.applyPendingChanges(
			SKILL_DRAFTS_ID,
			"t1",
			(await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!.revision,
			[{ slug, include: true }],
			{
				apply: (change, edited) =>
					applySkillDraft(
						change,
						edited,
						places,
						async (_kind, file) => {
							enabled.push(file)
						},
						{ enableHook },
					),
			},
		)
		return applied
	}

	describe("rules, hooks and automations", () => {
		let known: Awaited<ReturnType<NonNullable<SkillDraftPlaces["additionalFiles"]>["list"]>>
		const file = (kind: string, name: string, isGlobal = true) =>
			path.join(isGlobal ? root : places.workspaceRoot!, kind, name)
		const automation = (prompt: string) =>
			`---\nname: review\ndescription: Review a change.\n---\n\n## Review\n- kind: thread\n\n${prompt}\n`
		const script = process.platform === "win32" ? "Write-Output 'review'\n" : "#!/bin/sh\necho review\n"

		beforeEach(() => {
			known = []
			places.additionalFiles = {
				list: async () => known,
				directories: async (kind) => [
					{ path: path.join(root, kind), isGlobal: true },
					{ path: path.join(places.workspaceRoot!, kind), isGlobal: false },
				],
			}
			places.automationStore = new AutomationStore({
				getGlobalDir: () => path.join(root, "automation"),
				getWorkspaceRoot: () => places.workspaceRoot,
			})
		})

		it("creates a workspace rule and preserves its exact front matter and CRLF on update", async () => {
			const head = "\uFEFF---\r\n# keep this comment\r\ndisabled: true\r\n---\r\n\r\n"
			const target = file("rule", "style.md", false)
			await execute({ kind: "rule", name: "style", content: `${head}Original.\r\n` })
			await store.updatePendingSkill(SKILL_DRAFTS_ID, "t1", "rule-style", { scope: "workspace" })
			await keep("rule-style")
			expect(await fs.readFile(target, "utf8")).toBe(`${head}Original.\r\n`)
			known.push({ kind: "rule", name: "style", path: target, description: "", enabled: false, isGlobal: false })
			await execute({ kind: "rule", name: "style", targetPath: target, content: "New.\nSecond." })
			await keep("rule-style")
			expect(await fs.readFile(target, "utf8")).toBe(`${head}New.\r\nSecond.\r\n`)
		})

		it("keeps a hook off by default, and can explicitly keep an update on", async () => {
			const target = file("hook", hookFileName("TaskStart"))
			await execute({ kind: "hook", name: "start", hookType: "TaskStart", content: script })
			await keep("hook-taskstart")
			expect(await fs.readFile(target, "utf8")).toBe(script)
			expect(await hookFileEnabled(target)).toBe(false)
			expect(await HookFactory.findHooksInDir("TaskStart", path.dirname(target))).toEqual([])
			if (process.platform !== "win32") expect((await fs.stat(target)).mode & 0o111).toBeTruthy()
			known.push({ kind: "hook", name: "TaskStart", path: target, description: "", enabled: false, isGlobal: true })
			await execute({ kind: "hook", name: "start", targetPath: target, content: script.replace("review", "update") })
			await keep("hook-taskstart", true)
			expect(await HookFactory.findHooksInDir("TaskStart", path.dirname(target))).toEqual([target])
			expect(await fs.readFile(target, "utf8")).toContain("update")
			await execute({ kind: "hook", name: "start", targetPath: target, content: script })
			await keep("hook-taskstart")
			expect(await hookFileEnabled(target)).toBe(false)
		})

		it("keeps a new hook off on a volume without hard links", async () => {
			const target = file("hook", hookFileName("TaskStart"))
			await execute({ kind: "hook", name: "start", hookType: "TaskStart", content: script })
			linkFailure.code = "EXDEV"
			try {
				await keep("hook-taskstart")
			} finally {
				linkFailure.code = undefined
			}
			expect(await fs.readFile(target, "utf8")).toBe(script)
			expect(await hookFileEnabled(target)).toBe(false)
			if (process.platform !== "win32") expect((await fs.stat(target)).mode & 0o111).toBeTruthy()
			expect((await fs.readdir(path.dirname(target))).filter((name) => name.endsWith(".tmp"))).toEqual([])
		})

		it("keeps two new hooks for the same event as two proposals", async () => {
			const lint = script.replace("review", "lint")
			const secrets = script.replace("review", "secrets")
			await execute({ kind: "hook", name: "lint-guard", hookType: "PreToolUse", content: script })
			await execute({ kind: "hook", name: "secret-scan", hookType: "PreToolUse", content: secrets })
			// A revision of the first one still replaces its own proposal.
			await execute({ kind: "hook", name: "lint-guard", hookType: "PreToolUse", content: lint })
			const pending = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!.changes
			expect(pending.map((change) => change.content).sort()).toEqual([lint, secrets].sort())
			for (const change of pending) await keep(change.slug)
			const kept = await Promise.all(
				[hookFileName("PreToolUse"), hookFileName("PreToolUse-2")].map((name) => fs.readFile(file("hook", name), "utf8")),
			)
			expect(kept.sort()).toEqual([lint, secrets].sort())
		})

		it("keeps automation text through the store and validates edited drafts again", async () => {
			const target = file("automation", "review.md")
			await execute({ kind: "automation", name: "review", content: automation("Review the diff.") })
			await keep("automation-review")
			expect(await places.automationStore?.findByPath(target)).toMatchObject({
				trusted: true,
				content: automation("Review the diff."),
			})
			known.push({ kind: "automation", path: target, name: "review", description: "", isGlobal: true, enabled: true })
			await execute({ kind: "automation", name: "review", targetPath: target, content: "broken" })
			const pending = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!
			const review = await store.reviewDiffs(pending)
			expect(review.changes[0].skill?.validationError).toContain("Missing YAML frontmatter")
			await expect(keep("automation-review")).rejects.toThrow("Missing YAML frontmatter")
			expect(await fs.readFile(target, "utf8")).toBe(automation("Review the diff."))
			// A refused Keep saves the review again, so the editor works from the latest revision, as the row does.
			const latest = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!
			expect(latest.revision).not.toBe(pending.revision)
			await store.editPending(SKILL_DRAFTS_ID, "t1", latest.revision, "automation-review", automation("Review the tests."))
			const fixed = await store.reviewDiffs((await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!)
			expect(fixed.changes[0].skill?.validationError).toBeUndefined()
			expect(fixed.changes[0].diff?.map((line) => line.text).join("\n")).toContain("name: review")
			await keep("automation-review")
			expect(await fs.readFile(target, "utf8")).toBe(automation("Review the tests."))
		})

		it.each([
			{ kind: "rule", name: "review", content: "# Review", output: "review.md" },
			{ kind: "hook", name: "start", hookType: "TaskStart", content: "#!/bin/sh", output: hookFileName("TaskStart") },
			{ kind: "automation", name: "review", content: automation("Review the diff."), output: "review.md" },
		])("drops a $kind before any file is written", async ({ output, ...input }) => {
			await execute(input)
			const pending = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!
			await store.discardPendingChanges(SKILL_DRAFTS_ID, "t1", pending.revision, [pending.changes[0].slug])
			await expect(fs.access(file(input.kind, output))).rejects.toThrow()
			expect(await store.readPendingReview(SKILL_DRAFTS_ID, "t1")).toBeUndefined()
		})

		it("lists the real file paths and both scopes", async () => {
			known.push(
				{
					kind: "hook",
					name: "TaskStart",
					path: file("hook", "TaskStart"),
					isGlobal: true,
					enabled: true,
					description: "",
				},
				{
					kind: "rule",
					name: "review",
					path: file("rule", "review.md", false),
					isGlobal: false,
					enabled: true,
					description: "",
				},
				{
					kind: "automation",
					name: "review",
					path: file("automation", "review.md"),
					isGlobal: true,
					enabled: true,
					description: "",
				},
			)
			const tool = await createSkillDraftTool({ rootThreadId: "t1", store, places })
			for (const item of known) {
				expect(tool.description).toContain(`(${item.kind}, ${item.isGlobal ? "global" : "workspace"}): ${item.path}`)
			}
		})
	})

	it("stages a new skill with files; nothing is written until it's kept", async () => {
		expect(
			await execute({
				kind: "skill",
				name: "Release Checklist",
				description: "Cut a release: bump, changelog, tag",
				content: "# Release\n1. Bump\n2. Tag",
				files: [{ path: "scripts/verify-tag.sh", content: "#!/bin/sh\n" }],
				summary: "Release steps from this thread",
			}),
		).toMatch(/Staged/)
		await expect(fs.access(path.join(root, "global-skills"))).rejects.toThrow()
		const [change] = (await store.readPending(SKILL_DRAFTS_ID, "t1")) ?? []
		expect(change).toMatchObject({ op: "create", slug: "skill-release-checklist", skill: { kind: "skill", scope: "global" } })

		await keep("skill-release-checklist")
		const skillMd = path.join(root, "global-skills", "release-checklist", "SKILL.md")
		const parsed = parseSkillMarkdown(await fs.readFile(skillMd, "utf8"))
		expect(parsed).toMatchObject({ name: "release-checklist", description: "Cut a release: bump, changelog, tag" })
		expect(parsed.body).toContain("1. Bump")
		expect(await fs.readFile(path.join(root, "global-skills", "release-checklist", "scripts", "verify-tag.sh"), "utf8")).toBe(
			"#!/bin/sh\n",
		)
		expect(
			(await fs.stat(path.join(root, "global-skills", "release-checklist", "scripts", "verify-tag.sh"))).mode & 0o111,
		).toBeTruthy()
		expect(enabled).toEqual([skillMd])
		expect(await store.readPending(SKILL_DRAFTS_ID, "t1")).toBeUndefined()
	})

	it("switches kind and place from the review row before keeping", async () => {
		await execute({ kind: "skill", name: "deploy", description: "Deploy", content: "Steps" })
		await store.updatePendingSkill(SKILL_DRAFTS_ID, "t1", "skill-deploy", {
			kind: "workflow",
			scope: "workspace",
			name: "ship-it",
		})
		await keep("skill-deploy")
		const file = path.join(root, "workspace", ".clinerules", "workflows", "ship-it.md")
		expect(await fs.readFile(file, "utf8")).toBe("Steps\n")
		expect(enabled).toEqual([file])
	})

	it("edits only the row the user saw and returns the revision a keep needs", async () => {
		await execute({ kind: "skill", name: "deploy", description: "Deploy", content: "Steps" })
		const seen = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!.revision
		const next = await store.updatePendingSkill(SKILL_DRAFTS_ID, "t1", "skill-deploy", { description: "Ship it" }, seen)
		const pending = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!
		expect(next).toBe(pending.revision)
		expect(pending.changes[0].description).toBe("Ship it")
		await expect(
			store.updatePendingSkill(SKILL_DRAFTS_ID, "t1", "skill-deploy", { description: "Stale" }, seen),
		).rejects.toThrow("These changes were updated")
	})

	it("edits an existing skill in place, diffed against what's there", async () => {
		const dir = path.join(root, "global-skills", "sql-style")
		await fs.mkdir(dir, { recursive: true })
		await fs.writeFile(
			path.join(dir, "SKILL.md"),
			"---\nname: sql-style\ndescription: SQL\ndisabled: true\n---\n\nold line\n",
		)
		await execute({ kind: "skill", name: "sql-style", content: "old line\nnew line" })
		const review = await store.reviewDiffs((await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!)
		expect(review.changes[0].op).toBe("update")
		expect(review.changes[0].diff?.filter((line) => line.kind === "add").map((line) => line.text)).toEqual(["new line"])
		await keep("skill-sql-style")
		const parsed = parseSkillMarkdown(await fs.readFile(path.join(dir, "SKILL.md"), "utf8"))
		expect(parsed.body).toContain("new line")
		// Its on/off state is the user's; an edit doesn't flip it.
		expect(parsed.extra.disabled).toBe(true)
		expect(enabled).toEqual([])
	})

	describe("keeping an edit of an existing skill", () => {
		const skillFile = async (text: string) => {
			const dir = path.join(root, "global-skills", "sql-style")
			await fs.mkdir(dir, { recursive: true })
			const file = path.join(dir, "SKILL.md")
			await fs.writeFile(file, text)
			return file
		}

		it.each([
			["LF", "\n"],
			["CRLF", "\r\n"],
		])("changes only the body of a disabled legacy skill, bytes and comments intact (%s)", async (_label, eol) => {
			const head = [
				"\uFEFF---",
				"# Team skill: keep this comment",
				"name: sql-style",
				'description: "SQL, house style" # shown',
				"enabled: false",
				"extra:   [1,  2]",
				"---",
				"",
			]
			const file = await skillFile(`${head.join(eol)}${eol}old line${eol}`)
			await execute({ kind: "skill", name: "sql-style", content: "old line\nnew line" })
			await keep("skill-sql-style")
			expect(await fs.readFile(file, "utf8")).toBe(`${head.join(eol)}${eol}old line${eol}new line${eol}`)
			expect(readSdkEnabledState(await fs.readFile(file, "utf8"), "skill")).toBe(false)
			expect(enabled).toEqual([])
		})

		it("leaves the front matter's own line endings alone when the body uses others", async () => {
			const head = "---\nname: sql-style\ndescription: SQL\nenabled: false\n---\n\n"
			const file = await skillFile(`${head}old line\r\nsecond\r\n`)
			await execute({ kind: "skill", name: "sql-style", content: "old line\nsecond\nthird" })
			await keep("skill-sql-style")
			expect(await fs.readFile(file, "utf8")).toBe(`${head}old line\r\nsecond\r\nthird\r\n`)
		})

		it("keeps a legacy enabled: false skill off, and its comments, when the description is edited", async () => {
			const file = await skillFile(
				"\uFEFF---\n# keep me\nname: sql-style\ndescription: SQL\nenabled: false\n---\n\nold line\n",
			)
			await execute({ kind: "skill", name: "sql-style", content: "old line\nnew line" })
			await store.updatePendingSkill(SKILL_DRAFTS_ID, "t1", "skill-sql-style", {
				description: "SQL style: the house rules",
			})
			await keep("skill-sql-style")
			const text = await fs.readFile(file, "utf8")
			expect(readSdkEnabledState(text, "skill")).toBe(false)
			expect(text.startsWith("\uFEFF---\n# keep me\n")).toBe(true)
			expect(parseSkillMarkdown(text)).toMatchObject({ name: "sql-style", description: "SQL style: the house rules" })
			expect(parseSkillMarkdown(text).body).toContain("new line")
		})

		it("fixes a name that doesn't match its folder without turning the skill back on", async () => {
			const file = await skillFile("---\nname: SQL Style\ndescription: SQL\nenabled: false\n---\n\nold line\n")
			await execute({ kind: "skill", name: "sql-style", content: "new line" })
			await keep("skill-sql-style")
			const text = await fs.readFile(file, "utf8")
			expect(parseSkillMarkdown(text)).toMatchObject({ name: "sql-style", description: "SQL" })
			expect(readSdkEnabledState(text, "skill")).toBe(false)
		})

		it("keeps a disabled skill off when its front matter has to be rebuilt", async () => {
			// A front matter block that isn't a mapping can't be edited in place.
			const file = await skillFile("---\n- not\n- a mapping\n---\n\nold line\n")
			await execute({ kind: "skill", name: "sql-style", description: "SQL", content: "new line" })
			await keep("skill-sql-style")
			const text = await fs.readFile(file, "utf8")
			expect(parseSkillMarkdown(text)).toMatchObject({ name: "sql-style", description: "SQL" })
			expect(parseSkillMarkdown(text).body).toContain("new line")
		})

		it("keeps the BOM of a workflow that has no front matter", async () => {
			await fs.mkdir(path.join(root, "workflows"))
			const file = path.join(root, "workflows", "plain.md")
			await fs.writeFile(file, "\uFEFFold step\n")
			await execute({ kind: "workflow", name: "plain", content: "old step\nnew step" })
			await keep("workflow-plain")
			expect(await fs.readFile(file, "utf8")).toBe("\uFEFFold step\nnew step\n")
		})

		it("keeps a disabled legacy workflow's front matter byte for byte", async () => {
			await fs.mkdir(path.join(root, "workflows"))
			const file = path.join(root, "workflows", "ship.md")
			const head = "\uFEFF---\n# comment\nenabled: false\ndescription: Ship   it\n---\n\n"
			await fs.writeFile(file, `${head}step one\n`)
			await execute({ kind: "workflow", name: "ship", content: "step one\nstep two" })
			await keep("workflow-ship")
			expect(await fs.readFile(file, "utf8")).toBe(`${head}step one\nstep two\n`)
		})
	})

	it("refuses unsafe or misplaced files", async () => {
		expect(
			await execute({
				kind: "skill",
				name: "x",
				description: "d",
				content: "c",
				files: [{ path: "../evil.sh", content: "" }],
			}),
		).toMatchObject({ error: expect.stringMatching(/inside the skill folder/) })
		expect(
			await execute({ kind: "workflow", name: "x", content: "c", files: [{ path: "a.sh", content: "" }] }),
		).toMatchObject({
			error: expect.stringMatching(/single file/),
		})
		expect(await execute({ kind: "skill", name: "x", content: "c" })).toMatchObject({
			error: expect.stringMatching(/description/),
		})
	})
	it("stages a skill and workflow with the same name independently", async () => {
		await execute({ kind: "skill", name: "deploy", description: "Deploy", content: "skill body" })
		await execute({ kind: "workflow", name: "deploy", content: "workflow body" })
		const pending = (await store.readPending(SKILL_DRAFTS_ID, "t1"))!
		expect(pending.map((change) => [change.slug, change.skill?.kind, change.content])).toEqual([
			["skill-deploy", "skill", "skill body"],
			["workflow-deploy", "workflow", "workflow body"],
		])
		await keep("skill-deploy")
		await keep("workflow-deploy")
		expect(await fs.readFile(path.join(root, "workflows", "deploy.md"), "utf8")).toBe("workflow body\n")
	})

	it("detects changed main and extra files before writing and keeps the original staging base", async () => {
		const dir = path.join(root, "global-skills", "foo")
		await fs.mkdir(dir, { recursive: true })
		const main = path.join(dir, "SKILL.md")
		const extra = path.join(dir, "data.txt")
		await fs.writeFile(main, "---\nname: foo\ndescription: Foo\n---\nold")
		await fs.writeFile(extra, "old extra")
		await execute({
			kind: "skill",
			name: "foo",
			content: "new",
			files: [
				{ path: "data.txt", content: "new extra" },
				{ path: "new.txt", content: "new file" },
			],
		})
		await fs.writeFile(main, "---\nname: foo\ndescription: Changed metadata\n---\nold")
		await fs.writeFile(extra, "mine")
		await fs.writeFile(path.join(dir, "new.txt"), "also mine")
		await execute({
			kind: "skill",
			name: "foo",
			content: "newer",
			files: [
				{ path: "data.txt", content: "newer extra" },
				{ path: "new.txt", content: "newer file" },
			],
		})
		await expect(keep("skill-foo")).rejects.toThrow("changed on disk")
		expect(await fs.readFile(main, "utf8")).toContain("Changed metadata")
		expect(await fs.readFile(extra, "utf8")).toBe("mine")
		expect(await fs.readFile(path.join(dir, "new.txt"), "utf8")).toBe("also mine")
		const pending = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!
		expect(Object.keys(pending.changes[0].skill!.conflict!)).toEqual(["SKILL.md", "data.txt", "new.txt"])
		await store.acceptSkillConflict(SKILL_DRAFTS_ID, "t1", pending.revision, "skill-foo")
		await fs.writeFile(extra, "mine again")
		await expect(keep("skill-foo")).rejects.toThrow("changed on disk")
		const latest = (await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!
		await store.acceptSkillConflict(SKILL_DRAFTS_ID, "t1", latest.revision, "skill-foo")
		await keep("skill-foo")
		expect(await fs.readFile(extra, "utf8")).toBe("newer extra")
	})

	it("refuses Keep through a linked extra folder before writing the main file", async () => {
		const dir = path.join(root, "global-skills", "foo")
		await fs.mkdir(dir, { recursive: true })
		const main = path.join(dir, "SKILL.md")
		await fs.writeFile(main, "---\nname: foo\ndescription: Foo\n---\nold")
		await execute({ kind: "skill", name: "foo", content: "new", files: [{ path: "scripts/keep.md", content: "new" }] })
		const outside = path.join(root, "outside")
		await fs.mkdir(outside)
		await fs.writeFile(path.join(outside, "keep.md"), "mine")
		await fs.symlink(outside, path.join(dir, "scripts"))
		await expect(keep("skill-foo")).rejects.toThrow("linked")
		expect(await fs.readFile(main, "utf8")).toContain("old")
		expect(await fs.readFile(path.join(outside, "keep.md"), "utf8")).toBe("mine")
	})

	it("detects deleted workflows instead of recreating them without a choice", async () => {
		await fs.mkdir(path.join(root, "workflows"))
		const file = path.join(root, "workflows", "foo.md")
		await fs.writeFile(file, "old")
		await execute({ kind: "workflow", name: "foo", content: "new" })
		await fs.rm(file)
		await expect(keep("workflow-foo")).rejects.toThrow("changed on disk")
		await expect(fs.access(file)).rejects.toThrow()
	})
	it("diffs a one-line edit of a CRLF workflow with front matter as one line, and keeps both", async () => {
		await fs.mkdir(path.join(root, "workflows"))
		const file = path.join(root, "workflows", "release.md")
		const steps = Array.from({ length: 30 }, (_, i) => `${i + 1}. Check item ${i + 1}.`)
		const original = `---\r\ndescription: Release steps\r\n---\r\n\r\n# Release\r\n\r\n${steps.join("\r\n")}\r\n`
		await fs.writeFile(file, original)
		// The agent sends the body only, with plain newlines, as a model does.
		const body = `# Release\n\n${steps.join("\n").replace("12. Check item 12.", "12. Check item 12, then tag it.")}`
		await execute({ kind: "workflow", name: "release", content: body })
		const review = await store.reviewDiffs((await store.readPendingReview(SKILL_DRAFTS_ID, "t1"))!)
		const changed = review.changes[0].diff?.filter((line) => line.kind === "add" || line.kind === "remove")
		expect(changed).toEqual([
			{ kind: "remove", text: "12. Check item 12." },
			{ kind: "add", text: "12. Check item 12, then tag it." },
		])
		await keep("workflow-release")
		expect(await fs.readFile(file, "utf8")).toBe(original.replace("12. Check item 12.", "12. Check item 12, then tag it."))
	})
})
