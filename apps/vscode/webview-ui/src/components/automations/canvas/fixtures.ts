import type { AutomationDefinition } from "@shared/automations"

/**
 * "Ship tickets": every shape the canvas draws. A step with a declared output, For each over it, a
 * Threads together picked from by an Ask you, and a review whose typed answers go back to Build.
 * Shared by the canvas tests and the preview page.
 */
export function shipTickets(): AutomationDefinition {
	return {
		name: "ship-tickets",
		title: "Ship tickets",
		description: "Plan, pick and build each ticket",
		arguments: [{ name: "tickets", kind: "text", required: true, description: "Ticket keys, one per line" }],
		output: "{{steps.build}}",
		steps: [
			{
				kind: "thread",
				id: "triage",
				title: "Triage",
				prompt: "Sort {{tickets}} by risk.",
				model: "",
				level: "",
				mode: "ask",
				worktree: false,
				outputs: [{ name: "list", description: "The tickets to do, one per line" }],
			},
			{
				kind: "each",
				id: "each",
				title: "For each item",
				items: "{{steps.triage.list}}",
				ticket: "{{item}}",
				newTaskTitle: "",
				atOnce: 3,
			},
			{
				kind: "thread",
				id: "research",
				title: "Research {{item}}",
				prompt: "Read {{item}} and the code it touches.",
				model: "Sonnet 5.5",
				level: "medium",
				mode: "ask",
				worktree: false,
			},
			{
				kind: "together",
				id: "plan",
				title: "Plan",
				prompt: "Plan a fix for {{item}} using:\n\n{{steps.research}}",
				threads: [
					{ id: "plan-a", title: "Plan A", prompt: "", model: "Opus 5.5", level: "high", mode: "ask", worktree: false },
					{ id: "plan-b", title: "Plan B", prompt: "", model: "GPT-6.1", level: "high", mode: "ask", worktree: false },
				],
			},
			{
				kind: "checkpoint",
				id: "pick",
				title: "Pick a plan",
				question: "Which plan should Build use?",
				choicesFrom: "plan",
				choices: [],
			},
			{
				kind: "thread",
				id: "build",
				title: "Build {{item}}",
				prompt: "Build this plan:\n\n{{steps.pick}}",
				model: "",
				level: "",
				mode: "act",
				worktree: false,
				worktreeScope: "task",
			},
			{
				kind: "checkpoint",
				id: "review",
				title: "Review the build",
				question: "Ship it, or say what to change.",
				choicesFrom: "",
				choices: ["Ship it"],
				replyTo: "build",
			},
		],
	}
}
