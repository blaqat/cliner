import { AUTOMATION_SAVE_CONFLICT, type AutomationDefinition } from "@shared/automations"
import { AutomationList } from "@shared/proto/cline/automation"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetAutomationsForTest } from "@/hooks/useAutomations"
import { AutomationBuilder } from "./AutomationBuilder"

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	save: vi.fn(),
	preview: vi.fn(),
	draft: vi.fn(),
	propose: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ modelSettings: undefined, navigateToSettings: vi.fn() }),
}))
vi.mock("@/services/grpc-client", () => ({
	AutomationServiceClient: {
		listAutomations: (request: unknown) => mocks.list(request),
		saveAutomation: (request: unknown) => mocks.save(request),
		previewAutomationFile: (request: unknown) => mocks.preview(request),
		draftAutomation: (request: unknown) => mocks.draft(request),
		proposeAutomationEdit: (request: unknown) => mocks.propose(request),
	},
	FileServiceClient: { openFile: vi.fn(async () => ({})) },
}))

// The canvas's add-step menu is a Radix popover, which measures itself.
beforeAll(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class ResizeObserver {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
})

/** Adds a step from the "+" on the canvas edge at `index` (the last edge when omitted). */
async function addStep(kind: string, index?: number) {
	const handles = screen.getAllByTestId(/^builder-insert-\d+$/)
	const handle = index === undefined ? handles[handles.length - 1] : screen.getByTestId(`builder-insert-${index}`)
	fireEvent.click(handle)
	await act(async () => fireEvent.click(await screen.findByTestId(`builder-add-${kind}`)))
}

const saved: AutomationDefinition = {
	name: "review",
	title: "Review",
	description: "Two models review",
	arguments: [{ name: "ticket", kind: "ticket", required: true, description: "" }],
	steps: [
		{
			kind: "thread",
			id: "research",
			title: "Research",
			prompt: "Read {{ticket}}",
			model: "",
			level: "",
			mode: "ask",
			worktree: false,
		},
	],
}

const savedEntry = {
	name: "review",
	description: "Two models review",
	path: "/repo/.clinerules/automations/review.md",
	scope: "workspace" as const,
	errors: [],
	trusted: true,
	fingerprint: "fp",
	definition: saved,
	content: "",
}

describe("AutomationBuilder", () => {
	beforeEach(() => {
		resetAutomationsForTest([savedEntry])
		mocks.list
			.mockReset()
			.mockResolvedValue(
				AutomationList.create({ automations: [], workspaceDir: "/repo/.clinerules/automations", globalDir: "/home" }),
			)
		mocks.save.mockReset().mockResolvedValue(AutomationList.create({ savedPath: "/repo/.clinerules/automations/fix-it.md" }))
		mocks.preview.mockReset().mockResolvedValue({ value: "---\nname: fix-it\n---\n" })
		mocks.draft.mockReset()
		mocks.propose
			.mockReset()
			.mockResolvedValue({ fingerprint: "fp", proposedFile: "updated", diff: "+updated", errors: [], guesses: [] })
	})

	it("uses the revision the dirty editor opened with and can propose again from disk", async () => {
		mocks.save.mockRejectedValue(new Error("This automation changed in another window. Propose again from disk."))
		render(<AutomationBuilder target={{ path: savedEntry.path }} />)
		fireEvent.change(screen.getByTestId("builder-description"), { target: { value: "Window A draft" } })
		act(() => resetAutomationsForTest([{ ...savedEntry, fingerprint: "fp-b" }]))
		fireEvent.click(screen.getByRole("button", { name: "Change with a prompt…" }))
		fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), { target: { value: "Add a step" } })
		fireEvent.click(screen.getByRole("button", { name: "Propose changes" }))
		await waitFor(() => expect(mocks.propose).toHaveBeenCalledWith(expect.objectContaining({ editorBaseFingerprint: "fp" })))
		fireEvent.click(await screen.findByRole("button", { name: "Keep" }))
		expect(await screen.findByText(/changed in another window/)).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Propose from disk" }))
		await waitFor(() =>
			expect(mocks.propose).toHaveBeenLastCalledWith(expect.objectContaining({ editorDefinitionJson: undefined })),
		)
	})

	it("Save sends the version it opened; a change from another window offers to save over it or load it", async () => {
		const theirs = { ...saved, description: "Their description" }
		const onDisk = AutomationList.create({
			automations: [
				{
					name: "review",
					description: theirs.description,
					path: savedEntry.path,
					scope: "workspace",
					fingerprint: "fp-b",
					definitionJson: JSON.stringify(theirs),
				},
			],
		})
		mocks.list.mockResolvedValue(onDisk)
		mocks.save.mockResolvedValue({ ...onDisk, savedPath: savedEntry.path })
		mocks.save.mockRejectedValueOnce(new Error(AUTOMATION_SAVE_CONFLICT))
		render(<AutomationBuilder target={{ path: savedEntry.path }} />)
		fireEvent.change(screen.getByTestId("builder-description"), { target: { value: "Mine" } })
		fireEvent.click(screen.getByTestId("builder-save"))
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1))
		expect(mocks.save.mock.calls[0][0]).toMatchObject({ previousPath: savedEntry.path, expectedFingerprint: "fp" })
		const notice = await screen.findByTestId("builder-conflict")
		expect(notice).toHaveTextContent("changed in another window since you opened it")

		// Save over it: from the version on disk now, so a third change still stops it.
		fireEvent.click(within(notice).getByRole("button", { name: "Save mine over it" }))
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2))
		expect(mocks.save.mock.calls[1][0]).toMatchObject({ expectedFingerprint: "fp-b" })
		expect(JSON.parse(mocks.save.mock.calls[1][0].definitionJson).description).toBe("Mine")
		await waitFor(() => expect(screen.queryByTestId("builder-conflict")).not.toBeInTheDocument())

		// Or load theirs, dropping the edits.
		fireEvent.change(screen.getByTestId("builder-description"), { target: { value: "Mine again" } })
		mocks.save.mockRejectedValueOnce(new Error(AUTOMATION_SAVE_CONFLICT))
		fireEvent.click(screen.getByTestId("builder-save"))
		fireEvent.click(
			within(await screen.findByTestId("builder-conflict")).getByRole("button", { name: /Load the saved version/ }),
		)
		await waitFor(() => expect(screen.getByTestId("builder-description")).toHaveValue("Their description"))
		expect(screen.queryByTestId("builder-conflict")).not.toBeInTheDocument()
	})

	it("builds one from blank: problems show as you go, then Save writes it", async () => {
		render(<AutomationBuilder target={{}} />)
		expect(screen.getByTestId("builder-describe")).toBeInTheDocument()
		expect(screen.getByTestId("builder-save")).toBeDisabled()
		expect(screen.getByTestId("builder-general-issues")).toHaveTextContent("Add at least one step")

		fireEvent.change(screen.getByTestId("builder-name"), { target: { value: "Fix It" } })
		expect(screen.getByTestId("builder-name")).toHaveValue("fix-it")
		fireEvent.change(screen.getByTestId("builder-description"), { target: { value: "Fixes a ticket" } })
		await addStep("thread")
		expect(screen.getByTestId("builder-issues-thread")).toHaveTextContent("Write the prompt")
		expect(screen.getByTestId("builder-problem-thread")).toHaveTextContent("New thread: Write the prompt")
		fireEvent.change(screen.getByTestId("builder-prompt-thread"), { target: { value: "Fix {{nope}}" } })
		expect(screen.getByTestId("builder-issues-thread")).toHaveTextContent("{{nope}} isn't an argument")
		fireEvent.change(screen.getByTestId("builder-prompt-thread"), { target: { value: "Fix the bug" } })
		expect(screen.queryByTestId("builder-issues-thread")).not.toBeInTheDocument()

		fireEvent.click(screen.getByTestId("builder-save"))
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1))
		const request = mocks.save.mock.calls[0][0]
		expect(request.scope).toBe("workspace")
		expect(JSON.parse(request.definitionJson)).toMatchObject({
			name: "fix-it",
			description: "Fixes a ticket",
			steps: [{ kind: "thread", prompt: "Fix the bug", mode: "ask" }],
		})
		await waitFor(() => expect(screen.getByTestId("builder-status")).toHaveTextContent("Saved. Type /fix-it"))
	})

	it("edits a saved one, with placeholders to insert and the file it writes", async () => {
		render(<AutomationBuilder target={{ path: savedEntry.path }} />)
		expect(screen.getByTestId("builder-title")).toHaveTextContent("Review")
		expect(screen.queryByTestId("builder-describe")).not.toBeInTheDocument()
		// The canvas: Inputs with the argument, the step, and Output (empty: the last step's reply).
		expect(screen.getByTestId("builder-node-inputs")).toHaveTextContent("ticket*")
		expect(screen.getByTestId("builder-step-research")).toHaveTextContent("uses")
		expect(screen.getByTestId("builder-node-output")).toHaveTextContent("Last step's reply")
		fireEvent.click(screen.getByTestId("builder-step-research"))
		const inspector = screen.getByTestId("builder-inspector")
		fireEvent.click(within(inspector).getByRole("button", { name: "{{ticket}}" }))
		expect(screen.getByTestId("builder-prompt-research")).toHaveValue("{{ticket}}Read {{ticket}}")
		fireEvent.click(screen.getByTestId("builder-save"))
		await waitFor(() => expect(mocks.save).toHaveBeenCalled())
		expect(mocks.save.mock.calls[0][0].previousPath).toBe(savedEntry.path)

		await addStep("together")
		// The together's inspector: the shared prompt can use the step before it, and each thread opens on its own.
		const group = screen.getByTestId("builder-inspector")
		expect(within(group).getAllByRole("button", { name: "{{steps.research}}" })).toHaveLength(1)
		fireEvent.click(within(group).getAllByRole("button", { name: "Edit" })[0])
		expect(screen.getByTestId("builder-inspector")).toHaveAccessibleName("Edit Thread A")
		expect(
			within(screen.getByTestId("builder-inspector")).getAllByRole("button", { name: "{{steps.research}}" }),
		).toHaveLength(1)

		fireEvent.click(screen.getByRole("button", { name: "View the file it saves" }))
		await waitFor(() => expect(screen.getByTestId("builder-file")).toHaveTextContent("name: fix-it"))
		expect(screen.getByTestId("builder-file")).toHaveTextContent(".clinerules/automations/review.md")

		// The new group has no prompt yet, so Save waits and says why.
		expect(screen.getByTestId("builder-save")).toBeDisabled()
		expect(screen.getByTestId("builder-status")).toHaveTextContent("Fix 2 problems first")
	})

	it("edits the arguments on Inputs and the final output on Output", async () => {
		render(<AutomationBuilder target={{ path: savedEntry.path }} />)
		fireEvent.click(screen.getByTestId("builder-node-output"))
		fireEvent.change(screen.getByTestId("builder-output"), { target: { value: "{{steps.nope}}" } })
		expect(screen.getByTestId("builder-node-output")).toHaveTextContent("{{steps.nope}} isn't a step")
		fireEvent.click(within(screen.getByTestId("builder-inspector")).getByRole("button", { name: "{{steps.research}}" }))
		fireEvent.change(screen.getByTestId("builder-output"), { target: { value: "{{steps.research}}" } })
		expect(screen.getByTestId("builder-node-output")).toHaveTextContent("{{steps.research}}")

		fireEvent.click(screen.getByTestId("builder-node-inputs"))
		fireEvent.click(screen.getByTestId("builder-add-arg"))
		fireEvent.change(within(screen.getByTestId("builder-arg-new")).getByRole("textbox", { name: "Argument name" }), {
			target: { value: "base" },
		})
		expect(screen.getByTestId("builder-node-inputs")).toHaveTextContent("base")

		fireEvent.click(screen.getByTestId("builder-save"))
		await waitFor(() => expect(mocks.save).toHaveBeenCalled())
		expect(JSON.parse(mocks.save.mock.calls[0][0].definitionJson)).toMatchObject({
			output: "{{steps.research}}",
			arguments: [{ name: "ticket" }, { name: "base", kind: "text" }],
		})
	})

	it("adds a For each step: the steps after it sit in its frame and get {{item}}", async () => {
		render(<AutomationBuilder target={{ path: savedEntry.path }} />)
		await addStep("each")
		expect(screen.getByTestId("builder-issues-each")).toHaveTextContent("Add the steps to run for each item after it")
		fireEvent.change(screen.getByTestId("builder-items-each"), { target: { value: "{{ticket}}" } })
		// Only one For each per automation.
		fireEvent.click(screen.getByTestId("builder-insert-2"))
		expect(await screen.findByTestId("builder-add-thread")).toBeInTheDocument()
		expect(screen.queryByTestId("builder-add-each")).not.toBeInTheDocument()
		await act(async () => fireEvent.click(screen.getByTestId("builder-add-thread")))
		expect(screen.getByTestId("builder-step-thread")).toHaveAttribute("aria-level", "2")
		expect(screen.getByTestId("builder-step-research")).toHaveAttribute("aria-level", "1")
		expect(screen.getByTestId("builder-insert-2")).toHaveAccessibleName(/runs for each item/)
		const inspector = screen.getByTestId("builder-inspector")
		expect(within(inspector).getByRole("button", { name: "{{item}}" })).toBeInTheDocument()
		expect(within(inspector).getByRole("button", { name: "{{context}}" })).toBeInTheDocument()
		expect(screen.queryByTestId("builder-issues-each")).not.toBeInTheDocument()
	})

	it("drafts from a description and opens the draft with its guesses", async () => {
		mocks.draft.mockResolvedValue({
			definitionJson: JSON.stringify({ ...saved, name: "drafted" }),
			guesses: ["Which module /test should use"],
			model: "Sonnet 5.5",
		})
		render(<AutomationBuilder target={{ describe: true }} />)
		expect(screen.getByTestId("builder-draft")).toBeDisabled()
		fireEvent.change(screen.getByTestId("builder-describe-text"), { target: { value: "Research a ticket" } })
		await act(async () => {
			fireEvent.click(screen.getByTestId("builder-draft"))
		})
		expect(mocks.draft).toHaveBeenCalledWith(expect.objectContaining({ value: "Research a ticket" }))
		await waitFor(() => expect(screen.getByTestId("builder-name")).toHaveValue("drafted"))
		expect(screen.getByTestId("builder-guesses")).toHaveTextContent("Drafted with Sonnet 5.5")
		expect(screen.getByTestId("builder-guesses")).toHaveTextContent("Which module /test should use")
		expect(screen.queryByTestId("builder-describe")).not.toBeInTheDocument()
	})

	it("says why a draft failed", async () => {
		mocks.draft.mockRejectedValue(new Error("No model is set for generating text."))
		render(<AutomationBuilder target={{ describe: true }} />)
		fireEvent.change(screen.getByTestId("builder-describe-text"), { target: { value: "x" } })
		fireEvent.click(screen.getByTestId("builder-draft"))
		expect(await screen.findByText("No model is set for generating text.")).toBeInTheDocument()
	})
})
