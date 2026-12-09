import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
	readSdkEnabledState,
	updateUserInstructionMarkdownDisabledState,
} from "@core/context/instructions/user-instructions/frontmatter"
import { HookFactory } from "@core/hooks/hook-factory"
import { hookFileName, hookStatePath, listHookFiles } from "@core/hooks/utils"
import type { AdditionalSkillItemKind } from "@shared/skillsets"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AutomationStore } from "../automations/automation-store"
import { parseSkillMarkdown, publishWithoutReplacing } from "./skill-files"
import {
	buildSkillsetZip,
	importSkillset,
	listSkillsetLibrary,
	renameSkillItem,
	type SkillsetEnvironment,
	skillsetFileName,
	updateSkillsetItems,
} from "./skillset-service"
import { readZip, writeZip } from "./zip"

// Volumes without hard links: a test can make fs.link fail the way exFAT or a network share does.
const linkFailure = vi.hoisted(() => ({ code: undefined as string | undefined }))
const publication = vi.hoisted(() => ({
	before: undefined as ((target: string) => Promise<void>) | undefined,
	afterLink: undefined as ((target: string) => Promise<void>) | undefined,
}))
function automationMarkdown(name: string, prompt: string): string {
	return `---\nname: ${name}\ndescription: Review a PR\n---\n\n## Check\n- id: check\n- kind: thread\n- mode: ask\n\n${prompt}\n`
}

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	const link: typeof actual.link = async (existing, target) => {
		await publication.before?.(String(target))
		if (linkFailure.code) throw Object.assign(new Error(`link failed: ${linkFailure.code}`), { code: linkFailure.code })
		await actual.link(existing, target)
		await publication.afterLink?.(String(target))
	}
	const rename: typeof actual.rename = async (existing, target) => {
		await publication.before?.(String(target))
		return actual.rename(existing, target)
	}
	return { ...actual, link, rename, default: { ...actual, link, rename } }
})

/** A profile in a temp folder: global skills and workflows, a workspace, toggles in memory. */
async function tempProfile(root: string) {
	const home = path.join(root, "home")
	const workspace = path.join(root, "workspace")
	const globalSkills = path.join(home, ".agents", "skills")
	const clineSkills = path.join(home, ".cline", "skills")
	const globalWorkflows = path.join(home, "Documents", "Cline", "Workflows")
	await fs.mkdir(globalSkills, { recursive: true })
	await fs.mkdir(globalWorkflows, { recursive: true })
	await fs.mkdir(workspace, { recursive: true })
	const toggles: Record<string, boolean> = {}
	const scanDirs = [
		{ path: path.join(workspace, ".clinerules", "skills"), isGlobal: false },
		{ path: path.join(workspace, ".cline", "skills"), isGlobal: false },
		{ path: path.join(workspace, ".claude", "skills"), isGlobal: false },
		{ path: path.join(workspace, ".agents", "skills"), isGlobal: false },
		{ path: clineSkills, isGlobal: true },
		{ path: globalSkills, isGlobal: true },
	]
	const directory = (kind: AdditionalSkillItemKind) =>
		kind === "automation" ? path.join(home, ".cline", "automations") : path.join(home, kind)
	const automation = new AutomationStore({
		getWorkspaceRoot: () => workspace,
		getGlobalDir: () => directory("automation"),
	})
	const env: SkillsetEnvironment = {
		globalSkillsDir: async () => globalSkills,
		globalWorkflowsDir: async () => globalWorkflows,
		skillScanDirs: () => scanDirs,
		workspaceWorkflowsDir: () => path.join(workspace, ".clinerules", "workflows"),
		registryPath: path.join(home, ".cline", "data", "skillsets.json"),
		listSkills: async () => {
			const skills = []
			for (const dir of scanDirs) {
				for (const name of await fs.readdir(dir.path).catch(() => [] as string[])) {
					const file = path.join(dir.path, name, "SKILL.md")
					const text = await fs.readFile(file, "utf8").catch(() => undefined)
					if (!text) continue
					const parsed = parseSkillMarkdown(text)
					skills.push({
						name,
						description: parsed.description ?? "",
						path: file,
						isGlobal: dir.isGlobal,
						enabled: toggles[file] ?? parsed.extra.disabled !== true,
					})
				}
			}
			return skills
		},
		listWorkflows: async () =>
			(await fs.readdir(globalWorkflows)).map((file) => {
				const full = path.join(globalWorkflows, file)
				return { path: full, isGlobal: true, enabled: toggles[full] ?? true }
			}),
		setSkillEnabled: async (file, _isGlobal, enabled) => {
			toggles[file] = enabled
		},
		setWorkflowEnabled: async (file, _isGlobal, enabled) => {
			toggles[file] = enabled
		},
		setRuleToggle: async (file, _isGlobal, enabled) => {
			toggles[file] = enabled
		},
		automationStore: automation,
		additionalFiles: {
			directories: async (kind) => [{ path: directory(kind), isGlobal: true }],
			list: async () => [
				...(await Promise.all(
					(
						await fs.readdir(directory("rule")).catch(() => [])
					).map(async (entry) => {
						const file = path.join(directory("rule"), entry)
						return {
							kind: "rule" as const,
							name: path.basename(entry, ".md"),
							path: file,
							description: "",
							isGlobal: true,
							enabled: readSdkEnabledState(await fs.readFile(file, "utf8")) === true,
						}
					}),
				)),
				...(await listHookFiles(directory("hook"))).map((item) => ({
					...item,
					kind: "hook" as const,
					description: "",
					isGlobal: true,
				})),
				...(await automation.list()).map((item) => ({
					kind: "automation" as const,
					path: item.filePath,
					name: item.name,
					isGlobal: true,
					description: item.description,
					enabled: item.trusted,
				})),
			],
			setEnabled: async (kind, file, enabled) => {
				if (kind === "automation") {
					if (!enabled) return automation.forgetTrust(file)
					await automation.trustVersion(file, (await automation.findByPath(file))!.fingerprint)
				}
				if (kind === "rule")
					await fs.writeFile(file, updateUserInstructionMarkdownDisabledState(await fs.readFile(file, "utf8"), enabled))
			},
		},
		forgetToggle: async (kind, file) => {
			if (kind === "automation") await automation.forgetTrust(file)
			delete toggles[file]
		},
	}
	const addSkill = async (dir: string, name: string, body: string, extra: Record<string, string> = {}) => {
		await fs.mkdir(path.join(dir, name), { recursive: true })
		await fs.writeFile(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} things\n---\n\n${body}\n`)
		for (const [file, content] of Object.entries(extra)) {
			await fs.mkdir(path.dirname(path.join(dir, name, file)), { recursive: true })
			await fs.writeFile(path.join(dir, name, file), content)
		}
	}
	return { env, toggles, globalSkills, clineSkills, globalWorkflows, workspace, addSkill, directory, automation }
}

describe("skillsets", () => {
	let root: string
	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "cline-skillsets-"))
	})
	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	it("saves a set and adds it to a fresh profile, switched off, with Remove all", async () => {
		const sender = await tempProfile(path.join(root, "sender"))
		await sender.addSkill(sender.globalSkills, "code-review", "# Review\nCheck the diff.", {
			"scripts/check.sh": "#!/bin/sh\necho ok\n",
			".env": "SECRET=1",
			"references/tips.md": "tips",
		})
		await fs.chmod(path.join(sender.globalSkills, "code-review", "scripts", "check.sh"), 0o755)
		await fs.writeFile(path.join(sender.globalWorkflows, "review-pr.md"), "# Review a PR\n1. Read it\n")
		const built = await buildSkillsetZip(
			[
				{ kind: "skill", path: path.join(sender.globalSkills, "code-review", "SKILL.md") },
				{ kind: "workflow", path: path.join(sender.globalWorkflows, "review-pr.md") },
			],
			{ name: "Review kit", description: "PR helpers" },
		)
		const inside = readZip(built.zip).map((entry) => entry.path)
		expect(inside).toEqual(
			expect.arrayContaining([
				"skillset.json",
				"README.txt",
				"skills/code-review/SKILL.md",
				"skills/code-review/scripts/check.sh",
				"skills/code-review/references/tips.md",
				"workflows/review-pr.md",
			]),
		)
		expect(inside).not.toContain("skills/code-review/.env")
		expect(built.skipped).toEqual(["code-review/.env"])
		expect(built.runsCode).toBe(1)
		const readme = readZip(built.zip)
			.find((entry) => entry.path === "README.txt")
			?.data.toString()
		expect(readme).toContain("hold Shift and drop")
		expect(skillsetFileName("Review kit")).toBe("review-kit.skillset.zip")

		const receiver = await tempProfile(path.join(root, "receiver"))
		const result = await importSkillset(receiver.env, built.zip, "review-kit.skillset.zip")
		expect(result).toMatchObject({ skills: 1, workflows: 1, alreadyHad: 0 })
		const skillMd = path.join(receiver.globalSkills, "code-review", "SKILL.md")
		const text = await fs.readFile(skillMd, "utf8")
		expect(parseSkillMarkdown(text).extra.disabled).toBe(true)
		expect(receiver.toggles[skillMd]).toBe(false)
		expect(receiver.toggles[path.join(receiver.globalWorkflows, "review-pr.md")]).toBe(false)
		expect((await fs.stat(path.join(receiver.globalSkills, "code-review", "scripts", "check.sh"))).mode & 0o111).toBeTruthy()
		expect(result.set?.name).toBe("Review kit")
		expect(result.set?.items.find((item) => item.kind === "skill")?.runsCode).toBe(true)

		const library = await listSkillsetLibrary(receiver.env, { includeFiles: true })
		expect(library.sets[0].items.every((item) => item.isNew)).toBe(true)
		expect(library.skills.find((skill) => skill.name === "code-review")?.files.map((file) => file.path)).toEqual([
			"SKILL.md",
			"references/tips.md",
			"scripts/check.sh",
		])

		await updateSkillsetItems(receiver.env, { setId: result.set!.id, action: "turn_on", paths: [skillMd] })
		expect(receiver.toggles[skillMd]).toBe(true)
		await updateSkillsetItems(receiver.env, { setId: result.set!.id, action: "remove" })
		await expect(fs.access(skillMd)).rejects.toThrow()
		await expect(fs.access(path.join(receiver.globalWorkflows, "review-pr.md"))).rejects.toThrow()
		expect((await listSkillsetLibrary(receiver.env)).sets).toEqual([])
	})

	it("round-trips rules, hooks and automations, and removes all even after they were enabled", async () => {
		const sender = await tempProfile(path.join(root, "sender"))
		const receiver = await tempProfile(path.join(root, "receiver"))
		const script = process.platform === "win32" ? "Write-Output 'review'\n" : "#!/bin/sh\necho review\n"
		const entries = [
			{ kind: "rule", name: "style.md", text: "# Style\nUse clear names.\n" },
			{ kind: "hook", name: hookFileName("PreToolUse"), text: script },
			{
				kind: "automation",
				name: "review.md",
				text: "---\nname: review\ndescription: Review a change.\n---\n\n## Review\n- kind: thread\n\nRead the diff.\n",
			},
		] as const
		const inputs = []
		for (const entry of entries) {
			const dir = sender.directory(entry.kind)
			await fs.mkdir(dir, { recursive: true })
			const file = path.join(dir, entry.name)
			await fs.writeFile(file, entry.text, { mode: entry.kind === "hook" ? 0o755 : 0o644 })
			inputs.push({ kind: entry.kind, path: file })
		}
		const built = await buildSkillsetZip(inputs, { name: "Extra files" })
		const manifest = readZip(built.zip).find((file) => file.path === "skillset.json")!
		expect(JSON.parse(manifest.data.toString()).items.map((item: { kind: string }) => item.kind)).toEqual([
			"rule",
			"hook",
			"automation",
		])
		expect(built.runsCode).toBe(1)
		const result = await importSkillset(receiver.env, built.zip, "extras.skillset.zip")
		expect(result).toMatchObject({ rules: 1, hooks: 1, automations: 1, alreadyHad: 0 })
		expect(result.set?.items.every((item) => !item.enabled)).toBe(true)
		const hook = path.join(receiver.directory("hook"), entries[1].name)
		const automation = path.join(receiver.directory("automation"), entries[2].name)
		const rule = path.join(receiver.directory("rule"), entries[0].name)
		expect(readSdkEnabledState(await fs.readFile(rule, "utf8"))).toBe(false)
		expect(await fs.readFile(hook, "utf8")).toBe(script)
		if (process.platform !== "win32") expect((await fs.stat(hook)).mode & 0o111).toBeTruthy()
		expect(await HookFactory.findHooksInDir("PreToolUse", path.dirname(hook))).toEqual([])
		expect(await receiver.automation.findByPath(automation)).toMatchObject({ content: entries[2].text, trusted: false })
		expect((await importSkillset(receiver.env, built.zip, "extras.skillset.zip")).alreadyHad).toBe(3)

		const changed = writeZip([
			{ path: `hooks/${entries[1].name}`, data: Buffer.from(script.replace("review", "different")), mode: 0o755 },
		])
		const asked = await importSkillset(receiver.env, changed, "another.skillset.zip")
		expect(asked.clashes).toEqual([expect.objectContaining({ key: "hook:PreToolUse", keepBothName: "PreToolUse-2" })])
		const clash = await importSkillset(receiver.env, changed, "another.skillset.zip", { "hook:PreToolUse": "keep_both" })
		expect(clash.set?.items[0]).toMatchObject({ name: "PreToolUse-2", clashWith: "PreToolUse", runsCode: true })
		await updateSkillsetItems(receiver.env, { setId: clash.set!.id, action: "turn_on" })
		expect(await HookFactory.findHooksInDir("PreToolUse", path.dirname(hook))).toEqual([clash.set!.items[0].path])

		await updateSkillsetItems(receiver.env, { setId: result.set!.id, action: "turn_on" })
		expect(
			(await listSkillsetLibrary(receiver.env)).sets
				.find((item) => item.id === result.set!.id)
				?.items.every((item) => item.enabled),
		).toBe(true)
		await updateSkillsetItems(receiver.env, { setId: result.set!.id, action: "remove" })
		for (const file of [rule, hook, hookStatePath(hook), automation]) await expect(fs.access(file)).rejects.toThrow()
		expect(await HookFactory.findHooksInDir("PreToolUse", path.dirname(hook))).toEqual([clash.set!.items[0].path])
	})

	it("adds hooks and workflows on a volume without hard links, still refusing to overwrite", async () => {
		const sender = await tempProfile(path.join(root, "sender"))
		const receiver = await tempProfile(path.join(root, "receiver"))
		const script = process.platform === "win32" ? "Write-Output 'review'\n" : "#!/bin/sh\necho review\n"
		const hookDir = sender.directory("hook")
		await fs.mkdir(hookDir, { recursive: true })
		const hookFile = path.join(hookDir, hookFileName("PreToolUse"))
		await fs.writeFile(hookFile, script, { mode: 0o755 })
		const workflow = path.join(root, "sender", "home", "Documents", "Cline", "Workflows", "release.md")
		await fs.writeFile(workflow, "Ship it.\n")
		const built = await buildSkillsetZip(
			[
				{ kind: "hook", path: hookFile },
				{ kind: "workflow", path: workflow },
			],
			{ name: "Links" },
		)
		linkFailure.code = "EPERM"
		try {
			const result = await importSkillset(receiver.env, built.zip, "links.skillset.zip")
			expect(result).toMatchObject({ hooks: 1, workflows: 1 })
			expect(result.error).toBeUndefined()
			const hook = path.join(receiver.directory("hook"), hookFileName("PreToolUse"))
			expect(await fs.readFile(hook, "utf8")).toBe(script)
			if (process.platform !== "win32") expect((await fs.stat(hook)).mode & 0o111).toBeTruthy()
			expect(await HookFactory.findHooksInDir("PreToolUse", path.dirname(hook))).toEqual([])
		} finally {
			linkFailure.code = undefined
		}
	})

	it("publishes without a hard link only when nothing is at the target", async () => {
		const source = path.join(root, "source.sh")
		const target = path.join(root, "target.sh")
		await fs.writeFile(source, "new", { mode: 0o755 })
		linkFailure.code = "ENOTSUP"
		try {
			await publishWithoutReplacing(source, target)
			expect(await fs.readFile(target, "utf8")).toBe("new")
			if (process.platform !== "win32") expect((await fs.stat(target)).mode & 0o777).toBe(0o755)
			await fs.writeFile(target, "theirs")
			await expect(publishWithoutReplacing(source, target)).rejects.toMatchObject({ code: "EEXIST" })
			expect(await fs.readFile(target, "utf8")).toBe("theirs")
		} finally {
			linkFailure.code = undefined
		}
	})

	it("lists invalid automations as not added and still imports other files", async () => {
		const profile = await tempProfile(root)
		const zip = writeZip([
			{ path: "automations/broken.md", data: Buffer.from("oops") },
			{ path: "rules/style.md", data: Buffer.from("Keep names clear.") },
		])
		const result = await importSkillset(profile.env, zip, "review.skillset.zip")
		expect(result).toMatchObject({
			rules: 1,
			automations: 0,
			notAdded: [{ kind: "automation", name: "broken", reason: expect.stringContaining("Missing YAML frontmatter") }],
		})
		expect(await profile.automation.list()).toEqual([])
	})

	it("adds a name used in another place as it is, and skips identical copies anywhere", async () => {
		const profile = await tempProfile(root)
		// The user already has code-review in the workspace's .claude/skills and sql in ~/.cline/skills.
		await profile.addSkill(path.join(profile.workspace, ".claude", "skills"), "code-review", "mine")
		await profile.addSkill(profile.clineSkills, "sql", "same body")
		const zip = writeZip([
			{
				path: "skills/code-review/SKILL.md",
				data: Buffer.from("---\nname: code-review\ndescription: theirs\n---\n\ntheirs\n"),
			},
			{ path: "skills/sql/SKILL.md", data: Buffer.from("---\nname: sql\ndescription: sql things\n---\n\nsame body\n") },
		])
		// Another place isn't a clash (the Skills list marks the pair), so nothing is asked.
		const result = await importSkillset(profile.env, zip, "kit.skillset.zip")
		expect(result).toMatchObject({ skills: 1, alreadyHad: 1 })
		expect(result.clashes).toBeUndefined()
		expect(result.set!.items[0]).toMatchObject({
			name: "code-review",
			path: path.join(profile.globalSkills, "code-review", "SKILL.md"),
		})
		expect(result.set!.items[0].clashWith).toBeUndefined()
		// Adding the same set again finds both copies and adds nothing.
		expect(await importSkillset(profile.env, zip, "kit.skillset.zip")).toMatchObject({ skills: 0, alreadyHad: 2 })
	})

	it("asks before adding a name already used in its folder, then keeps both, replaces or skips", async () => {
		const profile = await tempProfile(root)
		await profile.addSkill(profile.globalSkills, "code-review", "mine")
		await fs.writeFile(path.join(profile.globalWorkflows, "deploy.md"), "# Mine\n")
		const zip = writeZip([
			{
				path: "skills/code-review/SKILL.md",
				data: Buffer.from("---\nname: code-review\ndescription: theirs\n---\n\ntheirs\n"),
			},
			{ path: "workflows/deploy.md", data: Buffer.from("# Theirs\n") },
			{ path: "workflows/ship.md", data: Buffer.from("# Ship\n") },
		])
		const asked = await importSkillset(profile.env, zip, "kit.skillset.zip")
		expect(asked.set).toBeUndefined()
		expect(asked.pendingNew).toBe(1)
		expect(asked.clashes).toEqual([
			expect.objectContaining({ key: "skill:code-review", kind: "skill", keepBothName: "code-review-2" }),
			expect.objectContaining({ key: "workflow:deploy", kind: "workflow", keepBothName: "deploy-2" }),
		])
		// Nothing was written while asking.
		expect((await fs.readdir(profile.globalWorkflows)).sort()).toEqual(["deploy.md"])
		expect(await fs.readdir(profile.globalSkills)).toEqual(["code-review"])

		// No choice for deploy: skipped. Replace puts theirs in place of mine, switched off.
		const result = await importSkillset(profile.env, zip, "kit.skillset.zip", { "skill:code-review": "replace" })
		expect(result).toMatchObject({ skills: 1, workflows: 1, replaced: 1, skipped: 1 })
		const skill = path.join(profile.globalSkills, "code-review", "SKILL.md")
		const text = await fs.readFile(skill, "utf8")
		expect(parseSkillMarkdown(text)).toMatchObject({ name: "code-review", description: "theirs", extra: { disabled: true } })
		expect(profile.toggles[skill]).toBe(false)
		expect(await fs.readFile(path.join(profile.globalWorkflows, "deploy.md"), "utf8")).toBe("# Mine\n")
		expect(await fs.readdir(profile.globalSkills)).toEqual(["code-review"])

		// Keep both: the new one is deploy-2.md.
		const kept = await importSkillset(profile.env, zip, "kit.skillset.zip", { "workflow:deploy": "keep_both" })
		expect(kept.set?.items).toEqual([expect.objectContaining({ name: "deploy-2", clashWith: "deploy" })])
		expect(await fs.readFile(path.join(profile.globalWorkflows, "deploy-2.md"), "utf8")).toBe("# Theirs\n")

		// Remove all on the set that replaced it takes the replacement out, and nothing else.
		await updateSkillsetItems(profile.env, { setId: result.set!.id, action: "remove" })
		await expect(fs.access(skill)).rejects.toThrow()
		expect(await fs.readFile(path.join(profile.globalWorkflows, "deploy.md"), "utf8")).toBe("# Mine\n")
	})

	it("renames a skill's folder and front matter, or a workflow's file, keeping its on/off state", async () => {
		const profile = await tempProfile(root)
		const claude = path.join(profile.workspace, ".claude", "skills")
		await profile.addSkill(claude, "review", "mine")
		const skill = path.join(claude, "review", "SKILL.md")
		const renamed = await renameSkillItem(profile.env, {
			kind: "skill",
			path: skill,
			isGlobal: false,
			enabled: false,
			name: "Review (mine)",
		})
		expect(renamed).toEqual({ path: path.join(claude, "review-mine", "SKILL.md"), name: "review-mine" })
		expect(parseSkillMarkdown(await fs.readFile(renamed.path, "utf8")).name).toBe("review-mine")
		await expect(fs.access(skill)).rejects.toThrow()
		expect(profile.toggles[renamed.path]).toBe(false)

		await fs.writeFile(path.join(profile.globalWorkflows, "deploy.md"), "# Deploy\n")
		await fs.writeFile(path.join(profile.globalWorkflows, "ship.md"), "# Ship\n")
		await expect(
			renameSkillItem(profile.env, {
				kind: "workflow",
				path: path.join(profile.globalWorkflows, "deploy.md"),
				isGlobal: true,
				enabled: true,
				name: "ship",
			}),
		).rejects.toThrow("ship.md is already used in that folder")
		const workflow = await renameSkillItem(profile.env, {
			kind: "workflow",
			path: path.join(profile.globalWorkflows, "deploy.md"),
			isGlobal: true,
			enabled: true,
			name: "deploy-global",
		})
		expect(await fs.readFile(workflow.path, "utf8")).toBe("# Deploy\n")
		expect(profile.toggles[workflow.path]).toBe(true)
	})

	it("keeps a switched-off rule off when it's renamed", async () => {
		const profile = await tempProfile(root)
		const rules = profile.directory("rule")
		await fs.mkdir(rules, { recursive: true })
		const rule = path.join(rules, "style.md")
		await fs.writeFile(rule, "---\ndisabled: true\n---\nUse tabs.\n")
		profile.toggles[rule] = false
		const renamed = await renameSkillItem(profile.env, {
			kind: "rule",
			path: rule,
			isGlobal: true,
			enabled: false,
			name: "style-old",
		})
		expect(renamed.path).toBe(path.join(rules, "style-old.md"))
		expect(profile.toggles[renamed.path]).toBe(false)
		expect(profile.toggles).not.toHaveProperty(rule)
		expect(await fs.readFile(renamed.path, "utf8")).toContain("disabled: true")
	})

	it("renames skills, workflows, rules and automations to a name that differs only in case", async () => {
		const profile = await tempProfile(root)
		await profile.addSkill(profile.globalSkills, "Review", "mine")
		const skill = await renameSkillItem(profile.env, {
			kind: "skill",
			path: path.join(profile.globalSkills, "Review", "SKILL.md"),
			isGlobal: true,
			enabled: true,
			name: "review",
		})
		expect(skill.path).toBe(path.join(profile.globalSkills, "review", "SKILL.md"))
		expect(await fs.readdir(profile.globalSkills)).toEqual(["review"])
		expect(parseSkillMarkdown(await fs.readFile(skill.path, "utf8")).name).toBe("review")

		await fs.writeFile(path.join(profile.globalWorkflows, "Deploy.md"), "# Deploy\n")
		const workflow = await renameSkillItem(profile.env, {
			kind: "workflow",
			path: path.join(profile.globalWorkflows, "Deploy.md"),
			isGlobal: true,
			enabled: false,
			name: "deploy",
		})
		expect(workflow.path).toBe(path.join(profile.globalWorkflows, "deploy.md"))
		expect(await fs.readdir(profile.globalWorkflows)).toContain("deploy.md")
		expect(await fs.readdir(profile.globalWorkflows)).not.toContain("Deploy.md")
		expect(profile.toggles[workflow.path]).toBe(false)

		const rules = profile.directory("rule")
		await fs.mkdir(rules, { recursive: true })
		await fs.writeFile(path.join(rules, "Style.md"), "Use tabs.\n")
		const rule = await renameSkillItem(profile.env, {
			kind: "rule",
			path: path.join(rules, "Style.md"),
			isGlobal: true,
			enabled: true,
			name: "style",
		})
		expect(await fs.readdir(rules)).toEqual(["style.md"])
		expect(await fs.readFile(rule.path, "utf8")).toBe("Use tabs.\n")

		const automations = profile.directory("automation")
		await fs.mkdir(automations, { recursive: true })
		const automationPath = path.join(automations, "Review.md")
		await fs.writeFile(automationPath, automationMarkdown("review", "Look it over."))
		await profile.automation.trustVersion(automationPath, (await profile.automation.findByPath(automationPath))!.fingerprint)
		const automation = await renameSkillItem(profile.env, {
			kind: "automation",
			path: automationPath,
			isGlobal: true,
			enabled: false,
			name: "review",
		})
		expect(await fs.readdir(automations)).toEqual(["review.md"])
		expect(await fs.readFile(automation.path, "utf8")).toBe(automationMarkdown("review", "Look it over."))
		expect((await profile.automation.findByPath(automation.path))?.trusted).toBe(true)
	})

	it("renames an automation's file and front matter, keeping trust and refusing clashes or reserved names", async () => {
		const profile = await tempProfile(root)
		const dir = profile.directory("automation")
		await fs.mkdir(dir, { recursive: true })
		const reviewPath = path.join(dir, "review.md")
		await fs.writeFile(
			reviewPath,
			"---\nname: review\ndescription: Review a PR\n---\n\n## Check\n- id: check\n- kind: thread\n- mode: ask\n\nLook it over.\n",
		)
		const loaded = await profile.automation.findByPath(reviewPath)
		await profile.automation.trustVersion(reviewPath, loaded!.fingerprint)

		// Reserved composer command and existing file in the same folder are both refused.
		await expect(
			renameSkillItem(profile.env, {
				kind: "automation",
				path: reviewPath,
				isGlobal: true,
				enabled: true,
				name: "side",
			}),
		).rejects.toThrow("/side")
		await fs.writeFile(
			path.join(dir, "ship.md"),
			"---\nname: ship\ndescription: Ship it\n---\n\n## Go\n- id: go\n- kind: thread\n- mode: act\n\nShip.\n",
		)
		await expect(
			renameSkillItem(profile.env, {
				kind: "automation",
				path: reviewPath,
				isGlobal: true,
				enabled: true,
				name: "ship",
			}),
		).rejects.toThrow("ship.md is already used in that folder")

		const renamed = await renameSkillItem(profile.env, {
			kind: "automation",
			path: reviewPath,
			isGlobal: true,
			enabled: false,
			name: "Review (global)",
		})
		expect(renamed).toEqual({ path: path.join(dir, "review-global.md"), name: "review-global" })
		await expect(fs.access(reviewPath)).rejects.toThrow()
		const after = await profile.automation.findByPath(renamed.path)
		expect(after?.name).toBe("review-global")
		expect(after?.trusted).toBe(true)

		// An untrusted automation stays untrusted when renamed.
		const untrusted = await renameSkillItem(profile.env, {
			kind: "automation",
			path: path.join(dir, "ship.md"),
			isGlobal: true,
			enabled: false,
			name: "ship-global",
		})
		const untrustedAfter = await profile.automation.findByPath(untrusted.path)
		expect(untrustedAfter?.name).toBe("ship-global")
		expect(untrustedAfter?.trusted).toBe(false)
	})

	it("leaves an edited workspace automation untrusted even if the rename request says it is enabled", async () => {
		const profile = await tempProfile(root)
		const dir = profile.automation.dirFor("workspace")!
		await fs.mkdir(dir, { recursive: true })
		const source = path.join(dir, "review.md")
		await fs.writeFile(source, automationMarkdown("review", "Reviewed steps."))
		const reviewed = (await profile.automation.findByPath(source))!
		await profile.automation.trustVersion(source, reviewed.fingerprint)
		await fs.writeFile(source, automationMarkdown("review", "New steps from disk."))

		const { path: target } = await renameSkillItem(profile.env, {
			kind: "automation",
			path: source,
			isGlobal: false,
			enabled: true,
			name: "review-local",
		})
		expect(target).toBe(path.join(dir, "review-local.md"))
		expect(await profile.automation.findByPath(target)).toMatchObject({
			content: automationMarkdown("review-local", "New steps from disk."),
			trusted: false,
		})
	})

	it("leaves the destination untrusted if its bytes change after publication", async () => {
		const profile = await tempProfile(root)
		const dir = profile.directory("automation")
		await fs.mkdir(dir, { recursive: true })
		const source = path.join(dir, "review.md")
		await fs.writeFile(source, automationMarkdown("review", "Reviewed steps."))
		await profile.automation.trustVersion(source, (await profile.automation.findByPath(source))!.fingerprint)
		const changed = automationMarkdown("review-copy", "Steps added after the move.")
		publication.afterLink = async (target) => {
			if (path.basename(target) === "review-copy.md") await fs.writeFile(target, changed)
		}
		try {
			const { path: target } = await renameSkillItem(profile.env, {
				kind: "automation",
				path: source,
				isGlobal: true,
				enabled: true,
				name: "review-copy",
			})
			expect(await profile.automation.findByPath(target)).toMatchObject({ content: changed, trusted: false })
		} finally {
			publication.afterLink = undefined
		}
	})

	it("refuses unknown paths and invalid automations before changing the file", async () => {
		const profile = await tempProfile(root)
		const dir = profile.automation.dirFor("workspace")!
		await fs.mkdir(dir, { recursive: true })
		const cases = [
			{ dir: profile.workspace, content: automationMarkdown("guide", "Ordinary Markdown."), error: "automations folder" },
			{ dir, content: "# Invalid\n", error: "This automation is invalid. Missing YAML frontmatter" },
		]
		for (const { dir, content, error } of cases) {
			const source = path.join(dir, "guide.md")
			await fs.writeFile(source, content)
			await expect(
				renameSkillItem(profile.env, {
					kind: "automation",
					path: source,
					isGlobal: false,
					enabled: false,
					name: "moved",
				}),
			).rejects.toThrow(error)
			expect(await fs.readFile(source, "utf8")).toBe(content)
			await expect(fs.access(path.join(dir, "moved.md"))).rejects.toMatchObject({ code: "ENOENT" })
		}
		if (process.platform !== "win32") {
			const outside = path.join(profile.workspace, "guide.md")
			const linked = path.join(dir, "linked.md")
			await fs.symlink(outside, linked)
			await expect(
				renameSkillItem(profile.env, { kind: "automation", path: linked, isGlobal: false, enabled: true, name: "moved" }),
			).rejects.toThrow("Can't use a linked folder or file")
			expect(await fs.readlink(linked)).toBe(outside)
			expect(await fs.readFile(outside, "utf8")).toBe(cases[0].content)
		}
	})

	it("publishes only one of two concurrent automation renames and preserves the losing source", async () => {
		const profile = await tempProfile(root)
		const dir = profile.directory("automation")
		await fs.mkdir(dir, { recursive: true })
		const sources = ["review-a", "review-b"]
		for (const name of sources) await fs.writeFile(path.join(dir, `${name}.md`), automationMarkdown(name, name))
		const ready = Promise.withResolvers<void>()
		let contenders = 0
		publication.before = async (target) => {
			if (path.basename(target) !== "review-final.md") return
			if (++contenders === sources.length) ready.resolve()
			await ready.promise
		}
		try {
			const results = await Promise.allSettled(
				sources.map((name) =>
					renameSkillItem(profile.env, {
						kind: "automation",
						path: path.join(dir, `${name}.md`),
						isGlobal: true,
						enabled: false,
						name: "review-final",
					}),
				),
			)
			const winner = results.findIndex((result) => result.status === "fulfilled")
			expect(winner).toBeGreaterThanOrEqual(0)
			const loser = 1 - winner
			expect(results[loser]).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: expect.stringContaining("already used") }),
			})
			expect(await fs.readdir(dir)).toEqual([`${sources[loser]}.md`, "review-final.md"])
			expect(await fs.readFile(path.join(dir, `${sources[loser]}.md`), "utf8")).toBe(
				automationMarkdown(sources[loser], sources[loser]),
			)
			expect(await fs.readFile(path.join(dir, "review-final.md"), "utf8")).toBe(
				automationMarkdown("review-final", sources[winner]),
			)
		} finally {
			publication.before = undefined
		}
	})

	it.each(["workflow", "rule"] as const)("does not overwrite a %s destination created during the rename", async (kind) => {
		const profile = await tempProfile(root)
		const dir = kind === "workflow" ? profile.globalWorkflows : profile.directory("rule")
		await fs.mkdir(dir, { recursive: true })
		const source = path.join(dir, "from.md")
		const target = path.join(dir, "to.md")
		await fs.writeFile(source, "Mine\n")
		if (kind === "rule") linkFailure.code = "ENOTSUP"
		publication.before = async (file) => {
			if (file === target) await fs.writeFile(target, "Theirs\n", { flag: "wx" })
		}
		try {
			await expect(
				renameSkillItem(profile.env, { kind, path: source, isGlobal: true, enabled: true, name: "to" }),
			).rejects.toThrow("to.md is already used in that folder")
			expect(await fs.readFile(source, "utf8")).toBe("Mine\n")
			expect(await fs.readFile(target, "utf8")).toBe("Theirs\n")
		} finally {
			publication.before = undefined
			linkFailure.code = undefined
		}
	})

	it("serializes concurrent skill renames to the same target and preserves the losing skill", async () => {
		const profile = await tempProfile(root)
		const sources = ["skill-a", "skill-b"]
		for (const name of sources) await profile.addSkill(profile.globalSkills, name, `Body for ${name}`)
		const results = await Promise.allSettled(
			sources.map((name) =>
				renameSkillItem(profile.env, {
					kind: "skill",
					path: path.join(profile.globalSkills, name, "SKILL.md"),
					isGlobal: true,
					enabled: true,
					name: "skill-final",
				}),
			),
		)
		const winner = results.findIndex((result) => result.status === "fulfilled")
		expect(winner).toBeGreaterThanOrEqual(0)
		const loser = 1 - winner
		expect(results[loser]).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: expect.stringContaining("already used") }),
		})
		expect((await fs.readdir(profile.globalSkills)).sort()).toEqual([sources[loser], "skill-final"].sort())
		expect(
			parseSkillMarkdown(await fs.readFile(path.join(profile.globalSkills, sources[loser], "SKILL.md"), "utf8")),
		).toMatchObject({
			name: sources[loser],
			body: expect.stringContaining(`Body for ${sources[loser]}`),
		})
		expect(
			parseSkillMarkdown(await fs.readFile(path.join(profile.globalSkills, "skill-final", "SKILL.md"), "utf8")),
		).toMatchObject({
			name: "skill-final",
			body: expect.stringContaining(`Body for ${sources[winner]}`),
		})
	})

	it("accepts a single skill zipped on its own, and explains a zip with none", async () => {
		const profile = await tempProfile(root)
		const single = writeZip([
			{ path: "deploy/SKILL.md", data: Buffer.from("---\nname: deploy\ndescription: Ship it\n---\nSteps") },
			{ path: "__MACOSX/deploy/._SKILL.md", data: Buffer.from("junk") },
		])
		expect(await importSkillset(profile.env, single, "deploy.zip")).toMatchObject({ skills: 1 })
		const none = writeZip([{ path: "notes/todo.txt", data: Buffer.from("x") }])
		expect((await importSkillset(profile.env, none, "notes.zip")).error).toMatch(
			/No skills, workflows, rules, hooks or automations/,
		)
		expect((await importSkillset(profile.env, Buffer.from("nope"), "x.zip")).error).toMatch(/zip/)
	})
	it("exports only public markdown workflows and never follows outside links", async () => {
		const p = await tempProfile(root)
		const files = [".env", "credentials.md", "plain.txt", "okay.md", "linked.md"]
		for (const name of files.slice(0, -1)) await fs.writeFile(path.join(p.globalWorkflows, name), "secret")
		await fs.writeFile(path.join(root, "secret.md"), "external secret")
		await fs.symlink(path.join(root, "secret.md"), path.join(p.globalWorkflows, "linked.md"))
		const built = await buildSkillsetZip(
			files.map((name) => ({ kind: "workflow", path: path.join(p.globalWorkflows, name) })),
			{ name: "safe" },
		)
		expect(
			readZip(built.zip)
				.filter((entry) => entry.path.startsWith("workflows/"))
				.map((entry) => entry.path),
		).toEqual(["workflows/okay.md"])
		expect((await listSkillsetLibrary(p.env, { includeFiles: true })).workflows.map((item) => item.name)).toEqual(["okay"])
	})

	it("reserves every existing path and removes only installed files", async () => {
		const p = await tempProfile(root)
		await fs.mkdir(path.join(p.globalSkills, "foo"))
		await fs.writeFile(path.join(p.globalSkills, "foo", "mine.txt"), "mine")
		const zip = writeZip([{ path: "skills/foo/SKILL.md", data: Buffer.from("---\nname: foo\ndescription: foo\n---\nbody") }])
		const result = await importSkillset(p.env, zip, "foo.zip", { "skill:foo": "keep_both" })
		expect(result.set?.items[0].name).toBe("foo-2")
		await fs.writeFile(path.join(p.globalSkills, "foo-2", "later.txt"), "later")
		await updateSkillsetItems(p.env, { setId: result.set!.id, action: "remove" })
		expect(await fs.readFile(path.join(p.globalSkills, "foo", "mine.txt"), "utf8")).toBe("mine")
		expect(await fs.readFile(path.join(p.globalSkills, "foo-2", "later.txt"), "utf8")).toBe("later")
	})

	it("refuses Remove all through a replaced folder link", async () => {
		const p = await tempProfile(root)
		const zip = writeZip([
			{ path: "skills/foo/SKILL.md", data: Buffer.from("---\nname: foo\ndescription: foo\n---\nbody") },
			{ path: "skills/foo/scripts/keep.md", data: Buffer.from("installed") },
		])
		const result = await importSkillset(p.env, zip, "foo.zip")
		const outside = path.join(root, "outside")
		await fs.mkdir(outside)
		await fs.writeFile(path.join(outside, "keep.md"), "mine")
		await fs.rm(path.join(p.globalSkills, "foo", "scripts"), { recursive: true })
		await fs.symlink(outside, path.join(p.globalSkills, "foo", "scripts"))
		await expect(updateSkillsetItems(p.env, { setId: result.set!.id, action: "remove" })).rejects.toThrow("linked")
		expect(await fs.readFile(path.join(outside, "keep.md"), "utf8")).toBe("mine")
		expect(await fs.readFile(result.set!.items[0].path, "utf8")).toContain("body")
	})

	it("refuses imports through a linked destination root", async () => {
		const p = await tempProfile(root)
		const outside = path.join(root, "outside")
		await fs.mkdir(outside)
		await fs.rmdir(p.globalSkills)
		await fs.symlink(outside, p.globalSkills)
		const result = await importSkillset(
			p.env,
			writeZip([{ path: "skills/foo/SKILL.md", data: Buffer.from("body") }]),
			"foo.zip",
		)
		expect(result.error).toMatch(/linked/)
		expect(await fs.readdir(outside)).toEqual([])
	})

	it("rolls back malformed trees before installing any item", async () => {
		const p = await tempProfile(root)
		const zip = writeZip([
			{ path: "skills/first/SKILL.md", data: Buffer.from("first") },
			{ path: "skills/foo/SKILL.md", data: Buffer.from("foo") },
			{ path: "skills/foo/a", data: Buffer.from("file") },
			{ path: "skills/foo/a/b", data: Buffer.from("child") },
		])
		expect((await importSkillset(p.env, zip, "broken.zip")).error).toBeTruthy()
		expect(await fs.readdir(p.globalSkills)).toEqual([])
		expect(JSON.parse(await fs.readFile(p.env.registryPath, "utf8").catch(() => '{"sets":[]}')).sets).toEqual([])
		expect(p.toggles).toEqual({})
	})

	it("rolls back moves and registry if switching off an import fails", async () => {
		const p = await tempProfile(root)
		p.env.setWorkflowEnabled = async () => {
			throw new Error("disk full")
		}
		const zip = writeZip([
			{ path: "skills/foo/SKILL.md", data: Buffer.from("foo") },
			{ path: "workflows/bar.md", data: Buffer.from("bar") },
		])
		expect((await importSkillset(p.env, zip, "broken.zip")).error).toContain("disk full")
		expect(await fs.readdir(p.globalSkills)).toEqual([])
		expect(await fs.readdir(p.globalWorkflows)).toEqual([])
		expect(JSON.parse(await fs.readFile(p.env.registryPath, "utf8").catch(() => '{"sets":[]}')).sets).toEqual([])
		expect(p.toggles).toEqual({})
	})

	it("compares binary files as bytes when detecting identical copies", async () => {
		const p = await tempProfile(root)
		await p.addSkill(p.globalSkills, "foo", "body")
		await fs.writeFile(path.join(p.globalSkills, "foo", "data.bin"), Buffer.from([0xff]))
		const zip = writeZip([
			{ path: "skills/foo/SKILL.md", data: Buffer.from("---\nname: foo\ndescription: foo things\n---\nbody\n") },
			{ path: "skills/foo/data.bin", data: Buffer.from([0xfe]) },
		])
		const result = await importSkillset(p.env, zip, "binary.zip", { "skill:foo": "keep_both" })
		expect(result).toMatchObject({ skills: 1, alreadyHad: 0 })
		expect(await fs.readFile(path.join(p.globalSkills, "foo-2", "data.bin"))).toEqual(Buffer.from([0xfe]))
	})

	it("refuses exports above the reader's file and total byte limits", async () => {
		const p = await tempProfile(root)
		await p.addSkill(p.globalSkills, "many", "body")
		for (let i = 0; i < 399; i++) await fs.writeFile(path.join(p.globalSkills, "many", `${i}.txt`), "x")
		await expect(
			buildSkillsetZip([{ kind: "skill", path: path.join(p.globalSkills, "many", "SKILL.md") }], { name: "many" }),
		).rejects.toThrow("400-file limit")
		const workflows = []
		for (let i = 0; i < 11; i++) {
			const file = path.join(p.globalWorkflows, `${i}.md`)
			await fs.writeFile(file, Buffer.alloc(2 * 1024 * 1024))
			workflows.push({ kind: "workflow" as const, path: file })
		}
		await expect(buildSkillsetZip(workflows, { name: "large" })).rejects.toThrow("20 MB limit")
	})
})
