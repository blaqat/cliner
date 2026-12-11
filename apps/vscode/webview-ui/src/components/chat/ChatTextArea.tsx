import { mentionRegex } from "@shared/context-mentions"
import { type ParsedMessageLink, parseMessageLink } from "@shared/message-links"
import { StartAutomationRunRequest, TrustAutomationRequest } from "@shared/proto/cline/automation"
import { StringRequest } from "@shared/proto/cline/common"
import { FileSearchRequest, FileSearchType, RelativePathsRequest } from "@shared/proto/cline/file"
import { PlanActMode, TogglePlanActModeRequest } from "@shared/proto/cline/state"
import type { ScriptValues } from "@shared/scripts"
import { type SlashCommand } from "@shared/slashCommands"
import { TriangleAlertIcon } from "lucide-react"
import type React from "react"
import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import DynamicTextArea from "react-textarea-autosize"
import { AutomationArgsRow, type AutomationArgsRowHandle } from "@/components/automations/AutomationArgsRow"
import AutomationStartForm from "@/components/automations/AutomationStartForm"
import { AutomationsChip, AutomationsChipLine } from "@/components/automations/AutomationsChip"
import {
	type AutomationDraft,
	automationDraftValues,
	parseAutomationDraft,
	serializeAutomationDraft,
	withTagValues,
} from "@/components/automations/automationInput"
import { automationComposerState, runForAutomationThread } from "@/components/automations/automationRunView"
import { useAutomationSendError } from "@/components/automations/automationSendError"
import { useRunActions } from "@/components/automations/runActions"
import { runProblems } from "@/components/automations/willRun"
import ContextMenu from "@/components/chat/ContextMenu"
import { CHAT_CONSTANTS } from "@/components/chat/chat-view/constants"
import SlashCommandMenu from "@/components/chat/SlashCommandMenu"
import { StyledSourceLayer, useStyledSourceLayer } from "@/components/common/StyledTextarea"
import Thumbnails from "@/components/common/Thumbnails"
import { usePaneDebugRender } from "@/components/panes/paneDebug"
import { useIsActivePane, usePaneScope } from "@/components/panes/paneScopeContext"
import { getModeSpecificFields } from "@/components/settings/utils/providerUtils"
import { getSideThreadSlots } from "@/components/sideThreads/sideThreadStore"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { usePlatform } from "@/context/PlatformContext"
import { useAutomationRuns } from "@/hooks/useAutomationRuns"
import { applyAutomationList, refreshAutomations, runnableAutomations, useAutomations } from "@/hooks/useAutomations"
import { useNormalizedApiConfiguration } from "@/hooks/useNormalizedApiConfiguration"
import { cn } from "@/lib/utils"
import { AutomationServiceClient, FileServiceClient, StateServiceClient } from "@/services/grpc-client"
import {
	ContextMenuOptionType,
	getContextMenuOptionIndex,
	getContextMenuOptions,
	insertMention,
	insertMentionDirectly,
	removeMention,
	type SearchResult,
	shouldShowContextMenu,
} from "@/utils/context-mentions"
import { useDismissOnLeave } from "@/utils/dismissMenus"
import { useMetaKeyDetection, useShortcut } from "@/utils/hooks"
import { detectAltKeyChar, isSafari, modKeyLabel } from "@/utils/platformUtils"
import {
	getMatchingSlashCommands,
	insertSlashCommand,
	MODE_SWITCHED_BY_COMMAND_EVENT,
	parseModeSwitchCommand,
	removeSlashCommand,
	shouldShowSlashCommandsMenu,
	slashCommandDeleteRegex,
	validateSlashCommand,
} from "@/utils/slash-commands"
import { useResolvedComposerTaskGroup } from "../taskGroup/composerTaskGroup"
import DetectedTicketChips from "../taskGroup/DetectedTicketChips"
import { USE_SCRIPT_EVENT } from "../topbar/topBarPanels"
import type { ModeSwitchDraft } from "./chat-textarea-mode-toggle"
import { dismissSideQuestion } from "./chat-view/utils/asideUtils"
import { type EnterSendsAs, resolveSubmitKey, type SendKind } from "./chat-view/utils/composerKeys"
import type { PromptStashEntry } from "./chat-view/utils/promptStash"
import { buildThreadPath } from "./chat-view/utils/threadUtils"
import AttachButton from "./composer/AttachButton"
import { type ComposerRowLayout, composerChipMinWidth, useComposerRowLayout } from "./composer/composerRowLayout"
import { modelSendBlock } from "./composer/composerSelection"
import ModelEffortChip from "./composer/ModelEffortChip"
import SendSplitButton, { PLAN_MODE_COLOR } from "./composer/SendSplitButton"
import { ShrinkSlot } from "./composer/ShrinkSlot"
import { selectedModelOffersLevels } from "./composer/selectedConfiguredModel"
import WherePill, { ComposerTaskGroupSheet } from "./composer/WherePill"
import { WorkspaceButton, WorktreeStartNotice } from "./composer/worktreeSlot"
import NoteMentionMenu from "./NoteMentionMenu"
import {
	findNoteMention,
	groupNotesToOptions,
	insertNoteMention,
	matchNotes,
	type NoteMentionOption,
	useAllNotes,
} from "./noteMentions"
import PromptStashButton from "./PromptStashButton"
import { makeTokenFinder, StyledSourceRenderer } from "./styledSource"
import ThreadMentionMenu from "./ThreadMentionMenu"
import { findThreadMention, insertThreadMention, type ThreadMentionOption, useThreadMentionMatches } from "./threadMentions"

const { MAX_IMAGES_AND_FILES_PER_MESSAGE } = CHAT_CONSTANTS

const getImageDimensions = (dataUrl: string): Promise<{ width: number; height: number }> => {
	return new Promise((resolve, reject) => {
		const img = new Image()
		img.onload = () => {
			if (img.naturalWidth > 7500 || img.naturalHeight > 7500) {
				reject(new Error("Image dimensions exceed maximum allowed size of 7500px."))
			} else {
				resolve({ width: img.naturalWidth, height: img.naturalHeight })
			}
		}
		img.onerror = (err) => {
			console.error("Failed to load image for dimension check:", err)
			reject(new Error("Failed to load image to check dimensions."))
		}
		img.src = dataUrl
	})
}

// Set to "File" option by default
const DEFAULT_CONTEXT_MENU_OPTION = getContextMenuOptionIndex(ContextMenuOptionType.File)

export interface ChatTextAreaProps {
	inputValue: string
	/** Whether quotes are attached above the composer; counts as draft content for Esc-to-stash. */
	hasQuotes?: boolean
	/** Quote chips shown in one row at the top of the input box. */
	quoteTags?: React.ReactNode
	setInputValue: (value: string) => void
	/** The user picked this thread from the `thread:` mention menu (its token was just inserted). */
	onThreadPicked?: (threadId: string) => void
	/** The script run the draft holds after a user edit: set when it starts with a runnable `/script options`. */
	onScriptRun?: (scriptRun: { name: string; values: ScriptValues } | undefined) => void
	sendingDisabled: boolean
	placeholderText: string
	selectedFiles: string[]
	selectedImages: string[]
	setSelectedImages: React.Dispatch<React.SetStateAction<string[]>>
	setSelectedFiles: React.Dispatch<React.SetStateAction<string[]>>
	onSend: () => void
	onSelectFilesAndImages: () => void
	shouldDisableFilesAndImages: boolean
	onHeightChange?: (height: number) => void
	onFocusChange?: (isFocused: boolean) => void
	stashEntries?: PromptStashEntry[]
	/** Stashes and clears the current draft. Returns false when there was nothing to stash. */
	onStash?: () => boolean
	onRestoreStash?: (id: string) => void
	onDeleteStash?: (id: string) => void
	/** The focused task is mid-turn: submits become steer / interject. */
	isRunning?: boolean
	/** No task is open (home composer): Ctrl/Cmd+Enter starts the chat in the background. */
	isHome?: boolean
	/** What Enter does while running; Ctrl/Cmd+Enter does the other. */
	enterSendsAs?: EnterSendsAs
	/** Sends as interject / aside / background. Steer and normal sends go through `onSend`. */
	onSendAs?: (kind: Exclude<SendKind, "send" | "steer">) => void
	/**
	 * The context ring (and, near the limit, the Compact chip) left of the model chip. The row
	 * collapses the Compact chip to its icon when narrow; `render` gets the result.
	 */
	usageIndicator?: {
		hasCompactNudge: boolean
		render: (layout: ComposerRowLayout) => React.ReactNode
	}
	/** Opens a task group's page (the task pill's "Open task"). */
	onOpenTaskGroup?: (taskGroupId: string) => void
	/** A vscode:// message link was pasted — becomes a message tag (context, not a quote) instead of raw text. */
	onPasteMessageLink?: (link: ParsedMessageLink, rawUrl: string) => void
	/**
	 * The whole draft (quotes, message tags and thread picks too) for an Ask/Act switch to carry, and how to
	 * drop what the switch sent. Without it the switch carries only the text box and its attachments.
	 */
	takeModeSwitchDraft?: () => ModeSwitchDraft
}

interface GitCommit {
	type: ContextMenuOptionType.Git
	value: string
	label: string
	description: string
}

/** Text-to-action-row gap inside the composer card (the row sits right under the text). */
const TEXT_BOTTOM_PADDING = 4
const QUOTE_ROW_HEIGHT = 24

const ChatTextArea = forwardRef<HTMLTextAreaElement, ChatTextAreaProps>(
	(
		{
			inputValue: draftValue,
			setInputValue: setDraftInputValue,
			onThreadPicked,
			onScriptRun,
			sendingDisabled,
			placeholderText,
			selectedFiles,
			selectedImages,
			setSelectedImages,
			setSelectedFiles,
			onSend,
			onSelectFilesAndImages,
			shouldDisableFilesAndImages,
			onHeightChange,
			onFocusChange,
			hasQuotes = false,
			quoteTags,
			stashEntries = [],
			onStash,
			onRestoreStash,
			onDeleteStash,
			isRunning = false,
			isHome = false,
			enterSendsAs = "steer",
			onSendAs,
			usageIndicator,
			onOpenTaskGroup,
			onPasteMessageLink,
			takeModeSwitchDraft,
		},
		ref,
	) => {
		usePaneDebugRender("ChatTextArea")
		const {
			mode,
			apiConfiguration,
			composerApiSelection,
			composerNextMessageOnly,
			modelSettings,
			openRouterModels,
			platform,
			localWorkflowToggles,
			globalWorkflowToggles,
			remoteWorkflowToggles,
			remoteConfigSettings,
			navigateToSettingsModelPicker,
			mcpServers,
			currentTaskItem,
			taskHistory,
			taskGroups,
			currentBranch,
		} = useExtensionState()
		const [isTextAreaFocused, setIsTextAreaFocused] = useState(false)
		const [isDraggingOver, setIsDraggingOver] = useState(false)
		const [gitCommits, setGitCommits] = useState<GitCommit[]>([])
		const [showSlashCommandsMenu, setShowSlashCommandsMenu] = useState(false)
		const [selectedSlashCommandsIndex, setSelectedSlashCommandsIndex] = useState(0)
		const [slashCommandsQuery, setSlashCommandsQuery] = useState("")
		const slashCommandsMenuContainerRef = useRef<HTMLDivElement>(null)

		const [thumbnailsHeight, setThumbnailsHeight] = useState(0)
		// Space reserved above the text for the quote chip row.
		const quoteRowHeight = quoteTags ? QUOTE_ROW_HEIGHT : 0
		const [textAreaBaseHeight, setTextAreaBaseHeight] = useState<number | undefined>(undefined)
		const [showContextMenu, setShowContextMenu] = useState(false)
		const [cursorPosition, setCursorPosition] = useState(0)
		const [searchQuery, setSearchQuery] = useState("")
		const textAreaRef = useRef<HTMLTextAreaElement | null>(null)
		// Automations: offered by the slash menu (where scripts were) and the Rules overlay's Automations tab. A draft
		// starting with `/automation-name ` shows the start form above the input, and Run starts it instead of sending.
		const automationsSnapshot = useAutomations()
		const runnable = useMemo(() => runnableAutomations(automationsSnapshot.automations), [automationsSnapshot])
		const scriptCommands = useMemo<SlashCommand[]>(
			() =>
				runnable.map((automation) => ({
					name: automation.name,
					description: automation.definition.description,
					section: "script" as const,
				})),
			[runnable],
		)
		// A draft starting with `/automation-name ` is an automation draft: its arguments show as chips above
		// the text box, and the text box holds only the context for the run. Everything below that reads or
		// writes `inputValue` (mentions, notes, paste, the highlight layer) works on that context.
		// An automation thread: typing answers its Ask you or adds context for the steps to come, never a model
		// turn; once the run has ended the composer says so and offers Run again.
		const automationThread = currentTaskItem?.automation
		const automationRuns = useAutomationRuns(!!automationThread)
		const automationThreadRun = automationThread ? runForAutomationThread(automationRuns, currentTaskItem) : undefined
		const automationThreadState = automationThread
			? automationComposerState(automationThreadRun, automationThread.name)
			: undefined
		// Mode doesn't apply in an automation thread (it never talks to a model), so the composer isn't tinted by it.
		const tintMode = automationThread ? "act" : mode
		const automationThreadClosed =
			automationThreadState?.kind === "ended" ||
			automationThreadState?.kind === "unknown" ||
			automationThreadState?.kind === "elsewhere"
				? automationThreadState.reason
				: undefined
		const automationSendError = useAutomationSendError(automationThread ? currentTaskItem?.id : undefined)
		const automationThreadActions = useRunActions(
			automationThreadRun ?? {
				id: "",
				automation: "",
				title: "",
				values: {},
				taskGroupId: "",
				status: "done",
				steps: [],
				startedAt: 0,
			},
		)
		// `#note` mentions search every task's notes; the task this composer's
		// thread (or task page) belongs to ranks first and inserts bare `#slug`.
		// Picks from other tasks insert `#<group>/<slug>` so the host can resolve
		// them against that task's notebook.
		const composerTaskGroupId = useResolvedComposerTaskGroup()
		const noteTaskGroupId = currentTaskItem
			? buildThreadPath(currentTaskItem, taskHistory ?? []).taskGroupId
			: composerTaskGroupId
		// A run started here goes into the task this composer's thread (or task page) belongs to.
		const runTaskGroup = taskGroups?.find((group) => group.id === noteTaskGroupId)
		const runTaskTitle = runTaskGroup?.title
		const runTickets = useMemo(
			() => [
				...new Set(
					[...(runTaskGroup?.tags ?? []), ...(currentTaskItem?.tags ?? [])]
						.filter((tag) => tag.kind === "ticket")
						.map((tag) => tag.value),
				),
			],
			[runTaskGroup, currentTaskItem],
		)
		// `/name` inside an automation thread isn't a new run: the text goes to this run. A ticket argument left
		// empty takes the thread's or task's ticket tag.
		const automationInput = useMemo(() => {
			const draft = automationThread ? null : parseAutomationDraft(draftValue, runnable)
			return draft && withTagValues(draft, runTickets)
		}, [draftValue, runnable, automationThread, runTickets])
		const automationDraftRef = useRef<AutomationDraft | null>(automationInput)
		automationDraftRef.current = automationInput
		const inputValue = automationInput ? automationInput.context : draftValue
		const argsRowRef = useRef<AutomationArgsRowHandle>(null)
		/** Set when a draft was started from elsewhere: the next focus of the text box goes to its first argument. */
		const focusArgsOnTextFocus = useRef(false)
		const [automationStarting, setAutomationStarting] = useState(false)
		const [automationError, setAutomationError] = useState<string>()
		const [focusedAutomationArg, setFocusedAutomationArg] = useState<string>()
		const [showMissingArgs, setShowMissingArgs] = useState(false)
		useEffect(() => setAutomationError(undefined), [draftValue])
		const automationValues = automationInput ? automationDraftValues(automationInput) : undefined
		const automationReady =
			!!automationInput &&
			automationInput.automation.trusted &&
			!!automationValues &&
			"values" in automationValues &&
			runProblems(automationInput.automation.definition, modelSettings).length === 0
		// The composer no longer starts scripts; a draft never carries a script-run marker.
		const setDraftText = useCallback(
			(value: string) => {
				setDraftInputValue(value)
				onScriptRun?.(undefined)
			},
			[setDraftInputValue, onScriptRun],
		)
		/** Sets the text box: the whole draft, or only the context of an automation draft. */
		const setInputValue = useCallback(
			(value: string) => {
				const draft = automationDraftRef.current
				setDraftText(
					draft
						? serializeAutomationDraft(
								draft.automation.name,
								draft.automation.definition.arguments,
								draft.values,
								value,
							)
						: value,
				)
			},
			[setDraftText],
		)
		const setAutomationValues = useCallback(
			(values: Record<string, string>) => {
				const draft = automationDraftRef.current
				if (!draft) return
				setDraftText(
					serializeAutomationDraft(draft.automation.name, draft.automation.definition.arguments, values, draft.context),
				)
			},
			[setDraftText],
		)
		// Becoming an automation draft (picked from the menu, typed, pasted) moves the caret to its first
		// argument still to fill, so typing goes on there.
		const armedName = automationInput?.automation.name
		const lastArmed = useRef<string | undefined>(armedName)
		useLayoutEffect(() => {
			if (armedName && lastArmed.current !== armedName) {
				// Only when the caret was in the composer (or nowhere); again after the menu that inserted the
				// name puts it back in the text box.
				const moveCaret = () => {
					const active = document.activeElement
					if (!active || active === document.body || active === textAreaRef.current) argsRowRef.current?.focus("start")
				}
				moveCaret()
				setTimeout(moveCaret, 0)
				setShowMissingArgs(false)
			}
			lastArmed.current = armedName
		}, [armedName])
		const modelBlock = modelSendBlock(modelSettings, composerApiSelection, mode)
		// `/ask` and `/act` only switch modes, so alone they never wait on a model; text after one goes in the new mode.
		const modeCommand = parseModeSwitchCommand(inputValue.trim())
		const onlySwitchesMode =
			!!modeCommand && !modeCommand.rest && !selectedImages.length && !selectedFiles.length && !hasQuotes
		const sendBlock = onlySwitchesMode
			? undefined
			: modeCommand
				? modelSendBlock(modelSettings, composerApiSelection, modeCommand.mode)
				: modelBlock
		// A pane whose thread never opened sends nothing: its banner says why and offers Retry.
		const paneBlocked = usePaneScope()?.blocked
		const sendDisabled =
			!!paneBlocked ||
			(automationThread
				? !!automationThreadClosed || (!inputValue.trim() && !selectedImages.length && !selectedFiles.length)
				: automationInput
					? !automationReady || automationStarting
					: sendingDisabled || !!sendBlock)
		const modelChipRef = useRef<HTMLButtonElement>(null)
		// A script runs only when the message starts with it, so `/` mid-message doesn't offer scripts.
		const slashAtMessageStart = useMemo(() => {
			const beforeCursor = inputValue.slice(0, cursorPosition)
			const slashIndex = beforeCursor.lastIndexOf("/")
			return slashIndex >= 0 && beforeCursor.slice(0, slashIndex).trim() === ""
		}, [inputValue, cursorPosition])
		const menuScriptCommands = slashAtMessageStart ? scriptCommands : []
		// Re-read the automation folders whenever the slash menu opens, so one just saved shows up.
		useEffect(() => {
			if (showSlashCommandsMenu) void refreshAutomations()
		}, [showSlashCommandsMenu])
		/** Starts an automation draft from the rules panel's Automations tab (Run). */
		const startScriptDraft = useCallback(
			(name: string) => {
				const prefix = `/${name} `
				const existing = automationDraftRef.current ? automationDraftRef.current.context : draftValue
				setDraftText(existing.trim() ? `${prefix}\n${existing}` : prefix)
				// The overlay this came from gives focus back to the text box as it closes: pass it on then.
				focusArgsOnTextFocus.current = true
				setTimeout(() => argsRowRef.current?.focus("start"), 0)
				setTimeout(() => {
					focusArgsOnTextFocus.current = false
				}, 1500)
			},
			[draftValue, setDraftText],
		)
		// "Use" on a script in the title bar's Rules & workflows overlay: the focused pane's composer takes it.
		const activePane = useIsActivePane()
		useEffect(() => {
			if (!activePane) return
			const onUseScript = (event: Event) => startScriptDraft((event as CustomEvent<string>).detail)
			document.addEventListener(USE_SCRIPT_EVENT, onUseScript)
			return () => document.removeEventListener(USE_SCRIPT_EVENT, onUseScript)
		}, [startScriptDraft, activePane])
		const [isMouseDownOnMenu, setIsMouseDownOnMenu] = useState(false)
		const highlightLayerRef = useRef<HTMLDivElement>(null)
		const [selectedMenuIndex, setSelectedMenuIndex] = useState(-1)
		const [selectedType, setSelectedType] = useState<ContextMenuOptionType | null>(null)
		const [justDeletedSpaceAfterMention, setJustDeletedSpaceAfterMention] = useState(false)
		const [justDeletedSpaceAfterSlashCommand, setJustDeletedSpaceAfterSlashCommand] = useState(false)
		const [intendedCursorPosition, setIntendedCursorPosition] = useState<number | null>(null)
		const contextMenuContainerRef = useRef<HTMLDivElement>(null)
		const bottomRowRef = useRef<HTMLDivElement>(null)

		const runAutomation = useCallback(async () => {
			if (!automationInput || automationStarting) return
			const ready = automationDraftValues(automationInput)
			if (!("values" in ready)) {
				setShowMissingArgs(true)
				argsRowRef.current?.focus("start")
				return
			}
			setAutomationStarting(true)
			try {
				const context = automationInput.context.trim()
				const response = await AutomationServiceClient.startAutomationRun(
					StartAutomationRunRequest.create({
						name: automationInput.automation.name,
						values: ready.values,
						taskGroupId: runTaskGroup ? runTaskGroup.id : undefined,
						fingerprint: automationInput.automation.fingerprint,
						...(context ? { context } : {}),
						contextImages: selectedImages,
						contextFiles: selectedFiles,
					}),
				)
				setDraftText("")
				setSelectedImages([])
				setSelectedFiles([])
				if (response.taskGroupId) onOpenTaskGroup?.(response.taskGroupId)
			} catch (error) {
				setAutomationError(error instanceof Error ? error.message : String(error))
			} finally {
				setAutomationStarting(false)
			}
		}, [
			automationInput,
			automationStarting,
			runTaskGroup,
			setDraftText,
			onOpenTaskGroup,
			selectedImages,
			selectedFiles,
			setSelectedImages,
			setSelectedFiles,
		])
		const noteMention = useMemo(() => findNoteMention(inputValue, cursorPosition), [inputValue, cursorPosition])
		const [dismissedNoteMentionAt, setDismissedNoteMentionAt] = useState<number>()
		const [selectedNoteIndex, setSelectedNoteIndex] = useState(0)
		const noteGroups = useAllNotes(noteMention ? taskGroups : undefined)
		const taskNotes = useMemo(() => groupNotesToOptions(noteGroups, noteTaskGroupId), [noteGroups, noteTaskGroupId])
		const noteMatches = useMemo(() => (noteMention ? matchNotes(taskNotes, noteMention.query) : []), [taskNotes, noteMention])
		const showNoteMentionMenu =
			!!noteMention &&
			noteMention.start !== dismissedNoteMentionAt &&
			noteMatches.length > 0 &&
			isTextAreaFocused &&
			!showSlashCommandsMenu &&
			!showContextMenu
		useEffect(() => {
			if (!noteMention) setDismissedNoteMentionAt(undefined)
			setSelectedNoteIndex(0)
		}, [noteMention?.start, noteMention?.query])

		const handleNoteMentionSelect = useCallback(
			(note: NoteMentionOption) => {
				if (!noteMention) return
				const next = insertNoteMention(inputValue, cursorPosition, noteMention.start, note.insertText ?? `#${note.slug}`)
				setInputValue(next.value)
				setCursorPosition(next.cursor)
				setIntendedCursorPosition(next.cursor)
			},
			[noteMention, inputValue, cursorPosition, setInputValue],
		)

		// `thread:` mentions pick any thread from any task; the mention sends the
		// agent the thread's title + id and unlocks its transcript tools for this
		// conversation.
		const threadMention = useMemo(() => findThreadMention(inputValue, cursorPosition), [inputValue, cursorPosition])
		const [dismissedThreadMentionAt, setDismissedThreadMentionAt] = useState<number>()
		const [selectedThreadIndex, setSelectedThreadIndex] = useState(0)
		const taskGroupTitleById = useMemo(
			() => new Map((taskGroups ?? []).map((group) => [group.id, group.title])),
			[taskGroups],
		)
		const activeThreadMention = threadMention && threadMention.start !== dismissedThreadMentionAt ? threadMention : undefined
		const threadMatches = useThreadMentionMatches(
			taskHistory,
			taskGroupTitleById,
			currentTaskItem?.id,
			activeThreadMention?.query ?? null,
		)
		const showThreadMentionMenu =
			!!activeThreadMention &&
			threadMatches.length > 0 &&
			isTextAreaFocused &&
			!showSlashCommandsMenu &&
			!showContextMenu &&
			!showNoteMentionMenu
		useEffect(() => {
			if (!threadMention) setDismissedThreadMentionAt(undefined)
			setSelectedThreadIndex(0)
		}, [threadMention?.start, threadMention?.query])

		const handleThreadMentionSelect = useCallback(
			(thread: ThreadMentionOption) => {
				if (!threadMention) return
				const next = insertThreadMention(inputValue, cursorPosition, threadMention.start, thread.id)
				setInputValue(next.value)
				onThreadPicked?.(thread.id)
				setCursorPosition(next.cursor)
				setIntendedCursorPosition(next.cursor)
			},
			[threadMention, inputValue, cursorPosition, setInputValue, onThreadPicked],
		)
		const [modeSwitchFlash, setModeSwitchFlash] = useState(false)
		/** A mode switch waiting on the host, and the draft text it was offered. */
		const pendingModeSwitchRef = useRef<{ text: string; answer: Promise<boolean> } | undefined>(undefined)
		const [pendingInsertions, setPendingInsertions] = useState<string[]>([])
		const _shiftHoldTimerRef = useRef<NodeJS.Timeout | null>(null)
		const [showUnsupportedFileError, setShowUnsupportedFileError] = useState(false)
		const unsupportedFileTimerRef = useRef<NodeJS.Timeout | null>(null)
		const [showDimensionError, setShowDimensionError] = useState(false)
		const dimensionErrorTimerRef = useRef<NodeJS.Timeout | null>(null)

		const [fileSearchResults, setFileSearchResults] = useState<SearchResult[]>([])
		const [searchLoading, setSearchLoading] = useState(false)
		const [, metaKeyChar] = useMetaKeyDetection(platform)
		const { selectedProvider, selectedModelId, selectedModelInfo } = useNormalizedApiConfiguration(mode, true)
		// Images are attached regardless; when the selected model has no image input the thumbnails get a warning
		// badge and a notice offers to switch models.
		const modelSupportsImages = selectedModelInfo.supportsImages !== false
		const showRunningSendButtons = isRunning && !!onSendAs
		// Leave room in the corner for the stash button.
		const inputPaddingRight = 9 + (stashEntries.length > 0 ? 22 : 0)
		const unsupportedImagesAttached = selectedImages.length > 0 && !modelSupportsImages

		// Fetch git commits when Git is selected or when typing a hash
		useEffect(() => {
			if (selectedType === ContextMenuOptionType.Git || /^[a-f0-9]+$/i.test(searchQuery)) {
				FileServiceClient.searchCommits(StringRequest.create({ value: searchQuery || "" }))
					.then((response) => {
						if (response.commits) {
							const commits: GitCommit[] = response.commits.map(
								(commit: { hash: string; shortHash: string; subject: string; author: string; date: string }) => ({
									type: ContextMenuOptionType.Git,
									value: commit.hash,
									label: commit.subject,
									description: `${commit.shortHash} by ${commit.author} on ${commit.date}`,
								}),
							)
							setGitCommits(commits)
						}
					})
					.catch((error) => {
						console.error("Error searching commits:", error)
					})
			}
		}, [selectedType, searchQuery])

		const queryItems = useMemo(() => {
			return [
				{ type: ContextMenuOptionType.Problems, value: "problems" },
				{ type: ContextMenuOptionType.Terminal, value: "terminal" },
				...gitCommits,
			]
		}, [gitCommits])

		useEffect(() => {
			const handleClickOutside = (event: MouseEvent) => {
				if (contextMenuContainerRef.current && !contextMenuContainerRef.current.contains(event.target as Node)) {
					setShowContextMenu(false)
				}
			}

			if (showContextMenu) {
				document.addEventListener("mousedown", handleClickOutside)
			}

			return () => {
				document.removeEventListener("mousedown", handleClickOutside)
			}
		}, [showContextMenu, setShowContextMenu])

		// A click outside this page (a title bar button) or a view change closes them too.
		useDismissOnLeave(showContextMenu, () => setShowContextMenu(false))
		useDismissOnLeave(showSlashCommandsMenu, () => setShowSlashCommandsMenu(false))

		useEffect(() => {
			const handleClickOutsideSlashMenu = (event: MouseEvent) => {
				if (
					slashCommandsMenuContainerRef.current &&
					!slashCommandsMenuContainerRef.current.contains(event.target as Node)
				) {
					setShowSlashCommandsMenu(false)
				}
			}

			if (showSlashCommandsMenu) {
				document.addEventListener("mousedown", handleClickOutsideSlashMenu)
			}

			return () => {
				document.removeEventListener("mousedown", handleClickOutsideSlashMenu)
			}
		}, [showSlashCommandsMenu])

		const handleMentionSelect = useCallback(
			(type: ContextMenuOptionType, value?: string) => {
				if (type === ContextMenuOptionType.NoResults) {
					return
				}

				if (
					type === ContextMenuOptionType.File ||
					type === ContextMenuOptionType.Folder ||
					type === ContextMenuOptionType.Git
				) {
					if (!value) {
						setSelectedType(type)
						setSearchQuery("")
						setSelectedMenuIndex(0)

						// Trigger search with the selected type
						if (type === ContextMenuOptionType.File || type === ContextMenuOptionType.Folder) {
							setSearchLoading(true)

							// Map ContextMenuOptionType to FileSearchType enum
							let searchType: FileSearchType | undefined
							if (type === ContextMenuOptionType.File) {
								searchType = FileSearchType.FILE
							} else if (type === ContextMenuOptionType.Folder) {
								searchType = FileSearchType.FOLDER
							}

							const myToken = ++latestSearchTokenRef.current
							FileServiceClient.searchFiles(
								FileSearchRequest.create({
									query: "",
									mentionsRequestId: String(myToken),
									selectedType: searchType,
								}),
							)
								.then((results) => {
									if (myToken !== latestSearchTokenRef.current) {
										// Stale response — a newer search has been issued.
										return
									}
									setFileSearchResults((results.results || []) as SearchResult[])
									setSearchLoading(false)
								})
								.catch((error) => {
									if (myToken !== latestSearchTokenRef.current) {
										return
									}
									console.error("Error searching files:", error)
									setFileSearchResults([])
									setSearchLoading(false)
								})
						}
						return
					}
				}

				setShowContextMenu(false)
				setSelectedType(null)
				const queryLength = searchQuery.length
				setSearchQuery("")

				if (textAreaRef.current) {
					let insertValue = value || ""
					if (type === ContextMenuOptionType.URL) {
						insertValue = value || ""
					} else if (type === ContextMenuOptionType.File || type === ContextMenuOptionType.Folder) {
						insertValue = value || ""
					} else if (type === ContextMenuOptionType.Problems) {
						insertValue = "problems"
					} else if (type === ContextMenuOptionType.Terminal) {
						insertValue = "terminal"
					} else if (type === ContextMenuOptionType.Git) {
						insertValue = value || ""
					}

					const { newValue, mentionIndex } = insertMention(
						textAreaRef.current.value,
						cursorPosition,
						insertValue,
						queryLength,
					)

					setInputValue(newValue)
					const newCursorPosition = newValue.indexOf(" ", mentionIndex + insertValue.length) + 1
					setCursorPosition(newCursorPosition)
					setIntendedCursorPosition(newCursorPosition)
					// textAreaRef.current.focus()

					// scroll to cursor
					setTimeout(() => {
						if (textAreaRef.current) {
							textAreaRef.current.blur()
							textAreaRef.current.focus()
						}
					}, 0)
				}
			},
			[setInputValue, cursorPosition, searchQuery],
		)

		const handleSlashCommandsSelect = useCallback(
			(command: SlashCommand) => {
				setShowSlashCommandsMenu(false)
				const queryLength = slashCommandsQuery.length
				setSlashCommandsQuery("")

				if (textAreaRef.current) {
					const { newValue, commandIndex } = insertSlashCommand(
						textAreaRef.current.value,
						command.name,
						queryLength,
						cursorPosition,
					)
					const newCursorPosition = newValue.indexOf(" ", commandIndex + 1 + command.name.length) + 1

					setInputValue(newValue)
					setCursorPosition(newCursorPosition)
					setIntendedCursorPosition(newCursorPosition)

					setTimeout(() => {
						if (textAreaRef.current) {
							textAreaRef.current.blur()
							textAreaRef.current.focus()
						}
					}, 0)
				}
			},
			[setInputValue, slashCommandsQuery, cursorPosition],
		)
		const handleKeyDown = useCallback(
			(event: React.KeyboardEvent<HTMLTextAreaElement>) => {
				const isSelectAllShortcut =
					(event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a"
				if (isSelectAllShortcut) {
					event.preventDefault()
					event.stopPropagation()
					const textArea = event.currentTarget
					textArea.setSelectionRange(0, textArea.value.length)
					setCursorPosition(0)
					return
				}

				// Safari does not support InputEvent.isComposing (always false), so we need to fallback to keyCode === 229 for it
				const isComposing = isSafari ? event.nativeEvent.keyCode === 229 : (event.nativeEvent?.isComposing ?? false)
				if (event.key === "Escape" && (isComposing || event.defaultPrevented)) return

				if (showNoteMentionMenu && noteMention && !isComposing) {
					if (event.key === "Escape") {
						event.preventDefault()
						setDismissedNoteMentionAt(noteMention.start)
						return
					}
					if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						event.preventDefault()
						const direction = event.key === "ArrowUp" ? -1 : 1
						setSelectedNoteIndex((index) => (index + direction + noteMatches.length) % noteMatches.length)
						return
					}
					const plain = !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
					if ((event.key === "Enter" || event.key === "Tab") && plain) {
						event.preventDefault()
						handleNoteMentionSelect(noteMatches[Math.min(selectedNoteIndex, noteMatches.length - 1)])
						return
					}
				}

				if (showThreadMentionMenu && activeThreadMention && !isComposing) {
					if (event.key === "Escape") {
						event.preventDefault()
						setDismissedThreadMentionAt(activeThreadMention.start)
						return
					}
					if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						event.preventDefault()
						const direction = event.key === "ArrowUp" ? -1 : 1
						setSelectedThreadIndex((index) => (index + direction + threadMatches.length) % threadMatches.length)
						return
					}
					const plain = !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
					if ((event.key === "Enter" || event.key === "Tab") && plain) {
						event.preventDefault()
						handleThreadMentionSelect(threadMatches[Math.min(selectedThreadIndex, threadMatches.length - 1)])
						return
					}
				}

				if (showSlashCommandsMenu) {
					if (event.key === "Escape") {
						event.preventDefault()
						setShowSlashCommandsMenu(false)
						setSlashCommandsQuery("")
						return
					}

					if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						event.preventDefault()
						setSelectedSlashCommandsIndex((prevIndex) => {
							const direction = event.key === "ArrowUp" ? -1 : 1
							// Get commands with workflow toggles
							const allCommands = getMatchingSlashCommands(
								slashCommandsQuery,
								localWorkflowToggles,
								globalWorkflowToggles,
								remoteWorkflowToggles,
								remoteConfigSettings?.remoteGlobalWorkflows,
								mcpServers,
								menuScriptCommands,
							)

							if (allCommands.length === 0) {
								return prevIndex
							}

							// Calculate total command count
							const totalCommandCount = allCommands.length

							// Create wraparound navigation - moves from last item to first and vice versa
							const newIndex = (prevIndex + direction + totalCommandCount) % totalCommandCount
							return newIndex
						})
						return
					}

					if ((event.key === "Enter" || event.key === "Tab") && selectedSlashCommandsIndex !== -1) {
						event.preventDefault()
						const commands = getMatchingSlashCommands(
							slashCommandsQuery,
							localWorkflowToggles,
							globalWorkflowToggles,
							remoteWorkflowToggles,
							remoteConfigSettings?.remoteGlobalWorkflows,
							mcpServers,
							menuScriptCommands,
						)
						if (commands.length > 0) {
							handleSlashCommandsSelect(commands[selectedSlashCommandsIndex])
						}
						return
					}
				}
				if (showContextMenu) {
					if (event.key === "Escape") {
						event.preventDefault()
						setShowContextMenu(false)
						setSelectedType(null)
						setSelectedMenuIndex(DEFAULT_CONTEXT_MENU_OPTION)
						setSearchQuery("")
						return
					}

					if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						event.preventDefault()
						setSelectedMenuIndex((prevIndex) => {
							const direction = event.key === "ArrowUp" ? -1 : 1
							const options = getContextMenuOptions(searchQuery, selectedType, queryItems, fileSearchResults)
							const optionsLength = options.length

							if (optionsLength === 0) {
								return prevIndex
							}

							// Find selectable options (non-URL types)
							const selectableOptions = options.filter(
								(option) =>
									option.type !== ContextMenuOptionType.URL && option.type !== ContextMenuOptionType.NoResults,
							)

							if (selectableOptions.length === 0) {
								return -1 // No selectable options
							}

							// Find the index of the next selectable option
							const currentSelectableIndex = selectableOptions.indexOf(options[prevIndex])

							const newSelectableIndex =
								(currentSelectableIndex + direction + selectableOptions.length) % selectableOptions.length

							// Find the index of the selected option in the original options array
							return options.indexOf(selectableOptions[newSelectableIndex])
						})
						return
					}
					if ((event.key === "Enter" || event.key === "Tab") && selectedMenuIndex !== -1) {
						event.preventDefault()
						const selectedOption = getContextMenuOptions(searchQuery, selectedType, queryItems, fileSearchResults)[
							selectedMenuIndex
						]
						if (
							selectedOption &&
							selectedOption.type !== ContextMenuOptionType.URL &&
							selectedOption.type !== ContextMenuOptionType.NoResults
						) {
							// Use label if it contains workspace prefix, otherwise use value
							const mentionValue = selectedOption.label?.includes(":") ? selectedOption.label : selectedOption.value
							handleMentionSelect(selectedOption.type, mentionValue)
						}
						return
					}
				}

				// In an automation draft's context box: Shift+Tab, or Backspace at its very start, goes back to the
				// last argument chip.
				if (automationInput && !isComposing) {
					const textarea = event.currentTarget
					const atStart = textarea.selectionStart === 0 && textarea.selectionEnd === 0
					if (
						(event.key === "Tab" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) ||
						(event.key === "Backspace" && atStart)
					) {
						event.preventDefault()
						argsRowRef.current?.focus("last")
						return
					}
				}

				if (event.key === "Escape") {
					// Menus and a successful stash get the first chance to use Escape.
					if (onStash && (inputValue.trim() || hasQuotes) && onStash()) {
						event.preventDefault()
						setCursorPosition(0)
						return
					}
					const threadId = currentTaskItem?.id
					if (threadId && getSideThreadSlots().question[threadId]) {
						event.preventDefault()
						void dismissSideQuestion(threadId)
					}
					return
				}

				const submitKind = isComposing
					? null
					: resolveSubmitKey(event, { running: isRunning, enterSendsAs, onHome: isHome })
				if (submitKind) {
					event.preventDefault()

					if (!sendDisabled) {
						// Note: don't set isTextAreaFocused to false here. The textarea keeps
						// DOM focus after sending, and clearing the flag without an actual
						// blur desyncs it permanently (programmatic .focus() on an
						// already-focused element never re-fires onFocus), which hides the
						// plan/act mode outline until a real blur/refocus cycle.
						const switching = pendingModeSwitchRef.current
						if (switching && switching.text.trim() && switching.text === (textAreaRef.current?.value ?? "")) {
							// A mode switch is still rebuilding and may send this same draft itself (the
							// send-on-switch setting). Wait for its answer, and send only if it didn't.
							void switching.answer.then((consumed) => {
								if (!consumed) onSend()
							})
						} else if (automationInput) {
							void runAutomation()
						} else if (automationThread || submitKind === "send" || submitKind === "steer" || !onSendAs) {
							onSend()
						} else {
							onSendAs(submitKind)
						}
					} else if (automationValues && "reason" in automationValues) {
						// A required argument is still empty: mark it and go there.
						setShowMissingArgs(true)
						argsRowRef.current?.focus("start")
					}
				}

				if (event.key === "Backspace" && !isComposing) {
					const charBeforeCursor = inputValue[cursorPosition - 1]
					const charAfterCursor = inputValue[cursorPosition + 1]

					const charBeforeIsWhitespace =
						charBeforeCursor === " " || charBeforeCursor === "\n" || charBeforeCursor === "\r\n"
					const charAfterIsWhitespace =
						charAfterCursor === " " || charAfterCursor === "\n" || charAfterCursor === "\r\n"

					// Check if we're right after a space that follows a mention or slash command
					if (
						charBeforeIsWhitespace &&
						inputValue.slice(0, cursorPosition - 1).match(new RegExp(mentionRegex.source + "$"))
					) {
						// File mention handling
						const newCursorPosition = cursorPosition - 1
						if (!charAfterIsWhitespace) {
							event.preventDefault()
							textAreaRef.current?.setSelectionRange(newCursorPosition, newCursorPosition)
							setCursorPosition(newCursorPosition)
						}
						setCursorPosition(newCursorPosition)
						setJustDeletedSpaceAfterMention(true)
						setJustDeletedSpaceAfterSlashCommand(false)
					} else if (charBeforeIsWhitespace && inputValue.slice(0, cursorPosition - 1).match(slashCommandDeleteRegex)) {
						// New slash command handling
						const newCursorPosition = cursorPosition - 1
						if (!charAfterIsWhitespace) {
							event.preventDefault()
							textAreaRef.current?.setSelectionRange(newCursorPosition, newCursorPosition)
							setCursorPosition(newCursorPosition)
						}
						setCursorPosition(newCursorPosition)
						setJustDeletedSpaceAfterSlashCommand(true)
						setJustDeletedSpaceAfterMention(false)
					}
					// Handle the second backspace press for mentions or slash commands
					else if (justDeletedSpaceAfterMention) {
						const { newText, newPosition } = removeMention(inputValue, cursorPosition)
						if (newText !== inputValue) {
							event.preventDefault()
							setInputValue(newText)
							setIntendedCursorPosition(newPosition)
						}
						setJustDeletedSpaceAfterMention(false)
						setShowContextMenu(false)
					} else if (justDeletedSpaceAfterSlashCommand) {
						// New slash command deletion
						const { newText, newPosition } = removeSlashCommand(inputValue, cursorPosition)
						if (newText !== inputValue) {
							event.preventDefault()
							setInputValue(newText)
							setIntendedCursorPosition(newPosition)
						}
						setJustDeletedSpaceAfterSlashCommand(false)
						setShowSlashCommandsMenu(false)
					}
					// Default case - reset flags if none of the above apply
					else {
						setJustDeletedSpaceAfterMention(false)
						setJustDeletedSpaceAfterSlashCommand(false)
					}
				}
			},
			[
				onSend,
				showContextMenu,
				searchQuery,
				selectedMenuIndex,
				handleMentionSelect,
				selectedType,
				inputValue,
				cursorPosition,
				setInputValue,
				justDeletedSpaceAfterMention,
				queryItems,
				fileSearchResults,
				showSlashCommandsMenu,
				selectedSlashCommandsIndex,
				slashCommandsQuery,
				handleSlashCommandsSelect,
				sendDisabled,
				automationInput,
				automationThread,
				automationValues,
				runAutomation,
				menuScriptCommands,
				onStash,
				hasQuotes,
				currentTaskItem?.id,
				isRunning,
				isHome,
				enterSendsAs,
				onSendAs,
				showNoteMentionMenu,
				noteMention,
				noteMatches,
				selectedNoteIndex,
				handleNoteMentionSelect,
			],
		)

		// Effect to set cursor position after state updates
		useLayoutEffect(() => {
			if (intendedCursorPosition !== null && textAreaRef.current) {
				textAreaRef.current.setSelectionRange(intendedCursorPosition, intendedCursorPosition)
				setIntendedCursorPosition(null) // Reset the state after applying
			}
		}, [inputValue, intendedCursorPosition])

		useEffect(() => {
			if (pendingInsertions.length === 0 || !textAreaRef.current) {
				return
			}

			const path = pendingInsertions[0]
			const currentTextArea = textAreaRef.current
			const currentValue = currentTextArea.value
			const currentCursorPos =
				intendedCursorPosition ??
				(currentTextArea.selectionStart >= 0 ? currentTextArea.selectionStart : currentValue.length)

			const { newValue, mentionIndex } = insertMentionDirectly(currentValue, currentCursorPos, path)

			setInputValue(newValue)

			const newCursorPosition = mentionIndex + path.length + 2
			setIntendedCursorPosition(newCursorPosition)

			setPendingInsertions((prev) => prev.slice(1))
		}, [pendingInsertions, setInputValue])

		const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null)

		// Monotonic token; every searchFiles dispatch bumps it, and resolve
		// handlers drop their result when the token they captured at fire time
		// is no longer the latest. Prevents stale results from a cancelled or
		// superseded picker (e.g. "Add File" still in flight when user picks
		// "Add Folder") from clobbering fresh state.
		const latestSearchTokenRef = useRef(0)

		const handleInputChange = useCallback(
			(e: React.ChangeEvent<HTMLTextAreaElement>) => {
				const newValue = e.target.value
				const newCursorPosition = e.target.selectionStart
				setInputValue(newValue)
				setCursorPosition(newCursorPosition)
				let showMenu = shouldShowContextMenu(newValue, newCursorPosition)
				const showSlashCommandsMenu = shouldShowSlashCommandsMenu(newValue, newCursorPosition)

				// we do not allow both menus to be shown at the same time
				// the slash commands menu has precedence bc its a narrower component
				if (showSlashCommandsMenu) {
					showMenu = false
				}

				// The context of an automation draft runs no commands.
				setShowSlashCommandsMenu(showSlashCommandsMenu && !automationDraftRef.current)
				setShowContextMenu(showMenu)

				if (showSlashCommandsMenu) {
					// Find the slash nearest to cursor (before cursor position)
					const beforeCursor = newValue.slice(0, newCursorPosition)
					const slashIndex = beforeCursor.lastIndexOf("/")
					const query = newValue.slice(slashIndex + 1, newCursorPosition)
					setSlashCommandsQuery(query)
					setSelectedSlashCommandsIndex(0)
				} else {
					setSlashCommandsQuery("")
					setSelectedSlashCommandsIndex(0)
				}

				if (showMenu) {
					const lastAtIndex = newValue.lastIndexOf("@", newCursorPosition - 1)
					const query = newValue.slice(lastAtIndex + 1, newCursorPosition)
					setSearchQuery(query)

					if (query.length > 0) {
						setSelectedMenuIndex(0)

						// Clear any existing timeout
						if (searchTimeoutRef.current) {
							clearTimeout(searchTimeoutRef.current)
						}

						setSearchLoading(true)

						const searchType =
							selectedType === ContextMenuOptionType.File
								? FileSearchType.FILE
								: selectedType === ContextMenuOptionType.Folder
									? FileSearchType.FOLDER
									: undefined

						// Parse workspace hint from query (e.g., "@frontend:/filename")
						let workspaceHint: string | undefined
						let searchQuery = query
						const workspaceHintMatch = query.match(/^([\w-]+):\/(.*)$/)
						if (workspaceHintMatch) {
							workspaceHint = workspaceHintMatch[1]
							searchQuery = workspaceHintMatch[2]
						}

						// Set a timeout to debounce the search requests
						searchTimeoutRef.current = setTimeout(() => {
							const myToken = ++latestSearchTokenRef.current
							FileServiceClient.searchFiles(
								FileSearchRequest.create({
									query: searchQuery,
									mentionsRequestId: String(myToken),
									selectedType: searchType,
									workspaceHint: workspaceHint,
								}),
							)
								.then((results) => {
									if (myToken !== latestSearchTokenRef.current) {
										// Stale response — a newer search has been issued.
										return
									}
									setFileSearchResults((results.results || []) as SearchResult[])
									setSearchLoading(false)
								})
								.catch((error) => {
									if (myToken !== latestSearchTokenRef.current) {
										return
									}
									console.error("Error searching files:", error)
									setFileSearchResults([])
									setSearchLoading(false)
								})
						}, 200) // 200ms debounce
					} else {
						setSelectedMenuIndex(DEFAULT_CONTEXT_MENU_OPTION)
					}
				} else {
					setSearchQuery("")
					setSelectedMenuIndex(-1)
					setFileSearchResults([])
				}
			},
			[setInputValue, setFileSearchResults, selectedType],
		)

		useEffect(() => {
			if (!showContextMenu) {
				setSelectedType(null)
			}
		}, [showContextMenu])

		const handleBlur = useCallback(() => {
			// Only hide the context menu if the user didn't click on it
			if (!isMouseDownOnMenu) {
				setShowContextMenu(false)
				setShowSlashCommandsMenu(false)
			}
			setIsTextAreaFocused(false)
			onFocusChange?.(false) // Call prop on blur
		}, [isMouseDownOnMenu, onFocusChange])

		const showDimensionErrorMessage = useCallback(() => {
			setShowDimensionError(true)
			if (dimensionErrorTimerRef.current) {
				clearTimeout(dimensionErrorTimerRef.current)
			}
			dimensionErrorTimerRef.current = setTimeout(() => {
				setShowDimensionError(false)
				dimensionErrorTimerRef.current = null
			}, 3000)
		}, [])

		const handlePaste = useCallback(
			async (e: React.ClipboardEvent) => {
				const items = e.clipboardData.items

				const pastedText = e.clipboardData.getData("text")
				// A message deep link becomes a message tag carrying just that message.
				const messageLink = parseMessageLink(pastedText.trim())
				if (messageLink) {
					e.preventDefault()
					setShowContextMenu(false)
					onPasteMessageLink?.(messageLink, pastedText.trim())
					return
				}
				// Check if the pasted content is a URL, add space after so user can easily delete if they don't want it
				const urlRegex = /^\S+:\/\/\S+$/
				if (urlRegex.test(pastedText.trim())) {
					e.preventDefault()
					const trimmedUrl = pastedText.trim()
					const newValue = inputValue.slice(0, cursorPosition) + trimmedUrl + " " + inputValue.slice(cursorPosition)
					setInputValue(newValue)
					const newCursorPosition = cursorPosition + trimmedUrl.length + 1
					setCursorPosition(newCursorPosition)
					setIntendedCursorPosition(newCursorPosition)
					setShowContextMenu(false)

					// Scroll to new cursor position
					// https://stackoverflow.com/questions/29899364/how-do-you-scroll-to-the-position-of-the-cursor-in-a-textarea/40951875#40951875
					setTimeout(() => {
						if (textAreaRef.current) {
							textAreaRef.current.blur()
							textAreaRef.current.focus()
						}
					}, 0)
					// NOTE: callbacks dont utilize return function to cleanup, but it's fine since this timeout immediately executes and will be cleaned up by the browser (no chance component unmounts before it executes)

					return
				}

				const acceptedTypes = ["png", "jpeg", "webp"] // supported by anthropic and openrouter (jpg is just a file extension but the image will be recognized as jpeg)
				const imageItems = Array.from(items).filter((item) => {
					const [type, subtype] = item.type.split("/")
					return type === "image" && acceptedTypes.includes(subtype)
				})
				if (!shouldDisableFilesAndImages && imageItems.length > 0) {
					e.preventDefault()
					const imagePromises = imageItems.map((item) => {
						return new Promise<string | null>((resolve) => {
							const blob = item.getAsFile()
							if (!blob) {
								resolve(null)
								return
							}
							const reader = new FileReader()
							reader.onloadend = async () => {
								if (reader.error) {
									console.error("Error reading file:", reader.error)
									resolve(null)
								} else {
									const result = reader.result
									if (typeof result === "string") {
										try {
											await getImageDimensions(result)
											resolve(result)
										} catch (error) {
											console.warn((error as Error).message)
											showDimensionErrorMessage()
											resolve(null)
										}
									} else {
										resolve(null)
									}
								}
							}
							reader.readAsDataURL(blob)
						})
					})
					const imageDataArray = await Promise.all(imagePromises)
					const dataUrls = imageDataArray.filter((dataUrl): dataUrl is string => dataUrl !== null)
					//.map((dataUrl) => dataUrl.split(",")[1]) // strip the mime type prefix, sharp doesn't need it
					if (dataUrls.length > 0) {
						const filesAndImagesLength = selectedImages.length + selectedFiles.length
						const availableSlots = MAX_IMAGES_AND_FILES_PER_MESSAGE - filesAndImagesLength

						if (availableSlots > 0) {
							const imagesToAdd = Math.min(dataUrls.length, availableSlots)
							setSelectedImages((prevImages) => [...prevImages, ...dataUrls.slice(0, imagesToAdd)])
						}
					} else {
						console.warn("No valid images were processed")
					}
				}
			},
			[
				shouldDisableFilesAndImages,
				setSelectedImages,
				selectedImages,
				selectedFiles,
				cursorPosition,
				setInputValue,
				inputValue,
				showDimensionErrorMessage,
				onPasteMessageLink,
			],
		)

		const handleThumbnailsHeightChange = useCallback((height: number) => {
			setThumbnailsHeight(height)
		}, [])

		useEffect(() => {
			if (selectedImages.length === 0 && selectedFiles.length === 0) {
				setThumbnailsHeight(0)
			}
		}, [selectedImages, selectedFiles])

		const handleMenuMouseDown = useCallback(() => {
			setIsMouseDownOnMenu(true)
		}, [])

		// Styled source: the layer draws the visible text (markdown styled, mentions
		// and commands highlighted) and the textarea's own text is transparent.
		const styledSource = useMemo(
			() =>
				new StyledSourceRenderer(
					makeTokenFinder(
						(name) =>
							!!validateSlashCommand(
								name,
								localWorkflowToggles,
								globalWorkflowToggles,
								remoteWorkflowToggles,
								remoteConfigSettings?.remoteGlobalWorkflows,
								undefined,
								scriptCommands,
							),
					),
				),
			[localWorkflowToggles, globalWorkflowToggles, remoteWorkflowToggles, remoteConfigSettings, scriptCommands],
		)

		const {
			update: updateHighlights,
			syncScroll: syncHighlightScroll,
			setComposing,
		} = useStyledSourceLayer(textAreaRef, highlightLayerRef, styledSource)

		// The whole draft too: becoming an automation draft can leave the text box's own text ("") unchanged.
		useLayoutEffect(() => {
			updateHighlights()
		}, [inputValue, draftValue, updateHighlights])

		const updateCursorPosition = useCallback(() => {
			if (textAreaRef.current) {
				setCursorPosition(textAreaRef.current.selectionStart)
			}
		}, [])

		const handleKeyUp = useCallback(
			(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
				if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
					updateCursorPosition()
				}
			},
			[updateCursorPosition],
		)

		// Without the chat's draft state, a switch carries the text box and its attachments, and
		// drops each only if it is still what was sent.
		const composerOnlyModeSwitchDraft = useCallback((): ModeSwitchDraft => {
			const text = inputValue
			const images = selectedImages
			const files = selectedFiles
			return {
				message: text.trim() ? text : undefined,
				images,
				files,
				settle: (consumed) => {
					if (!consumed) return
					if ((textAreaRef.current?.value ?? "") === text) setInputValue("")
					setSelectedImages((current) => (current === images ? [] : current))
					setSelectedFiles((current) => (current === files ? [] : current))
				},
			}
		}, [inputValue, selectedImages, selectedFiles, setInputValue, setSelectedImages, setSelectedFiles])

		const onModeToggle = useCallback(() => {
			let answered: (consumed: boolean) => void = () => {}
			const answer = new Promise<boolean>((resolve) => {
				answered = resolve
			})
			pendingModeSwitchRef.current = { text: textAreaRef.current?.value ?? "", answer }
			void (async () => {
				const convertedProtoMode = mode === "plan" ? PlanActMode.ACT : PlanActMode.PLAN
				// An automation draft stays put: its context isn't a message to send.
				const armed = !!automationDraftRef.current
				const draft: ModeSwitchDraft = armed
					? { images: [], files: [], settle: () => {} }
					: (takeModeSwitchDraft?.() ?? composerOnlyModeSwitchDraft())
				const { settle, ...chatContent } = draft
				const response = await StateServiceClient.togglePlanActModeProto(
					TogglePlanActModeRequest.create({ mode: convertedProtoMode, chatContent }),
				).catch((error) => {
					answered(false)
					throw error
				})
				// Focus the textarea after mode toggle with slight delay
				setTimeout(() => {
					// A switch that didn't send the draft leaves it alone: whatever the user did to the
					// composer meanwhile (sent it, stashed it, edited it) stands.
					settle(response.value === true)
					answered(response.value === true)
					if (pendingModeSwitchRef.current?.answer === answer) pendingModeSwitchRef.current = undefined
					textAreaRef.current?.focus()
				}, 100)
			})()
		}, [mode, takeModeSwitchDraft, composerOnlyModeSwitchDraft])

		useShortcut(usePlatform().togglePlanActKeys, onModeToggle, { disableTextInputs: false }) // important that we don't disable the text input here

		// A `/ask` or `/act` command switches the mode from inside the textarea;
		// flash the toggle briefly so the switch is visible as it happens.
		useEffect(() => {
			const onModeSwitchedByCommand = () => setModeSwitchFlash(true)
			document.addEventListener(MODE_SWITCHED_BY_COMMAND_EVENT, onModeSwitchedByCommand)
			return () => document.removeEventListener(MODE_SWITCHED_BY_COMMAND_EVENT, onModeSwitchedByCommand)
		}, [])

		useEffect(() => {
			if (!modeSwitchFlash) {
				return
			}
			const timer = setTimeout(() => setModeSwitchFlash(false), 750)
			return () => clearTimeout(timer)
		}, [modeSwitchFlash])

		const handleModelButtonClick = () => {
			navigateToSettingsModelPicker({ targetSection: "models" })
		}

		// What the chip names before the model settings store exists: the model, as its rows do, not a provider-prefixed id.
		const modelDisplayName = useMemo(() => {
			const {
				vsCodeLmModelSelector,
				togetherModelId,
				lmStudioModelId,
				ollamaModelId,
				liteLlmModelId,
				requestyModelId,
				vercelAiGatewayModelId,
			} = getModeSpecificFields(apiConfiguration, mode)
			const unknownModel = "unknown"

			if (!apiConfiguration) {
				return unknownModel
			}
			if (selectedModelInfo.name) {
				return selectedModelInfo.name
			}
			switch (selectedProvider) {
				case "cline-pass":
					return selectedModelId.replace(/^cline-pass\//, "")
				case "vscode-lm":
					return vsCodeLmModelSelector
						? `${vsCodeLmModelSelector.vendor ?? ""}/${vsCodeLmModelSelector.family ?? ""}`
						: unknownModel
				case "together":
					return togetherModelId || selectedModelId
				case "lmstudio":
					return lmStudioModelId || selectedModelId
				case "ollama":
					return ollamaModelId || selectedModelId
				case "litellm":
					return liteLlmModelId || selectedModelId
				case "requesty":
					return requestyModelId || selectedModelId
				case "vercel-ai-gateway":
					return vercelAiGatewayModelId || selectedModelId
				default:
					return selectedModelId
			}
		}, [apiConfiguration, mode, selectedProvider, selectedModelId, selectedModelInfo.name])

		// Function to show error message for unsupported files for drag and drop
		const showUnsupportedFileErrorMessage = () => {
			// Show error message for unsupported files
			setShowUnsupportedFileError(true)

			// Clear any existing timer
			if (unsupportedFileTimerRef.current) {
				clearTimeout(unsupportedFileTimerRef.current)
			}

			// Set timer to hide error after 3 seconds
			unsupportedFileTimerRef.current = setTimeout(() => {
				setShowUnsupportedFileError(false)
				unsupportedFileTimerRef.current = null
			}, 3000)
		}

		const handleDragEnter = (e: React.DragEvent) => {
			e.preventDefault()
			setIsDraggingOver(true)

			// Check if files are being dragged
			if (e.dataTransfer.types.includes("Files")) {
				// Check if any of the files are not images
				const items = Array.from(e.dataTransfer.items)
				const hasNonImageFile = items.some((item) => {
					if (item.kind === "file") {
						const type = item.type.split("/")[0]
						return type !== "image"
					}
					return false
				})

				if (hasNonImageFile) {
					showUnsupportedFileErrorMessage()
				}
			}
		}
		/**
		 * Handles the drag over event to allow dropping.
		 * Prevents the default behavior to enable drop.
		 *
		 * @param {React.DragEvent} e - The drag event.
		 */
		const onDragOver = (e: React.DragEvent) => {
			e.preventDefault()
			// Ensure state remains true if dragging continues over the element
			if (!isDraggingOver) {
				setIsDraggingOver(true)
			}
		}

		const handleDragLeave = (e: React.DragEvent) => {
			e.preventDefault()
			// Check if the related target is still within the drop zone; prevents flickering
			const dropZone = e.currentTarget as HTMLElement
			if (!dropZone.contains(e.relatedTarget as Node)) {
				setIsDraggingOver(false)
				// Don't clear the error message here, let it time out naturally
			}
		}

		// Effect to detect when drag operation ends outside the component
		useEffect(() => {
			const handleGlobalDragEnd = () => {
				// This will be triggered when the drag operation ends anywhere
				setIsDraggingOver(false)
				// Don't clear error message, let it time out naturally
			}

			document.addEventListener("dragend", handleGlobalDragEnd)

			return () => {
				document.removeEventListener("dragend", handleGlobalDragEnd)
			}
		}, [])

		/**
		 * Handles the drop event for files and text.
		 * Processes dropped images and text, updating the state accordingly.
		 *
		 * @param {React.DragEvent} e - The drop event.
		 */
		const onDrop = async (e: React.DragEvent) => {
			e.preventDefault()
			setIsDraggingOver(false) // Reset state on drop

			// Clear any error message when something is actually dropped
			setShowUnsupportedFileError(false)
			if (unsupportedFileTimerRef.current) {
				clearTimeout(unsupportedFileTimerRef.current)
				unsupportedFileTimerRef.current = null
			}

			// --- 1. VSCode Explorer Drop Handling ---
			let uris: string[] = []
			const resourceUrlsData = e.dataTransfer.getData("resourceurls")
			const vscodeUriListData = e.dataTransfer.getData("application/vnd.code.uri-list")

			// 1a. Try 'resourceurls' first (used for multi-select)
			if (resourceUrlsData) {
				try {
					uris = JSON.parse(resourceUrlsData)
					uris = uris.map((uri) => decodeURIComponent(uri))
				} catch (error) {
					console.error("Failed to parse resourceurls JSON:", error)
					uris = [] // Reset if parsing failed
				}
			}

			// 1b. Fallback to 'application/vnd.code.uri-list' (newline separated)
			if (uris.length === 0 && vscodeUriListData) {
				uris = vscodeUriListData.split("\n").map((uri) => uri.trim())
			}

			// 1c. Filter for valid schemes (file or vscode-file) and non-empty strings
			const validUris = uris.filter(
				(uri) => uri && (uri.startsWith("vscode-file:") || uri.startsWith("file:") || uri.startsWith("vscode-remote:")),
			)

			if (validUris.length > 0) {
				setPendingInsertions([])
				let initialCursorPos = inputValue.length
				if (textAreaRef.current) {
					initialCursorPos = textAreaRef.current.selectionStart
				}
				setIntendedCursorPosition(initialCursorPos)

				FileServiceClient.getRelativePaths(RelativePathsRequest.create({ uris: validUris }))
					.then((response) => {
						if (response.paths.length > 0) {
							setPendingInsertions((prev) => [...prev, ...response.paths])
						}
					})
					.catch((error) => {
						console.error("Error getting relative paths:", error)
					})
				return
			}

			const text = e.dataTransfer.getData("text")
			if (text) {
				handleTextDrop(text)
				return
			}

			// --- 3. Image Drop Handling ---
			// Only proceed if it wasn't a VSCode resource or plain text drop
			const files = Array.from(e.dataTransfer.files)
			const acceptedTypes = ["png", "jpeg", "webp"]
			const imageFiles = files.filter((file) => {
				const [type, subtype] = file.type.split("/")
				return type === "image" && acceptedTypes.includes(subtype)
			})

			if (shouldDisableFilesAndImages || imageFiles.length === 0) {
				return
			}

			const imageDataArray = await readImageFiles(imageFiles)
			const dataUrls = imageDataArray.filter((dataUrl): dataUrl is string => dataUrl !== null)

			if (dataUrls.length > 0) {
				const filesAndImagesLength = selectedImages.length + selectedFiles.length
				const availableSlots = MAX_IMAGES_AND_FILES_PER_MESSAGE - filesAndImagesLength

				if (availableSlots > 0) {
					const imagesToAdd = Math.min(dataUrls.length, availableSlots)
					setSelectedImages((prevImages) => [...prevImages, ...dataUrls.slice(0, imagesToAdd)])
				}
			} else {
				console.warn("No valid images were processed")
			}
		}

		/**
		 * Handles the drop event for text.
		 * Inserts the dropped text at the current cursor position.
		 *
		 * @param {string} text - The dropped text.
		 */
		const handleTextDrop = (text: string) => {
			const newValue = inputValue.slice(0, cursorPosition) + text + inputValue.slice(cursorPosition)
			setInputValue(newValue)
			const newCursorPosition = cursorPosition + text.length
			setCursorPosition(newCursorPosition)
			setIntendedCursorPosition(newCursorPosition)
		}

		/**
		 * Reads image files and returns their data URLs.
		 * Uses FileReader to read the files as data URLs.
		 *
		 * @param {File[]} imageFiles - The image files to read.
		 * @returns {Promise<(string | null)[]>} - A promise that resolves to an array of data URLs or null values.
		 */
		const readImageFiles = (imageFiles: File[]): Promise<(string | null)[]> => {
			return Promise.all(
				imageFiles.map(
					(file) =>
						new Promise<string | null>((resolve) => {
							const reader = new FileReader()
							reader.onloadend = async () => {
								// Make async
								if (reader.error) {
									console.error("Error reading file:", reader.error)
									resolve(null)
								} else {
									const result = reader.result
									if (typeof result === "string") {
										try {
											await getImageDimensions(result) // Check dimensions
											resolve(result)
										} catch (error) {
											console.warn((error as Error).message)
											showDimensionErrorMessage() // Show error to user
											resolve(null) // Don't add this image
										}
									} else {
										resolve(null)
									}
								}
							}
							reader.readAsDataURL(file)
						}),
				),
			)
		}
		// Replace Meta with ⌘ (mac) or Ctrl and uppercase the command letter.
		const togglePlanActKeys = usePlatform()
			.togglePlanActKeys.replace("Meta", modKeyLabel())
			.replace(/.$/, (match) => match.toUpperCase())

		const rowContent = {
			hasUsage: !!usageIndicator,
			hasCompactNudge: !!usageIndicator?.hasCompactNudge,
			hasEffort: selectedModelOffersLevels({ modelSettings, composerApiSelection }, mode),
			nextMessage: !!composerNextMessageOnly,
		}
		const rowLayout = useComposerRowLayout(bottomRowRef, rowContent)

		return (
			<div>
				{automationInput && (
					<AutomationStartForm
						attachments={{ images: selectedImages.length, files: selectedFiles.length }}
						draft={automationInput}
						error={automationError}
						focusedArg={focusedAutomationArg}
						onTrust={() =>
							AutomationServiceClient.trustAutomation(
								TrustAutomationRequest.create({
									path: automationInput.automation.path,
									fingerprint: automationInput.automation.fingerprint,
								}),
							)
								.then(applyAutomationList)
								.catch((error) => setAutomationError(error?.message ?? String(error)))
						}
						onViewFile={() =>
							FileServiceClient.openFile(StringRequest.create({ value: automationInput.automation.path })).catch(
								(error) => console.error("Failed to open automation:", error),
							)
						}
						taskGroupId={runTaskGroup?.id}
						taskTitle={runTaskTitle}
					/>
				)}
				{/* One card: the text on top, the action row (📎 … chip, Send) inside the same border at its bottom edge. */}
				<div
					className={cn(
						"relative mx-3.5 mt-2.5 mb-2 rounded-xs border bg-input-background transition-colors ease-in-out duration-100 motion-reduce:transition-none",
						!isTextAreaFocused && "border-input-border",
					)}
					data-focused={isTextAreaFocused || undefined}
					data-testid="composer-card"
					onDragEnter={handleDragEnter}
					onDragLeave={handleDragLeave}
					onDragOver={onDragOver}
					onDrop={onDrop}
					style={{
						borderColor: isTextAreaFocused
							? tintMode === "plan"
								? PLAN_MODE_COLOR
								: "var(--vscode-focusBorder)"
							: undefined,
						outline:
							isDraggingOver && !showUnsupportedFileError // Only show drag outline if not showing error
								? "2px dashed var(--vscode-focusBorder)"
								: "none",
						outlineOffset: isDraggingOver && !showUnsupportedFileError ? "1px" : "0px",
					}}>
					{automationInput && (
						<AutomationArgsRow
							draft={automationInput}
							onChange={setAutomationValues}
							onFocusArg={setFocusedAutomationArg}
							onFocusContext={() => {
								const textarea = textAreaRef.current
								if (!textarea) return
								textarea.focus()
								textarea.setSelectionRange(0, 0)
								setCursorPosition(0)
							}}
							onRemove={() => {
								const { automation, context } = automationInput
								const text = `/${automation.name}${context ? `\n${context}` : ""}`
								setDraftText(text)
								setIntendedCursorPosition(automation.name.length + 1)
								setTimeout(() => textAreaRef.current?.focus(), 0)
							}}
							onSubmit={() => {
								if (!sendDisabled) void runAutomation()
							}}
							ref={argsRowRef}
							showMissing={showMissingArgs}
							suggestionsFor={(arg) =>
								arg.kind === "ticket" ? runTickets : arg.kind === "branch" && currentBranch ? [currentBranch] : []
							}
						/>
					)}
					<div className="relative flex">
						{showDimensionError && (
							<div className="absolute inset-0 bg-[rgba(var(--vscode-errorForeground-rgb),0.1)] border-2 border-error rounded-xs flex items-center justify-center z-10 pointer-events-none">
								<span className="text-error font-bold text-xs text-center">Image dimensions exceed 7500px</span>
							</div>
						)}
						{showUnsupportedFileError && (
							<div className="absolute inset-0 bg-[rgba(var(--vscode-errorForeground-rgb),0.1)] border-2 border-error rounded-xs flex items-center justify-center z-10 pointer-events-none">
								<span className="text-error font-bold text-xs">
									Files other than images are currently disabled
								</span>
							</div>
						)}
						{/* The menus are placed for the card's old padded box (bottom: 100% − 10px, left: 15px); this anchor keeps that box. */}
						<div className="absolute -top-2.5 -left-3.5 -right-3.5 h-0 z-1000">
							{showSlashCommandsMenu && (
								<div ref={slashCommandsMenuContainerRef}>
									<SlashCommandMenu
										globalWorkflowToggles={globalWorkflowToggles}
										localWorkflowToggles={localWorkflowToggles}
										mcpServers={mcpServers}
										onMouseDown={handleMenuMouseDown}
										onSelect={handleSlashCommandsSelect}
										query={slashCommandsQuery}
										remoteWorkflows={remoteConfigSettings?.remoteGlobalWorkflows}
										remoteWorkflowToggles={remoteWorkflowToggles}
										scriptCommands={menuScriptCommands}
										selectedIndex={selectedSlashCommandsIndex}
										setSelectedIndex={setSelectedSlashCommandsIndex}
									/>
								</div>
							)}

							{showNoteMentionMenu && (
								<NoteMentionMenu
									notes={noteMatches}
									onSelect={handleNoteMentionSelect}
									selectedIndex={selectedNoteIndex}
									setSelectedIndex={setSelectedNoteIndex}
								/>
							)}

							{showThreadMentionMenu && (
								<ThreadMentionMenu
									onSelect={handleThreadMentionSelect}
									selectedIndex={selectedThreadIndex}
									setSelectedIndex={setSelectedThreadIndex}
									threads={threadMatches}
								/>
							)}

							{showContextMenu && (
								<div ref={contextMenuContainerRef}>
									<ContextMenu
										dynamicSearchResults={fileSearchResults}
										isLoading={searchLoading}
										onMouseDown={handleMenuMouseDown}
										onSelect={handleMentionSelect}
										queryItems={queryItems}
										searchQuery={searchQuery}
										selectedIndex={selectedMenuIndex}
										selectedType={selectedType}
										setSelectedIndex={setSelectedMenuIndex}
									/>
								</div>
							)}
						</div>
						<StyledSourceLayer
							className="rounded-xs"
							data-testid="composer-highlight-layer"
							ref={highlightLayerRef}
							style={{
								fontFamily: "var(--vscode-font-family)",
								fontSize: "var(--vscode-editor-font-size)",
								lineHeight: "var(--vscode-editor-line-height)",
								borderRadius: 2,
								padding: `${7 + quoteRowHeight}px ${inputPaddingRight}px ${TEXT_BOTTOM_PADDING + thumbnailsHeight}px 9px`,
							}}
						/>
						<DynamicTextArea
							autoFocus={true}
							className="composer-ss-input"
							data-testid="chat-input"
							disabled={!!automationThreadClosed}
							maxRows={10}
							minRows={1}
							onBlur={() => {
								setComposing(false)
								handleBlur()
							}}
							onChange={(e) => {
								handleInputChange(e)
								updateHighlights()
							}}
							onCompositionEnd={() => {
								setComposing(false)
								updateHighlights()
							}}
							onCompositionStart={() => setComposing(true)}
							onFocus={() => {
								if (focusArgsOnTextFocus.current) {
									focusArgsOnTextFocus.current = false
									if (automationDraftRef.current) setTimeout(() => argsRowRef.current?.focus("start"), 0)
								}
								setIsTextAreaFocused(true)
								onFocusChange?.(true) // Call prop on focus
							}}
							onHeightChange={(height) => {
								if (textAreaBaseHeight === undefined || height < textAreaBaseHeight) {
									setTextAreaBaseHeight(height)
								}
								onHeightChange?.(height)
							}}
							onKeyDown={handleKeyDown}
							onKeyUp={handleKeyUp}
							onMouseUp={updateCursorPosition}
							onPaste={handlePaste}
							onScroll={syncHighlightScroll}
							onSelect={updateCursorPosition}
							placeholder={
								showUnsupportedFileError || showDimensionError
									? ""
									: automationInput
										? "Add context for this run (optional): notes, @files, images"
										: automationThreadState && "placeholder" in automationThreadState
											? automationThreadState.placeholder
											: automationThreadState?.kind === "elsewhere"
												? "Running in another VS Code window"
												: automationThreadState?.kind === "unknown"
													? "This automation's run isn't loaded"
													: automationThreadClosed
														? "This automation has ended"
														: placeholderText
							}
							ref={(el) => {
								if (typeof ref === "function") {
									ref(el)
								} else if (ref) {
									ref.current = el
								}
								textAreaRef.current = el
							}}
							style={{
								width: "100%",
								boxSizing: "border-box",
								backgroundColor: "transparent",
								// Text color comes from .composer-ss-input: transparent, so the layer's styled text shows.
								//border: "1px solid var(--vscode-input-border)",
								borderRadius: 2,
								fontFamily: "var(--vscode-font-family)",
								fontSize: "var(--vscode-editor-font-size)",
								lineHeight: "var(--vscode-editor-line-height)",
								resize: "none",
								overflowX: "hidden",
								overflowY: "scroll",
								scrollbarWidth: "none",
								// Since we have maxRows, when text is long enough it starts to overflow the bottom padding, appearing behind the thumbnails. To fix this, we use a transparent border to push the text up instead. (https://stackoverflow.com/questions/42631947/maintaining-a-padding-inside-of-text-area/52538410#52538410)
								// borderTop: "9px solid transparent",
								borderLeft: 0,
								borderRight: 0,
								borderTop: `${quoteRowHeight}px solid transparent`,
								borderBottom: `${thumbnailsHeight}px solid transparent`,
								borderColor: "transparent",
								// borderRight: "54px solid transparent",
								// borderLeft: "9px solid transparent", // NOTE: react-textarea-autosize doesn't calculate correct height when using borderLeft/borderRight so we need to use horizontal padding instead
								// Instead of using boxShadow, we use a div with a border to better replicate the behavior when the textarea is focused
								// boxShadow: "0px 0px 0px 1px var(--vscode-input-border)",
								// Less at the bottom: the action row sits right under the text, inside the card.
								padding: `7px ${inputPaddingRight}px ${TEXT_BOTTOM_PADDING}px 9px`,
								cursor: "text",
								flex: 1,
								zIndex: 1,
								// The card draws the focus border (and the drag outline).
								outline: "none",
							}}
							value={inputValue}
						/>
						{quoteTags && (
							<div className="absolute top-1 left-2 right-2 z-2 h-5" data-testid="composer-quote-row">
								{quoteTags}
							</div>
						)}
						{(selectedImages.length > 0 || selectedFiles.length > 0) && (
							<Thumbnails
								files={selectedFiles}
								images={selectedImages}
								imagesUnsupported={unsupportedImagesAttached}
								onHeightChange={handleThumbnailsHeightChange}
								setFiles={setSelectedFiles}
								setImages={setSelectedImages}
								style={{
									position: "absolute",
									paddingTop: 4,
									bottom: 0,
									left: 8,
									right: 33, // Clear of the stash button
									zIndex: 2,
								}}
							/>
						)}
						<div
							className="absolute flex items-end bottom-0.5 right-1.5 z-10 h-8 text-xs"
							style={{ height: textAreaBaseHeight }}>
							<div className="flex flex-row items-center">
								{onRestoreStash && onDeleteStash && (
									<PromptStashButton
										entries={stashEntries}
										modKey={metaKeyChar}
										onDelete={onDeleteStash}
										onRestore={onRestoreStash}
									/>
								)}
							</div>
						</div>
					</div>
					<div
						className="flex items-center gap-1.5 flex-nowrap min-w-0 px-1.5 pb-1"
						data-testid="composer-bottom-row"
						ref={bottomRowRef}>
						<AttachButton
							disabled={shouldDisableFilesAndImages}
							max={MAX_IMAGES_AND_FILES_PER_MESSAGE}
							onAddFiles={onSelectFilesAndImages}
						/>
						<div aria-hidden className="min-w-0 flex-1" />
						{usageIndicator && (
							<div className="flex items-center shrink-0" data-testid="composer-usage">
								{usageIndicator.render(rowLayout)}
							</div>
						)}
						{/* The model name gives way first; the effort text and Send keep their size. An automation thread
						    never talks to a model, so it has no model chip or mode switch. */}
						{!automationThread && (
							<ShrinkSlot floor={composerChipMinWidth(rowContent, rowLayout)}>
								<ModelEffortChip
									bareChip={rowLayout.bareChip}
									compactEffort={rowLayout.compactEffort}
									fallbackLabel={modelDisplayName}
									mode={mode}
									tightChip={rowLayout.tightChip}
									triggerRef={modelChipRef}
								/>
							</ShrinkSlot>
						)}
						<SendSplitButton
							compactMode={rowLayout.tightChip}
							disabled={sendDisabled}
							disabledReason={paneBlocked ?? (automationThread ? automationThreadClosed : sendBlock?.reason)}
							flash={modeSwitchFlash}
							hideModeSwitch={rowLayout.hideModeSwitch || !!automationThread}
							mode={tintMode}
							onPickMode={(next) => {
								if (next !== mode) onModeToggle()
							}}
							onSend={() => {
								if (sendDisabled) return
								if (automationInput) void runAutomation()
								else onSend()
							}}
							runLabel={automationInput ? `Run ${automationInput.automation.name} (Enter)` : undefined}
							running={
								showRunningSendButtons && !automationThread
									? {
											enterSendsAs,
											modKey: metaKeyChar,
											onSteer: onSend,
										}
									: undefined
							}
							sendTitle={
								isHome
									? `Send (Enter) · Start in background (${metaKeyChar}+Enter)`
									: `Send (Enter) · Side thread (${detectAltKeyChar(platform)}+Enter)`
							}
							toggleKeys={togglePlanActKeys}
						/>
					</div>
				</div>
				{automationThreadClosed && (
					<div
						className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3.5 pb-1.5 text-xs text-description"
						data-testid="automation-composer-ended"
						role="status">
						<span className="min-w-0">{automationThreadClosed}</span>
						{automationThreadRun && automationThreadState?.kind === "ended" && (
							<button
								className="cursor-pointer border-0 bg-transparent p-0 text-link hover:text-link-hover hover:underline disabled:opacity-50"
								data-testid="automation-composer-run-again"
								disabled={automationThreadActions.busy}
								onClick={() =>
									void (automationThreadRun.status === "done"
										? automationThreadActions.runAgain()
										: automationThreadActions.retry())
								}
								type="button">
								{automationThreadActions.busy
									? "Starting…"
									: automationThreadRun.status === "stopped"
										? "Resume"
										: automationThreadRun.status === "failed"
											? "Retry"
											: "Run again"}
							</button>
						)}
					</div>
				)}
				{automationSendError && !automationThreadClosed && (
					<div
						className="flex items-start gap-1.5 px-3.5 pb-1.5 text-xs"
						data-testid="automation-composer-send-error"
						role="alert"
						style={{ color: "var(--vscode-errorForeground)" }}>
						<TriangleAlertIcon className="mt-0.5 shrink-0" size={12} />
						<span className="min-w-0">Not sent: {automationSendError} Your text is back in the box.</span>
					</div>
				)}
				{modelBlock && !automationThread && (
					<div
						className="flex items-center gap-1.5 px-3.5 pb-1.5 text-xs"
						data-testid="model-send-block"
						role="status"
						style={{ color: "var(--vscode-editorWarning-foreground)" }}>
						<TriangleAlertIcon className="shrink-0" size={12} />
						<span className="min-w-0">
							{modelBlock.reason}{" "}
							<button
								className="underline cursor-pointer bg-transparent border-0 p-0 m-0 text-[var(--vscode-textLink-foreground)] hover:text-[var(--vscode-textLink-activeForeground)]"
								data-testid="model-send-block-fix"
								onClick={() => (modelBlock.setUp ? handleModelButtonClick() : modelChipRef.current?.click())}
								type="button">
								{modelBlock.fix}
							</button>
						</span>
					</div>
				)}
				{unsupportedImagesAttached && (
					<div
						className="flex items-center gap-1.5 px-3.5 pb-1.5 text-xs"
						data-testid="images-unsupported-notice"
						role="status"
						style={{ color: "var(--vscode-editorWarning-foreground)" }}>
						<TriangleAlertIcon className="shrink-0" size={12} />
						<span className="min-w-0">
							{selectedModelId} doesn't support images, so{" "}
							{selectedImages.length === 1 ? "the attached image" : `the ${selectedImages.length} attached images`}{" "}
							will be ignored.{" "}
							<button
								className="underline cursor-pointer bg-transparent border-0 p-0 m-0 text-[var(--vscode-textLink-foreground)] hover:text-[var(--vscode-textLink-activeForeground)]"
								data-testid="images-unsupported-choose-model"
								onClick={handleModelButtonClick}
								type="button">
								Choose an image-capable model
							</button>{" "}
							or remove {selectedImages.length === 1 ? "it" : "them"}.
						</span>
					</div>
				)}
				<DetectedTicketChips text={inputValue} />
				<ComposerTaskGroupSheet draftText={inputValue} />
				{/* A new thread picks where it runs and which task it goes into; inside a thread both live in the header. */}
				{!currentTaskItem && <WorktreeStartNotice />}
				{!currentTaskItem && (
					<div
						className="flex min-w-0 flex-wrap items-center gap-x-0.5 gap-y-0.5 -mt-1 px-3 pb-2 text-[11px] text-description"
						data-testid="new-thread-line">
						{/* When both don't fit (a narrow sidebar), the automations chip wraps to its own line, right-aligned,
						    instead of cutting both short. */}
						<span className="flex min-w-0 max-w-full items-center gap-0.5">
							<span className="shrink-0 px-0.5 opacity-70">In</span>
							<WorkspaceButton />
							<span className="shrink-0 px-0.5 opacity-70">for</span>
							<WherePill onOpenTaskGroup={onOpenTaskGroup} />
						</span>
						<AutomationsChip className="ml-auto max-w-full" />
					</div>
				)}
				{currentTaskItem && <AutomationsChipLine />}
			</div>
		)
	},
)

export default ChatTextArea
