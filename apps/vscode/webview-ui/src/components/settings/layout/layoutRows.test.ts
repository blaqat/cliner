import { describe, expect, it } from "vitest"
import type { PreferenceRow, SettingsRowContext } from "../shell/settingsRegistry"
import { LAYOUT_ROWS } from "./layoutRows"

const context = (state: Record<string, unknown>) => ({ state }) as unknown as SettingsRowContext

describe("Layout › Open /side in a new pane", () => {
	const row = LAYOUT_ROWS.find((entry) => entry.id === "layout.side-in-new-pane") as PreferenceRow<boolean>

	it("is off by default", () => {
		expect(row.label).toBe("Open /side in a new pane")
		expect(row.read(context({}))).toBe(false)
		expect(row.read(context({ sideInNewPane: true }))).toBe(true)
	})

	it("says why it can't be used in the Classic layout", () => {
		expect(row.disabledReason?.(context({ oneViewEnabled: false }))).toMatch(/Side Bar or Tab bar/)
		expect(row.disabledReason?.(context({ oneViewEnabled: true }))).toBeUndefined()
	})
})
