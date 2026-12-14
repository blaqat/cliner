import { ToggleHookRequest, ToggleHookResponse } from "@shared/proto/cline/file"
import fs from "fs/promises"
import { HookDiscoveryCache } from "../../hooks/HookDiscoveryCache"
import { hookStatePath, listHookFiles, resolveHooksDirectory, setManagedHookEnabled } from "../../hooks/utils"
import { Controller } from ".."
import { refreshHooks } from "./refreshHooks"

export async function toggleHook(
	controller: Controller,
	request: ToggleHookRequest,
	globalHooksDirOverride?: string,
): Promise<ToggleHookResponse> {
	const { hookName, isGlobal, enabled, workspaceName } = request

	// Determine hook path
	const hooksDir = await resolveHooksDirectory(isGlobal, workspaceName, globalHooksDirOverride)
	const hookPath = (await listHookFiles(hooksDir)).find((hook) => hook.name === hookName)?.path

	// Verify hook exists
	if (!hookPath) {
		throw new Error(`Hook ${hookName} does not exist in ${hooksDir}`)
	}

	const managed = await fs.lstat(hookStatePath(hookPath)).then(
		() => true,
		() => false,
	)
	if (process.platform === "win32" || managed) {
		await setManagedHookEnabled(hookPath, enabled)
		if (enabled && process.platform !== "win32") await fs.chmod(hookPath, 0o755)
	} else {
		await fs.chmod(hookPath, enabled ? 0o755 : 0o644)
	}

	// Invalidate cache
	await HookDiscoveryCache.getInstance().invalidateAll()

	// Return updated state
	const hooksToggles = await refreshHooks(controller, undefined, globalHooksDirOverride)
	return ToggleHookResponse.create({ hooksToggles })
}
