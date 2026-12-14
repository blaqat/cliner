import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HomeLogo } from "./HomeHeader"

const state = vi.hoisted(() => ({ environment: "production" as string | undefined }))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => ({ environment: state.environment }) }))

const setReducedMotion = (reduce: boolean) => {
	window.matchMedia = vi.fn().mockImplementation((query: string) => ({
		matches: reduce && query.includes("reduce"),
		media: query,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
	}))
}

describe("HomeLogo", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] })
		vi.setSystemTime(new Date(2026, 11, 2))
		state.environment = "production"
		setReducedMotion(false)
	})
	afterEach(() => {
		cleanup() // unmount before the class reset, so the theme observer doesn't update a live tree
		vi.useRealTimers()
		document.body.className = ""
	})

	it("shows the animated snow-drift Santa on a dark theme in December", () => {
		document.body.className = "vscode-dark"
		render(<HomeLogo className="size-14" />)
		const img = screen.getByRole("img", { name: "Cline wearing a Santa hat" })
		expect(img.tagName).toBe("IMG")
		expect(img.getAttribute("src")).toContain("cline-santa-snow.webp")
		expect(screen.getByTestId("home-logo")).toHaveClass("size-14")
	})

	it("uses the still frame under VS Code's reduced motion", () => {
		document.body.className = "vscode-dark vscode-reduce-motion"
		render(<HomeLogo />)
		expect(screen.getByRole("img").getAttribute("src")).toContain("cline-santa-snow-still.png")
	})

	it("keeps the theme-aware Santa SVG on light themes and switches when the theme changes", async () => {
		document.body.className = "vscode-light"
		const { container } = render(<HomeLogo />)
		expect(container.querySelector("svg title")?.textContent).toBe("Cline wearing a Santa hat")
		await act(async () => {
			document.body.className = "vscode-high-contrast"
		})
		expect(container.querySelector("img")).toBeInTheDocument()
		await act(async () => {
			document.body.className = "vscode-high-contrast vscode-high-contrast-light"
		})
		expect(container.querySelector("img")).not.toBeInTheDocument()
	})

	it("keeps the tinted Santa SVG outside production", () => {
		document.body.className = "vscode-dark"
		state.environment = "local"
		const { container } = render(<HomeLogo />)
		expect(container.querySelector("img")).not.toBeInTheDocument()
		expect(container.querySelector("svg")).toBeInTheDocument()
	})

	it("shows the plain logo outside December", () => {
		vi.setSystemTime(new Date(2026, 10, 30))
		document.body.className = "vscode-dark"
		const { container } = render(<HomeLogo />)
		expect(container.querySelector("img")).not.toBeInTheDocument()
		expect(container.querySelector("svg title")?.textContent).not.toBe("Cline wearing a Santa hat")
	})
})
