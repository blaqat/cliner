import { getRulesPanelItem, openTopBarPanel, setRulesPanelItem } from "@/components/topbar/topBarPanels"

/** What the builder shows: a saved file, a blank automation, the describe-it box, or a task's draft. */
export interface AutomationBuilderTarget {
	path?: string
	describe?: boolean
	changeWithPrompt?: boolean
	/** A task whose threads become the draft ("Save as an automation"). */
	fromTask?: string
}

/**
 * Opens the builder as the Rules & workflows panel's item, on its Automations tab, like a rule or a
 * workflow: in the overlay (or on the panel's full page when that's open), with its full-screen button,
 * and Back to the tab, then to where you were.
 */
export function openAutomationBuilder(next: AutomationBuilderTarget = {}): void {
	setRulesPanelItem({ kind: "automation", target: { ...next } })
	openTopBarPanel("rules")
}

/** Closes the builder, back to the Automations tab. */
export function closeAutomationBuilder(): void {
	if (getRulesPanelItem()?.kind === "automation") setRulesPanelItem(undefined)
}

/** "Save as an automation" on a task page: the builder opens over the page with a draft of the task. */
export function saveTaskAsAutomation(taskGroupId: string): void {
	openAutomationBuilder({ fromTask: taskGroupId })
}

/** A stable key for an open builder: the file, or what it was opened to make. */
export function builderKey(target: AutomationBuilderTarget): string {
	return target.path ?? (target.fromTask ? `task:${target.fromTask}` : target.describe ? "describe" : "new")
}

/** An open builder's name for Back and the full-page button: the file's /name, else what it's making. */
export function automationItemName(target: AutomationBuilderTarget): string {
	const file = target.path?.split(/[\\/]/).pop()?.replace(/\.md$/i, "")
	if (file) return `/${file}`
	return target.fromTask ? "Automation from a task" : "New automation"
}
