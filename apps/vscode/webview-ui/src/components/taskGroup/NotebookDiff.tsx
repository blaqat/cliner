import type { NotebookDiffLine } from "@shared/task-groups"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { pairChangedLines } from "./wordDiff"

/**
 * A proposed change opened in a review row never takes over the chat: past about half
 * the window it scrolls on its own (the user asked for this cap, so it's the one nested
 * scroll region allowed there).
 */
export const PROPOSAL_BODY_CLASS = "max-h-[50vh] overflow-y-auto overscroll-contain"

const LINE_BACKGROUND = {
	add: "bg-[var(--vscode-diffEditor-insertedLineBackground,color-mix(in_srgb,var(--vscode-diffEditor-insertedTextBackground)_50%,transparent))]",
	remove: "bg-[var(--vscode-diffEditor-removedLineBackground,color-mix(in_srgb,var(--vscode-diffEditor-removedTextBackground)_50%,transparent))]",
}
const WORD_BACKGROUND = {
	add: "bg-(--vscode-diffEditor-insertedTextBackground)",
	remove: "bg-(--vscode-diffEditor-removedTextBackground)",
}

/** Render every line, including the context stored by older proposals. */
export function NotebookDiff({ lines, jumpToChange = false }: { lines: NotebookDiffLine[]; jumpToChange?: boolean }) {
	const root = useRef<HTMLDivElement>(null)
	const toolbar = useRef<HTMLDivElement>(null)
	const [current, setCurrent] = useState(0)
	const words = useMemo(() => pairChangedLines(lines), [lines])
	const changes = useMemo(
		() =>
			lines.flatMap((line, index) => {
				const previous = lines[index - 1]?.kind
				return (line.kind === "add" || line.kind === "remove") && previous !== "add" && previous !== "remove"
					? [index]
					: []
			}),
		[lines],
	)

	useLayoutEffect(() => setCurrent(0), [changes])
	useLayoutEffect(() => {
		if (!jumpToChange || !changes.length) return
		const scroll = root.current?.closest<HTMLElement>("[data-proposal-scroll]")
		const row = root.current?.querySelector(`[data-diff-line="${changes[current] ?? changes[0]}"]`)
		if (!scroll || !row) return
		scroll.scrollTop +=
			row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - (toolbar.current?.offsetHeight ?? 0)
	}, [changes, current, jumpToChange])

	return (
		<div
			aria-label="Changes"
			className="rounded-xs border border-solid border-editor-group-border bg-(--vscode-editor-background) py-0.5 font-mono text-[11px] leading-5"
			data-testid="notebook-diff"
			ref={root}
			role="group">
			{!changes.length && <p className="m-0 px-1 py-1 text-[11px] text-description">No changes to the text.</p>}
			{jumpToChange && changes.length > 1 && (
				<div
					className="sticky top-0 z-10 flex flex-wrap items-center gap-1 border-0 border-b border-solid border-editor-group-border bg-(--vscode-editor-background) px-1 py-1 font-sans"
					ref={toolbar}>
					<Button disabled={current <= 0} onClick={() => setCurrent(current - 1)} size="xs" variant="secondary">
						Previous change
					</Button>
					<Button
						disabled={current >= changes.length - 1}
						onClick={() => setCurrent(current + 1)}
						size="xs"
						variant="secondary">
						Next change
					</Button>
					<span aria-live="polite" className="text-description">
						{current + 1} of {changes.length}
					</span>
				</div>
			)}
			{lines.map((line, index) => {
				const kind = line.kind === "add" || line.kind === "remove" ? line.kind : undefined
				const parts = words.get(index)
				return line.text.split("\n").map((text, row) => (
					<div
						className={cn("flex whitespace-pre-wrap break-words", kind && LINE_BACKGROUND[kind])}
						data-diff-line={row === 0 ? index : undefined}
						data-kind={line.kind === "collapsed" ? "context" : line.kind}
						key={`${index}-${row}`}>
						<span
							aria-hidden
							className={cn(
								"w-4 shrink-0 select-none text-center",
								kind === "add"
									? "text-(--vscode-gitDecoration-addedResourceForeground)"
									: kind === "remove"
										? "text-(--vscode-gitDecoration-deletedResourceForeground)"
										: "text-description",
							)}>
							{kind === "add" ? "+" : kind === "remove" ? "−" : ""}
						</span>
						<span className="min-w-0 flex-1 pr-2">
							{kind && <span className="sr-only">{kind === "add" ? "Added: " : "Removed: "}</span>}
							{parts && kind
								? parts.map((part, partIndex) =>
										part.changed ? (
											<mark
												className={cn("rounded-[2px] text-inherit", WORD_BACKGROUND[kind])}
												key={partIndex}>
												{part.text}
											</mark>
										) : (
											part.text
										),
									)
								: text || " "}
						</span>
					</div>
				))
			})}
		</div>
	)
}
