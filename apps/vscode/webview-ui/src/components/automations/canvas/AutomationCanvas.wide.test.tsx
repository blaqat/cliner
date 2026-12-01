import { validateAutomation } from "@shared/automations"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { ticketToPr } from "../../../../../src/sdk/automations/automation-fixtures"
import { AutomationCanvas } from "./AutomationCanvas"

// A wide builder (the editor tab, or a wide sidebar).
vi.mock("@/components/chat/composer/composerRowLayout", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useElementWidth: () => 1300,
}))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ modelSettings: undefined, navigateToSettings: vi.fn() }),
}))

beforeAll(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class ResizeObserver {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
})

const definition = ticketToPr()
const group = () => screen.getByRole("tree", { name: "Automation steps" }).parentElement as HTMLElement

describe("AutomationCanvas when wide", () => {
	it("centers the column, and makes room for the side inspector only while it's open", () => {
		render(<AutomationCanvas definition={definition} issues={validateAutomation(definition)} onChange={vi.fn()} />)
		// Closed: the whole width is the canvas, and the layout centers its 640px column in it.
		expect(group().style.left).toBe("0px")
		expect(group().style.width).toBe("1300px")
		const research = screen.getByTestId("builder-step-research")
		expect(Number.parseFloat(research.style.left)).toBe((1300 - 640) / 2)

		fireEvent.click(research)
		fireEvent.keyDown(research, { key: "Enter" })
		// Open: the column (640 + gutters) and the inspector beside it, centered together.
		const width = Number.parseFloat(group().style.width)
		const left = Number.parseFloat(group().style.left)
		expect(width).toBeGreaterThan(672)
		expect(left).toBeCloseTo((1300 - width) / 2, 0)
	})
})
