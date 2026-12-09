import type { ClineMessage } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { oneLineMarkdown } from "@/components/chat/UserMarkdown"
import { StickyUserMessage } from "./StickyUserMessage"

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

	it("is yellow for a prompt sent in Ask and the badge blue otherwise", () => {
		const { rerender } = render(<StickyUserMessage isVisible lastUserMessage={message({ sentMode: "plan" })} />)
		const pin = screen.getByTestId("sticky-user-message")
		expect(pin.dataset.sentMode).toBe("plan")
		expect(pin.style.backgroundColor).toBe("var(--vscode-activityWarningBadge-background)")
		expect(pin.style.getPropertyValue("--color-badge-foreground")).toBe("var(--vscode-activityWarningBadge-foreground)")

		rerender(<StickyUserMessage isVisible lastUserMessage={message({ ts: 2, sentMode: "act" })} />)
		expect(screen.getByTestId("sticky-user-message").style.backgroundColor).toBe("var(--vscode-badge-background)")
		rerender(<StickyUserMessage isVisible lastUserMessage={message({ ts: 3 })} />)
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

describe("oneLineMarkdown", () => {
	it("drops block markers and line breaks but keeps inline markdown", () => {
		expect(oneLineMarkdown("## Title\n\n> quoted *note*\n1. first\n- [ ] task\n\nend")).toBe(
			"Title quoted *note* first task end",
		)
	})

	it("turns code-block lines into inline code", () => {
		expect(oneLineMarkdown("Run:\n```sh\nbun run `x`\n```")).toBe("Run: `` bun run `x` ``")
	})
})
