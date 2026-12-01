import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { setAutomationRunsForTest } from "@/hooks/useAutomationRuns"
import { askingRun, automationItem, pausedRun } from "./automationRunFixtures"
import { useAutomationAcceptsAnswers } from "./useAutomationAcceptsAnswers"

describe("useAutomationAcceptsAnswers", () => {
	afterEach(() => setAutomationRunsForTest([]))

	it("takes an answer only while the run waits at its question in this window", () => {
		const asking = askingRun()
		act(() => setAutomationRunsForTest([asking]))
		const item = automationItem(asking)
		const { result, rerender } = renderHook(() => useAutomationAcceptsAnswers(item))
		expect(result.current).toBe(true)
		// Another window runs it: its option buttons are off.
		act(() => setAutomationRunsForTest([{ ...asking, elsewhere: true }]))
		rerender()
		expect(result.current).toBe(false)
		// Paused: Resume first.
		act(() => setAutomationRunsForTest([{ ...pausedRun(asking.id), threadId: asking.threadId }]))
		rerender()
		expect(result.current).toBe(false)
	})

	it("leaves every other thread's options alone", () => {
		const { result } = renderHook(() => useAutomationAcceptsAnswers(undefined))
		expect(result.current).toBe(true)
	})
})
