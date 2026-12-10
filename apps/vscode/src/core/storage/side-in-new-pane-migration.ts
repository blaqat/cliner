import type { StorageContext } from "@/shared/storage/storage-context"

const OLD_KEY = "sideInSplit"
const NEW_KEY = "sideInNewPane"

/**
 * Round 16 replaced the split beside the main view with panes: Settings › Layout › "Open /side
 * in a split" became "Open /side in a new pane". Carries the old value over once (only when the
 * new setting was never saved) and drops the old key.
 */
export function migrateSideInSplitToNewPane(storage: StorageContext): void {
	const old = storage.globalState.get<boolean>(OLD_KEY)
	if (old === undefined) return
	if (storage.globalState.get<boolean>(NEW_KEY) === undefined) storage.globalState.update(NEW_KEY, old)
	storage.globalState.update(OLD_KEY, undefined)
}
