import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const SRC = path.resolve(__dirname, "../..")
/** fork.85's split, superseded by panes: none of it may be left reachable. */
const OLD_SPLIT = /components\/split\/|open-in-split|Open in split|sideInSplit|SplitHost|openInSplit|useInSplit|splitStore/

function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const full = path.join(dir, name)
		if (statSync(full).isDirectory()) return sources(full)
		return /\.(ts|tsx)$/.test(name) ? [full] : []
	})
}

describe("Open in split is gone", () => {
	it("no source file uses the old split (release notes keep their history)", () => {
		const offenders = sources(SRC)
			.filter((file) => !file.endsWith("releaseNotes.ts") && !file.endsWith("oldSplitRemoved.test.ts"))
			.filter((file) => OLD_SPLIT.test(readFileSync(file, "utf8")))
			.map((file) => path.relative(SRC, file))
		expect(offenders).toEqual([])
	})
})
