import { createCoreSettingsService } from "@cline/core"
import { resolveClineDataDir, resolveWorkspaceRulesConfigPaths } from "@cline/shared/storage"
import { resolveRuleWriteRoots, setRuleDisabledInFrontmatter } from "@core/context/instructions/user-instructions/cline-rules"
import { setInstructionFileToggle } from "@core/context/instructions/user-instructions/file-toggles"
import { readSdkEnabledState } from "@core/context/instructions/user-instructions/frontmatter"
import { refreshWorkflowToggles } from "@core/context/instructions/user-instructions/workflows"
import { HookDiscoveryCache } from "@core/hooks/HookDiscoveryCache"
import { listHookFiles } from "@core/hooks/utils"
import {
	ensureAgentSkillsDirectoryExists,
	ensureHooksDirectoryExists,
	ensureWorkflowsDirectoryExists,
	GlobalFileNames,
} from "@core/storage/disk"
import { getSkillsDirectoriesForScan } from "@core/storage/skill-directories"
import type { AdditionalSkillItemKind } from "@shared/skillsets"
import * as fs from "fs/promises"
import os from "os"
import * as path from "path"
import type { Controller } from "@/core/controller"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import { automationErrorText } from "../automations/automation-file"
import { AutomationStore } from "../automations/automation-store"
import type { SkillDraftPlaces } from "./skill-drafts"
import { shareableSingleFile } from "./skill-files"
import type { SkillsetEnvironment } from "./skillset-service"

/** The real folders and toggle state behind skillsets, for the open workspace. */
export async function vscodeSkillsetEnvironment(controller: Controller): Promise<SkillsetEnvironment> {
	const workspaceRoot = (await HostProvider.workspace.getWorkspacePaths({})).paths[0]
	const state = controller.stateManager
	const places = vscodeSkillDraftPlaces(workspaceRoot, controller.automations?.store.forWorkspace(workspaceRoot))
	const additionalFiles = places.additionalFiles!
	return {
		globalSkillsDir: () => ensureAgentSkillsDirectoryExists({ isGlobal: true }),
		globalWorkflowsDir: () => ensureWorkflowsDirectoryExists(),
		skillScanDirs: () =>
			getSkillsDirectoriesForScan(workspaceRoot ?? os.homedir())
				.filter((dir) => workspaceRoot || dir.source === "global")
				.map((dir) => ({ path: dir.path, isGlobal: dir.source === "global" })),
		workspaceWorkflowsDir: () => (workspaceRoot ? path.join(workspaceRoot, GlobalFileNames.workflows) : undefined),
		registryPath: path.join(resolveClineDataDir(), "skillsets.json"),
		listSkills: async () => {
			const snapshot = await createCoreSettingsService().list({ workspaceRoot })
			return snapshot.skills
				.filter((skill) => !!skill.path && !skill.path.startsWith("remote:"))
				.map((skill) => ({
					name: skill.name,
					description: skill.description ?? "",
					path: skill.path as string,
					isGlobal: skill.source === "global" || skill.source === "global-plugin",
					enabled: skill.enabled !== false,
				}))
		},
		listWorkflows: async () => {
			const toggles = await refreshWorkflowToggles(controller, workspaceRoot ?? os.homedir())
			return [
				...Object.entries(toggles.globalWorkflowToggles).map(([file, enabled]) => ({
					path: file,
					isGlobal: true,
					enabled: enabled !== false,
				})),
				...(workspaceRoot
					? Object.entries(toggles.localWorkflowToggles).map(([file, enabled]) => ({
							path: file,
							isGlobal: false,
							enabled: enabled !== false,
						}))
					: []),
			]
		},
		setSkillEnabled: async (skillMdPath, isGlobal, enabled) => {
			await setInstructionFileToggle(state, "skill", skillMdPath, isGlobal, enabled)
		},
		setWorkflowEnabled: async (workflowPath, isGlobal, enabled) => {
			await setInstructionFileToggle(state, "workflow", workflowPath, isGlobal, enabled)
		},
		setRuleToggle: async (rulePath, isGlobal, enabled) => {
			await setInstructionFileToggle(state, "rule", rulePath, isGlobal, enabled)
		},
		automationStore: places.automationStore,
		additionalFiles: {
			...additionalFiles,
			setEnabled: async (kind, file, enabled) => {
				if (kind === "rule") {
					const roots = (await additionalFiles.directories("rule")).map((entry) => entry.path)
					if ((await setRuleDisabledInFrontmatter(file, enabled, roots)) !== "written")
						throw new Error("The rule’s front matter could not be changed. Open the file and review it.")
				} else if (kind === "automation") {
					const store = places.automationStore!
					if (!enabled) return store.forgetTrust(file)
					const automation = await store.findByPath(file)
					if (!automation?.definition)
						throw new Error((automation && automationErrorText(automation.errors)) || "This automation file is gone.")
					await store.trustVersion(file, automation.fingerprint)
				}
			},
		},
		forgetToggle: async (kind, itemPath, isGlobal) => {
			if (kind === "skill" || kind === "workflow" || kind === "rule")
				await setInstructionFileToggle(state, kind, itemPath, isGlobal)
			if (kind === "automation") await places.automationStore!.forgetTrust(itemPath)
			if (kind === "hook") await HookDiscoveryCache.getInstance().invalidateAll()
		},
		appVersion: ExtensionRegistryInfo.version,
	}
}

/** Where staged skill drafts are looked up and kept, for a session's workspace. */
export function vscodeSkillDraftPlaces(
	workspaceRoot: string | undefined,
	automationStore = new AutomationStore({ getWorkspaceRoot: () => workspaceRoot }),
): SkillDraftPlaces {
	const workspaceFolders = (dirs: string[]) => dirs.map((dir) => ({ path: dir, isGlobal: false }))
	const directories = async (kind: AdditionalSkillItemKind) => {
		if (kind === "rule") {
			return [
				...(await resolveRuleWriteRoots("global")).map((dir) => ({ path: dir, isGlobal: true })),
				...workspaceFolders(workspaceRoot ? resolveWorkspaceRulesConfigPaths(workspaceRoot) : []),
			]
		}
		if (kind === "hook")
			return [
				{ path: await ensureHooksDirectoryExists(), isGlobal: true },
				...workspaceFolders(workspaceRoot ? [path.join(workspaceRoot, GlobalFileNames.clineRules, "hooks")] : []),
			]
		return [
			{ path: automationStore.dirFor("global")!, isGlobal: true },
			...workspaceFolders(automationStore.dirFor("workspace") ? [automationStore.dirFor("workspace")!] : []),
		]
	}
	return {
		automationStore,
		additionalFiles: {
			directories,
			list: async () => {
				const [ruleDirs, hookDirs, automations] = await Promise.all([
					directories("rule"),
					directories("hook"),
					automationStore.list(),
				])
				const rules = await Promise.all(
					ruleDirs.map(async (dir) => {
						const legacy =
							path.basename(dir.path) === GlobalFileNames.clineRules &&
							(await fs.stat(dir.path).then(
								(stat) => stat.isFile(),
								() => false,
							))
						const files = legacy
							? [dir.path]
							: (await fs.readdir(dir.path).catch(() => []))
									.filter((file) => /\.(md|markdown|txt)$/i.test(file))
									.map((file) => path.join(dir.path, file))
						return (
							await Promise.all(
								files.map(async (file) => {
									if (!(await shareableSingleFile(file, { allowPrivateName: legacy }))) return undefined
									const content = await fs.readFile(file, "utf8").catch(() => undefined)
									if (content === undefined) return undefined
									return {
										kind: "rule" as const,
										path: file,
										name: legacy ? "cline-rules" : path.basename(file, path.extname(file)),
										description: "",
										isGlobal: dir.isGlobal,
										enabled: readSdkEnabledState(content) === true,
									}
								}),
							)
						).filter((file) => file !== undefined)
					}),
				)
				const hooks = await Promise.all(
					hookDirs.map(async (dir) =>
						(await listHookFiles(dir.path)).map((hook) => ({
							...hook,
							kind: "hook" as const,
							description: "",
							isGlobal: dir.isGlobal,
						})),
					),
				)
				return [
					...rules.flat(),
					...hooks.flat(),
					...automations.map((item) => ({
						kind: "automation" as const,
						path: item.filePath,
						name: item.name,
						description: item.description,
						isGlobal: item.scope === "global",
						enabled: item.trusted && !!item.definition,
					})),
				]
			},
		},
		workspaceRoot,
		skillScanDirs: () =>
			getSkillsDirectoriesForScan(workspaceRoot ?? os.homedir())
				.filter((dir) => workspaceRoot || dir.source === "global")
				.map((dir) => ({ path: dir.path, isGlobal: dir.source === "global" })),
		skillsDir: (scope) => ensureAgentSkillsDirectoryExists({ isGlobal: scope === "global", workspacePath: workspaceRoot }),
		workflowsDir: async (scope) =>
			scope === "global" ? ensureWorkflowsDirectoryExists() : path.join(workspaceRoot ?? "", GlobalFileNames.workflows),
		workflowDirs: async () => [
			{ path: await ensureWorkflowsDirectoryExists(), isGlobal: true },
			...(workspaceRoot ? [{ path: path.join(workspaceRoot, GlobalFileNames.workflows), isGlobal: false }] : []),
		],
	}
}
