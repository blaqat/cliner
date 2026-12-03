import { afterEach, describe, expect, it } from "vitest"
import { getRulesPanelItem, getTopBarPanel, openTopBarPage, resetTopBarPanelsForTest } from "@/components/topbar/topBarPanels"
import { closeAutomationBuilder, openAutomationBuilder, saveTaskAsAutomation } from "./builderNavigation"

afterEach(() => resetTopBarPanelsForTest())

describe("builderNavigation", () => {
	it("opens the builder as the Rules & workflows overlay's item, like a workflow", () => {
		openAutomationBuilder({ path: "/w/.clinerules/automations/fix.md" })
		expect(getTopBarPanel()).toBe("rules")
		expect(getRulesPanelItem()).toEqual({ kind: "automation", target: { path: "/w/.clinerules/automations/fix.md" } })
		closeAutomationBuilder()
		expect(getRulesPanelItem()).toBeUndefined()
		// Closing the builder goes back to the tab, not out of the panel.
		expect(getTopBarPanel()).toBe("rules")
	})

	it("on the panel's full page it opens there, not in an overlay over it", () => {
		openTopBarPage("rules", null)
		saveTaskAsAutomation("g1")
		expect(getTopBarPanel()).toBeNull()
		expect(getRulesPanelItem()).toEqual({ kind: "automation", target: { fromTask: "g1" } })
	})

	it("closing leaves another open item alone", () => {
		openTopBarPage("rules", { kind: "share" })
		closeAutomationBuilder()
		expect(getRulesPanelItem()).toEqual({ kind: "share" })
	})
})
