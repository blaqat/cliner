/**
 * Syntax colors for a fenced code block in the styled source layer, from the
 * same highlighter the chat uses (rehype-highlight). Each body line comes back
 * as HTML whose text is exactly that line: the layer must draw every
 * character once, in order, or the caret drifts.
 */

import rehypeHighlight from "rehype-highlight"
import { unified } from "unified"
import "../common/codeblock-parser.css"

const processor = unified().use(rehypeHighlight)
type Root = Parameters<ReturnType<typeof rehypeHighlight>>[0]
type Element = Extract<Root["children"][number], { type: "element" }>

// Big blocks stay plain: highlighting runs on each keystroke inside the block.
const MAX_LINES = 1500
const MAX_CHARS = 64 * 1024
const MAX_CACHE = 64

function escapeHtml(text: string): string {
	return text.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"))
}

/** The language a fence's info string names, as the chat reads it ("file.ts" → "ts"). Empty when none. */
export function fenceLanguage(fenceLine: string): string {
	const info = /^ {0,3}(?:`{3,}|~{3,})\s*([^\s`]*)/.exec(fenceLine)?.[1] ?? ""
	const lang = info.includes(".") ? (info.split(".").pop() ?? "") : info
	return lang.toLowerCase()
}

/**
 * Each line's HTML: hljs token spans around escaped text. Undefined when the
 * language is unknown, the block is too big, or anything doesn't add up.
 */
export function highlightFenceBody(lines: string[], lang: string): string[] | undefined {
	if (!lang || lines.length === 0 || lines.length > MAX_LINES) return undefined
	const source = lines.join("\n")
	if (source.length > MAX_CHARS) return undefined
	const code: Element = {
		type: "element",
		tagName: "code",
		properties: { className: [`language-${lang}`] },
		children: [{ type: "text", value: source }],
	}
	const tree: Root = { type: "root", children: [{ type: "element", tagName: "pre", properties: {}, children: [code] }] }
	try {
		processor.runSync(tree)
	} catch {
		return undefined
	}
	// No token spans: an unknown language (rehype-highlight leaves it as is) or nothing to color.
	if (!code.children.some((child) => child.type === "element")) return undefined

	const html: string[] = [""]
	const plain: string[] = [""]
	const visit = (node: Element["children"][number], classes: string[]) => {
		if (node.type === "text") {
			for (const [index, part] of node.value.split("\n").entries()) {
				if (index) {
					html.push("")
					plain.push("")
				}
				if (!part) continue
				const escaped = escapeHtml(part)
				html[html.length - 1] += classes.reduceRight((inner, cls) => `<span class="${cls}">${inner}</span>`, escaped)
				plain[plain.length - 1] += part
			}
		} else if (node.type === "element") {
			const own = node.properties.className
			const name = Array.isArray(own) ? own.filter((c): c is string => typeof c === "string").join(" ") : ""
			// Only hljs class names reach the page.
			const safe = name
				.split(" ")
				.filter((c) => /^hljs-[\w-]+$|^[a-z]+_+$/.test(c))
				.join(" ")
			const nested = safe ? [...classes, safe] : classes
			for (const child of node.children) visit(child, nested)
		}
	}
	for (const node of code.children) visit(node, [])
	if (html.length !== lines.length || plain.some((text, i) => text !== lines[i])) return undefined
	return html
}

const cache = new Map<string, string[] | undefined>()

/** `highlightFenceBody`, cached per block so typing elsewhere never re-highlights it. */
export function highlightFenceBodyCached(lines: string[], lang: string): string[] | undefined {
	const key = `${lang}\u0000${lines.join("\n")}`
	if (cache.has(key)) return cache.get(key)
	const result = highlightFenceBody(lines, lang)
	if (cache.size >= MAX_CACHE) cache.clear()
	cache.set(key, result)
	return result
}
