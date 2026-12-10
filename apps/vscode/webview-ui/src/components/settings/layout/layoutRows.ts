import { DEFAULT_HIDDEN_TOP_BAR_BUTTONS, normalizeHiddenTopBarButtons, type TopBarButtonId } from "@shared/topBarButtons"
import { updateAutoApproveSettings } from "@/components/chat/auto-approve-menu/AutoApproveSettingsAPI"
import { detectMetaKeyChar, detectOS } from "@/utils/platformUtils"
import { DEFAULT_TOAST_SECONDS } from "../../toasts/threadToastRules"
import { preference, stored } from "../shell/rowFactories"
import { updateSetting } from "../utils/settingsHandlers"
export const LAYOUT_ROWS = [
	preference<boolean>({
		id: "layout.toasts.system",
		parent: "layout.toasts",
		label: "System notifications",
		description: "System notifications for approvals and completed tasks.",
		defaultValue: () => false,
		read: (ctx) => ctx.state.autoApprovalSettings?.enableNotifications ?? false,
		write: (enableNotifications, ctx) =>
			updateAutoApproveSettings({
				...ctx.state.autoApprovalSettings,
				enableNotifications,
				version: ctx.state.autoApprovalSettings.version + 1,
			}),
	}),
	stored("oneViewEnabled", false, {
		id: "layout.one-view",
		label: "Layout",
		description: "",
		aliases: ["list", "side bar", "tab bar", "classic"],
	}),
	stored("enterSendsAs", "steer", {
		id: "layout.enter",
		label: "While working, Enter sends as",
		description: (ctx) =>
			`${detectMetaKeyChar(ctx.state.platform)}+Enter does the other one. ${detectOS(ctx.state.platform) === "mac" ? "⌥" : "Alt"}+Enter sends as a side thread.`,
		aliases: ["steer", "interject"],
		format: (value) => (value === "interject" ? "Interject" : "Steer"),
	}),
	stored("threadToastsEnabled", true, {
		id: "layout.toasts",
		label: "Toasts",
		description: "When a thread you're not viewing finishes or needs you.",
		aliases: ["notifications", "in-app"],
	}),
	stored("threadToastSeconds", DEFAULT_TOAST_SECONDS, {
		id: "layout.toasts.seconds",
		parent: "layout.toasts",
		label: "Completion toast seconds",
		description: "Hovering pauses it. While VS Code is in the background, the timer waits.",
		aliases: ["duration"],
		disabledReason: (ctx) => (ctx.state.threadToastsEnabled === false ? "Only with Toasts on." : undefined),
	}),
	stored("sideInNewPane", false, {
		id: "layout.side-in-new-pane",
		label: "Open /side in a new pane",
		description:
			"A side thread opens in a new pane beside the one you're in, which keeps focus. Off: it opens in the column beside Main. At 4 panes it takes the pane used longest ago.",
		aliases: ["split view", "side by side", "side thread", "pane", "split"],
		disabledReason: (ctx) => (ctx.state.oneViewEnabled ? undefined : "Only with the Side Bar or Tab bar layout above."),
	}),
	stored("showFeatureTips", false, {
		id: "layout.tips",
		label: "Feature tips",
		description: "Rotating tips while Cline is thinking.",
	}),
	preference<TopBarButtonId[]>({
		id: "layout.top-bar",
		label: "Top bar buttons",
		description: "Which buttons show above the Cline view. Hidden ones stay in the Command Palette, such as Cline: History.",
		aliases: ["title bar", "toolbar", "new task", "mcp", "rules", "customize", "history", "account", "hide button"],
		defaultValue: () => DEFAULT_HIDDEN_TOP_BAR_BUTTONS,
		read: (ctx) => normalizeHiddenTopBarButtons(ctx.state.topBarHiddenButtons ?? DEFAULT_HIDDEN_TOP_BAR_BUTTONS),
		write: (hidden) => updateSetting("topBarHiddenButtons", JSON.stringify(normalizeHiddenTopBarButtons(hidden))),
		format: (hidden) => (hidden.length ? `${hidden.length} hidden` : "All shown"),
	}),
]
