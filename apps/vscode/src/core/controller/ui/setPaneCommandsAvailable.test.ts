import { afterEach, describe, expect, it, vi } from "vitest"
import {
	registerPaneCommandContextSetter,
	resetPaneCommandContext,
	updatePaneCommands,
	updateWebviewFocus,
} from "./setPaneCommandsAvailable"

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

	it("turns cline.webviewFocused on only while a webview holds focus, so its shortcuts leave the editor's alone", () => {
		const setContext = vi.fn()
		registerPaneCommandContextSetter(setContext)
		expect(setContext).toHaveBeenCalledWith("cline.webviewFocused", false)
		setContext.mockClear()
		updateWebviewFocus("sidebar", true)
		expect(setContext).toHaveBeenCalledWith("cline.webviewFocused", true)
		setContext.mockClear()
		// Focus didn't change: nothing to set.
		updateWebviewFocus("sidebar", true)
		expect(setContext).not.toHaveBeenCalled()
		// Another webview blurring doesn't clear the focused one.
		updateWebviewFocus("other", false)
		expect(setContext).not.toHaveBeenCalled()
		// The editor took focus (or the view was hidden).
		updateWebviewFocus("sidebar", false)
		expect(setContext).toHaveBeenCalledWith("cline.webviewFocused", false)
	})
})
