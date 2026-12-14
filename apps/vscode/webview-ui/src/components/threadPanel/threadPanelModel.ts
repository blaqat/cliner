import type { ClineMessage, ClineSayTool } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { asideTitle, type LineageRow } from "@/components/chat/chat-view/utils/threadUtils"
import type { SessionStatuses } from "@/components/inbox/inboxUtils"
import { buildThreadStatuses, type ThreadStatus, threadStatusFor } from "@/components/inbox/threadStatus"

const EDIT_TOOLS = new Set<ClineSayTool["tool"]>(["editedExistingFile", "newFileCreated", "fileDeleted"])

/** Files this thread edited, created or deleted, from its tool rows (no host call). */
export function changedFiles(messages: readonly ClineMessage[]): string[] {
	const paths = new Set<string>()
	for (const message of messages) {
		if (message.say !== "tool" && message.ask !== "tool") continue
		if (message.partial) continue
		try {
			const tool = JSON.parse(message.text ?? "{}") as Partial<ClineSayTool>
			if (tool.tool && EDIT_TOOLS.has(tool.tool) && tool.path) paths.add(tool.path)
		} catch {
			// Not a tool payload.
		}
	}
	return [...paths]
}

/** "step": an automation step's thread under its automation thread (not forked, no side-thread actions). */
export type AgentKind = "side" | "btw" | "subagent" | "step"

export interface AgentRow {
	id: string
	kind: AgentKind
	title: string
	status: ThreadStatus
	/** A side thread the user closed, or a side question that wasn't kept. */
	tucked: boolean
	/** Last activity, for ordering. */
	ts: number
	access?: "read" | "write"
	previewOnly?: boolean
	parentTaskId?: string
	/** An automation step thread's step, so a step's threads that run together show as one group. */
	stepId?: string
	cost?: number
	toolCalls?: number
	tokens?: number
}

/** Side threads and side questions go in the Side threads section; subagents and step threads in Agents. */
export function isSideRow(row: AgentRow): boolean {
	return row.kind === "side" || row.kind === "btw"
}

/** "12 tools · 34,000 tokens · $0.0123" for a subagent that has done some work, else undefined. */
export function agentUsage(row: AgentRow): string | undefined {
	if (!row.tokens && !row.toolCalls) return undefined
	return `${row.toolCalls ?? 0} tools · ${(row.tokens ?? 0).toLocaleString()} tokens · $${(row.cost ?? 0).toFixed(4)}`
}

/** Side threads (any kind) forked from this thread, an automation's step threads, plus its subagents, newest activity first. */
export function buildAgentRows(
	threadId: string,
	history: readonly HistoryItem[],
	statuses: SessionStatuses | undefined,
	subagents: readonly LineageRow[],
): AgentRow[] {
	const derived = buildThreadStatuses(history, statuses)
	const sides: AgentRow[] = history
		.filter((item) => item.parentTaskId === threadId && !item.isSubagent)
		.map((item) => ({
			id: item.id,
			kind: item.automationStep ? "step" : item.sideKind === "btw" ? "btw" : "side",
			title: item.automationStep ? item.title?.trim() || asideTitle(item) : asideTitle(item),
			status: threadStatusFor(derived, item.id),
			tucked: !item.automationStep && (!!item.sideClosedAt || item.sideKind === "btw"),
			ts: item.ts,
			stepId: item.automationStep?.stepId,
		}))
	const byId = new Map(history.map((item) => [item.id, item]))
	const agents: AgentRow[] = subagents.map((row) => ({
		id: row.id,
		kind: "subagent",
		title: row.title,
		status: row.status,
		tucked: false,
		ts: byId.get(row.id)?.ts ?? 0,
		access: row.access,
		previewOnly: row.previewOnly,
		parentTaskId: row.parentTaskId,
		cost: row.cost,
		toolCalls: row.toolCalls,
		tokens: row.tokens,
	}))
	return [...sides, ...agents].sort((a, b) => b.ts - a.ts)
}

/**
 * Rows in list order, with the threads of one automation step (threads that run together) moved next to
 * the first of them. Each group of two or more is returned as one entry so the panel can show them together.
 */
export function groupStepRows(rows: readonly AgentRow[]): (AgentRow | { stepId: string; rows: AgentRow[] })[] {
	const byStep = new Map<string, AgentRow[]>()
	for (const row of rows) {
		if (row.kind === "step" && row.stepId) byStep.set(row.stepId, [...(byStep.get(row.stepId) ?? []), row])
	}
	const out: (AgentRow | { stepId: string; rows: AgentRow[] })[] = []
	const placed = new Set<string>()
	for (const row of rows) {
		const group = row.kind === "step" && row.stepId ? byStep.get(row.stepId) : undefined
		if (!group || group.length < 2) {
			out.push(row)
			continue
		}
		if (placed.has(row.stepId!)) continue
		placed.add(row.stepId!)
		out.push({ stepId: row.stepId!, rows: group })
	}
	return out
}

export function isLiveAgent(row: AgentRow): boolean {
	return row.status === "running" || row.status === "waiting" || row.status === "subagents"
}

/** How many finished rows show before "Show N more". */
export const RECENT_FINISHED = 3

/**
 * What the Agents section lists up front: everything live, then the most recent finished
 * ones. Older finished rows, closed side threads and side questions wait behind "Show more".
 */
export function splitAgentRows(rows: readonly AgentRow[]): { shown: AgentRow[]; more: AgentRow[] } {
	const live = rows.filter((row) => isLiveAgent(row) && !row.tucked)
	const finished = rows.filter((row) => !isLiveAgent(row) && !row.tucked)
	const tucked = rows.filter((row) => row.tucked)
	return {
		shown: [...live, ...finished.slice(0, RECENT_FINISHED)],
		more: [...finished.slice(RECENT_FINISHED), ...tucked],
	}
}

/** "412k", "1m", "950": token counts the way the context bar reads them. */
export function shortTokens(count: number): string {
	if (count >= 1_000_000) return `${Number((count / 1_000_000).toFixed(count % 1_000_000 === 0 ? 0 : 1))}m`
	if (count >= 1_000) return `${Math.round(count / 1_000)}k`
	return String(Math.round(count))
}
