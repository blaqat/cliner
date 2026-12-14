import { describe, expect, it } from "vitest"
import { clearConsumedDraft, modeSwitchContent } from "./chat-textarea-mode-toggle"
import type { DraftSnapshot } from "./chat-view/types/chatTypes"

function draft(overrides: Partial<DraftSnapshot> = {}): DraftSnapshot {
	return {
		revision: 3,
		text: "",
		quotes: [],
		messageTags: [],
		images: [],
		files: [],
		authorizedThreadIds: [],
		...overrides,
	}
}

describe("the draft an Ask/Act switch carries", () => {
	it("is the text, images and files, with no message when there is no text", () => {
		expect(modeSwitchContent(draft({ text: "build it", images: ["img"], files: ["/a.ts"] }))).toEqual({
			message: "build it",
			images: ["img"],
			files: ["/a.ts"],
			provenance: undefined,
		})
		expect(modeSwitchContent(draft({ text: "   ", images: ["img"] })).message).toBeUndefined()
	})

	it("puts quotes in the message, as a send does", () => {
		const content = modeSwitchContent(draft({ text: "fix this", quotes: [{ text: "line one", note: "why?" }] }))
		expect(content.message).toBe("> line one\n\nwhy?\n\nfix this")
	})

	it("carries message tags as provenance, as a send does", () => {
		const content = modeSwitchContent(
			draft({ text: "see this", messageTags: [{ threadId: "t1", messageIndex: 2 } as never] }),
		)
		expect(content.provenance?.messageLinks).toHaveLength(1)
	})
})

describe("clearing what a switch sent", () => {
	it("empties an untouched draft", () => {
		const submitted = draft({ text: "build it", images: ["img"], quotes: [{ text: "q", note: "" }] })
		const next = clearConsumedDraft(submitted, submitted)
		expect(next).toMatchObject({ text: "", images: [], quotes: [], files: [], messageTags: [] })
		expect(next.revision).toBe(submitted.revision + 1)
	})

	it("keeps what the user typed or attached while the switch was running", () => {
		const submitted = draft({ text: "build it", images: ["img"] })
		const current = { ...submitted, revision: submitted.revision + 2, text: "build it and test", files: ["/new.ts"] }
		const next = clearConsumedDraft(current, submitted)
		expect(next.text).toBe("build it and test")
		expect(next.files).toEqual(["/new.ts"])
		// The images went with the switch's message, so they leave the composer.
		expect(next.images).toEqual([])
	})

	it("leaves a draft the user already sent or stashed alone", () => {
		const submitted = draft({ text: "build it" })
		const current = draft({ revision: submitted.revision + 1 })
		expect(clearConsumedDraft(current, submitted)).toBe(current)
	})
})
