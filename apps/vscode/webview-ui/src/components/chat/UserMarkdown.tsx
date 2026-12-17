import { mentionRegexGlobal } from "@shared/context-mentions"
import { StringRequest } from "@shared/proto/cline/common"
import { type ComponentProps, memo, useMemo } from "react"
import ReactMarkdown from "react-markdown"
import rehypeHighlight from "rehype-highlight"
import remarkGfm from "remark-gfm"
import {
	InlineCodeWithFileCheck,
	PreWithCopyButton,
	remarkMarkPotentialFilePaths,
	remarkPreventBoldFilenames,
	remarkUrlToLink,
} from "@/components/common/markdownParts"
import UnsafeImage from "@/components/common/UnsafeImage"
import { cn } from "@/lib/utils"
import { FileServiceClient } from "@/services/grpc-client"
import { validateSlashCommand } from "@/utils/slash-commands"

/** A mention or the leading slash command: kept whole, so markdown never splits or restyles it. */
export interface UserAtom {
	kind: "mention" | "command"
	/** As typed, e.g. "@/src/a.ts" or "/newtask". */
	raw: string
}

// Private-use characters mean nothing to markdown, so a placeholder never changes how the rest parses.
const OPEN = ""
const CLOSE = ""
const PLACEHOLDER = /(\d+)/g

/**
 * Swaps mentions and a leading slash command for placeholders, so a path like
 * "@/src/__init__.py" can't turn into bold text. Mentions in code come back
 * as plain code text.
 */
export function protectAtoms(text: string): { source: string; atoms: UserAtom[] } {
	const atoms: UserAtom[] = []
	const hold = (kind: UserAtom["kind"], raw: string) => `${OPEN}${atoms.push({ kind, raw }) - 1}${CLOSE}`
	let source = text
	let prefix = ""
	// Only a known command at the very start counts, as in the composer.
	const command = /^(\s*)\/([a-zA-Z0-9_-]+)(?=\s|$)/.exec(source)
	if (command && validateSlashCommand(command[2]) === "full") {
		prefix = command[1] + hold("command", `/${command[2]}`)
		source = source.slice(command[0].length)
	}
	source = source.replace(mentionRegexGlobal, (raw: string, _path: string, offset: number, whole: string) => {
		// A mention runs to the next space, so "**@/a.ts**" or "`@/a.ts`" swallows the closing
		// marker. When the same marker opens right before the "@", it belongs to the markdown.
		const closing = /[*_~`]+$/.exec(raw)?.[0]
		if (closing && raw.length > closing.length + 1 && whole.slice(Math.max(0, offset - closing.length), offset) === closing) {
			return hold("mention", raw.slice(0, -closing.length)) + closing
		}
		return hold("mention", raw)
	})
	return { source: prefix + source, atoms }
}

const restore = (value: string, atoms: UserAtom[]) =>
	value.replace(PLACEHOLDER, (whole, index) => atoms[Number(index)]?.raw ?? whole)

/** Placeholders in text become atom nodes; anywhere else (code, URLs) they turn back into the raw text. */
function remarkUserAtoms(atoms: UserAtom[]) {
	return () => (tree: any) => {
		const walk = (node: any) => {
			if (!Array.isArray(node.children)) return
			const next: any[] = []
			for (const child of node.children) {
				// The user's text is never HTML: show it as typed.
				if (child.type === "html") {
					next.push({ type: "text", value: restore(child.value, atoms), position: child.position })
					continue
				}
				if (child.type === "text") {
					let last = 0
					for (const match of child.value.matchAll(PLACEHOLDER)) {
						const atom = atoms[Number(match[1])]
						if (!atom) continue
						if (match.index > last) next.push({ type: "text", value: child.value.slice(last, match.index) })
						next.push({
							type: "userAtom",
							data: {
								hName: "span",
								hProperties: { dataAtom: String(match[1]) },
								hChildren: [{ type: "text", value: atom.raw }],
							},
						})
						last = match.index + match[0].length
					}
					if (last === 0) next.push(child)
					else if (last < child.value.length) next.push({ type: "text", value: child.value.slice(last) })
					continue
				}
				for (const key of ["value", "url", "alt", "title"]) {
					if (typeof child[key] === "string") child[key] = restore(child[key], atoms)
				}
				walk(child)
				next.push(child)
			}
			node.children = next
		}
		walk(tree)
	}
}

/** A typed line break is a line break, as it was in the plain bubble. */
function remarkLineBreaks() {
	return (tree: any) => {
		const walk = (node: any) => {
			if (!Array.isArray(node.children)) return
			node.children = node.children.flatMap((child: any) => {
				if (child.type !== "text" || !child.value.includes("\n")) {
					walk(child)
					return [child]
				}
				return child.value
					.split("\n")
					.flatMap((part: string, index: number) => [
						...(index ? [{ type: "break" }] : []),
						...(part ? [{ type: "text", value: part }] : []),
					])
			})
		}
		walk(tree)
	}
}

function AtomSpan({ atom }: { atom: UserAtom }) {
	if (atom.kind === "command") return <span className="mention-context-highlight-with-shadow">{atom.raw}</span>
	return (
		<span
			className="mention-context-highlight-with-shadow cursor-pointer"
			data-user-mention=""
			onClick={(event) => {
				// Opening the file shouldn't also start editing the message.
				event.stopPropagation()
				FileServiceClient.openMention(StringRequest.create({ value: atom.raw.slice(1) }))
			}}>
			{atom.raw}
		</span>
	)
}

/**
 * A sent user message as rendered markdown: headings, lists, code blocks and
 * links like Cline's messages, with mentions and a leading command kept as
 * their highlighted chips. Display only; copy and edit use the raw text.
 */
export const UserMarkdown = memo(({ text, className }: { text: string; className?: string }) => {
	const { source, atoms } = useMemo(() => protectAtoms(text), [text])
	const remarkPlugins = useMemo(
		() => [
			remarkUserAtoms(atoms),
			[remarkGfm, { singleTilde: false }] as [typeof remarkGfm, { singleTilde: boolean }],
			remarkPreventBoldFilenames,
			remarkUrlToLink,
			remarkMarkPotentialFilePaths,
			remarkLineBreaks,
		],
		[atoms],
	)
	return (
		<div className={cn("inline-markdown-block user-markdown", className)} data-testid="user-markdown">
			<ReactMarkdown
				components={{
					pre: ({ node: _node, children, ...props }) => <PreWithCopyButton {...props}>{children}</PreWithCopyButton>,
					code: ({ node: _node, ...props }: ComponentProps<"code"> & { node?: unknown }) => (
						<InlineCodeWithFileCheck {...props} />
					),
					span: ({ node: _node, ...props }: ComponentProps<"span"> & { node?: unknown; "data-atom"?: string }) => {
						const index = props["data-atom"]
						const atom = index === undefined ? undefined : atoms[Number(index)]
						return atom ? <AtomSpan atom={atom} /> : <span {...props} />
					},
					img: ({ node: _node, ...props }) => <UnsafeImage {...props} />,
				}}
				rehypePlugins={[rehypeHighlight]}
				remarkPlugins={remarkPlugins as any}>
				{source}
			</ReactMarkdown>
		</div>
	)
})
UserMarkdown.displayName = "UserMarkdown"

// An image, "![alt](url)": on one line it's just its alt text, never an image or a blocked-image card.
const IMAGE = /!\[([^\]]*)\]\([^)]*\)/g

// Leading block markers: headings, quotes, list bullets and numbers, task boxes.
const BLOCK_MARKERS = /^(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/

/**
 * A user message as one line of markdown for a preview: line breaks become spaces and block
 * markers (headings, quotes, lists) drop away, so only inline styling (bold, code, links,
 * mentions, a leading command) remains. Code-block lines become inline code, images their alt text.
 */
export function oneLineMarkdown(text: string): string {
	const parts: string[] = []
	let fenced = false
	for (const raw of text.split("\n")) {
		if (/^\s*(?:```|~~~)/.test(raw)) {
			fenced = !fenced
			continue
		}
		const line = raw.trim()
		if (!line) continue
		if (fenced) {
			const tick = "`".repeat(Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length)) + 1)
			parts.push(`${tick} ${line} ${tick}`)
		} else {
			const text = line.replace(BLOCK_MARKERS, "").replace(IMAGE, "$1").trim()
			if (text) parts.push(text)
		}
	}
	return parts.join(" ")
}

/** A user message's first line of rendered markdown, cut off with an ellipsis. Display only, not clickable. */
export const UserMarkdownLine = memo(({ text, className }: { text: string; className?: string }) => {
	const line = useMemo(() => oneLineMarkdown(text), [text])
	return <UserMarkdown className={cn("user-markdown-line pointer-events-none", className)} text={line} />
})
UserMarkdownLine.displayName = "UserMarkdownLine"
