/**
 * The buttons in the Cline view's title bar (package.json `view/title`), which Settings › Layout
 * can hide one by one. Each hidden button turns on a context key its `when` clause checks; its
 * command stays in the Command Palette, so a hidden button's action is never out of reach.
 */
export const TOP_BAR_BUTTONS = [
	{ id: "newTask", label: "New task", icon: "add", command: "New Task" },
	{ id: "mcp", label: "MCP servers", icon: "server", command: "MCP Servers" },
	{ id: "rules", label: "Rules & workflows", icon: "book", command: "Rules & Workflows" },
	{ id: "customize", label: "Customize", icon: "wrench", command: "Customize" },
	{ id: "history", label: "History", icon: "history", command: "History" },
	{ id: "account", label: "Account", icon: "account", command: "Account" },
	{ id: "settings", label: "Settings", icon: "settings-gear", command: "Settings" },
] as const

export type TopBarButtonId = (typeof TOP_BAR_BUTTONS)[number]["id"]

/** Settings always shows: it's where the other buttons come back from. */
export const ALWAYS_SHOWN_TOP_BAR_BUTTON: TopBarButtonId = "settings"

/** Customize and Account are off until the user turns them on. */
export const DEFAULT_HIDDEN_TOP_BAR_BUTTONS: TopBarButtonId[] = ["customize", "account"]

/** The context key a hidden button's `when` clause checks: `!cline.topBarHidden.<id>`. */
export const topBarHiddenContextKey = (id: TopBarButtonId) => `cline.topBarHidden.${id}`

/** Known ids only, in title-bar order, never Settings: what's stored and compared. */
export function normalizeHiddenTopBarButtons(ids: readonly unknown[]): TopBarButtonId[] {
	return TOP_BAR_BUTTONS.map((button) => button.id).filter((id) => id !== ALWAYS_SHOWN_TOP_BAR_BUTTON && ids.includes(id))
}
