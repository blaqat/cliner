/**
 * How lists and tabs mark the threads and tasks panes show. The active one (what the focused pane
 * shows, also with a single pane) gets the stronger, more distinct mark; one open in another,
 * unfocused pane gets a quieter one; and both stay apart from what no pane shows. Theme colors only.
 */

/** Tabs and chips: the active thread has a dashed focus border on the selection color. */
export const ACTIVE_CHIP = "border-dashed border-(--vscode-focusBorder) bg-selection/40 text-foreground"
/** Tabs and chips: a thread open in another pane has a solid, softer focus border and a light selection tint. */
export const OPEN_IN_PANE_CHIP = "border-(--vscode-focusBorder)/70 bg-selection/15 text-foreground"
/** List rows: the active thread or task has a focus-color bar on its left edge and the selection color. */
export const ACTIVE_ROW = "bg-selection/40 shadow-[inset_2px_0_0_var(--vscode-focusBorder)]"
/** List rows: one open in another pane has only a light selection tint. */
export const OPEN_IN_PANE_ROW = "bg-selection/15"
export const OPEN_IN_PANE_HINT = "Open in another pane"
