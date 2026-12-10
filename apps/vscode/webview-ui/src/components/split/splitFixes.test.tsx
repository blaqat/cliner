import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"
import { useRowContextMenu } from "./RowContextMenu"
import { openInSplit, resetSplitState, setSplitRoom, splitThreadId } from "./splitStore"

describe("split fixes", () => {
	beforeEach(() => {
		resetSplitState()
		globalThis.ResizeObserver ??= class {
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver
	})

	it("doesn't ask the host for the split's thread while the split is hidden for lack of room", () => {
		setSplitRoom(true)
		openInSplit({ kind: "thread", id: "t1" })
		expect(splitThreadId()).toBe("t1")
		setSplitRoom(false)
		expect(splitThreadId()).toBeUndefined()
	})

	it("leaves the browser's menu alone on a row with nothing to offer", () => {
		function Row({ entries }: { entries: Parameters<typeof useRowContextMenu>[0] }) {
			const { onContextMenu, menu } = useRowContextMenu(entries)
			return (
				<div data-testid="row" onContextMenu={onContextMenu}>
					row{menu}
				</div>
			)
		}
		const { rerender } = render(<Row entries={[false, undefined]} />)
		expect(fireEvent.contextMenu(screen.getByTestId("row"))).toBe(true)
		rerender(<Row entries={[{ icon: "split-horizontal", label: "Open in split", onSelect: () => {} }]} />)
		expect(fireEvent.contextMenu(screen.getByTestId("row"))).toBe(false)
	})
})
