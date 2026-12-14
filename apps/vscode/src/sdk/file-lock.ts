import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

/**
 * A lock not refreshed for this long was left by a window that crashed while holding it. The holder
 * refreshes it every `REFRESH_LOCK_MS`, however long its operation takes. Shorter than the wait, so a
 * waiter breaks it rather than giving up.
 */
const STALE_LOCK_MS = 4_000
/** How often the holder says it still holds the lock. */
const REFRESH_LOCK_MS = 1_000
/** How long to wait for another window to finish before giving up. */
const LOCK_WAIT_MS = 8_000
/** The file in the lock directory that names its holder. */
const TOKEN_FILE = "owner"

/** Errors Windows returns for a directory another process is checking or removing right now. */
const BUSY_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY", "ENOTEMPTY"])

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function readToken(lockDir: string): Promise<string | undefined> {
	return fs.readFile(path.join(lockDir, TOKEN_FILE), "utf8").catch(() => undefined)
}

/**
 * Breaks a lock its holder stopped refreshing. It's renamed away first, which only one waiter can do;
 * if what got renamed turns out to be a fresh lock another waiter just took, it goes back.
 */
async function breakStaleLock(lockDir: string, staleToken: string | undefined): Promise<void> {
	const aside = `${lockDir}.stale-${randomUUID()}`
	try {
		await fs.rename(lockDir, aside)
	} catch {
		return
	}
	if ((await readToken(aside)) !== staleToken) {
		await fs.rename(aside, lockDir).catch(() => {})
		return
	}
	await fs.rm(aside, { recursive: true, force: true }).catch(() => {})
}

/**
 * Runs `operation` while holding a lock every VS Code window on this machine respects: a directory
 * made with `mkdir`, which only one process can create. Reads and writes of a shared file go inside it,
 * so two windows can't both read the old version and then each write over the other's change. The lock
 * names its holder, which refreshes it while the operation runs and removes it only while it's still
 * the holder.
 */
export async function withFileLock<T>(
	lockDir: string,
	operation: () => Promise<T>,
	options: { waitMs?: number; staleMs?: number; refreshMs?: number } = {},
): Promise<T> {
	const deadline = Date.now() + (options.waitMs ?? LOCK_WAIT_MS)
	const staleMs = options.staleMs ?? STALE_LOCK_MS
	const token = randomUUID()
	for (;;) {
		try {
			await fs.mkdir(lockDir)
			try {
				await fs.writeFile(path.join(lockDir, TOKEN_FILE), token)
			} catch (error) {
				// Broken as stale already (only after a very long stall): start over.
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
				throw error
			}
			break
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? ""
			if (code === "ENOENT") {
				await fs.mkdir(path.dirname(lockDir), { recursive: true })
				continue
			}
			if (!BUSY_CODES.has(code)) throw error
			const held = await fs.stat(lockDir).catch(() => undefined)
			if (held && Date.now() - held.mtimeMs > staleMs) {
				await breakStaleLock(lockDir, await readToken(lockDir))
				continue
			}
			if (Date.now() > deadline) throw new Error("Another VS Code window is saving this right now. Try again.")
			await sleep(10 + Math.random() * 20)
		}
	}
	const stillOurs = async () => (await readToken(lockDir)) === token
	const refresh = setInterval(() => {
		void (async () => {
			if (!(await stillOurs())) return
			const now = new Date()
			await fs.utimes(lockDir, now, now)
		})().catch(() => {})
	}, options.refreshMs ?? REFRESH_LOCK_MS)
	;(refresh as { unref?: () => void }).unref?.()
	try {
		return await operation()
	} finally {
		clearInterval(refresh)
		// Another window broke it after a stall: that lock is theirs now.
		if (await stillOurs()) await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {})
	}
}

/** Errors Windows returns from a rename while another process (a virus scanner, a reader) has the file open. */
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"])

/** Writes a file so readers see the old or the new content, never half of it. */
export async function writeFileAtomic(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true })
	// Each writer gets its own temporary name: two windows must not write the same one.
	const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
	try {
		await fs.writeFile(temporary, content)
		for (let attempt = 0; ; attempt++) {
			try {
				await fs.rename(temporary, file)
				break
			} catch (error) {
				if (attempt >= 5 || !RENAME_RETRY_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error
				await sleep(20 * 2 ** attempt)
			}
		}
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => {})
		throw error
	}
}
