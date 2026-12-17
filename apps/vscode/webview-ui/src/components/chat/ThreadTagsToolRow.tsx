import type { ClineSayTool } from "@shared/ExtensionMessage"

/** Immediate thread metadata edits, shown in the same compact style as notebook calls. */
export function ThreadTagsToolRow({ tool }: { tool: ClineSayTool }) {
	const add = [...new Set(tool.threadTagAdd ?? [])]
	const remove = [...new Set(tool.threadTagRemove ?? [])]
	return (
		<div
			className="flex flex-wrap items-center gap-1.5 rounded-xs border border-editor-group-border bg-code px-2.5 py-1.5 text-xs"
			data-testid="thread-tags-tool-row"
			title={tool.threadTagError}>
			<i aria-hidden className="codicon codicon-tag text-description" />
			{tool.threadTagError ? (
				<span>Couldn't update thread tags: {tool.threadTagError}</span>
			) : (
				<>
					{!!add.length && (
						<>
							<span>{tool.threadTagPending ? "Tagging this thread:" : "Tagged this thread:"}</span>
							{add.map((value) => (
								<code key={`add:${value}`}>{value}</code>
							))}
						</>
					)}
					{!!remove.length && (
						<>
							<span>{tool.threadTagPending ? "Removing from this thread:" : "Removed from this thread:"}</span>
							{remove.map((value) => (
								<code key={`remove:${value}`}>{value}</code>
							))}
						</>
					)}
				</>
			)}
		</div>
	)
}
