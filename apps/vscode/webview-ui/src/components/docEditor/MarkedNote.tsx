import type { NotebookDiffLine } from "@shared/task-groups"
import { useMemo } from "react"
import MarkdownBlock from "@/components/common/MarkdownBlock"
import { cn } from "@/lib/utils"
import { addedLineNumbers, noteBlocks } from "./noteBlocks"

const MARKED_CLASS = "border-(--vscode-gitDecoration-addedResourceForeground) bg-(--vscode-diffEditor-insertedTextBackground)"

/** Render the full Markdown file and mark blocks that contain added lines. */
export function MarkedNote({ content, diff, markAll }: { content: string; diff: NotebookDiffLine[]; markAll?: boolean }) {
	const blocks = useMemo(() => noteBlocks(content, addedLineNumbers(diff)), [content, diff])
	return (
		<div className="flex flex-col" data-testid="marked-note">
			{blocks.map((block, index) => (
				<div
					className={cn(
						"min-w-0 border-0 border-l-2 border-solid border-transparent pl-2 [&_.inline-markdown-block_p:last-child]:mb-1",
						(block.marked || markAll) && MARKED_CLASS,
					)}
					data-marked={block.marked || markAll || undefined}
					key={index}>
					<MarkdownBlock markdown={block.raw} />
				</div>
			))}
		</div>
	)
}

/** Show an entire script or automation file with its changed lines marked. */
export function MarkedCode({ content, diff }: { content: string; diff: NotebookDiffLine[] }) {
	const added = addedLineNumbers(diff)
	return (
		<pre className="m-0 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap" data-testid="marked-code">
			<code>
				{content
					.replace(/\r\n?/g, "\n")
					.split("\n")
					.map((line, index) => (
						<span
							className={cn(
								"block border-0 border-l-2 border-solid border-transparent pl-2",
								added.has(index) && MARKED_CLASS,
							)}
							data-marked={added.has(index) || undefined}
							key={index}>
							{line || " "}
						</span>
					))}
			</code>
		</pre>
	)
}
