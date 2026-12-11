import type { ClineMessage, ExtensionState, PaneThreadView } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import deepEqual from "fast-deep-equal"
import type React from "react"
import { type ReactNode, useEffect, useMemo, useRef } from "react"
import {
	type NavigationHistory,
	NavigationHistoryContext,
	useNavigationHistory,
} from "@/components/navigation/NavigationHistoryContext"
import { backTarget, HOME, jumpToLocation, type NavLocation, popLocation, pushLocation } from "@/components/navigation/navHistory"
import { ExtensionStateContext, type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { paneDebug } from "./paneDebug"
import { PaneScopeContext } from "./paneScopeContext"
import {
	focusPane,
	isPaneLive,
	PANE_SWITCH_FAILED,
	type PaneLocation,
	paneLocation,
	paneLocationOf,
	setPaneStack,
	usePanesState,
} from "./paneStore"

export { PaneScopeContext, type PaneScopeValue, useIsActivePane, usePaneScope } from "./paneScopeContext"

/** The transcript part of a thread's state: what a pane needs to render the thread's chat. */
export interface ThreadSnapshot {
	threadId: string
	clineMessages: ClineMessage[]
	transcriptWindow?: ExtensionState["transcriptWindow"]
	turnState?: ExtensionState["turnState"]
	queuedPrompts?: ExtensionState["queuedPrompts"]
	subagentView?: ExtensionState["subagentView"]
	/**
	 * The thread's own composer and decision state (its mode, model pick, running models and child
	 * decisions), from the host's view. Missing: the pane shows the window's.
	 */
	composer?: PaneThreadView["composer"]
	pendingSubagentDecisions?: ExtensionState["pendingSubagentDecisions"]
}

/**
 * The last real state seen for each thread. A pane that just lost focus shows this until the
 * host's view of its thread arrives (one state post), so it never flashes empty.
 */
const lastLive = new Map<string, ThreadSnapshot>()
const LAST_LIVE_LIMIT = 8

export function rememberLiveThread(state: ExtensionStateContextType): void {
	const id = state.currentTaskItem?.id
	if (!id) return
	const previous = lastLive.get(id)
	if (previous?.clineMessages === state.clineMessages && previous.turnState === state.turnState) return
	lastLive.delete(id)
	lastLive.set(id, liveSnapshot(state, id))
	while (lastLive.size > LAST_LIVE_LIMIT) lastLive.delete(lastLive.keys().next().value as string)
}

/** Tests only. */
export function forgetLiveThreads(): void {
	lastLive.clear()
}

function liveSnapshot(state: ExtensionStateContextType, threadId: string): ThreadSnapshot {
	return {
		threadId,
		clineMessages: state.clineMessages,
		transcriptWindow: state.transcriptWindow,
		turnState: state.turnState,
		queuedPrompts: state.queuedPrompts,
		subagentView: state.subagentView,
		composer: {
			mode: state.mode,
			composerApiSelection: state.composerApiSelection,
			composerApiConfiguration: state.composerApiConfiguration,
			composerNextMessageOnly: state.composerNextMessageOnly,
			focusedSessionModels: state.focusedSessionModels,
		},
		pendingSubagentDecisions: state.pendingSubagentDecisions,
	}
}

function viewSnapshot(view: PaneThreadView): ThreadSnapshot {
	return {
		threadId: view.id,
		clineMessages: view.clineMessages,
		transcriptWindow: view.transcriptWindow,
		turnState: view.turnState,
		queuedPrompts: view.queuedPrompts,
		subagentView: view.subagentView,
		composer: view.composer,
		pendingSubagentDecisions: view.pendingSubagentDecisions,
	}
}

/**
 * A thread's transcript for a pane that doesn't show the live state: the live state itself when
 * the focused view has the same thread, else the host's view of it, else the last live state.
 */
export function threadSnapshot(state: ExtensionStateContextType, threadId: string): ThreadSnapshot | undefined {
	if (state.currentTaskItem?.id === threadId) return liveSnapshot(state, threadId)
	const view = state.paneThreadViews?.find((entry) => entry.id === threadId)
	return view ? viewSnapshot(view) : lastLive.get(threadId)
}

const NO_MESSAGES: ClineMessage[] = []
const NO_PROMPTS: NonNullable<ExtensionState["queuedPrompts"]> = []
const NO_DECISIONS: NonNullable<ExtensionState["pendingSubagentDecisions"]> = []

/** Whether two snapshots show the same thing (each part the same object), so a pane keeps the first. */
export function sameSnapshot(a: ThreadSnapshot | undefined, b: ThreadSnapshot | undefined): boolean {
	if (a === b) return true
	if (!a || !b) return false
	return (
		a.threadId === b.threadId &&
		a.clineMessages === b.clineMessages &&
		a.transcriptWindow === b.transcriptWindow &&
		a.turnState === b.turnState &&
		a.queuedPrompts === b.queuedPrompts &&
		a.subagentView === b.subagentView &&
		a.pendingSubagentDecisions === b.pendingSubagentDecisions &&
		shallowEqual(a.composer, b.composer)
	)
}

/** The same rows in the same order. */
export function sameRows(a: readonly ClineMessage[], b: readonly ClineMessage[]): boolean {
	return a === b || (a.length === b.length && a.every((row, index) => row === b[index]))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
}

/** Same keys with the same values; plain objects (one level down) count as the same when their values are. */
export function shallowEqual(a: unknown, b: unknown, depth = 1): boolean {
	if (a === b) return true
	if (!isPlainObject(a) || !isPlainObject(b)) return false
	const keys = Object.keys(a)
	if (keys.length !== Object.keys(b).length) return false
	return keys.every((key) => a[key] === b[key] || (depth > 0 && shallowEqual(a[key], b[key], depth - 1)))
}

/** `next`, or `previous` when it holds the same values: a value that didn't change keeps its identity. */
function useStable<T>(next: T, same: (a: T, b: T) => boolean): T {
	const ref = useRef(next)
	if (ref.current !== next && !same(ref.current, next)) ref.current = next
	return ref.current
}

/** Whether a thread needs the user: a pending approval or question. */
export function snapshotNeedsYou(snapshot: ThreadSnapshot | undefined): boolean {
	const phase = snapshot?.turnState?.phase
	return phase === "awaiting_approval" || phase === "awaiting_followup"
}

/**
 * The state an unfocused pane renders: the real state with its own place on top (its thread's
 * transcript, or its task page, or Home). The focused view's one-off pieces (a walkthrough, a
 * checkpoint restore, a message link, the deleted-thread notice) stay with the focused pane, and
 * navigation moves this pane only.
 */
export function paneState(
	real: ExtensionStateContextType,
	location: PaneLocation,
	snapshot: ThreadSnapshot | undefined,
	item: HistoryItem | undefined,
	navigate: (location: NavLocation) => void,
	focus: () => void,
	actions: Partial<ExtensionStateContextType> = paneActions(real, location, navigate, focus),
): ExtensionStateContextType {
	const common: Partial<ExtensionStateContextType> = {
		// The epoch numbers the focused thread's transcript and changes on every focus switch: this pane's
		// transcript isn't that one, so a switch elsewhere must not look like a new transcript here. The
		// same goes for the focused transcript's version and order, the other panes' views and the history's
		// version: nothing in a pane reads them, and a pane that isn't in the switch must not render for them.
		epoch: undefined,
		stateVersion: undefined,
		transcriptOrder: undefined,
		paneThreadViews: undefined,
		paneThreadIds: undefined,
		taskHistoryVersion: undefined,
		showWalkthrough: false,
		walkthroughAuthoredId: undefined,
		checkpointRestoreInput: undefined,
		openMessageTarget: undefined,
		deletedOpenThread: undefined,
		pendingSubagentDecisions: NO_DECISIONS,
		outsideEditsApproval: undefined,
		currentCloudTask: undefined,
		...actions,
	}
	if (location.kind === "thread") {
		return {
			...real,
			...common,
			currentTaskItem: item,
			clineMessages: snapshot?.clineMessages ?? NO_MESSAGES,
			transcriptWindow: snapshot?.transcriptWindow,
			turnState: snapshot?.turnState,
			queuedPrompts: snapshot?.queuedPrompts ?? NO_PROMPTS,
			subagentView: snapshot?.subagentView ?? null,
			taskGroupView: null,
			// The thread's own mode and models, so its chip and Send check its own pick, not the focused thread's.
			...threadComposer(snapshot?.composer),
			// Its subagents' pending approvals and questions keep their inline controls.
			pendingSubagentDecisions: snapshot?.pendingSubagentDecisions ?? NO_DECISIONS,
		} as ExtensionStateContextType
	}
	return {
		...real,
		...common,
		currentTaskItem: undefined,
		clineMessages: NO_MESSAGES,
		transcriptWindow: undefined,
		turnState: undefined,
		queuedPrompts: NO_PROMPTS,
		subagentView: null,
		taskGroupView: location.kind === "task" ? { id: location.id, page: location.page } : null,
	} as ExtensionStateContextType
}

/** An unfocused pane's navigation: it moves this pane only (a walkthrough focuses it first). */
export function paneActions(
	real: Pick<ExtensionStateContextType, "navigateToWalkthrough">,
	location: PaneLocation,
	navigate: (location: NavLocation) => void,
	focus: () => void,
): Partial<ExtensionStateContextType> {
	return {
		navigateToTaskGroup: (id, page) => navigate({ kind: "task", id, page: page ?? "home" }),
		hideTaskGroupView: () => {
			if (location.kind === "task") navigate(HOME)
		},
		navigateToChat: () => {
			if (location.kind === "task") navigate(HOME)
		},
		navigateHome: () => navigate(HOME),
		navigateToWalkthrough: (authoredId) => {
			focus()
			real.navigateToWalkthrough(authoredId)
		},
		hideWalkthrough: () => {},
		clearOpenMessageTarget: () => {},
	}
}

/** A thread's composer state over the window's; without the host's view, the window's stays. */
function threadComposer(composer: ThreadSnapshot["composer"]): Partial<ExtensionStateContextType> {
	if (!composer) return {}
	const state: Partial<ExtensionStateContextType> = {
		composerApiSelection: composer.composerApiSelection,
		composerApiConfiguration: composer.composerApiConfiguration,
		composerNextMessageOnly: composer.composerNextMessageOnly,
		focusedSessionModels: composer.focusedSessionModels,
	}
	if (composer.mode) state.mode = composer.mode
	return state
}

/** Back history for an unfocused pane: its own stack. Places outside panes (Settings, …) go to the app's. */
function paneNavigation(
	paneId: string,
	stack: NavLocation[],
	app: Pick<NavigationHistory, "navigate"> | undefined,
	describe: NavigationHistory["describe"],
): NavigationHistory {
	const current = stack[stack.length - 1] ?? HOME
	const restore = (next: NavLocation[] | undefined) => {
		if (next) setPaneStack(paneId, next)
	}
	return {
		entries: stack,
		current,
		backTarget: backTarget(stack),
		back: () => restore(popLocation(stack)),
		jumpTo: (index) => restore(jumpToLocation(stack, index)),
		navigate: (location) => {
			if (paneLocationOf(location)) restore(pushLocation(stack, location))
			else app?.navigate(location)
		},
		describe,
		registerChat: () => () => {},
		reportSearch: () => {},
		reportSettingsSection: () => {},
	}
}

const fallbackDescribe: NavigationHistory["describe"] = () => ({ label: "", icon: "home" })

/**
 * The state context's provider. Component tests that stub `useExtensionState` alone have no
 * context to provide; their panes pass the state through (the stub ignores context anyway).
 */
function stateProvider(): React.Provider<ExtensionStateContextType | undefined> | undefined {
	try {
		return ExtensionStateContext.Provider
	} catch {
		return undefined
	}
}
const PassThrough = ({ children }: { value: unknown; children: ReactNode }) => children
const StateProvider = (stateProvider() ?? PassThrough) as React.Provider<ExtensionStateContextType | undefined>

/**
 * Renders `children` as pane `paneId`: the focused pane (once its thread is on screen) gets the
 * app's real state and navigation unchanged; any other pane gets its own place's state and its
 * own Back history, so ChatView and the pages render unmodified inside it.
 */
export const PaneStateScope = ({ paneId, children }: { paneId: string; children: ReactNode }) => {
	const real = useExtensionState()
	const app = useNavigationHistory()
	const panes = usePanesState()
	const record = panes.panes[paneId]
	const live = isPaneLive(panes, paneId)
	const focused = panes.focusedId === paneId
	const location = paneLocation(record)
	const threadId = location.kind === "thread" ? location.id : undefined
	const stack = record?.stack
	// A snapshot or state built again with the same parts is the same: panes not in a focus switch keep theirs.
	const snapshot = useStable(real && threadId && !live ? threadSnapshot(real, threadId) : undefined, sameSnapshot)
	const item = threadId ? real?.taskHistory.find((entry) => entry.id === threadId) : undefined

	const failed = focused && panes.focusSwitch?.paneId === paneId && !!panes.focusSwitch.failed
	const scope = useMemo(
		() => ({ paneId, focused, live, blocked: failed ? PANE_SWITCH_FAILED : undefined }),
		[paneId, focused, live, failed],
	)
	const locationKey = JSON.stringify(location)
	// The pane's functions read its latest stack and the app's latest state and navigation, so they stay
	// the same while those change (a focus switch elsewhere changes the app's).
	const latest = useRef({ stack, real, app })
	latest.current = { stack, real, app }
	// biome-ignore lint/correctness/useExhaustiveDependencies: location is keyed by locationKey
	const actions = useMemo(
		() =>
			paneActions(
				{ navigateToWalkthrough: (authoredId) => latest.current.real?.navigateToWalkthrough(authoredId) },
				location,
				(next) => setPaneStack(paneId, pushLocation(latest.current.stack ?? [HOME], next)),
				() => focusPane(paneId),
			),
		[paneId, locationKey],
	)
	// biome-ignore lint/correctness/useExhaustiveDependencies: location is keyed by locationKey
	const built = useMemo(() => {
		if (!real || live) return real
		return paneState(
			real,
			location,
			snapshot,
			item,
			() => {},
			() => {},
			actions,
		)
	}, [real, live, locationKey, snapshot, item, actions])
	const stable = useStable(built, (a, b) => !!a && !!b && a !== real && b !== real && shallowEqual(a, b))
	// A focus switch moves the pane between the focused view and its snapshot of the same thread: the
	// same rows in a new array, the same window in a new object. Keep the ones it has, so nothing derived
	// from them (its grouped rows, its list) is built again.
	const messages = useStable(stable?.clineMessages ?? NO_MESSAGES, sameRows)
	const window = useStable(stable?.transcriptWindow, deepEqual)
	const state = useMemo(
		() =>
			stable && (messages !== stable.clineMessages || window !== stable.transcriptWindow)
				? { ...stable, clineMessages: messages, transcriptWindow: window }
				: stable,
		[stable, messages, window],
	)
	const appProxy = useMemo<Pick<NavigationHistory, "navigate" | "describe">>(
		() => ({
			navigate: (location) => latest.current.app?.navigate(location),
			describe: (location) => (latest.current.app?.describe ?? fallbackDescribe)(location),
		}),
		[],
	)
	const paneNav = useMemo(() => paneNavigation(paneId, stack ?? [HOME], appProxy, appProxy.describe), [paneId, stack, appProxy])
	const navigation = live ? app : paneNav

	const source = live ? "live" : snapshot ? "snapshot" : "none"
	useEffect(() => {
		paneDebug(`source.${source}`, paneId)
	}, [source, paneId])

	return (
		<PaneScopeContext.Provider value={scope}>
			<StateProvider value={state}>
				<NavigationHistoryContext.Provider value={navigation}>{children}</NavigationHistoryContext.Provider>
			</StateProvider>
		</PaneScopeContext.Provider>
	)
}
