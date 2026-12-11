import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import { DEFAULT_BROWSER_SETTINGS } from "@shared/BrowserSettings"
import { DEFAULT_PLATFORM, type ExtensionState, type ExtensionStateUpdate, type PaneThreadView } from "@shared/ExtensionMessage"
import { DEFAULT_MCP_DISPLAY_MODE } from "@shared/McpDisplayMode"
import type { UserInfo } from "@shared/proto/cline/account"
import { EmptyRequest } from "@shared/proto/cline/common"
import type { OpenRouterCompatibleModelInfo, ProviderModelsResponse } from "@shared/proto/cline/models"
import { OnboardingModelGroup, type TerminalProfile } from "@shared/proto/cline/state"
import { convertProtoToClineMessage } from "@shared/proto-conversions/cline-message"
import { convertProtoMcpServersToMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import { fromProtobufModels } from "@shared/proto-conversions/models/typeConversion"
import { DEFAULT_HIDDEN_TOP_BAR_BUTTONS } from "@shared/topBarButtons"
import { parseWebviewState, type WebviewStatePayload } from "@shared/webview-state-payload"
import type React from "react"
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
	historyPatchesVersion,
	observeHistory,
	patchHistoryItem,
	subscribeHistoryPatches,
} from "@/components/inbox/optimisticHistory"
import { openTopBarPanel } from "@/components/topbar/topBarPanels"
import { dismissMenus } from "@/utils/dismissMenus"
import { noteStateArrived } from "@/utils/openTimings"
import {
	type ModelInfo,
	openRouterDefaultModelId,
	openRouterDefaultModelInfo,
	requestyDefaultModelId,
	requestyDefaultModelInfo,
} from "../../../src/shared/api"
import { Environment } from "../../../src/shared/config-types"
import type { McpServer, McpViewTab } from "../../../src/shared/mcp"
import {
	createReplicaState,
	type ReplicaState,
	applyMessage as reducerApplyMessage,
	applyStateSnapshot as reducerApplyStateSnapshot,
} from "../components/chat/chat-view/messageReducer"
import { paneDebug } from "../components/panes/paneDebug"
import {
	createSettingsNavigationRequest,
	type SettingsNavigationRequest,
	type SettingsNavigationTarget,
} from "../components/settings/settingsTargets"
import { toggleTopBarPanel } from "../components/topbar/topBarPanels"
import { McpServiceClient, ModelsServiceClient, StateServiceClient, UiServiceClient } from "../services/grpc-client"
import {
	fullPostBase,
	keepUnchanged,
	type LeftTranscript,
	lacksOrderedRows,
	nextLeftTranscript,
	resolveStatePost,
} from "./statePost"
import { StateSync } from "./stateSync"

const EMPTY_TOGGLES: Record<string, boolean> = Object.freeze({})

/**
 * The views of threads in unfocused panes after a state post: the post carries only views that
 * changed, plus the ids of every view the host still watches. A post without ids keeps them all.
 */
export function mergePaneThreadViews(
	previous: PaneThreadView[] | undefined,
	incoming: PaneThreadView[] | undefined,
	ids: string[] | undefined,
): PaneThreadView[] | undefined {
	if (!ids) return previous
	const byId = new Map((previous ?? []).map((view) => [view.id, view]))
	for (const view of incoming ?? []) byId.set(view.id, view)
	const next = ids.map((id) => byId.get(id)).filter((view): view is PaneThreadView => !!view)
	const unchanged = next.length === (previous?.length ?? 0) && next.every((view, index) => view === previous?.[index])
	return unchanged ? previous : next
}

export type ProviderId = string

interface ProviderModelsState {
	providerId: ProviderId
	models: Record<string, ModelInfo>
	defaultModelId: string
	configFingerprint: string
	requestId: string
	source?: string
	fetchedAt: number
	isLoading: boolean
	isStale: boolean
	error?: string
}

export interface ExtensionStateContextType extends ExtensionState {
	didHydrateState: boolean
	showWelcome: boolean
	onboardingModels: OnboardingModelGroup | undefined
	openRouterModels: Record<string, ModelInfo>
	vercelAiGatewayModels: Record<string, ModelInfo>
	hicapModels: Record<string, ModelInfo>
	liteLlmModels: Record<string, ModelInfo>
	openAiModels: string[]
	requestyModels: Record<string, ModelInfo>
	groqModels: Record<string, ModelInfo>
	basetenModels: Record<string, ModelInfo>
	huggingFaceModels: Record<string, ModelInfo>
	providerModelsByProvider: Partial<Record<ProviderId, ProviderModelsState>>
	latestModelRequestIdByProvider: Partial<Record<ProviderId, string>>
	mcpServers: McpServer[]
	totalTasksSize: number | null
	lastDismissedCliBannerVersion: number
	dismissedBanners?: Array<{ bannerId: string; dismissedAt: number }>

	availableTerminalProfiles: TerminalProfile[]

	// View state
	showMarketplace: boolean
	showMcp: boolean
	mcpTab?: McpViewTab
	showSettings: boolean
	settingsNavigationRequest?: SettingsNavigationRequest
	settingsInitialModelTab?: "recommended" | "free"
	showHistory: boolean
	showAccount: boolean
	showWorktrees: boolean
	showWalkthrough: boolean
	/** Set while the walkthrough page shows a stored agent-authored doc; unset for the thread diff. */
	walkthroughAuthoredId?: string
	/** The task (group) page or its notebook, shown in the sidebar in place of chat/home. */
	taskGroupView: TaskGroupViewState | null
	showAnnouncement: boolean
	expandTaskHeader: boolean
	/** Whether the VS Code window has focus (pushed by the host; true until told otherwise). */
	windowFocused: boolean

	// Setters
	setShowAnnouncement: (value: boolean) => void
	setShouldShowAnnouncement: (value: boolean) => void
	setMcpServers: (value: McpServer[]) => void
	setRequestyModels: (value: Record<string, ModelInfo>) => void
	setGroqModels: (value: Record<string, ModelInfo>) => void
	setBasetenModels: (value: Record<string, ModelInfo>) => void
	setHuggingFaceModels: (value: Record<string, ModelInfo>) => void
	setGlobalClineRulesToggles: (toggles: Record<string, boolean>) => void
	setLocalClineRulesToggles: (toggles: Record<string, boolean>) => void
	setLocalCursorRulesToggles: (toggles: Record<string, boolean>) => void
	setLocalWindsurfRulesToggles: (toggles: Record<string, boolean>) => void
	setLocalAgentsRulesToggles: (toggles: Record<string, boolean>) => void
	setLocalWorkflowToggles: (toggles: Record<string, boolean>) => void
	setGlobalWorkflowToggles: (toggles: Record<string, boolean>) => void
	setGlobalSkillsToggles: (toggles: Record<string, boolean>) => void
	setLocalSkillsToggles: (toggles: Record<string, boolean>) => void
	setRemoteRulesToggles: (toggles: Record<string, boolean>) => void
	setRemoteWorkflowToggles: (toggles: Record<string, boolean>) => void
	setTotalTasksSize: (value: number | null) => void
	setExpandTaskHeader: (value: boolean) => void
	setShowWelcome: (value: boolean) => void
	setOnboardingModels: (value: OnboardingModelGroup | undefined) => void
	startProviderModelsRequest: (providerId: ProviderId, requestId: string) => void
	applyProviderModelsResponse: (response: ProviderModelsResponse) => void

	// Refresh functions
	refreshOpenRouterModels: () => void
	refreshVercelAiGatewayModels: () => void
	refreshHicapModels: () => void
	refreshLiteLlmModels: () => Promise<void>
	setUserInfo: (userInfo?: UserInfo) => void

	// Navigation state setters
	setShowMarketplace: (value: boolean) => void
	setShowMcp: (value: boolean) => void
	setMcpTab: (tab?: McpViewTab) => void

	// Navigation functions
	navigateToMarketplace: () => void
	navigateToMcp: (tab?: McpViewTab) => void
	navigateToSettings: (targetSection?: SettingsNavigationTarget) => void
	navigateToSettingsModelPicker: (opts: {
		targetSection?: SettingsNavigationTarget
		initialModelTab?: "recommended" | "free"
	}) => void
	navigateToHistory: () => void
	navigateToAccount: () => void
	navigateToWorktrees: () => void
	navigateToWalkthrough: (authoredId?: string) => void
	/** Opens a task group's page (or its notebook) in the sidebar. */
	navigateToTaskGroup: (id: string, page?: TaskGroupPage) => void
	navigateToChat: () => void
	/** Shows home before the host finishes detaching the current session. */
	navigateHome: () => void

	// Hide functions
	hideSettings: () => void
	hideHistory: () => void
	hideAccount: () => void
	hideWorktrees: () => void
	hideWalkthrough: () => void
	hideTaskGroupView: () => void
	hideAnnouncement: () => void
	closeMarketplaceView: () => void
	closeMcpView: () => void

	// Message deep links: set when a vscode:// link opens a thread; the chat
	// view scrolls to the message, flashes it, then clears this.
	openMessageTarget?: { threadId: string; messageIndex: number; text: string; toolCallId?: string; block?: number }
	clearOpenMessageTarget: () => void
}

export type TaskGroupPage = "home" | "notebook"
export interface TaskGroupViewState {
	id: string
	page: TaskGroupPage
}

export const ExtensionStateContext = createContext<ExtensionStateContextType | undefined>(undefined)

export const ExtensionStateContextProvider: React.FC<{
	children: React.ReactNode
}> = ({ children }) => {
	// UI view state
	const [showMarketplace, setShowMarketplace] = useState(false)
	const [showMcp, setShowMcp] = useState(false)
	const [mcpTab, setMcpTab] = useState<McpViewTab | undefined>(undefined)
	const [showSettings, setShowSettings] = useState(false)
	const [settingsNavigationRequest, setSettingsNavigationRequest] = useState<SettingsNavigationRequest | undefined>(undefined)
	const [settingsInitialModelTab, setSettingsInitialModelTab] = useState<"recommended" | "free" | undefined>(undefined)
	const [showHistory, setShowHistory] = useState(false)
	const [showAccount, setShowAccount] = useState(false)
	const [showWorktrees, setShowWorktrees] = useState(false)
	const [showWalkthrough, setShowWalkthrough] = useState(false)
	const [walkthroughAuthoredId, setWalkthroughAuthoredId] = useState<string | undefined>(undefined)
	const hideWalkthrough = useCallback(() => {
		setShowWalkthrough(false)
		setWalkthroughAuthoredId(undefined)
	}, [])
	const [homePending, setHomePending] = useState(false)
	const homeSourceTaskRef = useRef<string>()
	const currentTaskIdRef = useRef<string>()
	const requestedThreadRef = useRef<string>()
	const [taskGroupView, setTaskGroupView] = useState<TaskGroupViewState | null>(null)
	const [showAnnouncement, setShowAnnouncement] = useState(false)
	const [windowFocused, setWindowFocused] = useState(true)

	// Helper for MCP view
	const closeMcpView = useCallback(() => {
		setShowMcp(false)
		setMcpTab(undefined)
	}, [setShowMcp, setMcpTab])
	const closeMarketplaceView = useCallback(() => {
		setShowMarketplace(false)
	}, [])

	// Hide functions
	const hideSettings = useCallback(() => {
		setShowSettings(false)
		setSettingsNavigationRequest(undefined)
		setSettingsInitialModelTab(undefined)
	}, [])
	const hideHistory = useCallback(() => setShowHistory(false), [setShowHistory])
	const hideAccount = useCallback(() => setShowAccount(false), [setShowAccount])
	const hideWorktrees = useCallback(() => setShowWorktrees(false), [setShowWorktrees])
	const hideTaskGroupView = useCallback(() => setTaskGroupView(null), [])
	const hideAnnouncement = useCallback(() => setShowAnnouncement(false), [setShowAnnouncement])

	// Navigation functions
	const navigateToMcp = useCallback(
		(tab?: McpViewTab) => {
			setShowSettings(false)
			setShowHistory(false)
			setShowAccount(false)
			setShowWorktrees(false)
			setShowWalkthrough(false)
			closeMcpView()
			if (tab) {
				setMcpTab(tab)
			}
			setShowMarketplace(true)
		},
		[closeMcpView, setMcpTab, setShowSettings, setShowHistory, setShowAccount, setShowWorktrees],
	)

	const navigateToMarketplace = useCallback(() => {
		setShowSettings(false)
		closeMcpView()
		setShowHistory(false)
		setShowAccount(false)
		setShowWorktrees(false)
		setShowWalkthrough(false)
		setShowMarketplace(true)
	}, [closeMcpView])

	const navigateToSettings = useCallback(
		(targetSection?: SettingsNavigationTarget) => {
			closeMarketplaceView()
			setShowHistory(false)
			closeMcpView()
			setShowAccount(false)
			setShowWorktrees(false)
			setShowWalkthrough(false)
			setSettingsNavigationRequest(targetSection ? createSettingsNavigationRequest(targetSection) : undefined)
			setSettingsInitialModelTab(undefined)
			setShowSettings(true)
		},
		[closeMarketplaceView, closeMcpView],
	)

	const navigateToSettingsModelPicker = useCallback(
		(opts: { targetSection?: SettingsNavigationTarget; initialModelTab?: "recommended" | "free" }) => {
			closeMarketplaceView()
			setShowHistory(false)
			closeMcpView()
			setShowAccount(false)
			setShowWorktrees(false)
			setShowWalkthrough(false)
			setSettingsNavigationRequest(opts.targetSection ? createSettingsNavigationRequest(opts.targetSection) : undefined)
			setSettingsInitialModelTab(opts.initialModelTab)
			setShowSettings(true)
		},
		[closeMarketplaceView, closeMcpView],
	)

	const navigateToHistory = useCallback(() => {
		closeMarketplaceView()
		setShowSettings(false)
		closeMcpView()
		setShowAccount(false)
		setShowWorktrees(false)
		setShowWalkthrough(false)
		setShowHistory(true)
	}, [closeMarketplaceView, setShowSettings, closeMcpView, setShowAccount, setShowWorktrees, setShowHistory])

	const navigateToAccount = useCallback(() => {
		closeMarketplaceView()
		setShowSettings(false)
		closeMcpView()
		setShowHistory(false)
		setShowWorktrees(false)
		setShowWalkthrough(false)
		setShowAccount(true)
	}, [closeMarketplaceView, setShowSettings, closeMcpView, setShowHistory, setShowWorktrees, setShowAccount])

	const navigateToWorktrees = useCallback(() => {
		closeMarketplaceView()
		setShowSettings(false)
		closeMcpView()
		setShowHistory(false)
		setShowAccount(false)
		setShowWalkthrough(false)
		setShowWorktrees(true)
	}, [closeMarketplaceView, setShowSettings, closeMcpView, setShowHistory, setShowAccount, setShowWorktrees])

	const navigateToTaskGroup = useCallback(
		(id: string, page: TaskGroupPage = "home") => {
			closeMarketplaceView()
			setShowSettings(false)
			closeMcpView()
			setShowHistory(false)
			setShowAccount(false)
			setShowWorktrees(false)
			setShowWalkthrough(false)
			setTaskGroupView({ id, page })
		},
		[closeMarketplaceView, closeMcpView],
	)

	const revealChat = useCallback(() => {
		closeMarketplaceView()
		setShowSettings(false)
		closeMcpView()
		setShowHistory(false)
		setShowAccount(false)
		setShowWorktrees(false)
		setShowWalkthrough(false)
		setTaskGroupView(null)
	}, [closeMarketplaceView, setShowSettings, closeMcpView, setShowHistory, setShowAccount, setShowWorktrees])

	const navigateToChat = useCallback(() => {
		setHomePending(false)
		revealChat()
	}, [revealChat])

	useEffect(() => {
		const leaveHome = (event: Event) => {
			requestedThreadRef.current = (event as CustomEvent<string>).detail ?? "*"
		}
		document.addEventListener("cline:open-thread", leaveHome)
		return () => document.removeEventListener("cline:open-thread", leaveHome)
	}, [])

	const navigateHome = useCallback(() => {
		revealChat()
		homeSourceTaskRef.current = currentTaskIdRef.current
		requestedThreadRef.current = undefined
		setShowAnnouncement(false)
		openTopBarPanel(null)
		document.dispatchEvent(new Event("cline:home"))
		setHomePending(true)
	}, [revealChat])

	const navigateToWalkthrough = useCallback(
		(authoredId?: string) => {
			navigateToChat()
			// Guard against being wired straight to onClick, which passes a click event here.
			setWalkthroughAuthoredId(typeof authoredId === "string" ? authoredId : undefined)
			setShowWalkthrough(true)
		},
		[navigateToChat],
	)

	const [state, setState] = useState<ExtensionState>({
		version: "",
		clineMessages: [],
		queuedPrompts: [],
		sessionStatuses: {},
		subagentCounts: {},
		enterSendsAs: "steer",
		promptStash: [],
		taskHistory: [],
		taskGroups: [],
		shouldShowAnnouncement: false,
		autoApprovalSettings: DEFAULT_AUTO_APPROVAL_SETTINGS,
		browserSettings: DEFAULT_BROWSER_SETTINGS,
		preferredLanguage: "English",
		mode: "act",
		platform: DEFAULT_PLATFORM,
		environment: Environment.production,
		telemetrySetting: "unset",
		distinctId: "",
		planActSeparateModelsSetting: true,
		enableCheckpointsSetting: true,
		mcpDisplayMode: DEFAULT_MCP_DISPLAY_MODE,
		globalClineRulesToggles: {},
		localClineRulesToggles: {},
		localCursorRulesToggles: {},
		localWindsurfRulesToggles: {},
		localAgentsRulesToggles: {},
		localWorkflowToggles: {},
		globalWorkflowToggles: {},
		shellIntegrationTimeout: 4000,
		terminalReuseEnabled: true,
		vscodeTerminalExecutionMode: "vscodeTerminal",
		defaultTerminalProfile: "default",
		isNewUser: false,
		welcomeViewCompleted: false,
		onboardingModels: undefined,
		mcpResponsesCollapsed: false, // Default value (expanded), will be overwritten by extension state
		useAutoCondense: true,
		compactionStrategy: "basic",
		webSearchEnabled: false,
		subagentsEnabled: true,
		subagentsMaxConcurrent: 0,
		subagentsAllowWrite: true,
		subagentsAllowCommands: true,
		subagentsAllowMcp: true,
		subagentsAllowWeb: true,
		worktreesEnabled: { user: true, featureFlag: false },
		cloudSessionsAvailable: false,
		cloudSessionsEnabled: false,
		favoritedModelIds: [],
		lastDismissedInfoBannerVersion: 0,
		lastDismissedModelBannerVersion: 0,
		optOutOfRemoteConfig: false,
		remoteConfigAvailable: false,
		remoteConfigSettings: {},
		backgroundCommandRunning: false,
		backgroundCommandTaskId: undefined,
		foregroundCommandRunning: false,
		lastDismissedCliBannerVersion: 0,
		backgroundEditEnabled: false,
		showFeatureTips: false,
		threadToastsEnabled: true,
		threadToastSeconds: 5,
		continueAnswerOnActSwitch: true,
		sideInNewPane: false,
		oneViewEnabled: false,
		topBarHiddenButtons: DEFAULT_HIDDEN_TOP_BAR_BUTTONS,
		globalSkillsToggles: {},
		localSkillsToggles: {},

		// NEW: Add workspace information with defaults
		workspaceRoots: [],
		primaryRootIndex: 0,
		isMultiRootWorkspace: false,
		multiRootSetting: { user: false, featureFlag: false },
		hooksEnabled: false,
	})
	currentTaskIdRef.current = state.currentTaskItem?.id
	const patchVersion = useSyncExternalStore(subscribeHistoryPatches, historyPatchesVersion)
	const optimisticHistory = useMemo(() => {
		observeHistory(state.taskHistory)
		return state.taskHistory.map(patchHistoryItem)
	}, [state.taskHistory, patchVersion])
	const [expandTaskHeader, setExpandTaskHeader] = useState(true)
	const [didHydrateState, setDidHydrateState] = useState(false)

	const [showWelcome, setShowWelcome] = useState(false)
	const [onboardingModels, setOnboardingModels] = useState<OnboardingModelGroup | undefined>(undefined)

	const [openRouterModels, setOpenRouterModels] = useState<Record<string, ModelInfo>>({
		[openRouterDefaultModelId]: openRouterDefaultModelInfo,
	})
	const [vercelAiGatewayModels, setVercelAiGatewayModels] = useState<Record<string, ModelInfo>>({})
	const [hicapModels, setHicapModels] = useState<Record<string, ModelInfo>>({})
	const [liteLlmModels, setLiteLlmModels] = useState<Record<string, ModelInfo>>({})
	const [totalTasksSize, setTotalTasksSize] = useState<number | null>(null)
	const [availableTerminalProfiles, setAvailableTerminalProfiles] = useState<TerminalProfile[]>([])

	const [openAiModels, _setOpenAiModels] = useState<string[]>([])
	const [requestyModels, setRequestyModels] = useState<Record<string, ModelInfo>>({
		[requestyDefaultModelId]: requestyDefaultModelInfo,
	})
	// Groq and Baseten model lists start empty. The pickers populate them
	// from two sources: the SDK catalog over gRPC (`useProviderModels`)
	// for the curated set, and the host-side refresh RPCs
	// (`ModelsServiceClient.refreshGroqModelsRpc`,
	// `ModelsServiceClient.refreshBasetenModels`) for any models the
	// live API exposes on top of the SDK catalog.
	const [groqModelsState, setGroqModels] = useState<Record<string, ModelInfo>>({})
	const [basetenModelsState, setBasetenModels] = useState<Record<string, ModelInfo>>({})
	const [huggingFaceModels, setHuggingFaceModels] = useState<Record<string, ModelInfo>>({})
	const [providerModelsByProvider, setProviderModelsByProvider] = useState<Partial<Record<ProviderId, ProviderModelsState>>>({})
	const [latestModelRequestIdByProvider, setLatestModelRequestIdByProvider] = useState<Partial<Record<ProviderId, string>>>({})
	const latestModelRequestIdByProviderRef = useRef<Partial<Record<ProviderId, string>>>({})
	const [mcpServers, setMcpServers] = useState<McpServer[]>([])

	const startProviderModelsRequest = useCallback((providerId: ProviderId, requestId: string) => {
		latestModelRequestIdByProviderRef.current = { ...latestModelRequestIdByProviderRef.current, [providerId]: requestId }
		setLatestModelRequestIdByProvider((prev) => ({ ...prev, [providerId]: requestId }))
		setProviderModelsByProvider((prev) => ({
			...prev,
			[providerId]: {
				...(prev[providerId] ?? {
					providerId,
					models: {},
					defaultModelId: "",
					configFingerprint: "",
					fetchedAt: 0,
					isStale: false,
				}),
				providerId,
				requestId,
				isLoading: true,
				error: undefined,
			},
		}))
	}, [])

	const applyProviderModelsResponse = useCallback((response: ProviderModelsResponse) => {
		setProviderModelsByProvider((prevModels) => {
			const latestRequestId = latestModelRequestIdByProviderRef.current[response.providerId]
			if (latestRequestId !== response.requestId) {
				console.debug("Dropping stale provider models response", {
					providerId: response.providerId,
					requestId: response.requestId,
					latestRequestId,
				})
				return prevModels
			}

			return {
				...prevModels,
				[response.providerId]: {
					providerId: response.providerId,
					models: response.ok ? fromProtobufModels(response.models) : {},
					defaultModelId: response.defaultModelId ?? "",
					configFingerprint: response.configFingerprint,
					requestId: response.requestId,
					source: response.source,
					fetchedAt: response.fetchedAt,
					isLoading: false,
					isStale: false,
					error: response.ok ? undefined : response.error?.message,
				},
			}
		})
	}, [])

	// References to store subscription cancellation functions
	const stateSubscriptionRef = useRef<(() => void) | null>(null)

	const marketplaceButtonUnsubscribeRef = useRef<(() => void) | null>(null)
	const mcpButtonUnsubscribeRef = useRef<(() => void) | null>(null)
	const historyButtonClickedSubscriptionRef = useRef<(() => void) | null>(null)
	const chatButtonUnsubscribeRef = useRef<(() => void) | null>(null)
	const accountButtonClickedSubscriptionRef = useRef<(() => void) | null>(null)
	const settingsButtonClickedSubscriptionRef = useRef<(() => void) | null>(null)
	const worktreesButtonClickedSubscriptionRef = useRef<(() => void) | null>(null)
	const rulesButtonClickedSubscriptionRef = useRef<(() => void) | null>(null)
	const windowFocusSubscriptionRef = useRef<(() => void) | null>(null)
	const partialMessageUnsubscribeRef = useRef<(() => void) | null>(null)
	const openRouterModelsUnsubscribeRef = useRef<(() => void) | null>(null)
	const liteLlmModelsUnsubscribeRef = useRef<(() => void) | null>(null)
	const workspaceUpdatesUnsubscribeRef = useRef<(() => void) | null>(null)
	const openMessageUnsubscribeRef = useRef<(() => void) | null>(null)
	const [openMessageTarget, setOpenMessageTarget] = useState<
		{ threadId: string; messageIndex: number; text: string; toolCallId?: string; block?: number } | undefined
	>(undefined)
	const clearOpenMessageTarget = useCallback(() => setOpenMessageTarget(undefined), [])

	const mcpServersSubscriptionRef = useRef<(() => void) | null>(null)
	// Convergent-replica state for clineMessages. The partial-message stream and the full state
	// snapshots both feed this reducer so the transcript converges correctly regardless of
	// arrival order, duplication, or loss. See messageReducer.ts.
	const replicaRef = useRef<ReplicaState>(createReplicaState())
	// The transcript just left (another thread's), which the host may reference rows of (see state-delta.ts).
	const leftTranscriptRef = useRef<LeftTranscript>()

	// Subscribe to state updates and UI events using the gRPC streaming API
	useEffect(() => {
		// The host's state subscription. A post that counts on something the webview lacks (a row or
		// window it references isn't there at that revision, or a row it orders is gone) isn't applied:
		// the webview subscribes again, and that subscription's first post is the whole state.
		const sync = new StateSync<WebviewStatePayload>({
			subscribe: (callbacks) => StateServiceClient.subscribeToState(EmptyRequest.create({}), callbacks),
			apply: (response, fresh) => {
				if (!response.stateJson) return
				try {
					const parseStart = performance.now()
					const stateData = parseWebviewState(response)
					noteStateArrived(
						stateData.currentTaskItem?.id,
						typeof response.stateJson === "string" ? response.stateJson.length : response.stateJson.byteLength,
						performance.now() - parseStart,
					)
					applyPost(stateData, fresh)
				} catch (error) {
					console.error("Error parsing state JSON:", error)
				}
			},
			onResync: (reason) => {
				paneDebug("state.resync", "state")
				console.warn(`[state] subscribing again for the whole state: ${reason}`)
			},
		})
		const resync = (reason: string) => queueMicrotask(() => sync.resync(reason))
		const applyPost = (stateData: ExtensionStateUpdate, fresh: boolean) => {
			const requested = requestedThreadRef.current
			if (
				("version" in stateData && !stateData.currentTaskItem) ||
				(requested &&
					stateData.currentTaskItem &&
					(requested === stateData.currentTaskItem.id ||
						(requested === "*" && stateData.currentTaskItem.id !== homeSourceTaskRef.current)))
			)
				setHomePending(false)
			setState((prevState) => {
				// References resolve against what the webview has as this post applies (posts apply in order).
				const resolved = resolveStatePost(stateData, prevState, leftTranscriptRef.current)
				if (resolved.missing) {
					resync("a reference isn't there at its revision")
					return prevState
				}
				// The host's whole state replaces the transcript even at the version the webview has.
				if (fresh) replicaRef.current = { ...replicaRef.current, stateVersion: -1 }
				const next = nextState(prevState, keepUnchanged(resolved.post, prevState))
				if (stateData.clineMessages) {
					// What the transcript left, as the reducer took it (it drops a transcript an epoch has passed).
					leftTranscriptRef.current = nextLeftTranscript(
						{ clineMessages: next.clineMessages, transcriptWindow: next.transcriptWindow },
						prevState,
						leftTranscriptRef.current,
					)
				}
				// A post sending only changed rows counts on the rest: each row it orders must be here.
				if (lacksOrderedRows(resolved.post, replicaRef.current)) resync("an ordered row isn't there")
				return next
			})
		}
		const nextState = (prevState: ExtensionState, stateData: ExtensionStateUpdate): ExtensionState => {
			// Versioning logic for autoApprovalSettings
			const incomingVersion = stateData.autoApprovalSettings?.version ?? 1
			const currentVersion = prevState.autoApprovalSettings?.version ?? 1
			const shouldUpdateAutoApproval = incomingVersion > currentVersion

			// Route the snapshot's transcript through the convergent-replica reducer:
			// merge by ts/seq within the same epoch (never truncate), replace on a
			// newer epoch, ignore stale/older snapshots. Unstamped (classic/legacy)
			// state defaults to epoch 0 / version 0, which merges.
			const before = replicaRef.current
			replicaRef.current = reducerApplyStateSnapshot(
				replicaRef.current,
				stateData.clineMessages ?? [],
				stateData.epoch ?? 0,
				stateData.stateVersion ?? 0,
				stateData.turnState,
				stateData.transcriptWindow,
				stateData.transcriptOrder,
			)
			// A partial can move the epoch ahead of its snapshot. A post that's behind
			// skips only its transcript fields: the host won't resend the rest (history,
			// statuses, groups) until they change again.
			const staleTranscript =
				stateData.epoch !== undefined &&
				(stateData.epoch < before.epoch ||
					(stateData.epoch === before.epoch &&
						stateData.stateVersion !== undefined &&
						stateData.stateVersion < before.stateVersion &&
						!!(stateData.transcriptWindow || before.transcriptWindow)))
			// Use the seq-gated turnState from the replica, NOT the raw snapshot's, so a
			// late/stale snapshot carrying an older phase (e.g. "idle") cannot revert a
			// newer phase (e.g. "streaming") and hide the Cancel button. Falls back to
			// undefined for classic/legacy state.

			const newState: ExtensionState = {
				// Full snapshots still clear absent optional values such as currentTaskItem (a full post
				// that leaves out unchanged values names the cleared ones). Partial posts preserve the rest.
				...("version" in stateData ? fullPostBase(prevState, stateData) : prevState),
				...(stateData as ExtensionState),
				...(staleTranscript
					? {
							epoch: prevState.epoch,
							stateVersion: prevState.stateVersion,
							transcriptOrder: prevState.transcriptOrder,
						}
					: {}),
				clineMessages: replicaRef.current.messages,
				turnState: replicaRef.current.turnState,
				transcriptWindow: replicaRef.current.transcriptWindow,
				taskHistory: stateData.taskHistory ?? prevState.taskHistory,
				sessionStatuses: stateData.sessionStatuses ?? prevState.sessionStatuses,
				subagentCounts: stateData.subagentCounts ?? prevState.subagentCounts,
				taskGroups: stateData.taskGroups ?? prevState.taskGroups,
				// Pane views arrive only when they change; the id list says which still exist.
				paneThreadViews: mergePaneThreadViews(
					prevState.paneThreadViews,
					stateData.paneThreadViews,
					stateData.paneThreadIds,
				),
				// An unversioned snapshot is a legacy full update. Do not
				// retain its predecessor's version across that boundary.
				taskHistoryVersion: stateData.taskHistoryVersion,
				autoApprovalSettings:
					shouldUpdateAutoApproval && stateData.autoApprovalSettings
						? stateData.autoApprovalSettings
						: prevState.autoApprovalSettings,
			}
			delete newState.clearedKeys
			delete newState.rowRefsRev

			// Update welcome screen state based on API configuration if welcome view not in progress
			if (!newState.welcomeViewCompleted && !showWelcome) {
				setShowWelcome(true)
				setOnboardingModels(newState.onboardingModels)
			} else if (newState.welcomeViewCompleted) {
				setShowWelcome(false)
				setOnboardingModels(undefined)
			}

			setDidHydrateState(true)

			return newState
		}

		// Set up state subscription
		sync.start()
		stateSubscriptionRef.current = () => sync.dispose()

		// Subscribe to MCP button clicked events with webview type
		mcpButtonUnsubscribeRef.current = UiServiceClient.subscribeToMcpButtonClicked(
			{},
			{
				onResponse: () => {
					dismissMenus()
					// The title bar's MCP servers button opens the servers overlay, or closes it when open (its "MCP server settings…" reaches the full page).
					toggleTopBarPanel("mcp")
				},
				onError: (error: any) => {
					console.error("Error in mcpButtonClicked subscription:", error)
				},
				onComplete: () => {
					console.log("mcpButtonClicked subscription completed")
				},
			},
		)

		marketplaceButtonUnsubscribeRef.current = UiServiceClient.subscribeToMarketplaceButtonClicked(EmptyRequest.create({}), {
			onResponse: () => {
				console.log("[DEBUG] Received marketplaceButtonClicked event from gRPC stream")
				dismissMenus()
				navigateToMarketplace()
			},
			onError: (error: any) => {
				console.error("Error in marketplaceButtonClicked subscription:", error)
			},
			onComplete: () => {
				console.log("marketplaceButtonClicked subscription completed")
			},
		})

		// Set up history button clicked subscription with webview type
		historyButtonClickedSubscriptionRef.current = UiServiceClient.subscribeToHistoryButtonClicked(
			{},
			{
				onResponse: () => {
					// When history button is clicked, navigate to history view
					console.log("[DEBUG] Received history button clicked event from gRPC stream")
					dismissMenus()
					navigateToHistory()
				},
				onError: (error: any) => {
					console.error("Error in history button clicked subscription:", error)
				},
				onComplete: () => {
					console.log("History button clicked subscription completed")
				},
			},
		)

		// Subscribe to chat button clicked events with webview type
		chatButtonUnsubscribeRef.current = UiServiceClient.subscribeToChatButtonClicked(
			{},
			{
				onResponse: (event) => {
					dismissMenus()
					if (event.goHome) navigateHome()
					else revealChat()
				},
				onError: (error: any) => {
					console.error("Error in chat button subscription:", error)
				},
				onComplete: () => {},
			},
		)

		// Subscribe to MCP servers updates
		mcpServersSubscriptionRef.current = McpServiceClient.subscribeToMcpServers(EmptyRequest.create(), {
			onResponse: (response: any) => {
				console.log("[DEBUG] Received MCP servers update from gRPC stream")
				if (response.mcpServers) {
					setMcpServers(convertProtoMcpServersToMcpServers(response.mcpServers))
				}
			},
			onError: (error: any) => {
				console.error("Error in MCP servers subscription:", error)
			},
			onComplete: () => {
				console.log("MCP servers subscription completed")
			},
		})

		// Set up settings button clicked subscription
		settingsButtonClickedSubscriptionRef.current = UiServiceClient.subscribeToSettingsButtonClicked(EmptyRequest.create({}), {
			onResponse: () => {
				// When settings button is clicked, navigate to settings
				dismissMenus()
				navigateToSettings()
			},
			onError: (error: any) => {
				console.error("Error in settings button clicked subscription:", error)
			},
			onComplete: () => {
				console.log("Settings button clicked subscription completed")
			},
		})

		// Set up worktrees button clicked subscription
		worktreesButtonClickedSubscriptionRef.current = UiServiceClient.subscribeToWorktreesButtonClicked(
			EmptyRequest.create({}),
			{
				onResponse: () => {
					// When worktrees button is clicked, navigate to worktrees
					dismissMenus()
					navigateToWorktrees()
				},
				onError: (error: any) => {
					console.error("Error in worktrees button clicked subscription:", error)
				},
				onComplete: () => {
					console.log("Worktrees button clicked subscription completed")
				},
			},
		)

		// The title bar's Rules & workflows button opens the rules overlay (again: closes it).
		rulesButtonClickedSubscriptionRef.current = UiServiceClient.subscribeToRulesButtonClicked(EmptyRequest.create({}), {
			onResponse: () => {
				dismissMenus()
				toggleTopBarPanel("rules")
			},
			onError: (error: any) => {
				console.error("Error in rules button clicked subscription:", error)
			},
			onComplete: () => {},
		})

		windowFocusSubscriptionRef.current = UiServiceClient.subscribeToWindowFocus(EmptyRequest.create({}), {
			onResponse: (response) => setWindowFocused(!!response.value),
			onError: (error: any) => {
				console.error("Error in window focus subscription:", error)
			},
			onComplete: () => {},
		})

		// Subscribe to partial message events
		partialMessageUnsubscribeRef.current = UiServiceClient.subscribeToPartialMessage(EmptyRequest.create({}), {
			onResponse: (protoMessage: any) => {
				try {
					// Validate critical fields
					if (!protoMessage.ts || protoMessage.ts <= 0) {
						console.error("Invalid timestamp in partial message:", protoMessage)
						return
					}

					const partialMessage = convertProtoToClineMessage(protoMessage)
					setState((prevState) => {
						// Route through the convergent-replica reducer: merge by ts keeping the
						// higher seq, fence stale epochs, never let an out-of-order or duplicate
						// delivery corrupt the transcript. Unstamped (classic/legacy) messages
						// default to epoch 0 and merge by ts as before.
						const before = replicaRef.current
						replicaRef.current = reducerApplyMessage(before, partialMessage)
						if (replicaRef.current === before) {
							// Stale/ignored — no change.
							return prevState
						}
						return { ...prevState, clineMessages: replicaRef.current.messages }
					})
				} catch (error) {
					console.error("Failed to process partial message:", error, protoMessage)
				}
			},
			onError: (error: any) => {
				console.error("Error in partialMessage subscription:", error)
			},
			onComplete: () => {
				console.log("[DEBUG] partialMessage subscription completed")
			},
		})

		// Subscribe to OpenRouter models updates
		openRouterModelsUnsubscribeRef.current = ModelsServiceClient.subscribeToOpenRouterModels(EmptyRequest.create({}), {
			onResponse: (response: OpenRouterCompatibleModelInfo) => {
				const models = fromProtobufModels(response.models)
				setOpenRouterModels({
					[openRouterDefaultModelId]: openRouterDefaultModelInfo, // in case the extension sent a model list without the default model
					...models,
				})
			},
			onError: (error: any) => {
				console.error("Error in OpenRouter models subscription:", error)
			},
			onComplete: () => {
				console.log("OpenRouter models subscription completed")
			},
		})

		// Subscribe to LiteLLM models updates
		liteLlmModelsUnsubscribeRef.current = ModelsServiceClient.subscribeToLiteLlmModels(EmptyRequest.create({}), {
			onResponse: (response: OpenRouterCompatibleModelInfo) => {
				const models = fromProtobufModels(response.models)
				setLiteLlmModels(models)
			},
			onError: (error: any) => {
				console.error("Error in LiteLLM models subscription:", error)
			},
			onComplete: () => {
				console.log("LiteLLM models subscription completed")
			},
		})

		// Initialize webview using gRPC
		UiServiceClient.initializeWebview(EmptyRequest.create({}))
			.then(() => {
				console.log("[DEBUG] Webview initialization completed via gRPC")
			})
			.catch((error) => {
				console.error("Failed to initialize webview via gRPC:", error)
			})

		// Set up account button clicked subscription
		accountButtonClickedSubscriptionRef.current = UiServiceClient.subscribeToAccountButtonClicked(EmptyRequest.create(), {
			onResponse: () => {
				// When account button is clicked, navigate to account view
				console.log("[DEBUG] Received account button clicked event from gRPC stream")
				dismissMenus()
				navigateToAccount()
			},
			onError: (error: any) => {
				console.error("Error in account button clicked subscription:", error)
			},
			onComplete: () => {
				console.log("Account button clicked subscription completed")
			},
		})

		// Fetch available terminal profiles on launch
		StateServiceClient.getAvailableTerminalProfiles(EmptyRequest.create({}))
			.then((response) => {
				setAvailableTerminalProfiles(response.profiles)
			})
			.catch((error) => {
				console.error("Failed to fetch available terminal profiles:", error)
			})

		// Subscribe to message deep-link events (vscode://…/thread/<id>?m=<index>)
		openMessageUnsubscribeRef.current = UiServiceClient.subscribeToOpenMessage(EmptyRequest.create({}), {
			onResponse: (event: any) => {
				if (event?.threadId) {
					revealChat()
					setOpenMessageTarget({
						threadId: event.threadId,
						messageIndex: event.messageIndex,
						text: event.text ?? "",
						toolCallId: event.toolCallId || undefined,
						block: event.block ?? undefined,
					})
				}
			},
			onError: (error: any) => {
				console.error("Error in openMessage subscription:", error)
			},
			onComplete: () => {},
		})

		// Clean up subscriptions when component unmounts
		return () => {
			if (stateSubscriptionRef.current) {
				stateSubscriptionRef.current()
				stateSubscriptionRef.current = null
			}
			if (mcpButtonUnsubscribeRef.current) {
				mcpButtonUnsubscribeRef.current()
				mcpButtonUnsubscribeRef.current = null
			}
			if (marketplaceButtonUnsubscribeRef.current) {
				marketplaceButtonUnsubscribeRef.current()
				marketplaceButtonUnsubscribeRef.current = null
			}
			if (historyButtonClickedSubscriptionRef.current) {
				historyButtonClickedSubscriptionRef.current()
				historyButtonClickedSubscriptionRef.current = null
			}
			if (chatButtonUnsubscribeRef.current) {
				chatButtonUnsubscribeRef.current()
				chatButtonUnsubscribeRef.current = null
			}
			if (accountButtonClickedSubscriptionRef.current) {
				accountButtonClickedSubscriptionRef.current()
				accountButtonClickedSubscriptionRef.current = null
			}
			if (settingsButtonClickedSubscriptionRef.current) {
				settingsButtonClickedSubscriptionRef.current()
				settingsButtonClickedSubscriptionRef.current = null
			}
			windowFocusSubscriptionRef.current?.()
			windowFocusSubscriptionRef.current = null
			if (worktreesButtonClickedSubscriptionRef.current) {
				worktreesButtonClickedSubscriptionRef.current()
				worktreesButtonClickedSubscriptionRef.current = null
			}
			rulesButtonClickedSubscriptionRef.current?.()
			rulesButtonClickedSubscriptionRef.current = null
			if (partialMessageUnsubscribeRef.current) {
				partialMessageUnsubscribeRef.current()
				partialMessageUnsubscribeRef.current = null
			}
			if (openRouterModelsUnsubscribeRef.current) {
				openRouterModelsUnsubscribeRef.current()
				openRouterModelsUnsubscribeRef.current = null
			}
			if (liteLlmModelsUnsubscribeRef.current) {
				liteLlmModelsUnsubscribeRef.current()
				liteLlmModelsUnsubscribeRef.current = null
			}
			if (workspaceUpdatesUnsubscribeRef.current) {
				workspaceUpdatesUnsubscribeRef.current()
				workspaceUpdatesUnsubscribeRef.current = null
			}
			if (openMessageUnsubscribeRef.current) {
				openMessageUnsubscribeRef.current()
				openMessageUnsubscribeRef.current = null
			}
			if (mcpServersSubscriptionRef.current) {
				mcpServersSubscriptionRef.current()
				mcpServersSubscriptionRef.current = null
			}
		}
	}, [])

	const refreshOpenRouterModels = useCallback(() => {
		ModelsServiceClient.refreshOpenRouterModelsRpc(EmptyRequest.create({}))
			.then((response: OpenRouterCompatibleModelInfo) => {
				const models = fromProtobufModels(response.models)
				setOpenRouterModels({
					[openRouterDefaultModelId]: openRouterDefaultModelInfo, // in case the extension sent a model list without the default model
					...models,
				})
			})
			.catch((error: Error) => console.error("Failed to refresh OpenRouter models:", error))
	}, [])

	const refreshHicapModels = useCallback(() => {
		ModelsServiceClient.refreshHicapModels(EmptyRequest.create({}))
			.then((response: OpenRouterCompatibleModelInfo) => {
				const models = response.models
				setHicapModels({
					...models,
				})
			})
			.catch((error: Error) => console.error("Failed to refresh Hicap models:", error))
	}, [])

	const refreshLiteLlmModels = useCallback(() => {
		return ModelsServiceClient.refreshLiteLlmModelsRpc(EmptyRequest.create({}))
			.then((response: OpenRouterCompatibleModelInfo) => {
				const models = fromProtobufModels(response.models)
				setLiteLlmModels(models)
			})
			.catch((error: Error) => console.error("Failed to refresh LiteLLM models:", error))
	}, [])

	const refreshBasetenModels = useCallback(() => {
		ModelsServiceClient.refreshBasetenModelsRpc(EmptyRequest.create({}))
			.then((response) => {
				// Live-fetched Baseten models. The SDK-curated catalog is
				// pulled separately by BasetenModelPicker via
				// `useProviderModels("baseten")` and merged on top of this
				// dynamic slice at render time.
				setBasetenModels(fromProtobufModels(response.models))
			})
			.catch((err) => console.error("Failed to refresh Baseten models:", err))
	}, [])

	const refreshVercelAiGatewayModels = useCallback(() => {
		ModelsServiceClient.refreshVercelAiGatewayModelsRpc(EmptyRequest.create({}))
			.then((response: OpenRouterCompatibleModelInfo) => {
				const models = fromProtobufModels(response.models)
				setVercelAiGatewayModels(models)
			})
			.catch((error: Error) => console.error("Failed to refresh Vercel AI Gateway models:", error))
	}, [])

	// Auto-refresh model lists on API key availability
	useEffect(() => {
		if (!openRouterModels || Object.keys(openRouterModels).length <= 1) {
			refreshOpenRouterModels()
		}
		if (!vercelAiGatewayModels || Object.keys(vercelAiGatewayModels).length === 0) {
			refreshVercelAiGatewayModels()
		}
		if (state.apiConfiguration?.basetenApiKey) {
			refreshBasetenModels()
		}
		if (state.apiConfiguration?.liteLlmApiKey) {
			refreshLiteLlmModels()
		}
	}, [
		refreshOpenRouterModels,
		refreshVercelAiGatewayModels,
		state?.apiConfiguration?.basetenApiKey,
		refreshBasetenModels,
		state?.apiConfiguration?.liteLlmApiKey,
		refreshLiteLlmModels,
	])

	// Stable setters: effects that list one in their dependencies (the Rules panel's refresh) must not
	// run again on every render, or each refresh's answer starts the next one.
	const toggleSetters = useMemo(() => {
		const toggles =
			<K extends keyof ExtensionState>(key: K) =>
			(value: ExtensionState[K]) =>
				setState((prevState) => ({ ...prevState, [key]: value }))
		return {
			setGlobalClineRulesToggles: toggles("globalClineRulesToggles"),
			setLocalClineRulesToggles: toggles("localClineRulesToggles"),
			setLocalCursorRulesToggles: toggles("localCursorRulesToggles"),
			setLocalWindsurfRulesToggles: toggles("localWindsurfRulesToggles"),
			setLocalAgentsRulesToggles: toggles("localAgentsRulesToggles"),
			setLocalWorkflowToggles: toggles("localWorkflowToggles"),
			setGlobalWorkflowToggles: toggles("globalWorkflowToggles"),
			setGlobalSkillsToggles: toggles("globalSkillsToggles"),
			setLocalSkillsToggles: toggles("localSkillsToggles"),
			setRemoteRulesToggles: toggles("remoteRulesToggles"),
			setRemoteWorkflowToggles: toggles("remoteWorkflowToggles"),
			setShouldShowAnnouncement: toggles("shouldShowAnnouncement"),
			setUserInfo: (userInfo?: UserInfo) => setState((prevState) => ({ ...prevState, userInfo })),
		}
	}, [])

	// Memoized: a render of this provider that changes nothing (a setter, an unrelated local state) must
	// not hand every consumer (each pane's chat and rows) a new value.
	const contextValue = useMemo<ExtensionStateContextType>(
		() => ({
			...state,
			taskHistory: optimisticHistory,
			currentTaskItem: homePending
				? undefined
				: state.currentTaskItem
					? patchHistoryItem(state.currentTaskItem)
					: undefined,
			...(homePending ? { clineMessages: [], transcriptWindow: undefined, turnState: undefined, queuedPrompts: [] } : {}),
			didHydrateState,
			showWelcome,
			onboardingModels,
			openRouterModels,
			vercelAiGatewayModels,
			hicapModels,
			liteLlmModels,
			openAiModels,
			requestyModels,
			groqModels: groqModelsState,
			basetenModels: basetenModelsState,
			huggingFaceModels,
			providerModelsByProvider,
			latestModelRequestIdByProvider,
			mcpServers,
			totalTasksSize,
			availableTerminalProfiles,
			showMarketplace,
			showMcp,
			mcpTab,
			showSettings,
			settingsNavigationRequest,
			settingsInitialModelTab,
			windowFocused,
			showHistory,
			showAccount,
			showWorktrees,
			showWalkthrough,
			walkthroughAuthoredId,
			taskGroupView,
			showAnnouncement,
			globalClineRulesToggles: state.globalClineRulesToggles || EMPTY_TOGGLES,
			localClineRulesToggles: state.localClineRulesToggles || EMPTY_TOGGLES,
			localCursorRulesToggles: state.localCursorRulesToggles || EMPTY_TOGGLES,
			localWindsurfRulesToggles: state.localWindsurfRulesToggles || EMPTY_TOGGLES,
			localAgentsRulesToggles: state.localAgentsRulesToggles || EMPTY_TOGGLES,
			localWorkflowToggles: state.localWorkflowToggles || EMPTY_TOGGLES,
			globalWorkflowToggles: state.globalWorkflowToggles || EMPTY_TOGGLES,
			remoteRulesToggles: state.remoteRulesToggles || EMPTY_TOGGLES,
			remoteWorkflowToggles: state.remoteWorkflowToggles || EMPTY_TOGGLES,
			enableCheckpointsSetting: state.enableCheckpointsSetting,

			// Navigation functions
			navigateToMarketplace,
			navigateToMcp,
			navigateToSettings,
			navigateToSettingsModelPicker,
			navigateToHistory,
			navigateToAccount,
			navigateToWorktrees,
			navigateToWalkthrough,
			navigateToTaskGroup,
			navigateToChat,
			navigateHome,

			// Message deep links
			openMessageTarget,
			clearOpenMessageTarget,

			// Hide functions
			hideSettings,
			hideHistory,
			hideAccount,
			hideWorktrees,
			hideWalkthrough,
			hideTaskGroupView,
			hideAnnouncement,
			closeMarketplaceView,
			setShowAnnouncement,
			setShowWelcome,
			setOnboardingModels,
			startProviderModelsRequest,
			applyProviderModelsResponse,
			setMcpServers,
			setRequestyModels,
			setGroqModels,
			setBasetenModels,
			setHuggingFaceModels,
			setShowMarketplace,
			setShowMcp,
			closeMcpView,
			...toggleSetters,
			setMcpTab,
			setTotalTasksSize,
			refreshOpenRouterModels,
			refreshVercelAiGatewayModels,
			refreshHicapModels,
			refreshLiteLlmModels,
			expandTaskHeader,
			setExpandTaskHeader,
		}),
		[
			state,
			homePending,
			applyProviderModelsResponse,
			availableTerminalProfiles,
			basetenModelsState,
			clearOpenMessageTarget,
			closeMarketplaceView,
			closeMcpView,
			didHydrateState,
			expandTaskHeader,
			groqModelsState,
			hicapModels,
			hideAccount,
			hideAnnouncement,
			hideHistory,
			hideSettings,
			hideTaskGroupView,
			hideWalkthrough,
			hideWorktrees,
			huggingFaceModels,
			latestModelRequestIdByProvider,
			liteLlmModels,
			mcpServers,
			mcpTab,
			navigateHome,
			navigateToAccount,
			navigateToChat,
			navigateToHistory,
			navigateToMarketplace,
			navigateToMcp,
			navigateToSettings,
			navigateToSettingsModelPicker,
			navigateToTaskGroup,
			navigateToWalkthrough,
			navigateToWorktrees,
			onboardingModels,
			openAiModels,
			openMessageTarget,
			openRouterModels,
			optimisticHistory,
			providerModelsByProvider,
			refreshHicapModels,
			refreshLiteLlmModels,
			refreshOpenRouterModels,
			refreshVercelAiGatewayModels,
			requestyModels,
			setBasetenModels,
			setExpandTaskHeader,
			setGroqModels,
			setHuggingFaceModels,
			setMcpServers,
			setMcpTab,
			setOnboardingModels,
			setRequestyModels,
			setShowAnnouncement,
			setShowMarketplace,
			setShowMcp,
			setShowWelcome,
			setTotalTasksSize,
			settingsInitialModelTab,
			settingsNavigationRequest,
			showAccount,
			showAnnouncement,
			showHistory,
			showMarketplace,
			showMcp,
			showSettings,
			showWalkthrough,
			showWelcome,
			showWorktrees,
			startProviderModelsRequest,
			taskGroupView,
			toggleSetters,
			totalTasksSize,
			vercelAiGatewayModels,
			walkthroughAuthoredId,
			windowFocused,
		],
	)

	return <ExtensionStateContext.Provider value={contextValue}>{children}</ExtensionStateContext.Provider>
}

export const useExtensionState = () => {
	const context = useContext(ExtensionStateContext)
	if (context === undefined) {
		throw new Error("useExtensionState must be used within an ExtensionStateContextProvider")
	}
	return context
}
