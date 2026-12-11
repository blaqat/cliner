import { StringArrayRequest } from "@shared/proto/cline/common"
import { PaneCommandsRequest } from "@shared/proto/cline/ui"
import { type ReactNode, useCallback, useEffect, useRef } from "react"
import { useLeaveDeletedThread } from "@/components/chat/chat-view/hooks/useLeaveDeletedThread"
import { openTask } from "@/components/inbox/sessionActions"
import { useNavigationHistory } from "@/components/navigation/NavigationHistoryContext"
import { OneViewLayout } from "@/components/oneView/OneViewLayout"
import { useSideQuestionDismissal } from "@/components/sideThreads/useSideQuestionDismissal"
import { useWatchedSideThreads } from "@/components/sideThreads/useSideThread"
import { ThreadPanelFrame, ThreadPanelHost } from "@/components/threadPanel/ThreadPanelHost"
import WalkthroughView from "@/components/walkthrough/WalkthroughView"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { SideThreadServiceClient, UiServiceClient } from "@/services/grpc-client"
import { useFocusedPanelData } from "./focusedPanel"
import { PaneArea } from "./PaneArea"
import { rememberLiveThread } from "./PaneScope"
import { paneIds } from "./paneLayout"
import {
	canSplit,
	closePane,
	dropGoneThreads,
	expirePendingFocus,
	focusNextPane,
	focusPane,
	getPanesState,
	type PanesState,
	paneLocation,
	registerPaneNavigator,
	restoreFocusedPane,
	retargetFocusedPane,
	setSideInNewPane,
	splitPaneAt,
	syncFocusedPane,
	unfocusedThreadIds,
	usePanesState,
} from "./paneStore"

/** Runs a pane command from the command palette or its keybinding. */
export function runPaneCommand(command: string): void {
	switch (command) {
		case "splitRight":
			if (canSplit()) splitPaneAt("right")
			return
		case "splitDown":
			if (canSplit()) splitPaneAt("bottom")
			return
		case "closePane":
			closePane()
			return
		case "focusNextPane":
			focusNextPane(1)
			return
		case "focusPreviousPane":
			focusNextPane(-1)
			return
	}
}

/**
 * One view: the thread list beside the panes. The top bar, the list, "This thread" and the side
 * thread column are once per window and follow the focused pane; each pane renders `renderPane()`
 * (the chat) under its own state. The focused pane is the controller's focused thread: focusing
 * another pane switches the host to its thread, which keeps every pane's thread running.
 */
export const OneViewPanes = ({ isHidden, renderPane }: { isHidden: boolean; renderPane: () => ReactNode }) => {
	const real = useExtensionState()
	const panelData = useFocusedPanelData()
	// With more than one pane, "This thread" floats over the focused pane instead of a column beside all of them.
	const multiPane = paneIds(usePanesState().root).length > 1
	// A pane that loses focus shows its thread's last live state until the host's view arrives.
	rememberLiveThread(real)

	usePaneFocusSync()
	useUnfocusedPaneWatch()
	usePaneCommands()
	usePaneCommandAvailability()
	useEffect(() => setSideInNewPane(!!real.sideInNewPane), [real.sideInNewPane])

	// Threads deleted or gone from history leave the panes that showed them (an empty history too:
	// the last thread deleted). The focused pane is the host's while it's live.
	useEffect(() => {
		if (real.didHydrateState) dropGoneThreads(new Set(real.taskHistory.map((item) => item.id)))
	}, [real.taskHistory, real.didHydrateState])

	// Once per window, for the focused thread (they were ChatView's before panes).
	useSideQuestionDismissal(real.currentTaskItem?.id, real.clineMessages)
	useWatchedSideThreads(real.currentTaskItem?.id)
	const { navigateToTaskGroup, navigateToChat } = real
	useLeaveDeletedThread({ openTaskGroup: (id) => navigateToTaskGroup(id), goHome: navigateToChat })

	const { showWalkthrough, hideWalkthrough, walkthroughAuthoredId, currentTaskItem, taskGroupView } = real
	const openThread = useCallback(
		(threadId: string) => {
			// A row leaves the walkthrough for the thread, even the one it belongs to.
			if (showWalkthrough) hideWalkthrough()
			// Shown in another pane: go to that pane.
			const current = getPanesState()
			const other = paneIds(current.root).find((id) => {
				const location = paneLocation(current.panes[id])
				return id !== current.focusedId && location.kind === "thread" && location.id === threadId
			})
			if (other) {
				focusPane(other)
				return
			}
			// The focused pane waiting on a switch (or after one failed) now waits for this thread instead.
			retargetFocusedPane({ kind: "thread", id: threadId })
			if (threadId === currentTaskItem?.id && !taskGroupView && !current.focusSwitch) return
			void openTask(threadId)
		},
		[currentTaskItem?.id, taskGroupView, showWalkthrough, hideWalkthrough],
	)
	const openTaskGroup = useCallback((id: string) => navigateToTaskGroup(id), [navigateToTaskGroup])

	// A walkthrough is a page of the focused thread: it takes the pane area and the list stays.
	const walkthroughOpen = !!showWalkthrough && !!currentTaskItem
	return (
		<OneViewLayout
			currentTaskGroupId={taskGroupView?.id}
			currentThreadId={currentTaskItem?.id}
			hidden={isHidden && !walkthroughOpen}
			onOpenTaskGroup={openTaskGroup}
			onOpenThread={openThread}>
			{walkthroughOpen && (
				<WalkthroughView
					authoredId={walkthroughAuthoredId}
					key={`${currentTaskItem.id}:${walkthroughAuthoredId ?? ""}`}
					onDone={hideWalkthrough}
					taskId={currentTaskItem.id}
				/>
			)}
			<ThreadPanelHost data={panelData} hidden={walkthroughOpen}>
				<ThreadPanelFrame data={panelData} overlayOnly={multiPane}>
					<PaneArea hidden={walkthroughOpen} renderPane={renderPane} />
				</ThreadPanelFrame>
			</ThreadPanelHost>
		</OneViewLayout>
	)
}

/**
 * The focused pane and the app's navigation stay one: focusing a pane swaps its Back history into
 * the navigation layer (which shows its place), and whatever the focused view then shows is the
 * focused pane's place. After a reload, the focused pane's saved place opens again.
 */
function usePaneFocusSync(): void {
	const navigation = useNavigationHistory()
	const { didHydrateState, currentTaskItem, taskGroupView, taskHistory } = useExtensionState()
	const panes = usePanesState()
	const swapStack = navigation?.swapStack
	const adoptStack = navigation?.adoptStack

	useEffect(() => {
		if (!swapStack) return
		registerPaneNavigator({ swapStack, adoptStack })
		return () => registerPaneNavigator(undefined)
	}, [swapStack, adoptStack])

	const restored = useRef(false)
	const entries = navigation?.entries
	const current = navigation?.current
	useEffect(() => {
		if (!didHydrateState || !entries || !current) return
		if (!restored.current) {
			restored.current = true
			// A saved place whose thread is gone isn't reopened (nor kept in Back).
			dropGoneThreads(new Set(taskHistory.map((item) => item.id)), { includeFocused: true })
			// A fresh window shows nothing yet: the focused pane's place opens again. Either way its
			// saved Back history comes back, under whatever the host already shows.
			restoreFocusedPane(currentTaskItem || taskGroupView ? current : undefined)
			return
		}
		syncFocusedPane(entries, current, currentTaskItem?.id)
	}, [didHydrateState, entries, current, currentTaskItem, taskGroupView, taskHistory])

	// A switch that never lands (the thread couldn't open) fails: the pane says so and offers Retry.
	const until = panes.focusSwitch?.failed ? undefined : panes.focusSwitch?.until
	useEffect(() => {
		if (until === undefined) return
		const timer = setTimeout(expirePendingFocus, Math.max(0, until - Date.now()) + 10)
		return () => clearTimeout(timer)
	}, [until])
}

/**
 * Keeps the host posting views of the threads in unfocused panes (not the one the focused view
 * shows). Leaving the panes (Classic) stops it, so the host stops building them.
 */
export function useUnfocusedPaneWatch(): void {
	const panes = usePanesState()
	const { currentTaskItem } = useExtensionState()
	const live = currentTaskItem?.id
	const key = unfocusedThreadIds(panes)
		.filter((id) => id !== live)
		.sort()
		.join("\n")
	const watched = useRef<string>()
	useEffect(() => {
		if (watched.current === key) return
		// Nothing was ever watched: no need to tell the host.
		if (watched.current === undefined && !key) {
			watched.current = key
			return
		}
		watched.current = key
		SideThreadServiceClient.watchPaneThreads(StringArrayRequest.create({ value: key ? key.split("\n") : [] })).catch(
			(error) => console.error("Failed to watch pane threads:", error),
		)
	}, [key])
	useEffect(
		() => () => {
			if (!watched.current) return
			watched.current = undefined
			SideThreadServiceClient.watchPaneThreads(StringArrayRequest.create({ value: [] })).catch((error) =>
				console.error("Failed to stop watching pane threads:", error),
			)
		},
		[],
	)
}

/** The pane commands that would do something now; their keybindings apply only then. */
export function availablePaneCommands(current: PanesState): string[] {
	const count = paneIds(current.root).length
	const commands: string[] = []
	if (canSplit(current)) commands.push("splitRight", "splitDown")
	if (count > 1) commands.push("closePane", "focusNextPane", "focusPreviousPane")
	return commands
}

/**
 * Tells the host which pane commands are available, so their keybindings claim a key only then
 * (Classic, one pane, the limit) and VS Code's own command runs otherwise.
 */
export function usePaneCommandAvailability(): void {
	const panes = usePanesState()
	const key = availablePaneCommands(panes).join(",")
	useEffect(() => {
		UiServiceClient.setPaneCommandsAvailable(PaneCommandsRequest.create({ commands: key ? key.split(",") : [] })).catch(
			(error) => console.error("Failed to update pane commands:", error),
		)
	}, [key])
	useEffect(
		() => () => {
			UiServiceClient.setPaneCommandsAvailable(PaneCommandsRequest.create({ commands: [] })).catch(() => {})
		},
		[],
	)
}

function usePaneCommands(): void {
	useEffect(
		() =>
			UiServiceClient.subscribeToPaneCommand(
				{},
				{
					onResponse: (event) => runPaneCommand(event.value ?? ""),
					onError: (error) => console.error("Error in pane command subscription:", error),
					onComplete: () => {},
				},
			),
		[],
	)
}
