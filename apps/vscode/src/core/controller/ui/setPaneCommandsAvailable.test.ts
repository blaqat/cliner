import { afterEach, describe, expect, it, vi } from "vitest"
import { registerPaneCommandContextSetter, resetPaneCommandContext, updatePaneCommands } from "./setPaneCommandsAvailable"

describe("pane command keybindings", () => {
	afterEach(() => resetPaneCommandContext())

	it("turns a command's when-key on only while a webview can run it, so VS Code's own binding runs otherwise", () => {
		const setContext = vi.fn()
		registerPaneCommandContextSetter(setContext)
		// Classic or nothing yet: every key is off.
		expect(setContext).toHaveBeenCalledWith("cline.paneCommand.splitRight", false)
		expect(setContext).toHaveBeenCalledWith("cline.paneCommand.closePane", false)
		setContext.mockClear()
		// One pane: split, but nothing to close or cycle.
		updatePaneCommands("sidebar", ["splitRight", "splitDown"])
		expect(setContext).toHaveBeenCalledWith("cline.paneCommand.splitRight", true)
		expect(setContext).not.toHaveBeenCalledWith("cline.paneCommand.closePane", true)
		setContext.mockClear()
		// At the limit: no split.
		updatePaneCommands("sidebar", ["closePane", "focusNextPane", "focusPreviousPane"])
		expect(setContext).toHaveBeenCalledWith("cline.paneCommand.splitRight", false)
		expect(setContext).toHaveBeenCalledWith("cline.paneCommand.closePane", true)
		setContext.mockClear()
		// The panes went away (Classic): all off.
		updatePaneCommands("sidebar", [])
		expect(setContext).toHaveBeenCalledWith("cline.paneCommand.closePane", false)
		expect(setContext).toHaveBeenCalledWith("cline.paneCommand.focusNextPane", false)
	})
})
