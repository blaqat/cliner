import type { AutomationRun } from "@shared/automations"
import { EmptyRequest } from "@shared/proto/cline/common"
import { useEffect, useSyncExternalStore } from "react"
import { AutomationServiceClient } from "@/services/grpc-client"

let runs: readonly AutomationRun[] = []
const listeners = new Set<() => void>()
let unsubscribe: (() => void) | undefined
let users = 0

function publish(next: readonly AutomationRun[]): void {
	runs = next
	for (const listener of listeners) listener()
}

/** Pages that show runs must still work when the stream can't start, so a failure here only logs. */
function subscribe(): void {
	try {
		unsubscribe = startSubscription()
	} catch (error) {
		console.error("Couldn't subscribe to automation runs:", error)
	}
}

function startSubscription(): () => void {
	return AutomationServiceClient.subscribeToAutomationRuns(EmptyRequest.create({}), {
		onResponse: (response) => {
			try {
				const parsed = JSON.parse(response.runsJson || "[]")
				if (Array.isArray(parsed)) publish(parsed as AutomationRun[])
			} catch {
				// Keep the last runs.
			}
		},
		onError: (error) => console.error("Error in automation runs subscription:", error),
		onComplete: () => {},
	})
}

const NO_RUNS: readonly AutomationRun[] = []
const noSubscription = () => () => {}

/**
 * Every run the host knows (live and recent), kept current by one shared subscription. With `enabled`
 * false (a chat whose thread isn't an automation's), it's no runs and a run update doesn't render the
 * caller again; the subscription stays open for the callers that show runs.
 */
export function useAutomationRuns(enabled = true): readonly AutomationRun[] {
	useEffect(() => {
		users++
		if (users === 1) subscribe()
		return () => {
			users--
			if (users === 0) {
				unsubscribe?.()
				unsubscribe = undefined
			}
		}
	}, [])
	return useSyncExternalStore(enabled ? subscribeRuns : noSubscription, enabled ? getRuns : getNoRuns)
}

function subscribeRuns(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}
const getRuns = () => runs
const getNoRuns = () => NO_RUNS

/** Test helper: replaces the runs every hook sees. */
export function setAutomationRunsForTest(next: readonly AutomationRun[]): void {
	publish(next)
}
