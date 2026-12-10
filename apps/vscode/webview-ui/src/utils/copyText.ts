/**
 * What a reply's copy button copies. A reply that is only one fenced code block copies just the code,
 * as the block's own button does: the reply's button sits over the block's corner, and pasting
 * the ``` fences along with the code is never what's wanted. Anything else copies the markdown as written.
 */
export function replyCopyText(markdown: string | undefined): string {
	const text = markdown ?? ""
	const lines = text.trim().split("\n")
	const open = /^(`{3,}|~{3,})[^`]*$/.exec(lines[0] ?? "")
	if (!open || lines.length < 2) return text
	const fence = open[1]
	const closes = (line: string) => {
		const trimmed = line.trim()
		return trimmed.length >= fence.length && trimmed === fence[0].repeat(trimmed.length)
	}
	const last = lines.length - 1
	if (!closes(lines[last])) return text
	// Another closing fence inside means more than one block, or text between blocks.
	if (lines.slice(1, last).some(closes)) return text
	return lines.slice(1, last).join("\n")
}
