import type { TaskTag } from "./task-groups"
import { extractTicketTags } from "./ticket-tags"

/**
 * A typed tag: `branch:name` (or `⎇ name`) is a branch, a lone ticket key or
 * issue URL is a ticket, anything else a label.
 */
export function parseTagInput(text: string): Pick<TaskTag, "kind" | "value"> | undefined {
	const value = text.trim()
	if (!value) return undefined
	const branch = /^(?:branch:|⎇)\s*(.*)$/i.exec(value)?.[1]?.trim()
	if (branch !== undefined) return branch ? { kind: "branch", value: branch } : undefined
	const tickets = extractTicketTags(value)
	if (tickets.length === 1 && (tickets[0].toLowerCase() === value.toLowerCase() || /^https?:\/\//.test(value))) {
		return { kind: "ticket", value: tickets[0] }
	}
	return { kind: "label", value }
}

export const sameTag = (a: Pick<TaskTag, "kind" | "value">, b: Pick<TaskTag, "kind" | "value">) =>
	a.kind === b.kind && a.value.toLowerCase() === b.value.toLowerCase()

export interface ThreadTagEdits {
	add: Pick<TaskTag, "kind" | "value">[]
	remove: Pick<TaskTag, "kind" | "value">[]
}

/** Apply only to a thread's own tags; inherited task tags are never copied or edited. Adds win conflicts. */
export function applyThreadTagEdits(
	tags: readonly TaskTag[] = [],
	dismissedAutoTags: readonly string[] = [],
	edits: ThreadTagEdits,
): { tags: TaskTag[]; dismissedAutoTags: string[] } {
	const removed = tags.filter((tag) => edits.remove.some((other) => sameTag(tag, other)))
	const next: TaskTag[] = []
	for (const tag of tags.filter((tag) => !removed.includes(tag))) {
		if (!next.some((other) => sameTag(tag, other))) next.push(tag)
	}
	for (const tag of edits.add) {
		if (!next.some((other) => sameTag(tag, other))) next.push({ ...tag, source: "user" })
	}
	const dismissed = new Map(dismissedAutoTags.map((value) => [value.toLowerCase(), value]))
	for (const tag of removed) {
		if (tag.source === "auto") dismissed.set(tag.value.toLowerCase(), tag.value)
	}
	// An explicit add beats a prior auto-dismissal, regardless of casing.
	for (const tag of edits.add) dismissed.delete(tag.value.toLowerCase())
	return { tags: next, dismissedAutoTags: [...dismissed.values()] }
}

export function threadTagText(tag: Pick<TaskTag, "kind" | "value">): string {
	return tag.kind === "branch" ? `branch:${tag.value}` : tag.value
}
