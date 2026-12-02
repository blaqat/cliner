import { HookInfo, HooksToggles, WorkspaceHooks } from "@shared/proto/cline/file"
import path from "path"
import { HostProvider } from "@/hosts/host-provider"
import { listHookFiles, resolveHooksDirectory } from "../../hooks/utils"
import { Controller } from ".."

export async function refreshHooks(
	_controller: Controller,
	_request?: any,
	globalHooksDirOverride?: string,
): Promise<HooksToggles> {
	const globalHooksDir = await resolveHooksDirectory(true, undefined, globalHooksDirOverride)
	const isWindows = process.platform === "win32"

	const readHooks = async (dir: string) =>
		(await listHookFiles(dir)).map((hook) =>
			HookInfo.create({ name: hook.name, enabled: hook.enabled, absolutePath: hook.path }),
		)
	const globalHooks = await readHooks(globalHooksDir)

	// Collect workspace hooks from all workspace folders
	const workspacePaths = await HostProvider.workspace.getWorkspacePaths({})
	const workspaceHooksList: WorkspaceHooks[] = []

	for (const workspacePath of workspacePaths.paths) {
		const workspaceHooksDir = path.join(workspacePath, ".clinerules", "hooks")
		const hooks = await readHooks(workspaceHooksDir)

		// Add all workspaces, even if they have no hooks yet
		// This allows users to create their first hook via the dropdown
		const workspaceName = path.basename(workspacePath)
		workspaceHooksList.push(
			WorkspaceHooks.create({
				workspaceName,
				hooks,
			}),
		)
	}

	return HooksToggles.create({
		globalHooks,
		workspaceHooks: workspaceHooksList,
		isWindows,
	})
}
