import { describe, expect, it } from "vitest"
import { replyCopyText } from "./copyText"

describe("replyCopyText", () => {
	it("copies just the code of a reply that is one fenced block", () => {
		expect(replyCopyText("```ts\nconst a = 1\nconst b = 2\n```")).toBe("const a = 1\nconst b = 2")
		expect(replyCopyText("\n~~~\nplain\n~~~\n")).toBe("plain")
		expect(replyCopyText("````md\n```js\nx\n```\n````")).toBe("```js\nx\n```")
	})

	it("keeps the markdown of anything else", () => {
		const mixed = "Run this:\n\n```sh\nbun test\n```"
		expect(replyCopyText(mixed)).toBe(mixed)
		const two = "```a\n1\n```\n\n```b\n2\n```"
		expect(replyCopyText(two)).toBe(two)
	})
})
