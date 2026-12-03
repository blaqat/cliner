/**
 * "Styled source" for the composer: markdown is styled in place while the
 * markers stay visible. This builds the HTML for the highlight layer that sits
 * behind the textarea. The textarea's own text is transparent, so the layer's
 * text is what you see; the caret, selection and wrapping still come from the
 * textarea. Every style here must leave glyph advances untouched (see the
 * `.ss-*` rules in main.css), or the caret drifts away from the text.
 *
 * It is display only: the textarea's value and what gets sent never change.
 */

import { mentionRegexGlobal } from "@shared/context-mentions"
import { slashCommandRegexGlobal } from "@/utils/slash-commands"
import { fenceLanguage, highlightFenceBodyCached } from "./fenceHighlight"

/** Colors a fence body: one HTML string per line, holding exactly that line's text. */
export type FenceHighlighter = (lines: string[], lang: string) => string[] | undefined

/** A range on one line that must keep its existing mention/command look. */
export interface TokenRange {
	start: number
	end: number
	kind: "mention" | "command"
}

/** Finds mentions and slash commands on one line. They win over markdown. */
export type TokenFinder = (line: string) => TokenRange[]

/**
 * The composer's mentions and slash commands, per line. `isCommand` says
 * whether a "/name" is a real command (only those are highlighted).
 */
export function makeTokenFinder(isCommand: (name: string) => boolean): TokenFinder {
	return (line) => {
		const out: TokenRange[] = []
		mentionRegexGlobal.lastIndex = 0
		for (const m of line.matchAll(mentionRegexGlobal)) {
			out.push({ start: m.index, end: m.index + m[0].length, kind: "mention" })
		}
		for (const m of line.matchAll(slashCommandRegexGlobal)) {
			const start = m.index + m[1].length
			const end = start + m[2].length
			if (out.some((t) => t.start < end && start < t.end)) continue
			if (isCommand(m[2].substring(1))) out.push({ start, end, kind: "command" })
		}
		return out
	}
}

// Per-character style flags.
const MARK = 1 // a markdown marker: shown faint
const BOLD = 1 << 1
const ITALIC = 1 << 2
const STRIKE = 1 << 3
const CODE = 1 << 4
const CODE_START = 1 << 5
const CODE_END = 1 << 6
const LINK = 1 << 7
const HEADING = 1 << 8
const LIST = 1 << 9 // a list bullet or number
const MENTION = 1 << 10
const COMMAND = 1 << 11

const FLAG_CLASSES: Array<[number, string]> = [
	[MARK, "ss-m"],
	[BOLD, "ss-b"],
	[ITALIC, "ss-i"],
	[STRIKE, "ss-s"],
	[CODE, "ss-c"],
	[CODE_START, "ss-cs"],
	[CODE_END, "ss-ce"],
	[LINK, "ss-a"],
	[HEADING, "ss-h"],
	[LIST, "ss-li"],
]

/** How a whole line is laid out. Fences are only recognized once closed. */
export type LineKind = "text" | "fence-open" | "fence-body" | "fence-close"

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
// Both need the space after the marker, so "#tag" or "-5" stays plain.
const HEADING_PREFIX = /^(#{1,6})[ \t]+/
const LIST_PREFIX = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)/
const TASK_BOX = /^\[[ xX]\](?=[ \t]|$)/
const RULE_LINE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const ESCAPABLE = /[!-/:-@[-`{-~]/
const PUNCT = /[!-/:-@[-`{-~\p{P}\p{S}]/u
const WHITESPACE = /\s/
const BARE_URL = /^https?:\/\/[^\s<>]+/
const URL_TRAILING_PUNCT = /[.,;:!?'")\]}*_~]+$/

function escapeHtml(text: string): string {
	return text.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"))
}

/** Marks which lines belong to closed fenced code blocks. */
export function classifyLines(lines: string[]): LineKind[] {
	const kinds: LineKind[] = lines.map(() => "text")
	let i = 0
	while (i < lines.length) {
		const open = FENCE_OPEN.exec(lines[i])
		// A backtick fence's info string can't hold a backtick.
		if (!open || (open[1][0] === "`" && open[2].includes("`"))) {
			i++
			continue
		}
		const fence = open[1]
		const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`)
		let end = -1
		for (let j = i + 1; j < lines.length; j++) {
			if (close.test(lines[j])) {
				end = j
				break
			}
		}
		// Unclosed: leave it plain so nothing below flips to code while typing.
		if (end === -1) {
			i++
			continue
		}
		kinds[i] = "fence-open"
		for (let j = i + 1; j < end; j++) kinds[j] = "fence-body"
		kinds[end] = "fence-close"
		i = end + 1
	}
	return kinds
}

function isWhitespaceAt(line: string, i: number): boolean {
	return i < 0 || i >= line.length || WHITESPACE.test(line[i])
}

function isPunctAt(line: string, i: number): boolean {
	return i >= 0 && i < line.length && PUNCT.test(line[i])
}

function isAlnumAt(line: string, i: number): boolean {
	return i >= 0 && i < line.length && /[\p{L}\p{N}]/u.test(line[i])
}

interface Delimiter {
	char: string
	pos: number
	len: number
	origLen: number
	canOpen: boolean
	canClose: boolean
}

function fill(flags: Uint16Array, from: number, to: number, flag: number) {
	for (let k = from; k < to; k++) flags[k] |= flag
}

/**
 * Styles inline markdown in `line[from, to)`. `atomEnd[i]` is the end of a
 * mention or command starting at i (0 when none); those are skipped whole.
 */
function styleInline(line: string, from: number, to: number, flags: Uint16Array, atomEnd: Uint32Array) {
	const delims: Delimiter[] = []
	let i = from
	while (i < to) {
		if (atomEnd[i]) {
			i = atomEnd[i]
			continue
		}
		const c = line[i]
		if (c === "\\" && i + 1 < to && ESCAPABLE.test(line[i + 1])) {
			flags[i] |= MARK
			i += 2
			continue
		}
		if (c === "`") {
			let n = 1
			while (i + n < to && line[i + n] === "`") n++
			const closeAt = findBacktickRun(line, i + n, to, n)
			if (closeAt === -1) {
				i += n
				continue
			}
			fill(flags, i, closeAt + n, CODE)
			fill(flags, i, i + n, MARK)
			fill(flags, closeAt, closeAt + n, MARK)
			flags[i] |= CODE_START
			flags[closeAt + n - 1] |= CODE_END
			i = closeAt + n
			continue
		}
		if (c === "[" || (c === "!" && line[i + 1] === "[")) {
			const end = tryLink(line, c === "!" ? i + 1 : i, to, flags, atomEnd)
			if (end !== -1) {
				if (c === "!") flags[i] |= MARK
				i = end
				continue
			}
			i++
			continue
		}
		if (c === "<") {
			const m = /^<(https?:\/\/[^\s<>]+)>/.exec(line.slice(i, to))
			if (m) {
				flags[i] |= MARK
				fill(flags, i + 1, i + m[0].length - 1, LINK)
				flags[i + m[0].length - 1] |= MARK
				i += m[0].length
				continue
			}
		}
		if ((c === "h" || c === "H") && !isAlnumAt(line, i - 1)) {
			const m = BARE_URL.exec(line.slice(i, to))
			if (m) {
				const url = m[0].replace(URL_TRAILING_PUNCT, "")
				if (url.length > url.indexOf("//") + 2) {
					fill(flags, i, i + url.length, LINK)
					i += url.length
					continue
				}
			}
		}
		if (c === "*" || c === "_" || c === "~") {
			let n = 1
			while (i + n < to && line[i + n] === c) n++
			const before = i - 1
			const after = i + n
			const leftFlanking =
				!isWhitespaceAt(line, after) &&
				(!isPunctAt(line, after) || isWhitespaceAt(line, before) || isPunctAt(line, before))
			const rightFlanking =
				!isWhitespaceAt(line, before) &&
				(!isPunctAt(line, before) || isWhitespaceAt(line, after) || isPunctAt(line, after))
			let canOpen = leftFlanking
			let canClose = rightFlanking
			if (c === "_") {
				// snake_case_names stay plain.
				canOpen = leftFlanking && (!rightFlanking || isPunctAt(line, before))
				canClose = rightFlanking && (!leftFlanking || isPunctAt(line, after))
			}
			// Only ~~double~~ strikes; a lone ~ is just a tilde.
			if (c !== "~" || n === 2) delims.push({ char: c, pos: i, len: n, origLen: n, canOpen, canClose })
			i += n
			continue
		}
		i++
	}
	processEmphasis(delims, flags)
}

function findBacktickRun(line: string, from: number, to: number, n: number): number {
	let i = from
	while (i < to) {
		if (line[i] !== "`") {
			i++
			continue
		}
		let m = 1
		while (i + m < to && line[i + m] === "`") m++
		if (m === n) return i
		i += m
	}
	return -1
}

/** `[text](url)`: text in link color, brackets and url faint. Returns the end, or -1. */
function tryLink(line: string, open: number, to: number, flags: Uint16Array, atomEnd: Uint32Array): number {
	let i = open + 1
	let depth = 0
	let closeBracket = -1
	while (i < to) {
		if (atomEnd[i]) {
			i = atomEnd[i]
			continue
		}
		const c = line[i]
		if (c === "\\") {
			i += 2
			continue
		}
		if (c === "`") {
			// A code span inside the text can hold brackets.
			let n = 1
			while (i + n < to && line[i + n] === "`") n++
			const closeAt = findBacktickRun(line, i + n, to, n)
			i = closeAt === -1 ? i + n : closeAt + n
			continue
		}
		if (c === "[") depth++
		else if (c === "]") {
			if (depth === 0) {
				closeBracket = i
				break
			}
			depth--
		}
		i++
	}
	if (closeBracket === -1 || line[closeBracket + 1] !== "(") return -1
	let j = closeBracket + 2
	let parens = 0
	let closeParen = -1
	while (j < to) {
		const c = line[j]
		if (c === "\\") {
			j += 2
			continue
		}
		if (WHITESPACE.test(c) && parens === 0 && !/^\s+"[^"]*"\)/.test(line.slice(j))) return -1
		if (c === "(") parens++
		else if (c === ")") {
			if (parens === 0) {
				closeParen = j
				break
			}
			parens--
		}
		j++
	}
	if (closeParen === -1) return -1
	flags[open] |= MARK
	styleInline(line, open + 1, closeBracket, flags, atomEnd)
	fill(flags, open + 1, closeBracket, LINK)
	fill(flags, closeBracket, closeParen + 1, MARK)
	return closeParen + 1
}

/** A trimmed-down CommonMark emphasis pass over one line's delimiter runs. */
function processEmphasis(delims: Delimiter[], flags: Uint16Array) {
	let ci = 0
	while (ci < delims.length) {
		const closer = delims[ci]
		if (!closer.canClose || closer.len === 0) {
			ci++
			continue
		}
		let oi = ci - 1
		let opener: Delimiter | undefined
		for (; oi >= 0; oi--) {
			const d = delims[oi]
			if (d.char !== closer.char || !d.canOpen || d.len === 0) continue
			if (d.char === "~" && d.len !== closer.len) continue
			// The "rule of 3" keeps `*a**b*` from pairing the wrong runs.
			if (
				d.char !== "~" &&
				(d.canClose || closer.canOpen) &&
				(d.origLen + closer.origLen) % 3 === 0 &&
				!(d.origLen % 3 === 0 && closer.origLen % 3 === 0)
			)
				continue
			opener = d
			break
		}
		if (!opener) {
			ci++
			continue
		}
		const use = closer.char === "~" ? 2 : opener.len >= 2 && closer.len >= 2 ? 2 : 1
		const flag = closer.char === "~" ? STRIKE : use === 2 ? BOLD : ITALIC
		const openEnd = opener.pos + opener.len
		const closeStart = closer.pos
		fill(flags, openEnd - use, openEnd, MARK)
		fill(flags, closeStart, closeStart + use, MARK)
		fill(flags, openEnd, closeStart, flag)
		opener.len -= use
		closer.len -= use
		closer.pos += use
		// Runs between the pair can no longer match anything outside it.
		delims.splice(oi + 1, ci - oi - 1)
		ci = oi + 1
		if (closer.len === 0) ci++
	}
}

/** Styles one line. Returns its HTML, wrapped in a block so each line wraps on its own. */
export function renderLine(line: string, kind: LineKind, tokens: TokenRange[], fenceEdge: string): string {
	const flags = new Uint16Array(line.length)
	const atomEnd = new Uint32Array(line.length + 1)
	for (const t of tokens) {
		if (t.start >= t.end || t.start < 0 || t.end > line.length) continue
		atomEnd[t.start] = t.end
		fill(flags, t.start, t.end, t.kind === "mention" ? MENTION : COMMAND)
	}

	let lineClass = ""
	if (kind === "fence-open" || kind === "fence-close") {
		fill(flags, 0, line.length, MARK)
		lineClass = `ss-fence${fenceEdge}`
	} else if (kind === "fence-body") {
		lineClass = `ss-fence${fenceEdge}`
	} else if (RULE_LINE.test(line)) {
		fill(flags, 0, line.length, MARK)
	} else {
		let pos = 0
		// Quote prefixes, possibly nested: "> > text".
		let quoted = false
		for (;;) {
			const m = /^ {0,3}>[ \t]?/.exec(line.slice(pos))
			if (!m) break
			const gt = pos + m[0].indexOf(">")
			flags[gt] |= MARK
			quoted = true
			pos += m[0].length
		}
		if (quoted) lineClass = "ss-quote"
		const rest = line.slice(pos)
		const heading = /^ {0,3}/.exec(rest)![0].length
		const h = HEADING_PREFIX.exec(rest.slice(heading))
		if (h) {
			const hashStart = pos + heading
			fill(flags, hashStart, hashStart + h[1].length, MARK)
			const textStart = hashStart + h[0].length
			fill(flags, textStart, line.length, HEADING)
			styleInline(line, textStart, line.length, flags, atomEnd)
		} else {
			const li = LIST_PREFIX.exec(rest)
			let textStart = pos
			if (li && !atomEnd[pos + li[1].length]) {
				const bullet = pos + li[1].length
				fill(flags, bullet, bullet + li[2].length, LIST)
				textStart = bullet + li[2].length + li[3].length
				const box = TASK_BOX.exec(line.slice(textStart))
				if (box) {
					fill(flags, textStart, textStart + box[0].length, MARK)
					textStart += box[0].length
				}
			}
			styleInline(line, textStart, line.length, flags, atomEnd)
		}
	}

	let html = ""
	let runStart = 0
	for (let k = 1; k <= line.length; k++) {
		if (k < line.length && flags[k] === flags[runStart]) continue
		html += renderRun(line.slice(runStart, k), flags[runStart])
		runStart = k
	}
	const open = lineClass ? `<div class="${lineClass}">` : "<div>"
	// An empty block has no height; <br> gives it one line, like the textarea.
	return `${open}${html || "<br>"}</div>`
}

function renderRun(text: string, flags: number): string {
	const escaped = escapeHtml(text)
	// Mentions and commands keep exactly their old look.
	if (flags & MENTION) return `<mark class="mention-context-textarea-highlight">${escaped}</mark>`
	if (flags & COMMAND) return `<mark class="mention-context-textarea-highlight">${escaped}</mark>`
	if (!flags) return escaped
	let cls = ""
	for (const [flag, name] of FLAG_CLASSES) {
		if (flags & flag) cls += cls ? ` ${name}` : name
	}
	return `<span class="${cls}">${escaped}</span>`
}

const MAX_CACHE = 4000

/**
 * Renders the draft line by line, reusing each unchanged line's HTML so a
 * keystroke in a long draft only re-styles the line it touched. Make a new one
 * when the token finder changes (it bakes into the cached HTML).
 */
export class StyledSourceRenderer {
	private cache = new Map<string, string>()
	private shown = new WeakMap<Element, string[]>()

	/**
	 * `highlight` colors a closed fence's body by its language (pass `null` for
	 * none). Its HTML must hold exactly each line's text; see fenceHighlight.ts.
	 */
	constructor(
		private readonly findTokens: TokenFinder,
		private readonly highlight: FenceHighlighter | null = highlightFenceBodyCached,
	) {}

	/** Each line's HTML, one block per line. */
	renderLines(text: string): string[] {
		const lines = text.split("\n")
		const kinds = classifyLines(lines)
		const out: string[] = new Array(lines.length)
		// Syntax colors for each closed fence's body, by line index.
		let colored: Map<number, string> | undefined
		if (this.highlight) {
			for (let i = 0; i < lines.length; i++) {
				if (kinds[i] !== "fence-open") continue
				let end = i + 1
				while (kinds[end] === "fence-body") end++
				const lang = fenceLanguage(lines[i])
				const html = lang ? this.highlight(lines.slice(i + 1, end), lang) : undefined
				if (html) {
					colored ??= new Map()
					for (let k = 0; k < html.length; k++) colored.set(i + 1 + k, html[k])
				}
				i = end
			}
		}
		for (let i = 0; i < lines.length; i++) {
			const kind = kinds[i]
			const edge = kind === "fence-open" ? " ss-fence-top" : kind === "fence-close" ? " ss-fence-bottom" : ""
			const tokens = colored?.get(i)
			// Mentions keep their look, so a code line holding one stays uncolored.
			if (tokens !== undefined && this.findTokens(lines[i]).length === 0) {
				out[i] = `<div class="ss-fence">${tokens || "<br>"}</div>`
				continue
			}
			const key = `${kind}${edge}\u0000${lines[i]}`
			let lineHtml = this.cache.get(key)
			if (lineHtml === undefined) {
				lineHtml = renderLine(lines[i], kind, this.findTokens(lines[i]), edge)
				if (this.cache.size >= MAX_CACHE) this.cache.clear()
				this.cache.set(key, lineHtml)
			}
			out[i] = lineHtml
		}
		return out
	}

	render(text: string): string {
		return this.renderLines(text).join("")
	}

	/**
	 * Puts the draft into `layer`, replacing only the lines that changed, so the
	 * browser re-lays-out one line per keystroke instead of the whole draft.
	 */
	update(layer: HTMLElement, text: string): void {
		const next = this.renderLines(text)
		const prev = this.shown.get(layer)
		// Anyone else writing into the layer means we can't trust our copy.
		if (!prev || layer.childElementCount !== prev.length) {
			layer.innerHTML = next.join("")
			this.shown.set(layer, next)
			return
		}
		let head = 0
		while (head < prev.length && head < next.length && prev[head] === next[head]) head++
		let tail = 0
		while (
			tail < prev.length - head &&
			tail < next.length - head &&
			prev[prev.length - 1 - tail] === next[next.length - 1 - tail]
		)
			tail++
		const removeCount = prev.length - head - tail
		for (let k = 0; k < removeCount; k++) layer.children[head]?.remove()
		const middle = next.slice(head, next.length - tail).join("")
		if (middle) {
			const before = layer.children[head]
			if (before) before.insertAdjacentHTML("beforebegin", middle)
			else layer.insertAdjacentHTML("beforeend", middle)
		}
		this.shown.set(layer, next)
	}
}
