import { promises as fs } from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"
import * as repositoryTools from "./repositories"
import { fixture, read, setupSubmoduleTests, temp, write } from "./submodules.test-support"
import { hasRealMm, writeFakeMmModulesScript } from "./temp-project.test-support"

setupSubmoduleTests()

it.skipIf(!hasRealMm)(
	"uses the nearest mm config, prefers .mm.json, and refuses free after module configuration changes",
	async () => {
		const { workspace, root, manager } = await fixture("mm")
		expect(await manager.availability(root)).toMatchObject({
			mmCwd: workspace,
			mmConfigPath: path.join(workspace, ".mm.json"),
		})
		const mapping = await manager.create("config", "Config", root)
		expect(mapping.workspace).toBe(workspace)
		expect(mapping.modules.map((module) => module.name)).toEqual(["api"])
		const config = await manager.mmWorkspace(root)
		if (!config) throw new Error("Expected mm to report the workspace")
		expect(config).toMatchObject({
			root: workspace,
			configFile: path.join(workspace, ".mm.json"),
			modules: [{ name: "API", relativePath: "api", absolutePath: root, isolateFolder: "api" }],
		})
		expect(mapping.cwd).toBe(path.join(config.isolatesRoot, mapping.branch))
		await write(workspace, ".mm.json", '{"modules":["other"]}')
		await expect(manager.remove("config")).rejects.toThrow("configuration changed")
		await fs.access(mapping.modules[0].path)
	},
	120_000,
)

it("reports the mm working folder when discovery fails", async () => {
	const fakeMm = await writeFakeMmModulesScript(temp)
	const { workspace, manager } = await fixture("mm", false, fakeMm)
	await write(workspace, ".mm.json", "malformed")
	expect(await manager.availability(workspace)).toMatchObject({
		mode: "mm",
		available: false,
		mmCwd: workspace,
		reason: expect.stringContaining("Couldn't read mm configuration"),
	})
}, 120_000)

it.skipIf(process.platform !== "darwin" || !hasRealMm)(
	"creates and removes an isolate from a case-mismatched workspace path",
	async (ctx) => {
		const { workspace, manager } = await fixture("mm")
		const alias = path.join(path.dirname(workspace), path.basename(workspace).toUpperCase())
		if (!(await repositoryTools.exists(alias))) ctx.skip("case-sensitive filesystem")
		const mapping = await manager.create("case", "Case", alias)
		await manager.assertPresent(mapping)
		expect((await manager.remove("case")).warning).toBeUndefined()
	},
	120_000,
)

it.skipIf(!hasRealMm)(
	"mm: configured modules may themselves be submodules with .git files",
	async () => {
		const { workspace, root, manager } = await fixture("mm", true)
		const mapping = await manager.create("configured", "Configured submodule", workspace)
		await manager.assertPresent(mapping)
		const child = path.join(mapping.modules[0].path, "vendor", "nested child")
		await write(child, "file.txt", "configured submodule edit\n")
		expect((await manager.remove("configured")).warning).toContain("never copied here")
		await manager.bring("configured")
		expect(await read(path.join(root, "vendor", "nested child"), "file.txt")).toBe("configured submodule edit\n")
		expect((await manager.remove("configured")).warning).toBeUndefined()
	},
	120_000,
)

it("rejects overlapping mm module roots before creating an isolate", async () => {
	const fakeMm = await writeFakeMmModulesScript(temp)
	const { workspace, manager } = await fixture("mm", false, fakeMm)
	await write(workspace, ".mm.json", '{"modules":["api","api/vendor"]}')
	expect((await manager.availability(workspace)).reason).toContain("both a repository and its descendant")
	await expect(manager.create("overlap", "Overlap", workspace)).rejects.toThrow("both a repository and its descendant")
	expect(await manager.get("overlap")).toBeUndefined()
}, 120_000)
