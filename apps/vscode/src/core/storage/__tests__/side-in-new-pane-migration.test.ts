import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createStorageContext, type StorageContext } from "@/shared/storage/storage-context"
import { migrateSideInSplitToNewPane } from "../side-in-new-pane-migration"

describe("migrateSideInSplitToNewPane", () => {
	let tempDir: string
	let storage: StorageContext

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-in-new-pane-migration-"))
		storage = createStorageContext({ clineDir: tempDir, workspacePath: tempDir })
	})

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	for (const value of [true, false]) {
		it(`carries "Open /side in a split" = ${value} over to "Open /side in a new pane"`, () => {
			storage.globalState.update("sideInSplit", value)

			migrateSideInSplitToNewPane(storage)

			expect(storage.globalState.get<boolean>("sideInNewPane")).toBe(value)
			expect(storage.globalState.get<boolean>("sideInSplit")).toBeUndefined()
		})
	}

	it("keeps a new-pane setting that was already saved", () => {
		storage.globalState.update("sideInSplit", true)
		storage.globalState.update("sideInNewPane", false)

		migrateSideInSplitToNewPane(storage)

		expect(storage.globalState.get<boolean>("sideInNewPane")).toBe(false)
	})

	it("leaves the setting unset (off by default) when the old one was never saved", () => {
		migrateSideInSplitToNewPane(storage)

		expect(storage.globalState.get<boolean>("sideInNewPane")).toBeUndefined()
	})
})
