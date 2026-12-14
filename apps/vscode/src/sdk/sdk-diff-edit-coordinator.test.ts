import {
	type AgentToolContext,
	type ApplyPatchExecutor,
	createApplyPatchExecutor,
	createEditorExecutor,
	type EditFileInput,
	type EditorExecutor,
} from "@cline/core"
import * as diff from "diff"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest"
import {
	buildEditPreviewAnimation,
	canAnimateEditPreview,
	EditPreview,
	type EditPreviewContent,
} from "@/integrations/editor/EditPreview"
import { computeNewEditorContent, SdkDiffEditCoordinator } from "./sdk-diff-edit-coordinator"
import { hasRealMm, worktreeProject } from "./worktrees/temp-project.test-support"

vi.mock("diff", { spy: true })

/** Records open/close calls; previews are purely visual so no other behavior is needed. */
class FakeEditPreview extends EditPreview {
	opened: EditPreviewContent | undefined
	closed = 0
	failOpen = false
	hangOpen = false
	private releaseOpen: (() => void) | undefined

	override async open(content: EditPreviewContent): Promise<void> {
		if (this.failOpen) {
			throw new Error("fake open failure")
		}
		if (this.hangOpen) {
			await new Promise<void>((resolve) => {
				this.releaseOpen = resolve
			})
		}
		this.opened = content
	}

	/** Lets a hung open() (hangOpen = true) finally settle. */
	finishOpen(): void {
		this.releaseOpen?.()
	}

	override async close(): Promise<void> {
		this.closed++
	}
}

function makeContext(toolCallId: string, signal?: AbortSignal): AgentToolContext {
	return { agentId: "agent", iteration: 1, toolCallId, signal }
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("computeNewEditorContent", () => {
	const filePath = "/tmp/example.ts"

	it("replaces a single occurrence", () => {
		const input: EditFileInput = { path: filePath, old_text: "b", new_text: "x" }
		expect(computeNewEditorContent("a\nb\nc", input, filePath, "modify")).toBe("a\nx\nc")
	})

	it("returns new_text verbatim for created files", () => {
		const input: EditFileInput = { path: filePath, new_text: "hello" }
		expect(computeNewEditorContent("", input, filePath, "create")).toBe("hello")
	})

	it("inserts before the one-based boundary line", () => {
		const input: EditFileInput = { path: filePath, new_text: "x", insert_line: 2 }
		expect(computeNewEditorContent("a\nb", input, filePath, "modify")).toBe("a\nx\nb")
	})

	it("appends at EOF via line_count + 1", () => {
		const input: EditFileInput = { path: filePath, new_text: "x", insert_line: 3 }
		expect(computeNewEditorContent("a\nb", input, filePath, "modify")).toBe("a\nb\nx")
	})

	// Reads strip "\r", so models emit LF-only old_text even for CRLF files. The SDK
	// executor normalizes to the file's EOL before matching (#12305); the preview must
	// too, or every multi-line edit in a CRLF file silently skips its diff view while
	// the executor still applies it (github.com/cline/cline/issues/13296).
	it("matches LF-only multi-line old_text in a CRLF file and keeps CRLF endings", () => {
		const input: EditFileInput = { path: filePath, old_text: "b\nc", new_text: "B\nC\nX" }
		expect(computeNewEditorContent("a\r\nb\r\nc\r\nd", input, filePath, "modify")).toBe("a\r\nB\r\nC\r\nX\r\nd")
	})

	it("inserts with the file's CRLF endings", () => {
		const input: EditFileInput = { path: filePath, new_text: "first\nsecond", insert_line: 2 }
		expect(computeNewEditorContent("one\r\ntwo", input, filePath, "modify")).toBe("one\r\nfirst\r\nsecond\r\ntwo")
	})

	it("inserts $-sequences in new_text literally, like the executor", () => {
		const input: EditFileInput = { path: filePath, old_text: "b", new_text: "match=$& pid=$$" }
		expect(computeNewEditorContent("a\nb\nc", input, filePath, "modify")).toBe("a\nmatch=$& pid=$$\nc")
	})

	// Mirrors the SDK executor's semantics (editor.ts) so the preview shows exactly what
	// the executor will write, and inputs the SDK would reject skip the preview.
	it("throws for text not found", () => {
		const input: EditFileInput = { path: filePath, old_text: "zzz", new_text: "x" }
		expect(() => computeNewEditorContent("a\nb", input, filePath, "modify")).toThrow(
			`No replacement performed: text not found in ${filePath}.`,
		)
	})

	it("throws for ambiguous text", () => {
		const input: EditFileInput = { path: filePath, old_text: "a", new_text: "x" }
		expect(() => computeNewEditorContent("a\na", input, filePath, "modify")).toThrow(
			`No replacement performed: multiple occurrences of text found in ${filePath}.`,
		)
	})

	it("throws for missing old_text on an existing file", () => {
		const input: EditFileInput = { path: filePath, new_text: "x" }
		expect(() => computeNewEditorContent("a", input, filePath, "modify")).toThrow(
			"Parameter `old_text` is required when editing an existing file without `insert_line`",
		)
	})

	it("throws for an out-of-range insert_line", () => {
		const input: EditFileInput = { path: filePath, new_text: "x", insert_line: 5 }
		expect(() => computeNewEditorContent("a\nb", input, filePath, "modify")).toThrow(
			"Invalid insert_line: 5. insert_line must be a positive one-based boundary line in the range 1-3. Use 3 to append at EOF.",
		)
	})
})

describe("buildEditPreviewAnimation", () => {
	it.each([
		[Array.from({ length: 20_000 }, (_, i) => `old ${i}`).join("\n"), "small"],
		["prefix\n" + "x".repeat(2 * 1024 * 1024), "prefix\nchanged"],
		[
			Array.from({ length: 2_500 }, (_, i) => `old ${i}`).join("\n"),
			Array.from({ length: 2_500 }, (_, i) => `new ${i}`).join("\n"),
		],
	])("bounds diff work before allocating animation frames", (left, right) => {
		// Assert the deterministic early-exit guard; heartbeat timing lives in the profiler.
		const canAnimate = canAnimateEditPreview(left, right)
		const diffSpy = vi.spyOn(diff, "diffLines")
		const animation = buildEditPreviewAnimation(left, right)
		if (canAnimate) expect(diffSpy).toHaveBeenCalledWith(left, right, { maxEditLength: 1_000 })
		else expect(diffSpy).not.toHaveBeenCalled()
		diffSpy.mockRestore()
		expect(animation.frames).toHaveLength(1)
		expect(animation.frames[0].content).toBe(right)
	})

	it("types fully-changed content in line by line and ends exactly at rightContent", () => {
		const left = "one\ntwo\nthree\nfour"
		const right = "ONE\nTWO\nTHREE\nFOUR"
		const { frames, firstChangedLine } = buildEditPreviewAnimation(left, right)

		expect(firstChangedLine).toBe(0)
		expect(frames.map((f) => f.activeLine)).toEqual([0, 1, 2, 3])
		expect(frames.every((f) => !f.zip)).toBe(true)
		expect(frames[0].content).toBe("ONE\ntwo\nthree\nfour")
		expect(frames[frames.length - 1].content).toBe(right)
	})

	it("caps typing frames for large changes and still ends at rightContent", () => {
		const left = Array.from({ length: 500 }, (_, i) => `old ${i}`).join("\n")
		const right = Array.from({ length: 500 }, (_, i) => `new ${i}`).join("\n")
		const { frames } = buildEditPreviewAnimation(left, right)

		expect(frames.length).toBeLessThanOrEqual(40)
		expect(frames[frames.length - 1].content).toBe(right)
		// Intermediate frames are a prefix of the new content over the original's tail.
		expect(frames[0].content.startsWith("new 0\n")).toBe(true)
		expect(frames[0].content.endsWith("old 499")).toBe(true)
	})

	it("renders immediately when many small hunks would exceed the global animation budget", () => {
		const left = Array.from({ length: 3_000 }, (_, i) => (i < 10 || i % 2 !== 0 ? `same ${i}` : `old ${i}`)).join("\n")
		const right = Array.from({ length: 3_000 }, (_, i) => (i < 10 || i % 2 !== 0 ? `same ${i}` : `new ${i}`)).join("\n")

		const { frames, firstChangedLine } = buildEditPreviewAnimation(left, right)

		expect(firstChangedLine).toBe(10)
		expect(frames).toEqual([{ content: right, activeLine: 10, delayMs: 0, zip: true }])
	})

	it("renders immediately before cumulative full-document frames cross the retained-byte budget", () => {
		const wideTail = "x".repeat(20_000)
		const left = Array.from({ length: 30 }, (_, i) => `old ${i} ${wideTail}`).join("\n")
		const right = Array.from({ length: 30 }, (_, i) => `new ${i} ${wideTail}`).join("\n")

		const { frames, firstChangedLine } = buildEditPreviewAnimation(left, right)

		expect(firstChangedLine).toBe(0)
		expect(frames).toEqual([{ content: right, activeLine: 0, delayMs: 0, zip: true }])
	})

	it("handles new-file previews (empty left) and single-line contents", () => {
		const single = buildEditPreviewAnimation("", "hello")
		expect(single.frames).toHaveLength(1)
		expect(single.frames[0].content).toBe("hello")
		const { frames } = buildEditPreviewAnimation("", "a\nb\nc")
		expect(frames[frames.length - 1].content).toBe("a\nb\nc")
	})

	it("returns a single instant frame for identical content", () => {
		expect(buildEditPreviewAnimation("a\nb", "a\nb").frames).toHaveLength(1)
	})

	it("pauses at a pure deletion point and ends at the shrunken content", () => {
		const { frames } = buildEditPreviewAnimation("a\nb\nc\nd\ne", "a\ne")
		expect(frames.some((f) => !f.zip)).toBe(true) // the deletion point gets a typing pause
		expect(frames[frames.length - 1].content).toBe("a\ne")
	})

	it("zips through unchanged spans and slows through the change (mid-file edit)", () => {
		// 400-line file with a 30-line change in the middle: start at the top, zip to
		// the change, type through it, zip to the bottom.
		const original = Array.from({ length: 400 }, (_, i) => `line ${i}`)
		const modified = [...original]
		for (let i = 185; i < 215; i++) {
			modified[i] = `CHANGED ${i}`
		}
		const { frames, firstChangedLine } = buildEditPreviewAnimation(original.join("\n"), modified.join("\n"))

		expect(firstChangedLine).toBe(185)
		const typing = frames.filter((f) => !f.zip)
		const zipsBefore = frames.filter((f) => f.zip && f.activeLine < 185)
		const zipsAfter = frames.filter((f) => f.zip && f.activeLine >= 215)

		expect(typing).toHaveLength(30) // one typing frame per changed line
		expect(typing.every((f) => f.activeLine >= 185 && f.activeLine < 215)).toBe(true)
		expect(typing.every((f) => f.delayMs >= 45)).toBe(true)
		// Unchanged spans are motion (several small fast steps), not a couple of teleports…
		expect(zipsBefore.length).toBeGreaterThanOrEqual(5)
		expect(zipsAfter.length).toBeGreaterThanOrEqual(5)
		// …but their total time stays a fraction of the typing time.
		const zipTime = [...zipsBefore, ...zipsAfter].reduce((ms, f) => ms + f.delayMs, 0)
		const typeTime = typing.reduce((ms, f) => ms + f.delayMs, 0)
		expect(zipTime).toBeLessThan(typeTime)
		// The sweep is monotonic top → bottom and ends exactly at the final content.
		for (let i = 1; i < frames.length; i++) {
			expect(frames[i].activeLine).toBeGreaterThan(frames[i - 1].activeLine)
		}
		expect(frames[frames.length - 1].content).toBe(modified.join("\n"))
	})

	it("slows down separately at each hunk of a multi-hunk edit", () => {
		// Two 5-line changes with a 100-line unchanged gap: the gap must zip.
		const original = Array.from({ length: 300 }, (_, i) => `line ${i}`)
		const modified = [...original]
		for (let i = 50; i < 55; i++) {
			modified[i] = `FIRST ${i}`
		}
		for (let i = 155; i < 160; i++) {
			modified[i] = `SECOND ${i}`
		}
		const { frames, firstChangedLine } = buildEditPreviewAnimation(original.join("\n"), modified.join("\n"))

		expect(firstChangedLine).toBe(50)
		const typing = frames.filter((f) => !f.zip)
		expect(typing.filter((f) => f.activeLine >= 50 && f.activeLine < 55)).toHaveLength(5)
		expect(typing.filter((f) => f.activeLine >= 155 && f.activeLine < 160)).toHaveLength(5)
		// The gap between the hunks zips — no typing frames inside it.
		expect(typing.some((f) => f.activeLine >= 55 && f.activeLine < 155)).toBe(false)
		expect(frames.some((f) => f.zip && f.activeLine >= 55 && f.activeLine < 155)).toBe(true)
		// Short hunks still dwell perceptibly (~350ms per hunk).
		const firstHunkMs = typing.filter((f) => f.activeLine < 55).reduce((ms, f) => ms + f.delayMs, 0)
		expect(firstHunkMs).toBeGreaterThanOrEqual(300)
	})
})

describe("SdkDiffEditCoordinator", () => {
	let tempDir: string
	let previews: FakeEditPreview[]
	let previewTweak: ((preview: FakeEditPreview) => void) | undefined
	let backgroundEdit: boolean
	let fallbackEditor: Mock<EditorExecutor>
	let fallbackApplyPatch: Mock<ApplyPatchExecutor>
	let showEditedFile: Mock<(absolutePath: string) => Promise<void>>
	let coordinator: SdkDiffEditCoordinator

	function makeCoordinator(
		overrides?: Partial<ConstructorParameters<typeof SdkDiffEditCoordinator>[0]>,
	): SdkDiffEditCoordinator {
		return new SdkDiffEditCoordinator({
			getCwd: async () => tempDir,
			isBackgroundEditEnabled: () => backgroundEdit,
			isSessionVisible: () => true,
			createEditPreview: () => {
				const preview = new FakeEditPreview()
				previewTweak?.(preview)
				previews.push(preview)
				return preview
			},
			fallbackEditorExecutor: fallbackEditor,
			fallbackApplyPatchExecutor: fallbackApplyPatch,
			autoApprovePreviewLingerMs: 0,
			showEditedFile,
			...overrides,
		})
	}

	it.each([
		{ tool: "editor", create: false },
		{ tool: "editor", create: true },
		{ tool: "apply_patch", create: false },
		{ tool: "apply_patch", create: true },
	])("blocks a symlink planted after automation approval for $tool, new file=$create", async ({ tool, create }) => {
		backgroundEdit = true
		coordinator = makeCoordinator({ fallbackEditorExecutor: undefined, fallbackApplyPatchExecutor: undefined })
		const root = path.join(tempDir, "wt")
		const outside = path.join(tempDir, "outside")
		await fs.mkdir(root)
		await fs.mkdir(outside)
		await fs.writeFile(path.join(outside, "config.json"), "original")
		const input =
			tool === "editor"
				? {
						path: create ? "link/new/deep.json" : "link/config.json",
						old_text: create ? undefined : "original",
						new_text: "changed",
					}
				: {
						input: create
							? "*** Begin Patch\n*** Add File: link/new/deep.json\n+changed\n*** End Patch"
							: "*** Begin Patch\n*** Update File: link/config.json\n@@\n-original\n+changed\n*** End Patch",
					}
		expect(coordinator.approveInWorktree("auto", tool, input, root, "automation")).toBe(true)
		await fs.symlink(outside, path.join(root, "link"), "dir")
		const context = { agentId: "a", iteration: 1, toolCallId: "auto", sessionId: "automation" }
		const write =
			tool === "editor"
				? coordinator.executeEditorTool(input as EditFileInput, root, context)
				: coordinator.executeApplyPatchTool(input as { input: string }, root, context)
		await expect(write).rejects.toThrow(/worktree|symlink/)
		expect(await fs.readFile(path.join(outside, "config.json"), "utf8")).toBe("original")
		await expect(fs.access(path.join(outside, "new"))).rejects.toThrow()
	})

	for (const mode of ["git", "mm"] as const) {
		it.skipIf(mode === "mm" && !hasRealMm)(
			`${mode}: previews and reveals follow the calling session when focus changes`,
			async () => {
				const { manager, workspace } = await worktreeProject(tempDir, mode)
				const calling = await manager.create("calling", "Calling", workspace)
				const focused = await manager.create("focused", "Focused", workspace)
				const relative = mode === "mm" ? "api/file.txt" : "file.txt"
				await fs.writeFile(path.join(calling.cwd, relative), "calling content\n")
				await fs.writeFile(path.join(focused.cwd, relative), "focused content\n")
				const getCwd = vi.fn(async (id?: string) => (id === "calling" ? calling.cwd : focused.cwd))
				coordinator = makeCoordinator({ getCwd })
				const edit = { path: relative, old_text: "calling content", new_text: "changed" }
				await coordinator.openForApproval("manual", "editor", edit, "calling")
				expect(previews.at(-1)?.opened?.absolutePath).toBe(path.join(calling.cwd, relative))
				expect(previews.at(-1)?.opened?.leftContent).toBe("calling content\n")
				await coordinator.executeEditorTool(edit, calling.cwd, makeContext("manual"))
				expect(showEditedFile).toHaveBeenLastCalledWith(path.join(calling.cwd, relative))
				getCwd.mockClear()
				await coordinator.executeEditorTool(edit, calling.cwd, makeContext("auto"))
				expect(getCwd).not.toHaveBeenCalled()
				expect(previews.at(-1)?.opened?.absolutePath).toBe(path.join(calling.cwd, relative))
				const patch = {
					input: `*** Begin Patch\n*** Update File: ${relative}\n@@\n-calling content\n+patched\n*** End Patch`,
				}
				await coordinator.openForApproval("patch-manual", "apply_patch", patch, "calling")
				expect(previews.at(-1)?.opened?.leftContent).toBe("calling content\n")
				await coordinator.executeApplyPatchTool(patch, calling.cwd, makeContext("patch-manual"))
				await coordinator.executeApplyPatchTool(patch, calling.cwd, makeContext("patch-auto"))
				expect(previews.at(-1)?.opened?.absolutePath).toBe(path.join(calling.cwd, relative))
				expect(showEditedFile).toHaveBeenLastCalledWith(path.join(calling.cwd, relative))
			},
			60_000,
		)
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "diff-edit-test-"))
		previews = []
		previewTweak = undefined
		backgroundEdit = false
		fallbackEditor = vi.fn<EditorExecutor>().mockResolvedValue("fallback editor result")
		fallbackApplyPatch = vi.fn<ApplyPatchExecutor>().mockResolvedValue("fallback apply_patch result")
		showEditedFile = vi.fn<(absolutePath: string) => Promise<void>>().mockResolvedValue(undefined)
		coordinator = makeCoordinator()
	})

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	async function writeFile(name: string, content: string): Promise<string> {
		const absolutePath = path.join(tempDir, name)
		await fs.writeFile(absolutePath, content)
		return absolutePath
	}

	for (const tool of ["editor", "apply_patch"] as const) {
		const input =
			tool === "editor"
				? { path: "background.ts", new_text: "new" }
				: { input: "*** Begin Patch\n*** Add File: background.ts\n+new\n*** End Patch" }
		const context = { ...makeContext("background"), sessionId: "background" }
		const execute = () =>
			tool === "editor"
				? coordinator.executeEditorTool(input as EditFileInput, tempDir, context)
				: coordinator.executeApplyPatchTool(input as { input: string }, tempDir, context)

		it.each([false, true])(`${tool}: background edits apply without editors, manual approval = %s`, async (manual) => {
			let visible = false
			coordinator = makeCoordinator({
				isSessionVisible: () => visible,
				fallbackEditorExecutor: createEditorExecutor(),
				fallbackApplyPatchExecutor: createApplyPatchExecutor(),
			})
			if (manual) {
				await coordinator.openForApproval("background", tool, input, "background")
				await coordinator.discardAllPreviews("another thread completed")
				// Opening the thread to approve it must not replay the suppressed preview.
				visible = true
				coordinator.onFocusChanged()
			}
			await execute()
			expect(await fs.readFile(path.join(tempDir, "background.ts"), "utf8")).toMatch(/^new/)
			expect(previews).toHaveLength(0)
			expect(showEditedFile).not.toHaveBeenCalled()
		})

		it(`${tool}: switching away during a write prevents a late reveal, including after switching back`, async () => {
			let started!: () => void
			let finish!: () => void
			const writing = new Promise<void>((resolve) => {
				started = resolve
			})
			const gate = new Promise<void>((resolve) => {
				finish = resolve
			})
			const write = async () => {
				started()
				await gate
				return "written"
			}
			coordinator = makeCoordinator({ fallbackEditorExecutor: write, fallbackApplyPatchExecutor: write })
			const operation = execute()
			await writing
			expect(previews).toHaveLength(1)
			coordinator.onFocusChanged()
			coordinator.onFocusChanged()
			finish()
			expect(await operation).toBe("written")
			expect(previews[0].closed).toBe(1)
			expect(showEditedFile).not.toHaveBeenCalled()
		})

		it(`${tool}: rechecks visibility after preparing the preview`, async () => {
			let resolveCwd!: (cwd: string) => void
			coordinator = makeCoordinator({
				getCwd: () =>
					new Promise((resolve) => {
						resolveCwd = resolve
					}),
			})
			const opening = coordinator.openForApproval("background", tool, input, "background")
			coordinator.onFocusChanged()
			resolveCwd(tempDir)
			await opening
			await execute()
			expect(previews).toHaveLength(0)
			expect(showEditedFile).not.toHaveBeenCalled()
		})
	}

	it("closes a preview that finishes opening after a thread switch", async () => {
		previewTweak = (preview) => {
			preview.hangOpen = true
		}
		const opening = coordinator.openForApproval("late", "editor", { path: "late.ts", new_text: "new" })
		await vi.waitFor(() => expect(previews).toHaveLength(1))
		coordinator.onFocusChanged()
		previews[0].finishOpen()
		await opening
		expect(previews[0].closed).toBe(1)
		expect(showEditedFile).not.toHaveBeenCalled()
	})

	it("opens a populated preview before approval for an existing-file edit", async () => {
		await writeFile("a.ts", "line1\nline2\n")
		await coordinator.openForApproval("tc1", "editor", { path: "a.ts", old_text: "line1", new_text: "changed" })

		expect(previews).toHaveLength(1)
		expect(previews[0].opened).toMatchObject({
			absolutePath: path.join(tempDir, "a.ts"),
			displayPath: "a.ts",
			leftContent: "line1\nline2\n",
			rightContent: "changed\nline2\n",
			title: "a.ts: Original ↔ Cline's Changes (Preview)",
		})
	})

	it("names the worktree in the preview title when the thread runs outside this window's workspace", async () => {
		await writeFile("a.ts", "line1\n")
		coordinator = makeCoordinator({ getWorkspaceRoot: async () => "/somewhere/else" })
		await coordinator.openForApproval("tc1", "editor", { path: "a.ts", old_text: "line1", new_text: "changed" })
		expect(previews[0].opened?.title).toBe(`a.ts (worktree ${path.basename(tempDir)}): Original ↔ Cline's Changes (Preview)`)

		coordinator = makeCoordinator({ getWorkspaceRoot: async () => tempDir })
		await coordinator.openForApproval("tc2", "editor", { path: "a.ts", old_text: "line1", new_text: "again" })
		expect(previews[1].opened?.title).toBe("a.ts: Original ↔ Cline's Changes (Preview)")
	})

	it("opens a preview for a multi-line edit in a CRLF file (issue #13296)", async () => {
		await writeFile("crlf.ts", "line1\r\nline2\r\nline3")
		await coordinator.openForApproval("tc1", "editor", {
			path: "crlf.ts",
			old_text: "line1\nline2",
			new_text: "changed1\nchanged2",
		})

		expect(previews).toHaveLength(1)
		expect(previews[0].opened).toMatchObject({
			leftContent: "line1\r\nline2\r\nline3",
			rightContent: "changed1\r\nchanged2\r\nline3",
		})
	})

	it("previews new files with an empty left side and skips insert into missing files", async () => {
		await coordinator.openForApproval("tc1", "editor", { path: "new.ts", new_text: "content" })
		expect(previews[0].opened).toMatchObject({
			leftContent: "",
			rightContent: "content",
			title: "new.ts: New File (Preview)",
		})

		await coordinator.openForApproval("tc2", "editor", { path: "missing.ts", new_text: "x", insert_line: 1 })
		expect(previews).toHaveLength(1) // no second preview
	})

	it("does not open previews when background edit is enabled", async () => {
		backgroundEdit = true
		await writeFile("a.ts", "content")
		await coordinator.openForApproval("tc1", "editor", { path: "a.ts", old_text: "content", new_text: "x" })
		expect(previews).toHaveLength(0)
	})

	it("never throws from openForApproval and the executor still applies the edit", async () => {
		await writeFile("a.ts", "content")
		// old_text won't match — computeNewEditorContent throws, preview is skipped
		await coordinator.openForApproval("tc1", "editor", { path: "a.ts", old_text: "nope", new_text: "x" })
		expect(previews).toHaveLength(0)

		// the executor delegates to the disk executor, which produces the canonical error
		const input = { path: "a.ts", old_text: "nope", new_text: "x" }
		fallbackEditor.mockRejectedValueOnce(new Error("No replacement performed: text not found in a.ts."))
		await expect(coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))).rejects.toThrow(
			"No replacement performed: text not found",
		)
	})

	it("closes the pre-approval preview and delegates the write on execution", async () => {
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }
		await coordinator.openForApproval("tc1", "editor", input)
		expect(previews[0].closed).toBe(0)

		const result = await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))

		expect(result).toBe("fallback editor result")
		expect(fallbackEditor).toHaveBeenCalledWith(input, tempDir, expect.objectContaining({ toolCallId: "tc1" }))
		expect(previews[0].closed).toBe(1)
	})

	it("closes the preview even when the write fails", async () => {
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }
		await coordinator.openForApproval("tc1", "editor", input)
		fallbackEditor.mockRejectedValueOnce(new Error("disk full"))

		await expect(coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))).rejects.toThrow("disk full")
		expect(previews[0].closed).toBe(1)
		expect(showEditedFile).not.toHaveBeenCalled()
	})

	// Legacy DiffViewProvider.saveChanges() parity: show the file, then close the diff,
	// so the user is left looking at the edited file rather than an empty editor group.
	it("shows the edited file before closing the preview after a successful write", async () => {
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }
		await coordinator.openForApproval("tc1", "editor", input)

		const callOrder: string[] = []
		showEditedFile.mockImplementation(async () => {
			callOrder.push("show")
		})
		const originalClose = previews[0].close.bind(previews[0])
		previews[0].close = async () => {
			callOrder.push("close")
			await originalClose()
		}

		await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))

		expect(showEditedFile).toHaveBeenCalledExactlyOnceWith(path.join(tempDir, "a.ts"))
		expect(callOrder).toEqual(["show", "close"])
	})

	it("shows the edited file after an auto-approved edit's preview linger", async () => {
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }

		await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))

		expect(showEditedFile).toHaveBeenCalledExactlyOnceWith(path.join(tempDir, "a.ts"))
		expect(previews[0].closed).toBe(1)
	})

	it("does not show the file when background edit is enabled or no preview was shown", async () => {
		backgroundEdit = true
		await writeFile("a.ts", "old content")
		await coordinator.executeEditorTool({ path: "a.ts", old_text: "old", new_text: "new" }, tempDir, makeContext("tc1"))
		expect(showEditedFile).not.toHaveBeenCalled()

		// No session either when the preview failed to open (non-background).
		backgroundEdit = false
		previewTweak = (preview) => {
			preview.failOpen = true
		}
		await writeFile("b.ts", "old content")
		await coordinator.executeEditorTool({ path: "b.ts", old_text: "old", new_text: "new" }, tempDir, makeContext("tc2"))
		expect(showEditedFile).not.toHaveBeenCalled()
	})

	it("still returns the edit result when showing the file fails", async () => {
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }
		await coordinator.openForApproval("tc1", "editor", input)
		showEditedFile.mockRejectedValueOnce(new Error("no editor available"))

		const result = await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))

		expect(result).toBe("fallback editor result")
		expect(previews[0].closed).toBe(1)
	})

	it("shows a brief preview around auto-approved edits and lingers after the write", async () => {
		coordinator = makeCoordinator({ autoApprovePreviewLingerMs: 150 })
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }

		let settled = false
		const promise = coordinator.executeEditorTool(input, tempDir, makeContext("tc1")).then((r) => {
			settled = true
			return r
		})
		await sleep(50)
		// Write already delegated; executor is lingering with the preview open.
		expect(previews).toHaveLength(1)
		expect(fallbackEditor).toHaveBeenCalledOnce()
		expect(previews[0].closed).toBe(0)
		expect(settled).toBe(false)

		expect(await promise).toBe("fallback editor result")
		expect(previews[0].closed).toBe(1)
	})

	it("cuts the auto-approve linger short on abort without failing the applied edit, and skips the reveal", async () => {
		coordinator = makeCoordinator({ autoApprovePreviewLingerMs: 10_000 })
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }
		const controller = new AbortController()

		const promise = coordinator.executeEditorTool(input, tempDir, makeContext("tc1", controller.signal))
		await sleep(50)
		controller.abort()

		expect(await promise).toBe("fallback editor result")
		expect(previews[0].closed).toBe(1)
		// A cancelled task should not pop the edited file open mid-teardown.
		expect(showEditedFile).not.toHaveBeenCalled()
	})

	it("does not block openForApproval on a hung preview open, and closes the late tab once it settles", async () => {
		coordinator = makeCoordinator({ previewOpenTimeoutMs: 30 })
		previewTweak = (preview) => {
			preview.hangOpen = true
		}
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }

		// A wedged vscode.diff must not block the approval ask indefinitely.
		await coordinator.openForApproval("tc1", "editor", input)
		expect(previews).toHaveLength(1)
		expect(previews[0].opened).toBeUndefined() // still hung

		// The timed-out open never registered a session, so the executor treats this as
		// auto-approve; that preview open hangs too and is also bounded by the timeout.
		const result = await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))
		expect(result).toBe("fallback editor result")
		expect(fallbackEditor).toHaveBeenCalledOnce()

		// When the hung opens finally settle, their tabs are closed instead of lingering.
		previews[0].finishOpen()
		previews[1].finishOpen()
		await sleep(0)
		expect(previews[0].closed).toBe(1)
		expect(previews[1].closed).toBe(1)
	})

	it("still applies auto-approved edits when the preview open hangs past the timeout", async () => {
		coordinator = makeCoordinator({ previewOpenTimeoutMs: 30 })
		previewTweak = (preview) => {
			preview.hangOpen = true
		}
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }

		const result = await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))

		expect(result).toBe("fallback editor result")
		expect(fallbackEditor).toHaveBeenCalledOnce()

		previews[0].finishOpen()
		await sleep(0)
		expect(previews[0].closed).toBe(1)
	})

	it("still applies auto-approved edits when the preview fails to open, and closes the partial preview", async () => {
		previewTweak = (preview) => {
			preview.failOpen = true
		}
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }

		const result = await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))
		expect(result).toBe("fallback editor result")
		// A failed open() may have partially opened a tab before throwing; it is closed
		// directly since the session was never registered for discardPreview to find.
		expect(previews[0].closed).toBe(1)
	})

	it("delegates directly with no preview when background edit is enabled", async () => {
		backgroundEdit = true
		await writeFile("a.ts", "old content")
		const input = { path: "a.ts", old_text: "old", new_text: "new" }

		const result = await coordinator.executeEditorTool(input, tempDir, makeContext("tc1"))

		expect(result).toBe("fallback editor result")
		expect(previews).toHaveLength(0)
	})

	it("supersedes a pending same-file preview and the earlier executor does not reopen one", async () => {
		await writeFile("a.ts", "alpha\nshared\n")
		const first = { path: "a.ts", old_text: "alpha", new_text: "ALPHA" }
		const second = { path: "a.ts", old_text: "shared", new_text: "SHARED" }
		await coordinator.openForApproval("tc1", "editor", first)
		await coordinator.openForApproval("tc2", "editor", second)

		// Preview #1's tab was closed when #2 opened for the same file.
		expect(previews[0].closed).toBe(1)
		expect(previews[1].opened?.rightContent).toBe("alpha\nSHARED\n")

		// Executor #1 (session tombstoned) writes without opening a fresh auto-approve
		// preview, and does not reveal the file over #2's still-pending approval diff.
		const result = await coordinator.executeEditorTool(first, tempDir, makeContext("tc1"))
		expect(result).toBe("fallback editor result")
		expect(previews).toHaveLength(2)
		expect(showEditedFile).not.toHaveBeenCalled()

		// Executor #2 closes its own preview and reveals the file.
		await coordinator.executeEditorTool(second, tempDir, makeContext("tc2"))
		expect(previews[1].closed).toBe(1)
		expect(showEditedFile).toHaveBeenCalledExactlyOnceWith(path.join(tempDir, "a.ts"))
	})

	it("discards previews on denial and discardAllPreviews closes everything", async () => {
		await writeFile("a.ts", "old content")
		await writeFile("b.ts", "other content")
		await coordinator.openForApproval("tc1", "editor", { path: "a.ts", old_text: "old", new_text: "new" })
		await coordinator.openForApproval("tc2", "editor", { path: "b.ts", old_text: "other", new_text: "new" })

		await coordinator.discardPreview("tc1")
		expect(previews[0].closed).toBe(1)
		await coordinator.discardPreview("tc1") // unknown/already-discarded id is a no-op
		expect(previews[0].closed).toBe(1)

		await coordinator.discardAllPreviews("test cleanup")
		expect(previews[1].closed).toBe(1)
	})

	it("previews the first file of an apply_patch and closes it before the default executor runs", async () => {
		await writeFile("patched.ts", "line one\nline two\n")
		const patch = ["*** Begin Patch", "*** Update File: patched.ts", "@@", "-line one", "+line ONE", "*** End Patch"].join(
			"\n",
		)

		await coordinator.openForApproval("tc1", "apply_patch", { input: patch })

		expect(previews).toHaveLength(1)
		expect(previews[0].opened).toMatchObject({
			absolutePath: path.join(tempDir, "patched.ts"),
			displayPath: "patched.ts",
			leftContent: "line one\nline two\n",
			rightContent: "line ONE\nline two\n",
		})

		const callOrder: string[] = []
		fallbackApplyPatch.mockImplementation(async () => {
			callOrder.push("apply")
			return "patch applied"
		})
		const originalClose = previews[0].close.bind(previews[0])
		previews[0].close = async () => {
			callOrder.push("close")
			await originalClose()
		}

		const result = await coordinator.executeApplyPatchTool({ input: patch }, tempDir, makeContext("tc1"))

		expect(result).toBe("patch applied")
		expect(callOrder).toEqual(["close", "apply"])
		// The previewed file is still revealed after the write, even though its
		// preview was discarded before the patch applied.
		expect(showEditedFile).toHaveBeenCalledExactlyOnceWith(path.join(tempDir, "patched.ts"))
	})

	it("reveals the destination after a manually-approved apply_patch move", async () => {
		await writeFile("source.ts", "line one\nline two\n")
		const patch = [
			"*** Begin Patch",
			"*** Update File: source.ts",
			"*** Move to: destination.ts",
			"@@",
			"-line one",
			"+line ONE",
			"*** End Patch",
		].join("\n")

		await coordinator.openForApproval("tc-move", "apply_patch", { input: patch })
		expect(previews[0].opened).toMatchObject({
			absolutePath: path.join(tempDir, "source.ts"),
			leftContent: "line one\nline two\n",
			rightContent: "line ONE\nline two\n",
		})

		await coordinator.executeApplyPatchTool({ input: patch }, tempDir, makeContext("tc-move"))

		expect(showEditedFile).toHaveBeenCalledExactlyOnceWith(path.join(tempDir, "destination.ts"))
	})

	it("shows a brief preview around auto-approved patches", async () => {
		await writeFile("patched.ts", "line one\nline two\n")
		const patch = ["*** Begin Patch", "*** Update File: patched.ts", "@@", "-line one", "+line ONE", "*** End Patch"].join(
			"\n",
		)

		const result = await coordinator.executeApplyPatchTool({ input: patch }, tempDir, makeContext("tc9"))

		expect(result).toBe("fallback apply_patch result")
		expect(fallbackApplyPatch).toHaveBeenCalledOnce()
		expect(previews).toHaveLength(1)
		expect(previews[0].opened).toMatchObject({
			absolutePath: path.join(tempDir, "patched.ts"),
			leftContent: "line one\nline two\n",
			rightContent: "line ONE\nline two\n",
		})
		expect(previews[0].closed).toBe(1)
		expect(showEditedFile).toHaveBeenCalledExactlyOnceWith(path.join(tempDir, "patched.ts"))
	})

	it("applies auto-approved patches without a preview when background edit is enabled", async () => {
		backgroundEdit = true
		const result = await coordinator.executeApplyPatchTool(
			{ input: "*** Begin Patch\n*** End Patch" },
			tempDir,
			makeContext("tc9"),
		)

		expect(result).toBe("fallback apply_patch result")
		expect(fallbackApplyPatch).toHaveBeenCalledOnce()
		expect(previews).toHaveLength(0)
		expect(showEditedFile).not.toHaveBeenCalled()
	})
})
