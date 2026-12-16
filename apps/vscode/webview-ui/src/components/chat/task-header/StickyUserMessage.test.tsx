import type { ClineMessage } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { oneLineMarkdown } from "@/components/chat/UserMarkdown"
import { STICKY_PROMPT_MAX_HEIGHT, StickyUserMessage } from "./StickyUserMessage"

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: {
		openMention: vi.fn(),
		ifFileExistsRelativePath: vi.fn(() => Promise.resolve({ value: false })),
	},
}))

const message = (overrides: Partial<ClineMessage>): ClineMessage => ({
	ts: 1,
	type: "say",
	say: "user_feedback",
	text: "hello",
	...overrides,
})

describe("StickyUserMessage", () => {
	it("renders the prompt's inline markdown on one line, like the bubble", () => {
		const { container } = render(
			<StickyUserMessage
				isVisible
				lastUserMessage={message({ text: "# Plan\nFix **the login** in `@/src/auth.ts`\n- then [docs](https://x.dev)" })}
			/>,
		)
		const line = screen.getByTestId("user-markdown")
		expect(line.className).toContain("user-markdown-line")
		expect(line.querySelector("strong")?.textContent).toBe("the login")
		expect(line.querySelector("code")?.textContent).toBe("@/src/auth.ts")
		expect(line.querySelector("a")?.textContent).toBe("docs")
		// One paragraph: no heading or list blocks, and no line breaks.
		expect(line.querySelectorAll("p")).toHaveLength(1)
		expect(container.querySelector("h1, ul, li, br")).toBeNull()
		expect(line.textContent).toBe("Plan Fix the login in @/src/auth.ts then docs")
	})

	it("keeps a leading command and mentions as chips", () => {
		render(<StickyUserMessage isVisible lastUserMessage={message({ text: "/newtask look at @/src/a.ts" })} />)
		const chips = screen.getByTestId("user-markdown").querySelectorAll(".mention-context-highlight-with-shadow")
		expect([...chips].map((chip) => chip.textContent)).toEqual(["/newtask", "@/src/a.ts"])
	})

	it("uses the badge background for the pinned prompt", () => {
		render(<StickyUserMessage isVisible lastUserMessage={message()} />)
		expect(screen.getByTestId("sticky-user-message").style.backgroundColor).toBe("var(--vscode-badge-background)")
	})

	it("names attachments when the prompt has no text, and scrolls to the prompt when clicked", () => {
		const onScroll = vi.fn()
		render(
			<StickyUserMessage
				isVisible
				lastUserMessage={message({ text: "", images: ["data:image/png;base64,AA"] })}
				onScrollToMessage={onScroll}
			/>,
		)
		const pin = screen.getByTestId("sticky-user-message")
		expect(pin.textContent).toBe("(attachments)")
		fireEvent.click(pin)
		expect(onScroll).toHaveBeenCalledTimes(1)
	})
})

describe("StickyUserMessage height cap", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	// An automation step's first prompt: the step text plus the run's context and arguments.
	const longPrompt = [
		"# Step 2: review the diff",
		"Read the changes and **list every risk** in `@/src/auth.ts`.",
		"![architecture](https://example.com/diagram.png)",
		"## Context",
		"> Run started by the nightly automation",
		"| key | value |",
		"| --- | --- |",
		"| branch | `main` |",
		"```json",
		JSON.stringify({ args: Array.from({ length: 40 }, (_, i) => `argument-${i}`) }, null, 2),
		"```",
		...Array.from({ length: 60 }, (_, i) => `- item ${i} with a [link](https://x.dev/${i}) and *emphasis*`),
	].join("\n")

	it("keeps a long, markdown-heavy prompt on one capped line with no blocks or images", () => {
		const onScroll = vi.fn()
		const { container } = render(
			<StickyUserMessage isVisible lastUserMessage={message({ text: longPrompt })} onScrollToMessage={onScroll} />,
		)
		const clip = screen.getByTestId("sticky-user-message-clip")
		expect(clip.style.maxHeight).toBe(STICKY_PROMPT_MAX_HEIGHT)
		expect(clip.className).toContain("overflow-hidden")
		// One paragraph of inline markdown: no headings, lists, quotes, tables, code blocks or line breaks.
		const line = screen.getByTestId("user-markdown")
		expect(line.querySelectorAll("p")).toHaveLength(1)
		expect(container.querySelector("h1, h2, ul, ol, li, blockquote, table, pre, br")).toBeNull()
		// The image is its alt text, not an image or the blocked-image card with its Load button.
		expect(container.querySelector("img, button")).toBeNull()
		expect(container.textContent).not.toContain("External image blocked")
		expect(line.textContent).toContain("architecture")
		// Still a button that jumps to the message.
		fireEvent.click(screen.getByTestId("sticky-user-message"))
		expect(onScroll).toHaveBeenCalledTimes(1)
	})

	it("fades the bottom edge only when the content is cut off", () => {
		const { unmount } = render(<StickyUserMessage isVisible lastUserMessage={message()} />)
		expect(screen.getByTestId("sticky-user-message-clip").dataset.clipped).toBeUndefined()
		unmount()

		vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400)
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(60)
		render(<StickyUserMessage isVisible lastUserMessage={message({ text: longPrompt })} />)
		const clip = screen.getByTestId("sticky-user-message-clip")
		expect(clip.dataset.clipped).toBe("true")
		expect(clip.className).toContain("mask-image")
	})
})

describe("oneLineMarkdown", () => {
	it("drops block markers and line breaks but keeps inline markdown", () => {
		expect(oneLineMarkdown("## Title\n\n> quoted *note*\n1. first\n- [ ] task\n\nend")).toBe(
			"Title quoted *note* first task end",
		)
	})

	it("turns images into their alt text", () => {
		expect(oneLineMarkdown("See ![the chart](https://x.dev/a.png)\n![](data:image/png;base64,AA)\nend")).toBe(
			"See the chart end",
		)
	})

	it("turns code-block lines into inline code", () => {
		expect(oneLineMarkdown("Run:\n```sh\nbun run `x`\n```")).toBe("Run: `` bun run `x` ``")
	})
})
