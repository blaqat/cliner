import type { ComposerProvenance } from "@shared/proto/cline/common"
import type { ChatState, DraftSnapshot } from "./chat-view/types/chatTypes"
import { toComposerProvenance } from "./chat-view/utils/composerProvenance"
import { formatMessageWithQuotes } from "./chat-view/utils/quoteUtils"

/** The draft an Ask/Act switch offers the host, which sends it only when the switch continues an answer. */
export interface ModeSwitchContent {
	message?: string
	images: string[]
	files: string[]
	provenance?: ComposerProvenance
}

export interface ModeSwitchDraft extends ModeSwitchContent {
	/**
	 * Called once the host answers. `consumed` means the switch sent the draft, so the composer drops what
	 * was sent. Otherwise the draft was never touched and stays exactly as the user has it now.
	 */
	settle: (consumed: boolean) => void
}

/** The whole draft as a send would carry it: quotes in the message, message tags and thread picks as provenance. */
export function modeSwitchContent(snapshot: DraftSnapshot): ModeSwitchContent {
	const message = snapshot.quotes.length > 0 ? formatMessageWithQuotes(snapshot.text, snapshot.quotes) : snapshot.text
	return {
		message: message.trim() ? message : undefined,
		images: snapshot.images,
		files: snapshot.files,
		provenance: toComposerProvenance(snapshot.text, snapshot, snapshot.messageTags),
	}
}

/** The chat's whole draft for a switch; the composer drops what was sent only if the switch sent it. */
export function takeModeSwitchDraft(chat: Pick<ChatState, "getDraftSnapshot" | "settleModeSwitchDraft">): ModeSwitchDraft {
	const submitted = chat.getDraftSnapshot()
	return {
		...modeSwitchContent(submitted),
		settle: (consumed) => {
			if (consumed) chat.settleModeSwitchDraft(submitted)
		},
	}
}

/**
 * The draft after a switch sent `submitted`. The rebuild can take a while, so the user may have
 * typed, attached, sent or stashed in the meantime: only the parts still as they were submitted go.
 */
export function clearConsumedDraft(current: DraftSnapshot, submitted: DraftSnapshot): DraftSnapshot {
	if (current.revision === submitted.revision) {
		return {
			revision: current.revision + 1,
			text: "",
			quotes: [],
			messageTags: [],
			images: [],
			files: [],
			authorizedThreadIds: [],
		}
	}
	const sent = <T>(now: T[], then: T[]) => (now === then && now.length > 0 ? [] : now)
	const textSent = current.text === submitted.text && current.text.length > 0
	const next: DraftSnapshot = {
		...current,
		text: textSent ? "" : current.text,
		quotes: sent(current.quotes, submitted.quotes),
		messageTags: sent(current.messageTags, submitted.messageTags),
		images: sent(current.images, submitted.images),
		files: sent(current.files, submitted.files),
		...(textSent ? { authorizedThreadIds: [], scriptRun: undefined } : {}),
	}
	const changed = (["text", "quotes", "messageTags", "images", "files"] as const).some((key) => next[key] !== current[key])
	return changed ? { ...next, revision: current.revision + 1 } : current
}
