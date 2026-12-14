/** One file a response changed, as the strip at the end of that response lists it. */
export interface TurnFile {
	/** Shown path: workspace-relative, with the module for mm workspaces. */
	path: string
	added: number
	removed: number
	status: "added" | "modified" | "deleted"
	/** Binary contents: no line counts. */
	binary?: boolean
	countsUnavailable?: "large" | "complex"
}

/** The files one response changed, keyed by the user message that started it. */
export interface TurnFiles {
	/** ts of the user message (task or follow-up) that started the response. */
	ts: number
	files: TurnFile[]
}

/** getTurnFiles: every response of the thread, in order, including ones that changed nothing. */
export interface TurnFilesResult {
	taskId: string
	turns: TurnFiles[]
}

/** openTurnFileDiff: one file of a response, or all of them when `path` is left out. */
export interface TurnFileDiffRequest {
	taskId: string
	ts: number
	path?: string
}
