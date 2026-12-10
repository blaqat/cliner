import type { AskQuestionExecutor } from "@cline/core"
import type { ConsecutiveMistakeLimitContext, ConsecutiveMistakeLimitDecision, ImageContent, TextContent } from "@cline/shared"
import type { ClineAskQuestion, ClineMessage, TurnPhase } from "@shared/ExtensionMessage"
import type { ClineAskResponse } from "@shared/WebviewMessage"
import { processFilesIntoText } from "@/integrations/misc/extract-text"
import { Logger } from "@/shared/services/Logger"
import { MessageIdMinter } from "./message-id-minter"
import { buildToolApprovalAskMessage } from "./message-translator"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import { buildToolApprovalDenialReason } from "./tool-approval-denial"

const TOOL_APPROVAL_DELIVERY_FAILED_REASON = "The tool approval request could not be displayed, so the tool was not executed."

type AskQuestionAnswer = Awaited<ReturnType<AskQuestionExecutor>>

async function buildAnswerWithAttachments(
	text: string,
	images: string[] = [],
	files: string[] = [],
): Promise<Array<TextContent | ImageContent>> {
	const filesText = files.length > 0 ? await processFilesIntoText(files) : ""
	return [
		...(text ? [{ type: "text" as const, text }] : []),
		...images.map((dataUrl): ImageContent => {
			const match = dataUrl.match(/^data:([^;,]+);base64,(.+)$/)
			return { type: "image", mediaType: match?.[1] ?? "image/png", data: match?.[2] ?? dataUrl }
		}),
		...(filesText ? [{ type: "text" as const, text: filesText }] : []),
	]
}

export interface ToolApprovalRequest {
	sessionId?: string
	signal?: AbortSignal
	agentId: string
	conversationId: string
	iteration: number
	toolCallId: string
	toolName: string
	input: unknown
	policy: { enabled?: boolean; autoApprove?: boolean; requireApproval?: boolean }
}

interface OutsideEditApproval {
	approveIfGranted: () => boolean
	approveForSession?: () => boolean
}

export interface SdkInteractionCoordinatorOptions {
	messages: SdkMessageCoordinator
	onDecisionMessage?: (agentId: string | undefined, message: ClineMessage) => void
	getSessionId: () => string
	postStateToWebview: () => Promise<void>
	getMode?: () => "plan" | "act"
	shouldAutoApproveTool?: (request: ToolApprovalRequest) => boolean
	getOutsideEditApproval?: (request: ToolApprovalRequest) => OutsideEditApproval | undefined
	/**
	 * Per-script approval for the `script` tool (by script, mode and user-typed runs), which
	 * the global auto-approval toggles never govern. "allow" runs it without asking.
	 */
	prepareScriptApproval?: (
		request: ToolApprovalRequest,
		mode: "plan" | "act",
	) => Promise<{
		decision: "allow" | "ask" | "reject"
		review?: { scriptCommand: string; scriptCwd: string; scriptFingerprint: string }
	}>
	completeScriptApproval?: (request: ToolApprovalRequest, approved: boolean, trust: boolean) => Promise<void>
	decideScriptApproval?: (input: unknown, mode: "plan" | "act") => Promise<"allow" | "ask" | "reject">
	recordApprovedToolMessage?: (toolCallId: string, messageTs: number, agentId: string) => void
	recordDeniedToolApproval?: (toolCallId: string, toolName: string, reason: string, agentId: string) => void
	/**
	 * The process-wide id/seq/epoch authority, shared with the message translator. Optional so
	 * existing tests that don't need cross-generator id uniqueness keep working; when omitted a
	 * private minter is used. Production wires the shared minter from MessageTranslatorState.
	 */
	getMinter?: () => MessageIdMinter
	/**
	 * Set the authoritative UI turn phase. Called when an approval/ask is pending
	 * (awaiting_approval / awaiting_followup) and when the user responds (back to streaming).
	 * Optional for tests.
	 */
	setTurnPhase?: (phase: TurnPhase, anchorTs?: number) => void
	/**
	 * Invoked for manually-approved tools after the auto-approve short-circuit, BEFORE the
	 * ask message is emitted. Used to open the edit diff preview so the user decides while
	 * looking at the actual change. Must not throw; failures fall back to a plain ask.
	 */
	onToolApprovalAsk?: (request: ToolApprovalRequest) => Promise<void>
	/**
	 * The task's working directory, used to relativize the absolute filesystem paths
	 * shown in tool-approval asks (display only). Optional for tests.
	 */
	getCwd?: (sessionId?: string) => string | undefined
}

type ApprovalResolver = (result: { approved: boolean; reason?: string }) => void

export class SdkInteractionCoordinator {
	private pendingQuestions = new Map<
		string,
		{
			id: string
			agentId?: string
			message: ClineMessage
			resolve: (answer: AskQuestionAnswer) => void
			reject: (reason: unknown) => void
		}
	>()
	private loadingQuestions = new Map<
		string,
		{
			id: string
			agentId?: string
			message: ClineMessage
			resolve: (answer: AskQuestionAnswer) => void
			reject: (reason: unknown) => void
		}
	>()
	private preparingApproval: { request: ToolApprovalRequest; resolve: ApprovalResolver } | undefined
	private pendingApproval:
		| {
				id: string
				request: ToolApprovalRequest
				message: ClineMessage
				resolve: ApprovalResolver
				approveOutsideEdits?: () => boolean
		  }
		| undefined
	private toolApprovalQueue: { request: ToolApprovalRequest; resolve: ApprovalResolver; review?: Record<string, string> }[] = []

	getPendingDecisions(): { id: string; agentId?: string; message: ClineMessage; kind: "approval" | "question" }[] {
		const approval = this.pendingApproval
		return [
			...(approval
				? [{ id: approval.id, agentId: approval.request.agentId, message: approval.message, kind: "approval" as const }]
				: []),
			...[...this.pendingQuestions.values()].map((question) => ({
				id: question.id,
				agentId: question.agentId,
				message: question.message,
				kind: "question" as const,
			})),
		]
	}

	getPendingDecision(agentId?: string): ReturnType<SdkInteractionCoordinator["getPendingDecisions"]>[number] | undefined {
		const decisions = this.getPendingDecisions().filter((pending) => agentId === undefined || pending.agentId === agentId)
		// Keep the legacy projection: the active approval wins; otherwise the
		// most recently displayed question receives an id-less response.
		return decisions.find((pending) => pending.kind === "approval") ?? decisions.at(-1)
	}

	hasPendingDecisionForAgent(agentId: string): boolean {
		return (
			!!this.getPendingDecision(agentId) ||
			this.preparingApproval?.request.agentId === agentId ||
			this.toolApprovalQueue.some((pending) => pending.request.agentId === agentId)
		)
	}

	hasPendingDecision(id: string): boolean {
		return this.pendingApproval?.id === id || this.pendingQuestions.has(id)
	}

	private updateTurnPhase(): void {
		const decision = this.getPendingDecision()
		if (decision) {
			this.options.setTurnPhase?.(
				decision.kind === "approval" ? "awaiting_approval" : "awaiting_followup",
				decision.message.ts,
			)
		} else this.options.setTurnPhase?.("streaming")
	}

	constructor(private readonly options: SdkInteractionCoordinatorOptions) {}

	/**
	 * CLI-parity mistake-limit handling: show an error row and stop the run
	 * immediately. The session stays resumable, so the user continues
	 * whenever they want by sending a new message (which also resets the
	 * SDK's mistake tracking). A blocking ask here would leave the agent
	 * loop running against the provider while the prompt sits unanswered.
	 */
	async handleConsecutiveMistakeLimitReached(
		context: ConsecutiveMistakeLimitContext,
	): Promise<ConsecutiveMistakeLimitDecision> {
		const detail = context.details?.trim()
		const latest = detail ? `${context.reason}: ${detail}` : `${context.reason} at iteration ${context.iteration}`
		const errorMessage: ClineMessage = {
			ts: this.nextMessageTs(),
			type: "say",
			say: "error",
			text: `Cline ran into ${context.consecutiveMistakes} errors in a row and stopped the task.\n\nLatest: ${latest}\n\nSend a message to give Cline guidance and continue the task.`,
			partial: false,
		}

		this.options.messages.appendAndEmit([errorMessage], {
			type: "status",
			payload: { sessionId: this.options.getSessionId(), status: "running" },
		})
		await this.options.postStateToWebview()

		return { action: "stop", reason: `mistake_limit_reached: ${latest}` }
	}

	hasPendingUserDecision(): boolean {
		return !!(this.pendingApproval || this.preparingApproval || this.toolApprovalQueue.length || this.pendingQuestions.size)
	}

	async handleRequestToolApproval(request: ToolApprovalRequest): Promise<{ approved: boolean; reason?: string }> {
		if (request.signal?.aborted) return { approved: false, reason: "Agent run aborted" }
		if (request.toolName === "notebook") return { approved: true }
		const scriptPreparation =
			request.toolName === "script"
				? await this.options.prepareScriptApproval?.(request, this.options.getMode?.() ?? "act")
				: undefined
		const scriptDecision =
			scriptPreparation?.decision ??
			(request.toolName === "script" && this.options.decideScriptApproval
				? await this.options.decideScriptApproval(request.input, this.options.getMode?.() ?? "act")
				: undefined)
		if (scriptDecision === "reject")
			return {
				approved: false,
				reason: "Script definition changed or run is invalid. Review the current script and its options, then run again.",
			}
		if (scriptDecision === "allow") {
			Logger.log("[SdkController] Allowing script run per its approval setting")
			return { approved: true }
		}
		if (
			scriptDecision === undefined &&
			request.policy.requireApproval !== true &&
			(request.policy.autoApprove === true || this.options.shouldAutoApproveTool?.(request) === true)
		) {
			Logger.log(`[SdkController] Auto-approving tool execution: tool=${request.toolName}`)
			return { approved: true }
		}

		return new Promise((resolve) => {
			const settle = (result: { approved: boolean; reason?: string }) => {
				request.signal?.removeEventListener("abort", onAbort)
				resolve(result)
			}
			const resolveApproval = (result: { approved: boolean; reason?: string }) => {
				if (request.toolName !== "script" || !this.options.completeScriptApproval) {
					settle(result)
					return
				}
				void this.options.completeScriptApproval(request, result.approved, result.reason === "trust-script-version").then(
					() => settle({ approved: result.approved, ...(!result.approved ? { reason: result.reason } : {}) }),
					(error) => settle({ approved: false, reason: String(error.message ?? error) }),
				)
			}
			const onAbort = () => {
				this.clearPending("Agent run aborted", request.agentId, resolveApproval)
			}

			request.signal?.addEventListener("abort", onAbort, { once: true })
			this.toolApprovalQueue.push({
				request,
				resolve: resolveApproval,
				...(scriptPreparation?.review ? { review: scriptPreparation.review } : {}),
			})
			void Promise.resolve()
				.then(() => this.options.postStateToWebview())
				.catch((error) => Logger.warn(`[SdkController] Failed to post decision queue: ${error}`))
			if (request.signal?.aborted) onAbort()
			else if (!this.pendingApproval && !this.preparingApproval) void this.showNextToolApproval()
		})
	}

	private async showNextToolApproval(): Promise<void> {
		let pending = this.toolApprovalQueue.shift()
		let outsideEditApproval: OutsideEditApproval | undefined
		// The earlier approval may have granted access while these edits were queued.
		while (pending) {
			outsideEditApproval =
				pending.request.policy.requireApproval !== true
					? this.options.getOutsideEditApproval?.(pending.request)
					: undefined
			if (!outsideEditApproval?.approveIfGranted()) break
			pending.resolve({ approved: true })
			pending = this.toolApprovalQueue.shift()
		}
		if (!pending) return
		const { request, resolve } = pending
		this.pendingApproval = undefined
		this.preparingApproval = pending
		// Reserve the active slot before awaiting the preview. Concurrent children queue behind it.
		try {
			await this.options.onToolApprovalAsk?.(request)
		} catch (error) {
			Logger.warn(`[SdkController] onToolApprovalAsk failed; showing plain approval ask: ${error}`)
		}
		if (this.preparingApproval !== pending) return
		const toolAskMessage = buildToolApprovalAskMessage(
			request.toolName,
			request.input,
			this.nextMessageTs(),
			this.options.getCwd?.(request.sessionId),
		)
		if (pending.review)
			toolAskMessage.text = JSON.stringify({ ...JSON.parse(toolAskMessage.text ?? "{}"), ...pending.review })
		const id = String(toolAskMessage.ts)
		toolAskMessage.decisionId = id
		if (outsideEditApproval?.approveForSession) toolAskMessage.canApproveOutsideEditsForSession = true
		this.pendingApproval = {
			id,
			request,
			message: toolAskMessage,
			resolve,
			approveOutsideEdits: outsideEditApproval?.approveForSession,
		}
		this.preparingApproval = undefined
		this.options.onDecisionMessage?.(request.agentId, toolAskMessage)

		this.options.messages.appendAndEmit([toolAskMessage], {
			type: "status",
			payload: { sessionId: this.options.getSessionId(), status: "running" },
		})
		this.options.setTurnPhase?.("awaiting_approval", toolAskMessage.ts)
		void Promise.resolve()
			.then(() => this.options.postStateToWebview())
			.catch((error) => {
				Logger.warn(`[SdkController] Failed to display tool approval: ${error}`)
				if (this.pendingApproval?.id === id)
					this.clearPending(TOOL_APPROVAL_DELIVERY_FAILED_REASON, request.agentId, resolve)
			})
	}

	approveOutsideEditsForSession(decisionId: string): boolean {
		const pending = this.pendingApproval
		if (pending?.id !== decisionId || !pending.approveOutsideEdits?.()) return false
		return this.resolvePendingToolApproval(undefined, "yesButtonClicked", undefined, undefined, decisionId)
	}

	async handleAskQuestion(
		question: string,
		options: string[],
		context?: { agentId?: string; signal?: AbortSignal },
	): Promise<AskQuestionAnswer> {
		if (context?.signal?.aborted) return ""
		const askData: ClineAskQuestion = { question, options: options?.length ? options : undefined }
		const ts = this.nextMessageTs()
		const id = String(ts)
		const askMessage: ClineMessage = {
			ts,
			decisionId: id,
			type: "ask",
			ask: "followup",
			text: JSON.stringify(askData),
			partial: false,
		}
		const response = new Promise<AskQuestionAnswer>((resolve, reject) => {
			const onAbort = () => this.clearPending("Agent run aborted", context?.agentId, settle)
			let settled = false
			const settle = (answer: AskQuestionAnswer) => {
				if (settled) return
				settled = true
				context?.signal?.removeEventListener("abort", onAbort)
				resolve(answer)
			}
			this.pendingQuestions.set(id, {
				id,
				agentId: context?.agentId,
				message: askMessage,
				resolve: settle,
				reject: (error) => {
					context?.signal?.removeEventListener("abort", onAbort)
					if (!settled) {
						settled = true
						reject(error)
					}
				},
			})
			context?.signal?.addEventListener("abort", onAbort, { once: true })
		})
		this.options.onDecisionMessage?.(context?.agentId, askMessage)
		this.options.messages.appendAndEmit([askMessage], {
			type: "status",
			payload: { sessionId: this.options.getSessionId(), status: "running" },
		})
		this.updateTurnPhase()
		void Promise.resolve()
			.then(() => this.options.postStateToWebview())
			.catch((error) => {
				const pending = this.pendingQuestions.get(id)
				if (!pending) return
				this.pendingQuestions.delete(id)
				this.updateTurnPhase()
				pending.reject(error)
			})
		return response
	}

	resolvePendingToolApproval(
		prompt: string | undefined,
		responseType: ClineAskResponse | undefined,
		images?: string[],
		files?: string[],
		decisionId?: string,
	): boolean {
		const decision = this.pendingApproval
		if (!decision || (decisionId && decision.id !== decisionId)) return false
		const { resolve, request } = decision
		const pendingMessage = { toolCallId: request.toolCallId, messageTs: decision.message.ts, toolName: request.toolName }

		if (responseType === "messageResponse") {
			Logger.log("[SdkController] Leaving pending tool approval open and routing user message as queued follow-up")
			this.options.setTurnPhase?.("awaiting_approval", pendingMessage?.messageTs)
			// The approval remains pending. The chat message still needs normal follow-up routing.
			return false
		}

		if (responseType !== "yesButtonClicked" && responseType !== "noButtonClicked") return false
		this.pendingApproval = undefined

		const approved = responseType === "yesButtonClicked"
		Logger.log(`[SdkController] Resolving pending tool approval: approved=${approved} (responseType=${responseType})`)
		if (approved && pendingMessage) {
			this.options.recordApprovedToolMessage?.(pendingMessage.toolCallId, pendingMessage.messageTs, request.agentId)
		}

		// Approved or rejected by approval controls, the agent resumes its turn and returns to streaming.
		// On rejection the agent receives the denial and continues; the SDK drives the next phase.
		this.updateTurnPhase()
		// The reason must state the operation did NOT happen (for edits: the file is
		// unchanged) — raw feedback alone reads like iteration on an applied change.
		const denialReason = buildToolApprovalDenialReason(pendingMessage?.toolName, prompt)
		if (!approved && (prompt?.trim() || images?.length || files?.length)) {
			const userMessage: ClineMessage = {
				ts: this.nextMessageTs(),
				type: "say",
				say: "user_feedback",
				text: prompt ?? "",
				images,
				files,
				partial: false,
			}
			this.options.onDecisionMessage?.(request.agentId, userMessage)
			this.options.messages.appendAndEmit([userMessage], {
				type: "status",
				payload: { sessionId: this.options.getSessionId(), status: "running" },
			})
		}
		if (!approved && pendingMessage) {
			this.options.recordDeniedToolApproval?.(
				pendingMessage.toolCallId,
				pendingMessage.toolName,
				denialReason,
				request.agentId,
			)
		}
		resolve({
			approved,
			...(approved ? (prompt === "trust-script-version" ? { reason: prompt } : {}) : { reason: denialReason }),
		})
		if (this.toolApprovalQueue.length > 0) void this.showNextToolApproval()
		return true
	}

	resolvePendingAskQuestion(
		prompt: string | undefined,
		imagesOrDecisionId?: string[] | string,
		files?: string[],
		decisionId?: string,
	): boolean {
		const images = typeof imagesOrDecisionId === "string" ? undefined : imagesOrDecisionId
		decisionId = typeof imagesOrDecisionId === "string" ? imagesOrDecisionId : decisionId
		const selectedId = decisionId || this.getPendingDecision()?.id
		const pending = selectedId ? this.pendingQuestions.get(selectedId) : undefined
		if (!pending) return false
		this.pendingQuestions.delete(pending.id)
		const responseText = prompt ?? ""
		const hasAttachments = !!(images?.length || files?.length)
		if (responseText || hasAttachments) {
			const userMessage: ClineMessage = {
				ts: this.nextMessageTs(),
				type: "say",
				say: "user_feedback",
				text: responseText,
				images,
				files,
				partial: false,
			}
			this.options.onDecisionMessage?.(pending.agentId, userMessage)
			this.options.messages.appendAndEmit([userMessage], {
				type: "status",
				payload: { sessionId: this.options.getSessionId(), status: "running" },
			})
		}
		this.updateTurnPhase()
		if (!hasAttachments) pending.resolve(responseText)
		else {
			this.loadingQuestions.set(pending.id, pending)
			void buildAnswerWithAttachments(responseText, images, files)
				.catch((error) => {
					Logger.error(`[SdkController] Failed to load ask_question attachments: ${error}`)
					return responseText
				})
				.then((answer) => {
					this.loadingQuestions.delete(pending.id)
					pending.resolve(answer)
				})
		}
		return true
	}

	clearPending(reason: string, agentId?: string, resolver?: ApprovalResolver | ((answer: AskQuestionAnswer) => void)): void {
		const matches = (pending: { request: ToolApprovalRequest; resolve: ApprovalResolver }) =>
			resolver ? pending.resolve === resolver : agentId === undefined || pending.request.agentId === agentId
		const approvals = this.toolApprovalQueue.filter(matches)
		this.toolApprovalQueue = this.toolApprovalQueue.filter((pending) => !matches(pending))
		if (this.preparingApproval && matches(this.preparingApproval)) {
			approvals.push(this.preparingApproval)
			this.preparingApproval = undefined
		}
		if (this.pendingApproval && matches(this.pendingApproval)) {
			approvals.push(this.pendingApproval)
			this.options.messages.removeMessage(this.pendingApproval.message.ts)
			this.pendingApproval = undefined
		}
		for (const pending of approvals) {
			this.options.recordDeniedToolApproval?.(
				pending.request.toolCallId,
				pending.request.toolName,
				reason,
				pending.request.agentId,
			)
			pending.resolve({ approved: false, reason })
		}
		let clearedQuestion = false
		for (const [id, pending] of [...this.pendingQuestions, ...this.loadingQuestions]) {
			if (resolver ? pending.resolve !== resolver : agentId !== undefined && pending.agentId !== agentId) continue
			clearedQuestion = true
			this.pendingQuestions.delete(id)
			this.loadingQuestions.delete(id)
			this.options.messages.removeMessage(pending.message.ts)
			pending.resolve("")
		}
		if (approvals.length || clearedQuestion) this.updateTurnPhase()
		if (!this.pendingApproval && !this.preparingApproval) void this.showNextToolApproval()
		void Promise.resolve()
			.then(() => this.options.postStateToWebview())
			.catch((error) => Logger.warn(`[SdkController] Failed to post cleared decisions: ${error}`))
	}

	/**
	 * Mint a unique message id from the SHARED minter so interaction messages (tool-approval
	 * asks, ask_question, user_feedback) never collide with translator-minted ids. Falls back to
	 * a private minter when none is wired (tests).
	 */
	private nextMessageTs(): number {
		return this.getMinter().nextId()
	}

	private fallbackMinter: MessageIdMinter | undefined
	private getMinter(): MessageIdMinter {
		if (this.options.getMinter) {
			return this.options.getMinter()
		}
		if (!this.fallbackMinter) {
			// Lazy import-free fallback: construct on first use.
			this.fallbackMinter = new MessageIdMinter()
		}
		return this.fallbackMinter
	}
}
