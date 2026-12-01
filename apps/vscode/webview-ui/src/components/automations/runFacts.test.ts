import { describe, expect, it } from "vitest"
import { stepElapsed } from "./runFacts"

describe("stepElapsed", () => {
	const live = { status: "running" as const }

	it("counts from the step's own start, to its end once it ended", () => {
		expect(stepElapsed({ status: "done", startedAt: 10_000, endedAt: 130_000 }, live, 999_000)).toBe("2 min")
	})

	it("counts to now while the run is live", () => {
		expect(stepElapsed({ status: "running", startedAt: 10_000 }, live, 55_000)).toBe("45 s")
		expect(stepElapsed({ status: "waiting", startedAt: 10_000 }, { status: "waiting" }, 70_000)).toBe("1 min")
	})

	it("stops at the pause or the run's end when the step has no end of its own", () => {
		expect(stepElapsed({ status: "running", startedAt: 10_000 }, { status: "paused", pausedAt: 40_000 }, 9e9)).toBe("30 s")
		expect(stepElapsed({ status: "stopped", startedAt: 10_000 }, { status: "stopped", endedAt: 20_000 }, 9e9)).toBe("10 s")
	})

	it("shows nothing without a start time, instead of a time counted from 0", () => {
		expect(stepElapsed({ status: "waiting" }, { status: "waiting" }, Date.now())).toBe("")
		expect(stepElapsed({ status: "done", startedAt: 0, endedAt: Date.now() }, live, Date.now())).toBe("")
		expect(stepElapsed({ status: "pending", startedAt: 10_000 }, live, 20_000)).toBe("")
		// An ended run whose step has no end: nothing to count to.
		expect(stepElapsed({ status: "running", startedAt: 10_000 }, { status: "failed" }, 20_000)).toBe("")
	})
})
