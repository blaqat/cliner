import type { HistoryItem } from "@shared/HistoryItem"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mainThreadOf, SideThreadBanner } from "./SideThreadCards"

const mocks = vi.hoisted(() => ({
	state: {} as Record<string, unknown>,
	openTask: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/components/inbox/sessionActions", () => ({ openTask: (id: string) => mocks.openTask(id) }))
vi.mock("@/services/grpc-client", () => ({ SideThreadServiceClient: {}, TaskServiceClient: {} }))

const item = (id: string, fields: Partial<HistoryItem> = {}): HistoryItem => ({
	id,
	ts: 1,
	task: id,
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
	...fields,
})

const step = { runId: "run", stepId: "build", specId: "build" }
const history = [
	item("auto", { automation: { runId: "run", name: "ship" } }),
	item("build", { parentTaskId: "auto", automationStep: step }),
	item("aside", { parentTaskId: "build" }),
	item("nested", { parentTaskId: "aside" }),
	item("main"),
	item("plainAside", { parentTaskId: "main" }),
]
const byId = (id: string) => history.find((entry) => entry.id === id)

beforeEach(() => {
	vi.clearAllMocks()
	mocks.state = { taskHistory: history, sessionStatuses: {}, clineMessages: [], turnState: undefined }
})

describe("side thread ancestry at automation steps", () => {
	it("Main of a side thread forked from a step is the step, not the automation thread", () => {
		expect(mainThreadOf(byId("aside"), history)?.id).toBe("build")
		expect(mainThreadOf(byId("nested"), history)?.id).toBe("build")
		expect(mainThreadOf(byId("plainAside"), history)?.id).toBe("main")
		// A step isn't a side thread of its automation: it has no Main.
		expect(mainThreadOf(byId("build"), history)).toBeUndefined()
	})

	it("a step thread shows no side-thread banner or Wrap up; its side thread's Main opens the step", () => {
		mocks.state = { ...mocks.state, currentTaskItem: byId("build") }
		const { rerender } = render(<SideThreadBanner />)
		expect(screen.queryByTestId("side-thread-banner")).not.toBeInTheDocument()

		mocks.state = { ...mocks.state, currentTaskItem: byId("aside") }
		rerender(<SideThreadBanner />)
		fireEvent.click(screen.getByRole("button", { name: "Main" }))
		expect(mocks.openTask).toHaveBeenCalledWith("build")
	})
})
