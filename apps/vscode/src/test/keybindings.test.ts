import { describe, expect, it } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"

interface Keybinding {
	command: string
	key?: string
	mac?: string
	win?: string
	linux?: string
	when?: string
}

const packagePath = path.join(import.meta.dir, "..", "..", "package.json")

async function loadKeybindings(): Promise<Keybinding[]> {
	const manifest = JSON.parse(await readFile(packagePath, "utf8")) as { contributes: { keybindings: Keybinding[] } }
	return manifest.contributes.keybindings
}

/**
 * VS Code forwards webview keydowns to the workbench, so any webview shortcut
 * that also has a global workbench binding needs a keybinding that claims the
 * key before the default (save, chords, split editor, …) can fire. It must be
 * scoped to `cline.webviewFocused`, which the webview sets from its own focus:
 * VS Code hosts a webview view outside the view's DOM, so `focusedView` stays
 * empty while the composer has focus and a `focusedView == …` binding never
 * matches. These checks keep the manifest honest — command ids mirror the
 * `cline.*` names in src/registry.ts.
 */
describe("package.json keybindings", () => {
	it("scopes Cline's webview shortcuts to the webview's own focus, never focusedView", async () => {
		const keybindings = await loadKeybindings()
		expect(keybindings.filter((k) => k.when?.includes("focusedView"))).toEqual([])
		const scoped = keybindings.filter((k) => k.when?.includes("cline.webviewFocused"))
		expect(scoped.map((k) => k.command).sort()).toEqual(
			[
				"cline.closePane",
				"cline.focusNextPane",
				"cline.focusPreviousPane",
				"cline.searchShortcut",
				"cline.splitPaneDown",
				"cline.splitPaneRight",
				"cline.stashShortcut",
			].sort(),
		)
		for (const binding of scoped) {
			expect(binding.when?.split(" && ")[0]).toBe("cline.webviewFocused")
		}
	})

	it("binds each pane shortcut only while its pane command can run, so VS Code's own command runs otherwise", async () => {
		const keybindings = await loadKeybindings()
		const panes: Record<string, string> = {
			"cline.splitPaneRight": "splitRight",
			"cline.splitPaneDown": "splitDown",
			"cline.closePane": "closePane",
			"cline.focusNextPane": "focusNextPane",
			"cline.focusPreviousPane": "focusPreviousPane",
		}
		for (const [command, paneCommand] of Object.entries(panes)) {
			const binding = keybindings.find((k) => k.command === command)
			expect(binding?.when).toBe(`cline.webviewFocused && cline.paneCommand.${paneCommand}`)
		}
	})

	it("keeps context keys' names in the fork build, so its when-clauses can still be true", async () => {
		const { renameForkIds } = await import("../../scripts/fork-manifest.mjs")
		const manifest = JSON.parse(renameForkIds(await readFile(packagePath, "utf8"))) as {
			contributes: { keybindings: Keybinding[]; menus: { commandPalette: Keybinding[] } }
		}
		const split = manifest.contributes.keybindings.find((k) => k.command === "cliner.splitPaneRight")
		expect(split?.when).toBe("cline.webviewFocused && cline.paneCommand.splitRight")
		const stash = manifest.contributes.keybindings.find((k) => k.command === "cliner.stashShortcut")
		expect(stash?.when).toBe("cline.webviewFocused")
		const palette = manifest.contributes.menus.commandPalette.find((k) => k.command === "cliner.splitPaneRight")
		expect(palette?.when).toBe("cline.paneCommand.splitRight")
		// Command IDs are still the fork's own.
		expect(manifest.contributes.keybindings.some((k) => k.command.startsWith("cline."))).toBe(false)
	})

	it("claims ⌘K / Ctrl+K while Cline is focused so the chord prefix can't eat the next key", async () => {
		const keybindings = await loadKeybindings()
		const binding = keybindings.find((k) => k.command === "cline.searchShortcut")
		expect(binding).toBeDefined()
		expect(binding?.key).toBe("ctrl+k")
		expect(binding?.mac).toBe("cmd+k")
	})

	it("claims ⌘S / Ctrl+S while Cline is focused so it stashes instead of saving a file", async () => {
		const keybindings = await loadKeybindings()
		const binding = keybindings.find((k) => k.command === "cline.stashShortcut")
		expect(binding).toBeDefined()
		expect(binding?.key).toBe("ctrl+s")
		expect(binding?.mac).toBe("cmd+s")
	})
})
