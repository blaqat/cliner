import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { protectAtoms } from "./UserMarkdown"
import UserMessage from "./UserMessage"

const openMention = vi.fn()
const writeText = vi.fn()

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		currentTaskItem: { id: "task-1" },
		navigateToSettings: vi.fn(),
		enableCheckpointsSetting: false,
		subagentView: undefined,
	}),
}))
vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: { buildMessageLink: vi.fn(), editMessageAndRegenerate: vi.fn() },
	CheckpointsServiceClient: { checkpointExistsForMessage: vi.fn(() => Promise.resolve({ value: false })) },
	FileServiceClient: {
		openMention: (request: unknown) => openMention(request),
		ifFileExistsRelativePath: vi.fn(() => Promise.resolve({ value: false })),
	},
	StateServiceClient: {},
}))

const TEXT = [
	"# Plan",
	"Fix **@/src/__init__.py** and `@/src/b.ts`",
	"second line",
	"",
	"- one",
	"- [link](https://example.com)",
	"",
	"```ts",
	"const a = 1",
	"```",
	"<T> stays",
].join("\n")

describe("UserMessage markdown", () => {
	beforeEach(() => {
		openMention.mockReset()
		writeText.mockReset().mockResolvedValue(undefined)
		vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
	})

	it("renders headings, lists, links and highlighted code blocks", () => {
		render(<UserMessage messageTs={5} text={TEXT} />)
		const body = screen.getByTestId("user-markdown")
		expect(body.querySelector("h1")).toHaveTextContent("Plan")
		expect(body.querySelectorAll("li")).toHaveLength(2)
		expect(body.querySelector("a")).toHaveAttribute("href", "https://example.com")
		expect(body.querySelector("pre code .hljs-keyword")).toHaveTextContent("const")
		// A typed line break stays a line break.
		expect(body.querySelector("p br")).not.toBeNull()
		// The user's text is never HTML.
		expect(body).toHaveTextContent("<T> stays")
	})

	it("keeps mentions whole and clickable, and plain inside code", () => {
		render(<UserMessage messageTs={5} text={TEXT} />)
		const mention = screen.getByText("@/src/__init__.py")
		expect(mention).toHaveClass("mention-context-highlight-with-shadow")
		expect(mention.closest("strong")).not.toBeNull()
		fireEvent.click(mention)
		expect(openMention).toHaveBeenCalledWith(expect.objectContaining({ value: "/src/__init__.py" }))
		// Opening the file doesn't start editing.
		expect(screen.queryByRole("textbox")).toBeNull()
		expect(screen.getByText("@/src/b.ts").tagName).toBe("CODE")
	})

	it("copies the raw text, not the rendered page", () => {
		render(<UserMessage messageTs={5} text={TEXT} />)
		fireEvent.click(screen.getByRole("button", { name: "Copy message" }))
		expect(writeText).toHaveBeenCalledWith(TEXT)
		expect(screen.queryByRole("textbox")).toBeNull()
	})

	it("edits the raw markdown with the composer's styled typing", () => {
		render(<UserMessage messageTs={5} text={TEXT} />)
		fireEvent.click(screen.getByRole("button", { name: "Edit and regenerate from this message" }))
		const box = screen.getByRole("textbox")
		expect(box).toHaveValue(TEXT)
		expect(box).toHaveClass("composer-ss-input")
		const layer = document.querySelector(".composer-ss-layer")!
		expect(layer.querySelector(".ss-h")).toHaveTextContent("Plan")
		expect(layer.querySelector(".mention-context-textarea-highlight")).toHaveTextContent("@/src/__init__.py")
	})

	it("a click on a link doesn't start editing", () => {
		render(<UserMessage messageTs={5} text="see [docs](https://example.com)" />)
		const link = screen.getByRole("link", { name: "docs" })
		// jsdom can't navigate; the webview hands links to VS Code.
		link.addEventListener("click", (event) => event.preventDefault())
		fireEvent.click(link)
		expect(screen.queryByRole("textbox")).toBeNull()
	})
})

describe("protectAtoms", () => {
	it("holds a leading known command and every mention", () => {
		const { source, atoms } = protectAtoms("/newtask on @/a_b_.ts please")
		expect(atoms).toEqual([
			{ kind: "command", raw: "/newtask" },
			{ kind: "mention", raw: "@/a_b_.ts" },
		])
		expect(source).not.toContain("_")
	})

	it("gives a closing markdown marker back when the same marker opens the mention", () => {
		expect(protectAtoms("**@/a.ts** `@/b.ts`").atoms.map((atom) => atom.raw)).toEqual(["@/a.ts", "@/b.ts"])
		// Without an opener, the mention is kept exactly as the host reads it.
		expect(protectAtoms("@/a.ts**").atoms.map((atom) => atom.raw)).toEqual(["@/a.ts**"])
	})

	it("leaves unknown commands and later slashes as text", () => {
		expect(protectAtoms("/nosuchcommand x").atoms).toEqual([])
		expect(protectAtoms("use /newtask later").atoms).toEqual([])
	})

	it("colors a prompt sent in Ask yellow, and Act or older prompts the badge blue", () => {
		const { rerender } = render(<UserMessage messageTs={5} sentMode="plan" text="why?" />)
		const bubble = () => screen.getByTestId("user-markdown").parentElement as HTMLElement
		expect(bubble().dataset.sentMode).toBe("plan")
		expect(bubble().style.backgroundColor).toBe("var(--vscode-activityWarningBadge-background)")
		// Everything inside reads the badge colors, so its text and buttons follow.
		expect(bubble().style.getPropertyValue("--vscode-badge-foreground")).toBe("var(--vscode-activityWarningBadge-foreground)")
		rerender(<UserMessage messageTs={5} sentMode="act" text="fix it" />)
		expect(bubble().dataset.sentMode).toBeUndefined()
		expect(bubble().style.backgroundColor).toBe("var(--vscode-badge-background)")
		rerender(<UserMessage messageTs={5} text="older" />)
		expect(bubble().style.backgroundColor).toBe("var(--vscode-badge-background)")
	})
})
