import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { classifyLines, makeTokenFinder, StyledSourceRenderer, type TokenFinder } from "./styledSource"

const noTokens: TokenFinder = () => []
const commands = new Set(["newtask", "smol"])
const finder = makeTokenFinder((name) => commands.has(name))

function render(text: string, find: TokenFinder = finder): string {
	return new StyledSourceRenderer(find).render(text)
}

/** The text of every element with `cls`, in order. */
function textsWith(html: string, cls: string): string[] {
	const host = document.createElement("div")
	host.innerHTML = html
	return [...host.querySelectorAll(`.${cls}`)].map((el) => el.textContent ?? "")
}

/** Runs: [text, classes] for each top-level piece of the first line. */
function runs(html: string): Array<[string, string]> {
	const host = document.createElement("div")
	host.innerHTML = html
	const line = host.firstElementChild!
	return [...line.childNodes].map((n) => [n.textContent ?? "", n.nodeType === 1 ? (n as Element).className : ""])
}

function plainText(html: string): string {
	const host = document.createElement("div")
	host.innerHTML = html
	return [...host.children].map((line) => line.textContent).join("\n")
}

describe("styled source", () => {
	it("never changes the text: every character is drawn once, in order", () => {
		const samples = [
			"**bold** and *em* and `code`",
			"# Title\n- item\n> quote\n\n```ts\nconst a = 1 < 2 && b\n```\nend",
			"@/src/a.ts **@/b.ts** /newtask [x](http://y) \\*no\\*",
			"a\n",
			"",
			"\n\n",
		]
		for (const text of samples) expect(plainText(render(text))).toBe(text)
	})

	it("gives every line its own block, and an empty line a <br> so it has height", () => {
		expect(render("a\n\nb")).toBe("<div>a</div><div><br></div><div>b</div>")
		// A trailing newline in the textarea is a visible empty last line.
		expect(render("a\n")).toBe("<div>a</div><div><br></div>")
	})

	it("escapes HTML", () => {
		expect(render("<b>&</b>")).toBe("<div>&lt;b&gt;&amp;&lt;/b&gt;</div>")
	})

	it("styles bold with faint markers", () => {
		expect(runs(render("a **b** c"))).toEqual([
			["a ", ""],
			["**", "ss-m"],
			["b", "ss-b"],
			["**", "ss-m"],
			[" c", ""],
		])
		expect(textsWith(render("__b__"), "ss-b")).toEqual(["b"])
	})

	it("styles italic, and bold italic", () => {
		expect(textsWith(render("*i* _j_"), "ss-i")).toEqual(["i", "j"])
		const html = render("***both***")
		expect(textsWith(html, "ss-b")).toEqual(["both"])
		expect(textsWith(html, "ss-i").join("")).toContain("both")
		expect(textsWith(html, "ss-m").join("")).toBe("******")
	})

	it("leaves snake_case and spaced stars alone", () => {
		expect(render("snake_case_name")).toBe("<div>snake_case_name</div>")
		expect(render("2 * 3 * 4")).toBe("<div>2 * 3 * 4</div>")
	})

	it("strikes ~~text~~ but not a lone tilde", () => {
		expect(textsWith(render("~~gone~~"), "ss-s")).toEqual(["gone"])
		expect(render("~about~")).toBe("<div>~about~</div>")
	})

	it("styles inline code and doesn't style inside it", () => {
		const html = render("use `**not bold**` here")
		expect(textsWith(html, "ss-b")).toEqual([])
		expect(textsWith(html, "ss-c").join("")).toBe("`**not bold**`")
		expect(textsWith(html, "ss-cs")).toEqual(["`"])
		expect(textsWith(html, "ss-ce")).toEqual(["`"])
		// Double backticks can hold a single one.
		expect(textsWith(render("``a ` b``"), "ss-c").join("")).toBe("``a ` b``")
	})

	it("tints closed fenced blocks only, with no inline styling inside", () => {
		const text = "```js\nconst **a** = 1\n\n```"
		expect(classifyLines(text.split("\n"))).toEqual(["fence-open", "fence-body", "fence-body", "fence-close"])
		const html = render(text)
		expect(textsWith(html, "ss-fence")).toHaveLength(4)
		expect(textsWith(html, "ss-b")).toEqual([])
		expect(textsWith(html, "ss-fence-top")).toEqual(["```js"])
		expect(textsWith(html, "ss-fence-bottom")).toEqual(["```"])
		// Tilde fences and longer closers work too.
		expect(classifyLines(["~~~", "x", "~~~~"])).toEqual(["fence-open", "fence-body", "fence-close"])
	})

	it("colors a closed fence's code by its language, keeping every character in place", () => {
		const text = 'a\n```ts\nconst s = "x" // note\n\nreturn 1 < 2\n```\nb'
		const html = render(text)
		expect(plainText(html)).toBe(text)
		expect(textsWith(html, "hljs-keyword")).toEqual(["const", "return"])
		expect(textsWith(html, "hljs-string")).toEqual(['"x"'])
		expect(textsWith(html, "hljs-comment")).toEqual(["// note"])
		// The body lines keep the block tint; the empty line keeps its height.
		expect(textsWith(html, "ss-fence")).toHaveLength(5)
		expect(html).toContain('<div class="ss-fence"><br></div>')
		// A multi-line comment colors each of its lines.
		expect(textsWith(render("```js\n/* one\ntwo */\n```"), "hljs-comment")).toEqual(["/* one", "two */"])
	})

	it("leaves fences plain with no language, an unknown one, or no highlighter", () => {
		for (const text of ["```\nconst a = 1\n```", "```nosuchlang\nconst a = 1\n```"]) {
			expect(render(text)).not.toContain("hljs-")
		}
		expect(new StyledSourceRenderer(finder, null).render("```ts\nconst a = 1\n```")).not.toContain("hljs-")
		// "file.ts" names TypeScript, as in the chat.
		expect(render("```src/a.ts\nconst a = 1\n```")).toContain("hljs-keyword")
	})

	it("keeps mentions in a code line looking like mentions", () => {
		const html = render("```ts\nconst a = '@/src/a.ts'\n```")
		expect(textsWith(html, "mention-context-textarea-highlight")).toEqual(["@/src/a.ts'"])
	})

	it("leaves an unclosed fence plain, so typing one doesn't flip the rest to code", () => {
		const text = "```\n**still bold**"
		expect(classifyLines(text.split("\n"))).toEqual(["text", "text"])
		expect(textsWith(render(text), "ss-b")).toEqual(["still bold"])
	})

	it("styles headings with a faint #", () => {
		const html = render("## Plan **now**")
		expect(textsWith(html, "ss-m")).toEqual(["##", "**", "**"])
		expect(textsWith(html, "ss-h").join("")).toBe("Plan **now**")
		expect(render("#tag")).toBe("<div>#tag</div>")
		expect(render("####### seven")).toBe("<div>####### seven</div>")
	})

	it("colors list bullets and numbers", () => {
		expect(textsWith(render("- one\n  * two\n3. three\n4) four"), "ss-li")).toEqual(["-", "*", "3.", "4)"])
		expect(textsWith(render("- [x] done"), "ss-m")).toEqual(["[x]"])
		expect(render("-5 degrees")).toBe("<div>-5 degrees</div>")
		// The bullet isn't read as an emphasis marker.
		expect(textsWith(render("* item *em*"), "ss-i")).toEqual(["em"])
	})

	it("marks quotes on the whole line with a faint >", () => {
		const html = render("> a quote\n> > nested\nplain")
		expect(textsWith(html, "ss-quote")).toEqual(["> a quote", "> > nested"])
		expect(textsWith(html, "ss-m")).toEqual([">", ">", ">"])
		expect(render("a > b")).toBe("<div>a &gt; b</div>")
	})

	it("faints horizontal rules", () => {
		expect(textsWith(render("---"), "ss-m")).toEqual(["---"])
		expect(textsWith(render("* * *"), "ss-li")).toEqual([])
	})

	it("styles links: text in link color, brackets and url faint", () => {
		const html = render("see [the docs](https://x.dev/a_(b)) now")
		expect(textsWith(html, "ss-a")).toEqual(["the docs"])
		expect(textsWith(html, "ss-m").join("")).toBe("[](https://x.dev/a_(b))")
		expect(textsWith(render("[**bold** link](u)"), "ss-b")).toEqual(["bold"])
		expect(textsWith(render("![alt](img.png)"), "ss-m").join("")).toBe("![](img.png)")
		// Not a link without the (url) part.
		expect(render("[todo] item")).toBe("<div>[todo] item</div>")
	})

	it("colors bare and <angle> URLs, without trailing punctuation", () => {
		expect(textsWith(render("go to https://example.com/a."), "ss-a")).toEqual(["https://example.com/a"])
		expect(textsWith(render("<http://a.b>"), "ss-a")).toEqual(["http://a.b"])
		expect(render("https://")).toBe("<div>https://</div>")
	})

	it("respects backslash escapes", () => {
		const html = render("\\*not em\\* and \\`not code\\`")
		expect(textsWith(html, "ss-i")).toEqual([])
		expect(textsWith(html, "ss-c")).toEqual([])
		expect(textsWith(html, "ss-m")).toEqual(["\\", "\\", "\\", "\\"])
		expect(render("\\# not a heading")).not.toContain("ss-h")
	})

	it("leaves unclosed markers plain", () => {
		for (const text of ["**bold", "*em", "`code", "~~gone", "[text](url", "a **b"]) {
			const html = render(text)
			expect(html, text).not.toMatch(/ss-(b|i|c|s|a)\b/)
		}
	})

	it("keeps mention and command highlights, and they win over markdown", () => {
		const html = render("**see @/src/a_b_.ts and /newtask now** /nope")
		const host = document.createElement("div")
		host.innerHTML = html
		const marks = [...host.querySelectorAll("mark.mention-context-textarea-highlight")]
		expect(marks.map((m) => m.textContent)).toEqual(["@/src/a_b_.ts", "/newtask"])
		// No markdown class reaches into the mention.
		for (const m of marks) expect(m.querySelector("span")).toBeNull()
		expect(textsWith(html, "ss-b")).toEqual(["see ", " and ", " now"])
		// An unknown command isn't highlighted.
		expect(html).not.toContain(">/nope<")
	})

	it("doesn't read emphasis or code markers inside a mention", () => {
		const html = render("@/a/`b`/*c*.ts done")
		expect(textsWith(html, "ss-c")).toEqual([])
		expect(textsWith(html, "ss-i")).toEqual([])
	})

	it("matches the old highlighter's mentions and commands", () => {
		const html = render("@problems /smol @terminal http:// /newtask", finder)
		const host = document.createElement("div")
		host.innerHTML = html
		expect([...host.querySelectorAll("mark")].map((m) => m.textContent)).toEqual([
			"@problems",
			"/smol",
			"@terminal",
			"/newtask",
		])
	})

	it("re-styles a 20,000-character draft well under a frame per keystroke", () => {
		const para =
			"Some **bold** text with `code`, a [link](https://example.com) and @/src/file.ts.\n- a list item *em*\n> quote\n"
		let text = ""
		while (text.length < 20_000) text += para
		text += "```\ncode block\n```\n"
		const renderer = new StyledSourceRenderer(finder)
		renderer.render(text)
		// Typing at the end: one line changes per keystroke.
		const times: number[] = []
		for (let k = 0; k < 50; k++) {
			text += "x"
			const t0 = performance.now()
			renderer.render(text)
			times.push(performance.now() - t0)
		}
		times.sort((a, b) => a - b)
		const median = times[Math.floor(times.length / 2)]
		// A frame is ~16 ms; jsdom on CI is slow, so allow a wide margin.
		expect(median).toBeLessThan(8)
		// A cold render of the whole draft still fits in a frame.
		const t0 = performance.now()
		new StyledSourceRenderer(finder).render(text)
		expect(performance.now() - t0).toBeLessThan(50)
	})

	it("uses only width-neutral CSS for inline styles", () => {
		const css = readFileSync(resolve(__dirname, "../../main.css"), "utf8")
		const banned =
			/\b(font(-family|-size|-weight|-style|-stretch|-variant)?|letter-spacing|word-spacing|padding|margin|border(-(width|left|right|top|bottom))?|line-height|display|position|transform|width|text-transform)\s*:/
		const rules = [...css.matchAll(/([^{}]*\.ss-[a-z-]+[^{}]*)\{([^}]*)\}/g)]
		expect(rules.length).toBeGreaterThan(5)
		for (const [, selector, body] of rules) {
			// Line blocks may reach into the side padding with equal margin and padding.
			if (/\.ss-(fence|quote)\s*$/.test(selector.trim())) continue
			expect(body, selector.trim()).not.toMatch(banned)
		}
		// The block rules keep the text box the same width: each negative margin is undone by padding.
		for (const cls of ["ss-fence", "ss-quote"]) {
			const body = css.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`))![1]
			expect(body).not.toMatch(/font|letter-spacing|word-spacing|line-height|border-width/)
		}
	})

	it("updates the layer in place, touching only the lines that changed", () => {
		const renderer = new StyledSourceRenderer(finder)
		const layer = document.createElement("div")
		const steps = [
			"# Title\none **two**\nthree",
			"# Title\none **two**\nthree!",
			"# Title\none **two**\nnew line\nthree!",
			"one **two**\nnew line\nthree!",
			"",
			"```\ncode\n```\nafter",
			"```\ncode\n``\nafter",
		]
		renderer.update(layer, steps[0])
		const kept = layer.children[0]
		renderer.update(layer, steps[1])
		// The untouched heading line is the same element, not a rebuilt one.
		expect(layer.children[0]).toBe(kept)
		for (const text of steps) {
			renderer.update(layer, text)
			expect(layer.innerHTML, JSON.stringify(text)).toBe(renderer.render(text))
		}
		// Something else writing into the layer: the next update starts over.
		layer.textContent = "stale"
		renderer.update(layer, "a **b**")
		expect(layer.innerHTML).toBe(renderer.render("a **b**"))
	})

	it("works with no token finder", () => {
		expect(render("@/a.ts", noTokens)).toBe("<div>@/a.ts</div>")
	})
})
