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
		builds: "test builds fork.64–92",
		date: "2026-12-14",
		features: [
			{
				heading: "Skillsets",
				notes: [
					"Share rules, hooks, skills, workflows and automations as one .skillset.zip with Export skillset, at the bottom of Rules & workflows, picked by search and kind",
					"Add one with Import skillset, or hold Shift and drop it on Cline. New items arrive switched off, hooks are marked Runs code, and Remove all takes a set back out",
					"A name that's already taken asks what to do: Keep both (the new one becomes name-2), Replace, or Skip",
					"The Skills, Workflows, Rules and Automations lists mark items that share a name across places, with Keep this one and Rename…",
				],
			},
			{
				heading: "Cline proposes skills, workflows, rules, hooks and automations",
				notes: [
					"Make a skill: ask, type /skill, or pick Make a skill… from a thread's ⋯ menu. The draft lands in the turn's review row to edit and Keep",
					"Cline can propose new or changed rules, hooks and automations there too. A hook stays off unless you pick Keep and turn on; an automation that isn't valid can't be kept and says why",
					"A proposed change shows the full diff with nothing folded. Next and Previous move between changes, and Keep leaves the rest of the file byte for byte",
				],
			},
			{
				heading: "Automations",
				notes: [
					"Build one on a canvas of connected steps, or describe it and Cline drafts it. Start it with /name. They replace Scripts, which are gone: files in .clinerules/scripts are no longer offered as tools",
					"Steps: prompt threads with their own models, threads that run together, Ask you, For each, and find or open a task for a ticket",
					"A run is one thread in your list, with a pill per step and its step threads under it. It pauses, resumes after a restart, stops, retries from any step, settles and stashes like any thread. Run and control automations from one VS Code window at a time",
					"Arguments are chips in the composer (Tab between them), and text under them is the run's context. A ticket argument fills itself from the thread's or task's tags, or the chip says why it can't",
					"Steps can name outputs that later steps use ({{steps.research.plan}}), and Change with a prompt… shows its edit as a diff to Keep or Drop",
					"Threads that run together show as one group under their step: in the run, in the thread list and in This thread",
					"Automations open in the MCP and Rules panel like skills and workflows, with a full page and full screen. Back goes to the tab, then to where you were",
					"The automations chip by the composer shows what's running, what needs you and what failed, and clears failed runs one at a time or all at once",
				],
			},
			{
				heading: "Faster",
				notes: [
					"Opening a thread takes about a tenth of a second instead of up to a second, and always matches what's saved",
					"Switching threads no longer re-reads your whole history or waits for git, which was slow on Windows",
					"Long threads open at their latest messages with Load earlier messages at the top. Costs, the minimap and jumps still cover the whole thread",
					"Settling or stashing a whole task is instant, and ＋ always takes you home at once",
				],
			},
			{
				heading: "Chat",
				notes: [
					"Each response ends with the files it changed, with lines added and removed. Click one for its diff, or Open all",
					"Panes: up to 4 side by side or stacked, each with its own thread, task or note page. The focused pane has a border; the others stay live, and clicking into one (or sending, or approving there) focuses it. Drag a pane's header to move it, or use its ⋯ menu. With panes, This thread floats over the focused pane, and only the top-left pane shows the thread-list button",
					"Open in new pane is on the right-click menu of threads, tabs, a chat's thread tabs, an automation's step threads, tasks, subagents and notes",
					"With panes, a thread open in another pane is marked in lists and tabs (a dashed border on a tab, a bar on a row), apart from the focused one in blue and threads no pane shows",
					"The pinned prompt at the top is the prompt of the reply you're reading, shown with its markdown",
				],
			},
			{
				heading: "Markdown in the composer",
				notes: [
					"The composer styles markdown as you type, with its markers faint. What's sent is exactly what you typed",
					"Fenced code in the composer is syntax highlighted",
					"Your sent messages show as markdown too. Mentions, quotes, copy, edit and search still work",
					"The rule, workflow, skill and note editors style markdown the same way",
				],
			},
			{
				heading: "Minimap",
				notes: [
					"One line per turn on the chat's left edge. Hover to preview, click to jump, scroll over it to scroll the chat",
					"No line between the strips, and a narrower gutter gives the chat more room",
					"The chat follows a streaming reply instead of catching up when it ends",
				],
			},
			{
				heading: "This thread panel",
				notes: [
					"The note button in the thread header opens it: the working folder, branch and changes, side threads, agents, notes, and context and cost. It sits beside the chat when there's room, over it when there isn't. Choose which sections show",
					"Side threads have their own section. The header's subagents button is gone: Stop, Stop all and each subagent's usage are here, and the panel button counts running subagents",
					"A thread working outside this workspace shows its yellow folder tag here. While the panel is closed, a dot on its button keeps that in sight",
					"Settings › Layout › Top bar picks which buttons show above the Cline view. Customize and Account start hidden, and hidden ones stay in the Command Palette",
				],
			},
			{
				heading: "Workspaces and worktrees",
				notes: [
					"A task can own one worktree that all its threads share. A thread can still take its own for a separate attempt",
					"mm workspaces with git submodules work, nested ones included, and a folder with .mm.json or .mmrc offers Use mm",
					"Worktrees work on Windows when VS Code and git spell the drive letter differently",
					"Removing a worktree, settling, deleting a task and mm free warn about branches, stashes or commits that exist nowhere else",
					"⋯ › Delete task… deletes a task with all its threads, after listing what stops and what's lost",
				],
			},
			{
				heading: "/side and /btw",
				notes: [
					"/side opens a side thread in a new pane when there’s room, or in the current view in Classic or a narrow layout. /btw asks a side question above the composer that you can keep as a side thread",
					"Both work while the thread is busy, whichever send key you use",
					"A side thread can read the main thread and send it a note, and Wrap up drafts one for you",
				],
			},
			{
				heading: "Notes and About you",
				notes: [
					"One review row per turn for notes, About you and skills, with one-click Keep",
					"About you holds lasting things about you that every thread reads",
					"Work notes in a thread outside a task offer to file it into one",
					"A Preview / Edit editor for notes, rules, workflows and skills",
					"Thread lists show each thread's tags under its title, and new titles say what the thread is about",
				],
			},
			{
				heading: "Walkthroughs",
				notes: [
					"Ask why about any lines: hover a line, select lines, turn a line note into a question, or ask about one of Cline's review notes. The answer shows under them and can continue as a side thread",
					"Update from chat revises the same walkthrough from what you discussed, keeps your notes where they still fit, and marks what changed",
					"Round up comments turns notes and Ask why threads into PR comments, each tied to a file and lines. Edit, drop or add them; Post asks the thread to post them, and nothing posts without you",
				],
			},
			{
				heading: "Models",
				notes: [
					"Each connection shows what it sends. Pasting a URL or curl fills the form, and picking the OpenAI model behind a deployment fills its prices and limits",
					"Edit connection and Add models sit above a connection's models. Model defaults fold into the connection, and the Azure api-version shows when it applies",
					"No API type to pick: OpenAI and Azure connections use Responses, and other servers (DeepSeek, Gemini, Mistral, Ollama, LM Studio) use Chat, decided by the base URL. Base URLs are trimmed to what Cline needs, and an Azure API version too old for Responses is moved up",
					"Temperature is hidden for reasoning models, and verbosity comes first in a model's More",
				],
			},
			{
				heading: "MCP",
				notes: [
					"When a McpServerStart hook starts a server, Cline tries again after 1, 3 and 7 seconds before showing an error",
					"Changing MCP settings no longer restarts the servers you didn't change",
					"The MCP and Rules panel, and anything opened in it, has a full-screen button",
					"An image an MCP tool returns reaches the model as an image, and shows in the chat",
				],
			},
			{
				heading: "Fixes",
				notes: [
					"Opening a proposal, a change or a note in the chat keeps it in view instead of scrolling it away, and Escape collapses it again",
					"Edits outside the thread's folder can be approved for the rest of the session, with Turn off in the chat",
					"Picking a note in search opens its note page",
					"Copying a reply that is just a code block copies the code without the ``` fences",
					"The Preview / Edit switch's labels are centered",
					"⌘S (stash) and ⌘K (search) work while the composer has focus",
					"Switching panes no longer sends a task page Home, blanks a pane, or swaps a subagent pane's look; an open Rules & workflows panel no longer keeps every pane re-rendering",
					"Switching panes sends only what changed (about 6 KB instead of 1.8 MB) and redraws only the two panes involved",
					"Panes on task threads that proposed or wrote notes no longer flash when you click between them",
					"A prompt you send after switching Ask/Act no longer comes back into the composer, and quotes and message tags go along when the switch sends it",
					"Azure keys reach the model list and connection test, and API Management keys can go in their own header",
					"A reply that comes back as reasoning only is asked for its answer once, then explained instead of ending silently",
					"A retried or cut-off reply no longer leaves Thinking open or repeats it, and <think> tags show as Thinking",
					"An edit whose real location is outside the thread's folder, such as through a symlink, always asks",
					"Subagent cost is counted once per batch",
					"Worktree settings show again in Settings › Tools",
					"Accepting notes never fails on an older card",
					"A skills folder holding a stray file such as .DS_Store no longer breaks Cline's skill tools",
					"Threads working in the background no longer open files in your editor",
					"A one-line change to a file with Windows line endings or front matter no longer shows as the whole file replaced",
					"The task and thread ⋯ menus say why an item is unavailable",
					"Bumped to Cline 4.1.26, which brings GPT-6 on Azure and OpenAI-compatible endpoints and steadier long replies",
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
			"Models replace Profiles, and your saved setups move over on their own: add a connection and it saves itself, enter several model IDs at once or tick them, share defaults across a connection, duplicate a model or turn one off. Every provider is offered, and removing a model or connection is one confirmation",
			"Settings is seven short pages (Models, Agent, Subagents, Tools, Layout, Data & privacy, About) with one search, roomier rows in outlined groups, and a Changed chip that lists and resets what isn't the default",
			"One model selector everywhere: model and level side by side, a click switches at once, with Make this the default in the composer's menu. Background text has its own model, and Subagents have one page for their model, level, cap, access and whether they can block the parent",
			"Gateways and Azure: one base URL can serve many models, an API version you set goes on every request, a blank temperature sends none, and custom headers stay as text unless you lock one. Images and tools are Yes or No, and No unless the catalog knows the model, and OpenAI's built-in tools only go to OpenAI's own servers",
			"One view (beta, Settings › Layout): your threads beside the chat or as tabs across the top, with status, the last line and in-place search",
			"Search chooses what to look in: Threads, Messages, Notes or Tags, plus state and a date range in one view. Typing #tag filters by tag",
			"Simpler composer: the buttons sit inside the box, Ask/Act is a sliding switch, and one menu holds models and efforts with the auto-approvals as icon tiles. While a turn runs, the button steers and interject is keys only. New chats pick the workspace and task under the composer",
			"Subagents run alongside their parent: it keeps working, can message, check on or cancel them, and gets their results as they land. Your messages and Stop no longer cancel them, and they can't start subagents of their own",
			"Stash threads and tasks you'll come back to, and a row's Stash and Settle replace its time. Home orders by your last message, and thread lists name the folder of a thread running outside what's open",
			"Walkthroughs can include Cline's review notes (Fix, Reply or Dismiss each one), diffs are syntax highlighted, and in one view a walkthrough keeps your list beside it",
			"MCP servers and Rules & workflows open from the title bar, and Layout is a picture to pick",
			"Fixes: your models and settings no longer disappear when main Cline is installed too, because this build keeps its own copy; Send no longer stays locked after a very quick reply; Ask/Act always switches and only sending needs a model; a thread whose model was removed uses your default; ticket numbers in a first message become tags; deleting the thread you're in goes back to its task or home; Reset removes saved keys and sign-ins; walkthroughs on Windows show only real edits",
		],
	},
	{
		id: "release-2",
		title: "Release 2",
		builds: "fork.24–38",
		date: "2026-10-22",
		notes: [
			"Composer: ＋ for mentions and files, MCP and rules/scripts buttons beside it, a workspace button (your workspace or a worktree, with a link to set worktrees up) and a task pill, separate model and effort chips, the approvals shield and a context ring; every composer menu scrolls in a short window",
			"Models page for saved configurations, and Profiles (a model and an effort under a name) for threads, subagents and text generation",
			"Notebook review of agent edits, a history page, and Convert to rule, skill or workflow; # notes, thread: mentions and message links as context",
			"Context and cost card: how full the window is with the auto-compact point, cost per model and for subagents, and Compact; the Compact pill stays as an icon on narrow rows",
			"Search shows when each result was last active, labels messages You or Agent with a From filter, and lists message matches after tasks, threads and notes",
			"Walkthroughs: review a thread's changes stop by stop with notes, optional Generate, and Open walkthrough on finished turns; the agent can also write one for changes that aren't local, like a GitLab merge request",
			"Walkthrough notes inside the diff (what the agent said before each edit, or Generate's why-notes), notes on any selection like quoting a message, reviewed stops fold as you go, and J/K/R/N/Esc keys",
			"Scripts with typed options, per-thread worktrees (git or mm) whose menu says where the changes stand and copies them or switches your workspace to the branch, and terminal environment variables, .env and PATH for every command",
			"Asides group under the aside they came from; a task's name lives in the breadcrumb; links in a sent message open the linked message",
			"Toasts for background threads, Back history, Settle all on tasks or any one thread from home or the task page (active threads listed first), a waiting-on-subagents status, and ⌘K search / ⌘S stash while Cline is focused",
			"Fixes: no more endless Thinking… (Responses streams end on completion, Escape no longer cancels, a watchdog flags stuck turns); finished threads stay done after reload; every History thread shows in the inbox; asides follow their thread into a task; settings writes and the prompt stash are safe across windows; shortcuts follow the OS you're on",
		],
	},
	{
		id: "release-1",
		title: "Release 1",
		builds: "fork.1–23",
		date: "2026-10-14",
		notes: [
			"Inbox home with Active and Settled, background chats, settle, asides, steer and interject; threads strip and minimap",
			"Tasks and the notebook: tasks group threads, a task page, notes shared by every thread in a task, and a wrap-up review",
			"Tags: ticket, branch and label tags; threads inherit their task's tags; type branch:name",
			"Search across threads, tasks, notes and messages",
			"Subagents open as full thread views with live progress, access levels, approvals and Stop",
			"Ask mode replaces Plan mode and can't write files, even through the terminal; /ask and /act anywhere in a message",
			"Saved configurations with a provider allowlist; per-chat model and effort; full OpenAI Compatible settings, including Azure and the Responses API",
			"Context ring with cost and an approvals menu; quotes as inline tags; every workflow in a message expands",
			"McpServerStart hooks; open chats pick up MCP changes; hooks no longer run every turn",
			"Shortcuts use Ctrl on Windows and Linux",
			"Installs next to the Marketplace Cline as Cline (Fork)",
			"Fixes: large edits no longer freeze the UI, chat no longer jumps, inline images are capped, subagent token totals stay consistent",
		],
	},
]
