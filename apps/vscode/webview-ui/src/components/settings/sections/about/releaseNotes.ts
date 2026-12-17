// Bundled release notes for Settings > About > What's new. Newest first; nothing is fetched at runtime.
// Test builds roll up into the release they lead to until that release is called.

export interface ReleaseNote {
	/** Stable id for test ids and keys, e.g. "release-2". */
	id: string
	/** Shown as the heading, e.g. "Release 2". */
	title: string
	/** Builds this entry covers, e.g. "test builds fork.24–25". */
	builds?: string
	/** ISO date of the release, or of the latest build while it is still in test. */
	date?: string
	/** A flat list, for releases written before notes were grouped by feature. */
	notes?: string[]
	/** Notes grouped by feature, each under its own heading, in the order they show. */
	features?: ReleaseFeature[]
}

/** One feature's notes in a release, shown under its heading. */
export interface ReleaseFeature {
	/** Shown as the group's heading, e.g. "Automations". */
	heading: string
	notes: string[]
}

export const RELEASE_NOTES: ReleaseNote[] = [
	{
		id: "release-4",
		title: "Release 4",
		builds: "fork.64–97",
		date: "2026-12-17",
		features: [
			{
				heading: "Skillsets and Cline proposals",
				notes: [
					"Export and import rules, hooks, skills, workflows and automations as a skillset",
					"Cline proposes skills, workflows, rules, hooks and automations; edit and keep what you want",
				],
			},
			{
				heading: "Automations",
				notes: [
					"Build automations on a canvas of steps, or describe one and Cline drafts it",
					"Steps include prompt threads, Ask you, For each, and ticket tasks",
					"Scripts are gone. Run automations from one VS Code window at a time",
					"Pause, resume, stop, retry and settle runs",
				],
			},
			{
				heading: "Panes",
				notes: [
					"Up to four panes, side by side or stacked, each with a thread, task or note",
					"Focused pane has a border; drag headers to rearrange",
					"Right-click a thread, tab or automation step for Open in new pane",
					"The focused thread is dashed on tabs with a bar on rows; threads open elsewhere are solid",
					"Tasks open in another pane are marked in the list too",
				],
			},
			{
				heading: "Chat, composer and minimap",
				notes: [
					"Each reply ends with the files it changed; click one for its diff",
					"The pinned prompt at the top follows the reply you're reading and stays short",
					"Composer styles markdown as you type with faint markers",
					"Minimap lines take their blocks' colors; hover says You: or Agent:, click to jump",
				],
			},
			{
				heading: "This thread panel, /side and /btw",
				notes: [
					"This thread shows the thread's folder, branch, changes, side threads, agents, notes and cost",
					"Threads outside this workspace show a yellow folder tag",
					"/btw asks a side question you can keep as a side thread",
					"/side opens a side thread in a new pane",
				],
			},
			{
				heading: "Faster and worktrees",
				notes: [
					"Threads open in about a tenth of a second, and switching no longer stalls",
					"Task worktrees shared across threads; mm submodules and nested ones work",
					"Delete task removes a task and all its threads after listing what's lost",
				],
			},
			{
				heading: "Notes, walkthroughs and About you",
				notes: [
					"Review Cline's notes in one row per turn, and keep them in one click",
					"About you holds lasting facts every thread reads",
					"Ask why about lines, selections or notes",
					"Round up comments turns notes into PR comments tied to files and lines",
					"Cline can add or remove the thread's tags when a skill or walkthrough asks",
				],
			},
			{
				heading: "Models and MCP",
				notes: [
					"Easier connection setup: paste a URL or curl to fill the form",
					"Simpler Azure setup: keys, api-version and the model behind a deployment",
					"Anthropic models on Azure, including behind API Management, use Anthropic's format",
					"MCP tool images reach the model and show in chat",
				],
			},
			{
				heading: "Fixes",
				notes: [
					"Panes no longer flash, blank or redraw excessively when switching",
					"Proposals and changes stay in view; Escape collapses them",
					"Edits outside the thread's folder can be approved for the whole session",
					"Reasoning-only replies get a follow-up question, then an explanation",
					"Bumped to Cline 4.1.26, with GPT-6 on Azure and steadier long replies",
				],
			},
		],
	},
	{
		id: "release-3",
		title: "Release 3",
		builds: "fork.39–63",
		date: "2026-11-06",
		notes: [
			"Models replace Profiles; add connections, enter several IDs, share defaults, duplicate or turn models off",
			"Settings is seven pages with search, grouped rows and a Changed chip listing and resetting tweaks",
			"One model selector everywhere: model and level side by side, default set from the composer",
			"Gateways and Azure: one base URL serves many models, custom api-version, headers, and image/tool toggles",
			"Search filters by Threads, Messages, Notes or Tags, plus state, date range and #tag",
			"Subagents run alongside their parent; it keeps working and can message, check on or cancel them",
		],
	},
	{
		id: "release-2",
		title: "Release 2",
		builds: "fork.24–38",
		date: "2026-10-22",
		notes: [
			"Composer adds mentions, files, MCP and rule buttons, workspace picker, task pill, model and effort chips",
			"Models page for saved configurations, and Profiles for threads, subagents and text generation",
			"Notebook review of agent edits with history, and convert edits to rules, skills or workflows",
			"Context and cost card shows window fill, per-model cost, subagent cost and Compact",
			"Walkthroughs review changes stop by stop with notes, Generate, and J/K/R/N/Esc keys",
			"Per-thread git or mm worktrees with status menu, scripts with typed options and terminal env vars",
		],
	},
	{
		id: "release-1",
		title: "Release 1",
		builds: "fork.1–23",
		date: "2026-10-14",
		notes: [
			"Inbox home with Active and Settled, background chats, settle, asides, steer and interject",
			"Tasks group threads with a task page, shared notes and a wrap-up review",
			"Tags for tickets, branches and labels; threads inherit task tags; type branch:name",
			"Subagents open as full thread views with live progress, access levels, approvals and Stop",
			"Ask mode replaces Plan mode and cannot write files, even through the terminal",
			"Saved configurations with provider allowlist, per-chat model and effort, and OpenAI Compatible settings",
		],
	},
]
