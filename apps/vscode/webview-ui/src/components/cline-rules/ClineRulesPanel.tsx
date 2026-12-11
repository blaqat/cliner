import { EmptyRequest } from "@shared/proto/cline/common"
import {
	ClineRulesToggles,
	RefreshedRules,
	RuleScope,
	SkillInfo,
	ToggleAgentsRuleRequest,
	ToggleClineRuleRequest,
	ToggleCursorRuleRequest,
	ToggleSkillRequest,
	ToggleWindsurfRuleRequest,
	ToggleWorkflowRequest,
} from "@shared/proto/cline/file"
import { VSCodeLink } from "@vscode/webview-ui-toolkit/react"
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import styled from "styled-components"
import { AutomationBuilder } from "@/components/automations/AutomationBuilder"
import AutomationsPanel from "@/components/automations/AutomationsPanel"
import { type AutomationBuilderTarget, builderKey } from "@/components/automations/builderNavigation"
import { DocFileEditor, DocFileEditorContext, type DocFileTarget } from "@/components/docEditor/DocFileEditor"
import { NewSkillsStrip } from "@/components/skills/NewSkillsStrip"
import { ShareSkillsetPage } from "@/components/skills/ShareSkillsetPage"
import { SkillsetToolbar } from "@/components/skills/SkillsetToolbar"
import { type RulesTab, takeSkillsRequest, useSkillsetState } from "@/components/skills/skillsetStore"
import { useSkillsetLibrary } from "@/components/skills/useSkillsetLibrary"
import { setRulesPanelItem, useRulesPanelItem } from "@/components/topbar/topBarPanels"
import { useExtensionState } from "@/context/ExtensionStateContext"
import useRemoteConfigSettings from "@/hooks/useRemoteConfigSettings"
import { cn } from "@/lib/utils"
import { FileServiceClient } from "@/services/grpc-client"
import { isMacOSOrLinux } from "@/utils/platformUtils"
import { DuplicateNameLine } from "./DuplicateNameLine"
import { type DuplicateKind, type DuplicatePeer, findDuplicates, type NamedItem } from "./duplicateNames"
import HookRow from "./HookRow"
import NewRuleRow from "./NewRuleRow"
import RuleRow from "./RuleRow"
import RulesToggleList from "./RulesToggleList"

const openRulesDoc = (target: DocFileTarget) => setRulesPanelItem({ kind: "doc", target })
const openAutomation = (target: AutomationBuilderTarget) => setRulesPanelItem({ kind: "automation", target })
const closeRulesItem = () => setRulesPanelItem(undefined)

/**
 * Rules, hooks, skills, workflows and automations. Shown in the overlay the view title bar's Rules &
 * workflows button opens, or as a full page; it refreshes from disk while mounted, so it should only
 * be rendered while shown. `onSlashCommandDraft` is the Automations tab's Run (starts `/name` in the
 * composer). An automation opens in the builder in place of the list, like a rule or a workflow.
 * `onOpenFullPage` (overlay only) opens the panel, with its open item, as a full page.
 */
const ClineRulesPanel: React.FC<{
	onSlashCommandDraft?: (name: string) => void
	presentation?: "overlay" | "page"
	onOpenFullPage?: () => void
}> = ({ onSlashCommandDraft, presentation = "overlay", onOpenFullPage }) => {
	const {
		globalClineRulesToggles = {},
		localClineRulesToggles = {},
		localCursorRulesToggles = {},
		localWindsurfRulesToggles = {},
		localAgentsRulesToggles = {},
		localWorkflowToggles = {},
		globalWorkflowToggles = {},
		hooksEnabled,
		setGlobalClineRulesToggles,
		setLocalClineRulesToggles,
		setLocalCursorRulesToggles,
		setLocalWindsurfRulesToggles,
		setLocalAgentsRulesToggles,
		setLocalWorkflowToggles,
		setGlobalWorkflowToggles,
		setGlobalSkillsToggles,
		setLocalSkillsToggles,
		setRemoteRulesToggles,
	} = useExtensionState()
	const [globalHooks, setGlobalHooks] = useState<Array<{ name: string; enabled: boolean; absolutePath: string }>>([])
	const [workspaceHooks, setWorkspaceHooks] = useState<
		Array<{ workspaceName: string; hooks: Array<{ name: string; enabled: boolean; absolutePath: string }> }>
	>([])
	const [globalSkills, setGlobalSkills] = useState<SkillInfo[]>([])
	const [localSkills, setLocalSkills] = useState<SkillInfo[]>([])

	const isWindows = !isMacOSOrLinux()
	// A skillset toast's View (or Export skillset) can ask for a tab before the panel opens; take it once.
	const [initialRequest] = useState(() => takeSkillsRequest())
	// A rule, workflow or skill open in the doc editor, an automation in the builder, or the Export
	// skillset page, in place of the list (Back returns). Kept outside the panel so navigation history
	// can open and close it.
	const openItem = useRulesPanelItem()
	const editing = openItem?.kind === "doc" ? openItem.target : undefined
	const sharing = openItem?.kind === "share"
	const building = openItem?.kind === "automation" ? openItem.target : undefined
	const [currentView, setCurrentView] = useState<RulesTab>(building ? "automations" : (initialRequest?.tab ?? "rules"))
	// An automation opened from elsewhere (a thread's ⋯, Save as an automation) puts Back on its tab.
	useEffect(() => {
		if (building) setCurrentView("automations")
	}, [building])
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, for the request the panel opened with
	useLayoutEffect(() => {
		if (initialRequest?.share) setRulesPanelItem({ kind: "share" })
		// A panel opened later starts on its list.
		return () => setRulesPanelItem(undefined)
	}, [])
	// The set a toast's View came from: its New strip comes first and is outlined.
	const [highlightSetId, setHighlightSetId] = useState(initialRequest?.setId)
	const pendingRequest = useSkillsetState((state) => state.request)
	useEffect(() => {
		if (!pendingRequest) return
		const request = takeSkillsRequest()
		if (!request) return
		setRulesPanelItem(request.share ? { kind: "share" } : undefined)
		setCurrentView(request.tab)
		if (request.setId) setHighlightSetId(request.setId)
	}, [pendingRequest])
	const skillsOrWorkflows = currentView === "skills" || currentView === "workflows"
	const { library: skillsetLibrary, refresh: refreshSkillsetLibrary } = useSkillsetLibrary({
		includeFiles: true,
		pollMs: 2000,
		enabled: skillsOrWorkflows && !sharing,
	})
	// Items still marked new show in the New strip, not twice.
	const newPaths = useMemo(
		() =>
			new Set(
				(skillsetLibrary?.sets ?? []).flatMap((set) => set.items.filter((item) => item.isNew).map((item) => item.path)),
			),
		[skillsetLibrary],
	)
	const switchTab = (view: RulesTab) => {
		setRulesPanelItem(undefined)
		setCurrentView(view)
	}

	// Auto-switch to rules tab if hooks become disabled while viewing hooks tab
	useEffect(() => {
		if (currentView === "hooks" && !hooksEnabled) {
			setCurrentView("rules")
		}
	}, [currentView, hooksEnabled])

	// Refresh from disk each time the panel opens (and after a rename).
	const refreshRulesFromDisk = useCallback(() => {
		FileServiceClient.refreshRules({} as EmptyRequest)
			.then((response: RefreshedRules) => {
				// Update state with the response data using all available setters
				if (response.globalClineRulesToggles?.toggles) {
					setGlobalClineRulesToggles(response.globalClineRulesToggles.toggles)
				}
				if (response.localClineRulesToggles?.toggles) {
					setLocalClineRulesToggles(response.localClineRulesToggles.toggles)
				}
				if (response.localCursorRulesToggles?.toggles) {
					setLocalCursorRulesToggles(response.localCursorRulesToggles.toggles)
				}
				if (response.localWindsurfRulesToggles?.toggles) {
					setLocalWindsurfRulesToggles(response.localWindsurfRulesToggles.toggles)
				}
				if (response.localAgentsRulesToggles?.toggles) {
					setLocalAgentsRulesToggles(response.localAgentsRulesToggles.toggles)
				}
				if (response.localWorkflowToggles?.toggles) {
					setLocalWorkflowToggles(response.localWorkflowToggles.toggles)
				}
				if (response.globalWorkflowToggles?.toggles) {
					setGlobalWorkflowToggles(response.globalWorkflowToggles.toggles)
				}
			})
			.catch((error) => {
				console.error("Failed to refresh rules:", error)
			})
	}, [
		setGlobalClineRulesToggles,
		setLocalClineRulesToggles,
		setGlobalWorkflowToggles,
		setLocalCursorRulesToggles,
		setLocalWindsurfRulesToggles,
		setLocalWorkflowToggles,
		setLocalAgentsRulesToggles,
	])
	// Once per opening. Its answer sets state, so a refresh that ran whenever the callback changed
	// started the next one: a request loop that re-rendered every pane while the panel stayed open.
	const refreshOnOpen = useRef(refreshRulesFromDisk)
	useEffect(() => refreshOnOpen.current(), [])

	// Refresh hooks when hooks tab becomes visible
	useEffect(() => {
		if (currentView !== "hooks") {
			return
		}

		const abortController = new AbortController()

		// Initial refresh when tab opens
		const refreshHooks = () => {
			if (abortController.signal.aborted) return

			FileServiceClient.refreshHooks({} as EmptyRequest)
				.then((response) => {
					if (!abortController.signal.aborted) {
						setGlobalHooks(response.globalHooks || [])
						setWorkspaceHooks(response.workspaceHooks || [])
					}
				})
				.catch((error) => {
					if (!abortController.signal.aborted) {
						console.error("Failed to refresh hooks:", error)
					}
				})
		}

		// Refresh immediately
		refreshHooks()

		// Poll every 1 second to detect filesystem changes
		const pollInterval = setInterval(refreshHooks, 1000)

		return () => {
			abortController.abort()
			clearInterval(pollInterval)
		}
	}, [currentView])

	// Refresh skills when skills tab becomes visible
	useEffect(() => {
		if (currentView !== "skills") {
			return
		}

		let isCancelled = false

		const refreshSkills = () => {
			if (isCancelled) return

			FileServiceClient.refreshSkills({} as EmptyRequest)
				.then((response) => {
					if (!isCancelled) {
						setGlobalSkills(response.globalSkills || [])
						setLocalSkills(response.localSkills || [])
					}
				})
				.catch((error) => {
					if (!isCancelled) {
						console.error("Failed to refresh skills:", error)
					}
				})
		}

		// Refresh immediately
		refreshSkills()

		// Poll every 1 second to detect filesystem changes
		const pollInterval = setInterval(refreshSkills, 1000)

		return () => {
			isCancelled = true
			clearInterval(pollInterval)
		}
	}, [currentView])

	// Format global rules for display with proper typing
	const globalRules = Object.entries(globalClineRulesToggles || {})
		.map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
		.sort(([a], [b]) => a.localeCompare(b))

	// Format local rules for display with proper typing
	const localRules = Object.entries(localClineRulesToggles || {})
		.map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
		.sort(([a], [b]) => a.localeCompare(b))

	const cursorRules = Object.entries(localCursorRulesToggles || {})
		.map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
		.sort(([a], [b]) => a.localeCompare(b))

	const windsurfRules = Object.entries(localWindsurfRulesToggles || {})
		.map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
		.sort(([a], [b]) => a.localeCompare(b))

	const agentsRules = Object.entries(localAgentsRulesToggles || {})
		.map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
		.sort(([a], [b]) => a.localeCompare(b))

	const localWorkflows = Object.entries(localWorkflowToggles || {})
		.map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
		.sort(([a], [b]) => a.localeCompare(b))

	const globalWorkflows = Object.entries(globalWorkflowToggles || {})
		.filter(([path]) => !newPaths.has(path))
		.map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
		.sort(([a], [b]) => a.localeCompare(b))

	const {
		settings: remoteConfigSettings,
		isLoading: isRemoteConfigLoading,
		error: remoteConfigError,
	} = useRemoteConfigSettings(true)
	const remoteRules = remoteConfigSettings.filter((s) => s.type === "rule")
	const remoteWorkflows = remoteConfigSettings.filter((s) => s.type === "workflow")
	const remoteSkills = remoteConfigSettings.filter((s) => s.type === "skill")
	const hasRemoteRules = remoteRules.length > 0
	const hasRemoteWorkflows = remoteWorkflows.length > 0
	const hasRemoteSkills = remoteSkills.length > 0

	// Items that share a name across places: each gets a line with Keep this one and Rename….
	const fileItems = (entries: [string, boolean][], isGlobal: boolean): NamedItem[] =>
		entries.map(([path, enabled]) => ({ path, isGlobal, enabled }))
	const duplicates: Record<Exclude<DuplicateKind, "automation">, Map<string, DuplicatePeer[]>> = {
		skill: findDuplicates("skill", [
			...globalSkills
				.filter((skill) => !skill.path.startsWith("remote:"))
				.map((skill) => ({ path: skill.path, isGlobal: true, enabled: skill.enabled })),
			...localSkills.map((skill) => ({ path: skill.path, isGlobal: false, enabled: skill.enabled })),
		]),
		workflow: findDuplicates("workflow", [
			...fileItems(Object.entries(globalWorkflowToggles || {}) as [string, boolean][], true),
			...fileItems(localWorkflows, false),
		]),
		rule: findDuplicates("rule", [...fileItems(globalRules, true), ...fileItems(localRules, false)]),
	}
	const duplicateLine = (kind: Exclude<DuplicateKind, "automation">, item: NamedItem) => {
		const others = duplicates[kind].get(item.path)
		if (!others?.length) return undefined
		const setEnabled = (target: NamedItem, enabled: boolean) => {
			if (kind === "skill") toggleSkill(target.isGlobal, target.path, enabled)
			else if (kind === "workflow") toggleWorkflow(target.isGlobal, target.path, enabled)
			else toggleRule(target.isGlobal, target.path, enabled)
		}
		return (
			<DuplicateNameLine
				item={item}
				kind={kind}
				onKeep={() => {
					if (!item.enabled) setEnabled(item, true)
					for (const other of others) if (other.enabled) setEnabled(other, false)
				}}
				onRenamed={kind === "skill" ? undefined : refreshRulesFromDisk}
				others={others}
			/>
		)
	}

	// Handle toggle rule using gRPC
	const toggleRule = (isGlobal: boolean, rulePath: string, enabled: boolean) => {
		FileServiceClient.toggleClineRule(
			ToggleClineRuleRequest.create({
				scope: isGlobal ? RuleScope.GLOBAL : RuleScope.LOCAL,
				rulePath,
				enabled,
			}),
		)
			.then((response) => {
				// Update the local state with the response
				if (response.globalClineRulesToggles?.toggles) {
					setGlobalClineRulesToggles(response.globalClineRulesToggles.toggles)
				}
				if (response.localClineRulesToggles?.toggles) {
					setLocalClineRulesToggles(response.localClineRulesToggles.toggles)
				}
				if (response.remoteRulesToggles?.toggles) {
					setRemoteRulesToggles(response.remoteRulesToggles.toggles)
				}
			})
			.catch((error) => {
				console.error("Error toggling Cline rule:", error)
			})
	}

	const toggleCursorRule = (rulePath: string, enabled: boolean) => {
		FileServiceClient.toggleCursorRule(
			ToggleCursorRuleRequest.create({
				rulePath,
				enabled,
			}),
		)
			.then((response) => {
				// Update the local state with the response
				if (response.toggles) {
					setLocalCursorRulesToggles(response.toggles)
				}
			})
			.catch((error) => {
				console.error("Error toggling Cursor rule:", error)
			})
	}

	const toggleWindsurfRule = (rulePath: string, enabled: boolean) => {
		FileServiceClient.toggleWindsurfRule(
			ToggleWindsurfRuleRequest.create({
				rulePath,
				enabled,
			} as ToggleWindsurfRuleRequest),
		)
			.then((response: ClineRulesToggles) => {
				if (response.toggles) {
					setLocalWindsurfRulesToggles(response.toggles)
				}
			})
			.catch((error) => {
				console.error("Error toggling Windsurf rule:", error)
			})
	}

	const toggleAgentsRule = (rulePath: string, enabled: boolean) => {
		FileServiceClient.toggleAgentsRule(
			ToggleAgentsRuleRequest.create({
				rulePath,
				enabled,
			} as ToggleAgentsRuleRequest),
		)
			.then((response: ClineRulesToggles) => {
				if (response.toggles) {
					setLocalAgentsRulesToggles(response.toggles)
				}
			})
			.catch((error) => {
				console.error("Error toggling Agents rule:", error)
			})
	}

	// Handle toggle workflow using gRPC
	const toggleWorkflow = (isGlobal: boolean, workflowPath: string, enabled: boolean) => {
		FileServiceClient.toggleWorkflow(
			ToggleWorkflowRequest.create({
				workflowPath,
				enabled,
				scope: isGlobal ? RuleScope.GLOBAL : RuleScope.LOCAL,
			}),
		)
			.then((response) => {
				if (response.toggles) {
					if (isGlobal) {
						setGlobalWorkflowToggles(response.toggles)
					} else {
						setLocalWorkflowToggles(response.toggles)
					}
				}
			})
			.catch((err: Error) => {
				console.error("Failed to toggle workflow:", err)
			})
	}

	// Toggle hook handler
	const toggleHook = (isGlobal: boolean, hookName: string, enabled: boolean, workspaceName?: string) => {
		FileServiceClient.toggleHook({
			metadata: {} as any,
			hookName,
			isGlobal,
			enabled,
			workspaceName,
		})
			.then((response) => {
				setGlobalHooks(response.hooksToggles?.globalHooks || [])
				setWorkspaceHooks(response.hooksToggles?.workspaceHooks || [])
			})
			.catch((error) => {
				console.error("Error toggling hook:", error)
			})
	}

	// Handle toggle for skills
	const toggleSkill = (isGlobal: boolean, skillPath: string, enabled: boolean) => {
		FileServiceClient.toggleSkill(
			ToggleSkillRequest.create({
				skillPath,
				isGlobal,
				enabled,
			}),
		)
			.then((response) => {
				if (response.globalSkillsToggles) {
					setGlobalSkillsToggles(response.globalSkillsToggles)
				}
				if (response.localSkillsToggles) {
					setLocalSkillsToggles(response.localSkillsToggles)
				}
				// Update local skills state
				if (skillPath.startsWith("remote:")) {
					setGlobalSkills((prev) => prev.map((s) => (s.path === skillPath ? { ...s, enabled } : s)))
				} else if (isGlobal) {
					setGlobalSkills((prev) => prev.map((s) => (s.path === skillPath ? { ...s, enabled } : s)))
				} else {
					setLocalSkills((prev) => prev.map((s) => (s.path === skillPath ? { ...s, enabled } : s)))
				}
			})
			.catch((error) => {
				console.error("Error toggling skill:", error)
			})
	}

	return (
		<DocFileEditorContext.Provider value={openRulesDoc}>
			<div className="flex min-h-0 flex-1 flex-col" data-presentation={presentation} data-testid="rules-panel">
				{/* Only the tabs stay fixed; the explanation scrolls with the list so a short window still shows content.
				    An item open as a full page is the whole page: no tabs. */}
				<div className={cn("flex-shrink-0 px-3 pt-2", presentation === "page" && openItem && "hidden")}>
					{/* Tabs container */}
					<div className="mb-2.5 flex justify-between overflow-hidden">
						<div className="flex flex-wrap gap-px border-b border-solid border-x-0 border-t-0 border-(--vscode-panel-border)">
							<TabButton isActive={currentView === "rules"} onClick={() => switchTab("rules")}>
								Rules
							</TabButton>
							{hooksEnabled && (
								<TabButton isActive={currentView === "hooks"} onClick={() => switchTab("hooks")}>
									Hooks
								</TabButton>
							)}
							<TabButton isActive={currentView === "skills"} onClick={() => switchTab("skills")}>
								Skills
							</TabButton>
							<TabButton isActive={currentView === "workflows"} onClick={() => switchTab("workflows")}>
								Workflows
							</TabButton>
							<TabButton isActive={currentView === "automations"} onClick={() => switchTab("automations")}>
								Automations
							</TabButton>
						</div>
					</div>
				</div>

				{/* The builder scrolls inside itself (its file view sits beside the editor when wide). */}
				{building && <AutomationBuilder key={builderKey(building)} onBack={closeRulesItem} target={building} />}
				{/* Scrollable content area */}
				<div
					className={cn("min-h-0 flex-1 overflow-y-auto px-3 pb-3", building && "hidden")}
					data-testid="rules-panel-scroll">
					{editing && (
						<DocFileEditor
							key={editing.path}
							onBack={closeRulesItem}
							onOpenFullPage={onOpenFullPage}
							target={editing}
						/>
					)}
					{sharing && <ShareSkillsetPage onBack={closeRulesItem} />}
					<div className={editing || sharing ? "hidden" : undefined}>
						{/* Remote config banner */}
						{(currentView === "rules" && hasRemoteRules) ||
						(currentView === "workflows" && hasRemoteWorkflows) ||
						(currentView === "skills" && hasRemoteSkills) ? (
							<div className="flex items-center gap-2 px-3 py-3 mb-4 bg-vscode-textBlockQuote-background border-l-[3px] border-vscode-textLink-foreground">
								<i className="codicon codicon-lock text-sm" />
								<span className="text-base">
									{currentView === "rules"
										? "Your organization manages some rules"
										: currentView === "workflows"
											? "Your organization manages some workflows"
											: "Your organization manages some skills"}
								</span>
							</div>
						) : null}

						{/* Description text (the Automations tab explains itself) */}
						<div className={currentView === "automations" ? "hidden" : "text-xs text-description mb-4"}>
							{currentView === "rules" ? (
								<p>
									Rules allow you to provide Cline with system-level guidance. Think of them as a persistent way
									to include context and preferences for your projects or globally for every conversation.{" "}
									<VSCodeLink
										className="text-xs"
										href="https://docs.cline.bot/features/cline-rules"
										style={{ display: "inline", fontSize: "inherit" }}>
										Docs
									</VSCodeLink>
								</p>
							) : currentView === "workflows" ? (
								<p>
									Workflows allow you to define a series of steps to guide Cline through a repetitive set of
									tasks, such as deploying a service or submitting a PR. To invoke a workflow, type{" "}
									<span className="text-foreground font-bold">/workflow-name</span> in the chat.{" "}
									<VSCodeLink
										className="text-xs inline"
										href="https://docs.cline.bot/features/slash-commands/workflows">
										Docs
									</VSCodeLink>
								</p>
							) : currentView === "skills" ? (
								<p>
									Skills are reusable instruction sets that Cline can activate on-demand. When a task matches a
									skill's description, Cline uses the <span className="font-bold">use_skill</span> tool to load
									the full instructions.
								</p>
							) : (
								<p>
									Hooks allow you to execute custom scripts at specific points in Cline's execution lifecycle,
									enabling automation and integration with external tools.
								</p>
							)}
						</div>
						{skillsOrWorkflows && (
							<NewSkillsStrip
								highlightSetId={highlightSetId}
								onChanged={() => void refreshSkillsetLibrary()}
								sets={skillsetLibrary?.sets ?? []}
							/>
						)}
						{isRemoteConfigLoading && remoteConfigSettings.length === 0 && (
							<div className="text-xs text-description mb-3" role="status">
								Loading managed configuration…
							</div>
						)}
						{remoteConfigError && (
							<div className="text-xs text-error mb-3" role="alert">
								Could not refresh managed configuration: {remoteConfigError}
								{remoteConfigSettings.length > 0 ? " Showing the last loaded configuration." : ""}
							</div>
						)}
						{currentView === "rules" ? (
							<>
								{/* Remote Rules Section */}
								{hasRemoteRules && (
									<div className="mb-3">
										<div className="text-sm font-normal mb-2">Enterprise Rules</div>
										<div className="flex flex-col gap-0">
											{remoteRules.map((rule) => {
												const enabled = rule.locked || rule.enabled
												return (
													<RuleRow
														alwaysEnabled={rule.locked}
														enabled={enabled}
														isGlobal={false}
														isRemote={true}
														key={rule.name}
														rulePath={rule.name}
														ruleType="cline"
														toggleRule={(_path, enabled) => rule.toggle(enabled)}
													/>
												)
											})}
										</div>
									</div>
								)}

								{/* Global Rules Section */}
								<div className="mb-3">
									<div className="text-sm font-normal mb-2">Global Rules</div>

									{/* File-based Global Rules */}
									<RulesToggleList
										footerFor={(path, enabled) => duplicateLine("rule", { path, isGlobal: true, enabled })}
										isGlobal={true}
										listGap="small"
										rules={globalRules}
										ruleType={"cline"}
										showNewRule={true}
										showNoRules={false}
										toggleRule={(rulePath, enabled) => toggleRule(true, rulePath, enabled)}
									/>
								</div>

								{/* Local Rules Section */}
								<div className="-mb-2.5">
									<div className="text-sm font-normal mb-2">Workspace Rules</div>
									<RulesToggleList
										footerFor={(path, enabled) => duplicateLine("rule", { path, isGlobal: false, enabled })}
										isGlobal={false}
										listGap="small"
										rules={localRules}
										ruleType={"cline"}
										showNewRule={false}
										showNoRules={false}
										toggleRule={(rulePath, enabled) => toggleRule(false, rulePath, enabled)}
									/>

									<RulesToggleList
										isGlobal={false}
										listGap="small"
										rules={cursorRules}
										ruleType={"cursor"}
										showNewRule={false}
										showNoRules={false}
										toggleRule={toggleCursorRule}
									/>
									<RulesToggleList
										isGlobal={false}
										listGap="small"
										rules={windsurfRules}
										ruleType={"windsurf"}
										showNewRule={false}
										showNoRules={false}
										toggleRule={toggleWindsurfRule}
									/>
									<RulesToggleList
										isGlobal={false}
										listGap="small"
										rules={agentsRules}
										ruleType={"agents"}
										showNewRule={true}
										showNoRules={false}
										toggleRule={toggleAgentsRule}
									/>
								</div>
							</>
						) : currentView === "workflows" ? (
							<>
								{/* Enterprise Workflows Section (remote) */}
								{hasRemoteWorkflows && (
									<div className="mb-3">
										<div className="text-sm font-normal mb-2">Enterprise Workflows</div>
										<div className="flex flex-col gap-0">
											{remoteWorkflows
												.sort((a, b) => a.name.localeCompare(b.name))
												.map((workflow) => {
													const enabled = workflow.locked || workflow.enabled
													return (
														<RuleRow
															alwaysEnabled={workflow.locked}
															enabled={enabled}
															isGlobal={true}
															isRemote={true}
															key={workflow.name}
															rulePath={workflow.name}
															ruleType="workflow"
															toggleRule={(_path, enabled) => workflow.toggle(enabled)}
														/>
													)
												})}
										</div>
									</div>
								)}

								{/* Global Workflows Section */}
								<div className="mb-3">
									<div className="text-sm font-normal mb-2">Global Workflows</div>
									<RulesToggleList
										footerFor={(path, enabled) =>
											duplicateLine("workflow", { path, isGlobal: true, enabled })
										}
										isGlobal={true}
										listGap="small"
										rules={globalWorkflows}
										ruleType={"workflow"}
										showNewRule={true}
										showNoRules={false}
										toggleRule={(rulePath, enabled) => toggleWorkflow(true, rulePath, enabled)}
									/>
								</div>

								{/* Local Workflows Section */}
								<div className="-mb-2.5">
									<div className="text-sm font-normal mb-2">Workspace Workflows</div>
									<RulesToggleList
										footerFor={(path, enabled) =>
											duplicateLine("workflow", { path, isGlobal: false, enabled })
										}
										isGlobal={false}
										listGap="small"
										rules={localWorkflows}
										ruleType={"workflow"}
										showNewRule={true}
										showNoRules={false}
										toggleRule={(rulePath, enabled) => toggleWorkflow(false, rulePath, enabled)}
									/>
								</div>
							</>
						) : currentView === "hooks" ? (
							<>
								<div className="text-xs text-description mb-4">
									<p>
										Turn a hook on to run it when its event happens.{" "}
										<VSCodeLink
											className="text-xs"
											href="https://docs.cline.bot/features/hooks"
											style={{ display: "inline", fontSize: "inherit" }}>
											Docs
										</VSCodeLink>
									</p>
								</div>
								{/* Global Hooks */}
								<div className="mb-3">
									<div className="text-sm font-normal mb-2">Global Hooks</div>
									<div className="flex flex-col gap-0">
										{globalHooks
											.sort((a, b) => a.name.localeCompare(b.name))
											.map((hook) => (
												<HookRow
													absolutePath={hook.absolutePath}
													enabled={hook.enabled}
													hookName={hook.name}
													isGlobal={true}
													isWindows={isWindows}
													key={hook.name}
													onDelete={(hooksToggles) => {
														// Use response data directly, no need to refresh
														setGlobalHooks(hooksToggles.globalHooks || [])
														setWorkspaceHooks(hooksToggles.workspaceHooks || [])
													}}
													onToggle={(name: string, newEnabled: boolean) =>
														toggleHook(true, name, newEnabled)
													}
												/>
											))}
										<NewRuleRow
											existingHooks={globalHooks.map((h) => h.name)}
											isGlobal={true}
											ruleType="hook"
										/>
									</div>
								</div>

								{/* Workspace Hooks - one section per workspace */}
								{workspaceHooks.map((workspace, index) => (
									<div
										className={index === workspaceHooks.length - 1 ? "-mb-2.5" : "mb-3"}
										key={workspace.workspaceName}>
										<div className="text-sm font-normal mb-2">
											{workspace.workspaceName}/.clinerules/hooks/
										</div>
										<div className="flex flex-col gap-0">
											{workspace.hooks
												.sort((a, b) => a.name.localeCompare(b.name))
												.map((hook) => (
													<HookRow
														absolutePath={hook.absolutePath}
														enabled={hook.enabled}
														hookName={hook.name}
														isGlobal={false}
														isWindows={isWindows}
														key={hook.absolutePath}
														onDelete={(hooksToggles) => {
															// Use response data directly, no need to refresh
															setGlobalHooks(hooksToggles.globalHooks || [])
															setWorkspaceHooks(hooksToggles.workspaceHooks || [])
														}}
														onToggle={(name: string, newEnabled: boolean) =>
															toggleHook(false, name, newEnabled, workspace.workspaceName)
														}
														workspaceName={workspace.workspaceName}
													/>
												))}
											<NewRuleRow
												existingHooks={workspace.hooks.map((h) => h.name)}
												isGlobal={false}
												ruleType="hook"
												workspaceName={workspace.workspaceName}
											/>
										</div>
									</div>
								))}
							</>
						) : currentView === "skills" ? (
							<>
								{/* Enterprise Skills Section (remote) */}
								{hasRemoteSkills && (
									<div className="mb-3">
										<div className="text-sm font-normal mb-2">Enterprise Skills</div>
										<div className="flex flex-col gap-0">
											{remoteSkills
												.sort((a, b) => a.name.localeCompare(b.name))
												.map((skill) => {
													const enabled = skill.locked || skill.enabled
													return (
														<RuleRow
															alwaysEnabled={skill.locked}
															enabled={enabled}
															isGlobal={true}
															isRemote={true}
															key={skill.name}
															rulePath={skill.name}
															ruleType="skill"
															toggleRule={(_path, enabled) => skill.toggle(enabled)}
														/>
													)
												})}
										</div>
									</div>
								)}

								{/* Global Skills Section */}
								<div className="mb-3">
									<div className="text-sm font-normal mb-2">Global Skills</div>
									<div className="flex flex-col gap-0">
										{globalSkills
											.filter((s) => !s.path.startsWith("remote:") && !newPaths.has(s.path))
											.sort((a, b) => a.name.localeCompare(b.name))
											.map((skill) => (
												<RuleRow
													enabled={skill.enabled}
													footer={duplicateLine("skill", {
														path: skill.path,
														isGlobal: true,
														enabled: skill.enabled,
													})}
													isGlobal={true}
													key={skill.path}
													rulePath={skill.path}
													ruleType="skill"
													toggleRule={(_path, enabled) => toggleSkill(true, skill.path, enabled)}
												/>
											))}
										<NewRuleRow isGlobal={true} ruleType="skill" />
									</div>
								</div>

								{/* Workspace Skills Section */}
								<div className="-mb-2.5">
									<div className="text-sm font-normal mb-2">Workspace Skills</div>
									<div className="flex flex-col gap-0">
										{localSkills
											.filter((s) => !newPaths.has(s.path))
											.sort((a, b) => a.name.localeCompare(b.name))
											.map((skill) => (
												<RuleRow
													enabled={skill.enabled}
													footer={duplicateLine("skill", {
														path: skill.path,
														isGlobal: false,
														enabled: skill.enabled,
													})}
													isGlobal={false}
													key={skill.path}
													rulePath={skill.path}
													ruleType="skill"
													toggleRule={(path, enabled) => toggleSkill(false, path, enabled)}
												/>
											))}
										<NewRuleRow isGlobal={false} ruleType="skill" />
									</div>
								</div>
							</>
						) : currentView === "automations" ? (
							<AutomationsPanel onEdit={openAutomation} onRun={onSlashCommandDraft} />
						) : null}
					</div>
				</div>
				{/* The same on every tab; an open item (an editor, the builder, Export skillset) is its own page. */}
				{!openItem && (
					<SkillsetToolbar onExport={() => setRulesPanelItem({ kind: "share" })} onImported={setHighlightSetId} />
				)}
			</div>
		</DocFileEditorContext.Provider>
	)
}

const StyledTabButton = styled.button<{ $isActive: boolean }>`
	background: none;
	border: none;
	border-bottom: 2px solid ${(props) => (props.$isActive ? "var(--vscode-foreground)" : "transparent")};
	color: ${(props) => (props.$isActive ? "var(--vscode-foreground)" : "var(--vscode-descriptionForeground)")};
	padding: 8px 12px;
	cursor: pointer;
	font-size: 13px;
	margin-bottom: -1px;
	font-family: inherit;
	white-space: nowrap;

	&:hover {
		color: var(--vscode-foreground);
	}
`

const TabButton = ({ children, isActive, onClick }: { children: React.ReactNode; isActive: boolean; onClick: () => void }) => (
	<StyledTabButton $isActive={isActive} aria-pressed={isActive} onClick={onClick}>
		{children}
	</StyledTabButton>
)

export default ClineRulesPanel
