import { promises as fs } from "node:fs"
import path from "node:path"

/**
 * A lock older than this was left by a window that crashed while holding it (a lock is held for one
 * read and one write). Shorter than the wait, so a waiter breaks it rather than giving up.
 */
const STALE_LOCK_MS = 4_000
/** How long to wait for another window to finish before giving up. */
const LOCK_WAIT_MS = 8_000

/**
 * Runs `operation` while holding a lock every VS Code window on this machine respects: a directory
 * made with `mkdir`, which only one process can create. Reads and writes of a shared file go inside it,
 * so two windows can't both read the old version and then each write over the other's change.
 */
export async function withFileLock<T>(
	lockDir: string,
	operation: () => Promise<T>,
	options: { waitMs?: number; staleMs?: number } = {},
): Promise<T> {
	const deadline = Date.now() + (options.waitMs ?? LOCK_WAIT_MS)
	for (;;) {
		try {
			await fs.mkdir(lockDir)
			break
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === "ENOENT") {
				await fs.mkdir(path.dirname(lockDir), { recursive: true })
				continue
			}
			if (code !== "EEXIST") throw error
			const held = await fs.stat(lockDir).catch(() => undefined)
			if (held && Date.now() - held.mtimeMs > (options.staleMs ?? STALE_LOCK_MS)) {
				await fs.rm(lockDir, { recursive: true, force: true })
				continue
			}
			if (Date.now() > deadline) throw new Error("Another VS Code window is saving this right now. Try again.")
			await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 20))
		}
	}
	try {
		return await operation()
	} finally {
		await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {})
	}
}

/** Writes a file so readers see the old or the new content, never half of it. */
export async function writeFileAtomic(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true })
	// Each writer gets its own temporary name: two windows must not write the same one.
	const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
	try {
		await fs.writeFile(temporary, content)
		await fs.rename(temporary, file)
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => {})
		throw error
	}
}
