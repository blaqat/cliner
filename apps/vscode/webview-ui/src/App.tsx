import type { Boolean, EmptyRequest } from "@shared/proto/cline/common"
import { useCallback, useEffect } from "react"
import AccountView from "./components/account/AccountView"
import ChatView from "./components/chat/ChatView"
import HistoryView from "./components/history/HistoryView"
import MarketplaceView from "./components/marketplace/MarketplaceView"
import McpView from "./components/mcp/configuration/McpConfigurationView"
import { openClinePassSubscriptionIfPending } from "./components/onboarding/clinePassSubscribe"
import OnboardingView from "./components/onboarding/OnboardingView"
import SettingsView from "./components/settings/SettingsView"
import { SkillsetDropLayer } from "./components/skills/SkillsetDropLayer"
import { ThreadToasts } from "./components/toasts/ThreadToasts"
import { TopBarPanelOverlay } from "./components/topbar/TopBarPanelOverlay"
import { TopBarPanelPage } from "./components/topbar/TopBarPanelPage"
import { useTopBarPage } from "./components/topbar/topBarPanels"
import WalkthroughView from "./components/walkthrough/WalkthroughView"
import WorktreesView from "./components/worktrees/WorktreesView"
import { useClineAuth } from "./context/ClineAuthContext"
import { useExtensionState } from "./context/ExtensionStateContext"
import { useWebviewFocusReport } from "./hooks/useWebviewFocusReport"
import { Providers } from "./Providers"
import { UiServiceClient } from "./services/grpc-client"

const AppContent = () => {
	const {
		didHydrateState,
		showWelcome,
		shouldShowAnnouncement,
		showMarketplace,
		showMcp,
		mcpTab,
		showSettings,
		settingsNavigationRequest,
		showHistory,
		showAccount,
		showWorktrees,
		showWalkthrough,
		walkthroughAuthoredId,
		currentTaskItem,
		hideWalkthrough,
		oneViewEnabled,
		showAnnouncement,
		setShowAnnouncement,
		setShouldShowAnnouncement,
		closeMcpView,
		navigateToHistory,
		hideSettings,
		hideHistory,
		hideAccount,
		hideWorktrees,
		closeMarketplaceView,
		hideAnnouncement,
	} = useExtensionState()

	const { clineUser, organizations, activeOrganization, accountSwitch, accountSwitchError } = useClineAuth()
	const panelPage = useTopBarPage()
	useWebviewFocusReport()
	useEffect(() => {
		if (showWalkthrough && !currentTaskItem) hideWalkthrough()
	}, [showWalkthrough, currentTaskItem, hideWalkthrough])

	const showUpdateAnnouncementModal = useCallback(() => {
		setShowAnnouncement(true)
		UiServiceClient.onDidShowAnnouncement({} as EmptyRequest)
			.then((response: Boolean) => {
				setShouldShowAnnouncement(response.value)
			})
			.catch((error) => {
				console.error("Failed to acknowledge announcement:", error)
			})
	}, [setShouldShowAnnouncement, setShowAnnouncement])

	useEffect(() => {
		if (!didHydrateState || showWelcome || !shouldShowAnnouncement || showAnnouncement) {
			return
		}
		showUpdateAnnouncementModal()
	}, [didHydrateState, showWelcome, shouldShowAnnouncement, showAnnouncement, showUpdateAnnouncementModal])

	// Open the ClinePass subscription page once auth completes. Lives here (not in OnboardingView)
	// because handleAuthCallback unmounts onboarding before the clineUser update arrives.
	useEffect(() => {
		if (clineUser?.uid) {
			openClinePassSubscriptionIfPending(clineUser.appBaseUrl)
		}
	}, [clineUser?.uid, clineUser?.appBaseUrl])

	if (!didHydrateState) {
		return null
	}

	if (showWelcome) {
		return <OnboardingView />
	}

	return (
		<div className="relative flex h-screen w-full flex-col">
			<ThreadToasts />
			<TopBarPanelOverlay />
			<SkillsetDropLayer />
			{(accountSwitch || accountSwitchError) && !showAccount && (
				<div className="z-50 bg-editor-background p-2 text-xs" role="status">
					{accountSwitch
						? accountSwitch.slow
							? "Account switch is still pending. You can navigate while it finishes."
							: "Switching account…"
						: `Could not confirm account switch: ${accountSwitchError}`}
				</div>
			)}
			{panelPage && <TopBarPanelPage key={panelPage} panel={panelPage} />}
			{/* Under a full panel page the views stay laid out as they were (the chat keeps its scroll
			    place), covered and out of reach. "contents" keeps them the column's own children. */}
			<div className="contents" {...(panelPage ? { inert: "" } : {})}>
				{showSettings && <SettingsView navigationRequest={settingsNavigationRequest} onDone={hideSettings} />}
				{showHistory && <HistoryView onDone={hideHistory} />}
				{showMarketplace && <MarketplaceView initialType={mcpTab ? "mcp" : undefined} onDone={closeMarketplaceView} />}
				{showMcp && <McpView initialTab={mcpTab} onDone={closeMcpView} />}
				{showAccount && (
					<AccountView
						activeOrganization={activeOrganization}
						clineUser={clineUser}
						onDone={hideAccount}
						organizations={organizations}
					/>
				)}
				{showWorktrees && <WorktreesView onDone={hideWorktrees} />}
				{/* One view keeps the list beside it: ChatView shows it in the main region instead. */}
				{showWalkthrough && currentTaskItem && !oneViewEnabled && (
					<WalkthroughView
						authoredId={walkthroughAuthoredId}
						key={`${currentTaskItem.id}:${walkthroughAuthoredId ?? ""}`}
						onDone={hideWalkthrough}
						taskId={currentTaskItem.id}
					/>
				)}
				{/* Do not conditionally load ChatView, it's expensive and there's state we don't want to lose (user input, disableInput, askResponse promise, etc.) */}
				<ChatView
					hideAnnouncement={hideAnnouncement}
					isHidden={
						showSettings ||
						showHistory ||
						showMarketplace ||
						showMcp ||
						showAccount ||
						showWorktrees ||
						showWalkthrough
					}
					showAnnouncement={showAnnouncement}
					showHistoryView={navigateToHistory}
				/>
			</div>
		</div>
	)
}

const App = () => {
	return (
		<Providers>
			<AppContent />
		</Providers>
	)
}

export default App
