import { readFile } from "node:fs/promises"
import { parentPort } from "node:worker_threads"
import { readPersistedMessagesFile } from "@cline/core/transcript-display"
import type { ClineMessage } from "@shared/ExtensionMessage"
import { filterLegacyUiMessages } from "./legacy-state-reader"
import { sdkMessagesToDisplayClineMessages } from "./sdk-display-transcript"

export interface TranscriptSource {
	file: string
	legacy?: boolean
	cwd?: string
	finalTurnCompleted?: boolean
}

async function project({ file, legacy, cwd, finalTurnCompleted }: TranscriptSource): Promise<ClineMessage[] | undefined> {
	if (legacy) {
		const parsed: unknown = JSON.parse(await readFile(file, "utf8"))
		return Array.isArray(parsed) ? filterLegacyUiMessages(parsed as ClineMessage[]) : undefined
	}
	const messages = await readPersistedMessagesFile(file)
	if (!messages.length) return undefined
	return sdkMessagesToDisplayClineMessages(messages, undefined, {
		cwd,
		finalTurnCompleted: finalTurnCompleted ?? false,
	})
}

parentPort?.on("message", (source: TranscriptSource) => {
	void project(source)
		.catch(() => undefined)
		.then((rows) => parentPort?.postMessage(rows))
})
