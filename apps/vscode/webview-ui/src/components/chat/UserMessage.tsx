import type { ClineMessage } from "@shared/ExtensionMessage"
import { type MessageReferenceInfo, parseMessageReferences } from "@shared/message-references"
import { ComposerProvenance, Int64Request, MessageLinkRef } from "@shared/proto/cline/common"
import { EditMessageAndRegenerateRequest } from "@shared/proto/cline/task"
import { CheckIcon, CopyIcon, PencilIcon } from "lucide-react"
import type React from "react"
import { useEffect, useMemo, useRef, useState } from "react"
import { StyledTextarea } from "@/components/common/StyledTextarea"
import Thumbnails from "@/components/common/Thumbnails"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { CheckpointsServiceClient, TaskServiceClient } from "@/services/grpc-client"
import MessageLinkButton from "./MessageLinkButton"
import { MessageReferenceTags } from "./MessageTag"
import { makeTokenFinder } from "./styledSource"
import { UserMarkdown } from "./UserMarkdown"
import { userBubbleStyle } from "./userBubbleColors"

// Mentions keep their highlight while editing; commands only count at the start, so none here.
const mentionTokens = makeTokenFinder(() => false)

interface UserMessageProps {
	text?: string
	files?: string[]
	images?: string[]
	messageTs?: number
	/** Message tags the user attached when sending; shown as chips, never as raw text. */
	messageReferences?: MessageReferenceInfo[]
	sendMessageFromChatRow?: (text: string, images: string[], files: string[]) => void
	/** True for messages that started an agent run, which are the only ones Reset Code applies to. */
	canRestoreWorkspace?: boolean
	/** The mode the message was sent in: Ask colors it yellow. */
	sentMode?: ClineMessage["sentMode"]
}

/**
 * What the Reset Code button can do for the message being edited. The
 * checkpoint is looked up when the editor opens, so the button is pending
 * until the answer arrives.
 */
type WorkspaceRestoreAvailability =
	| { state: "pending" }
	| { state: "available" }
	| { state: "unavailable"; reason: "checkpoints_disabled" | "checkpoint_unavailable" | "blocked"; message?: string }

const WORKSPACE_RESTORE_TOOLTIPS: Record<WorkspaceRestoreAvailability["state"], string> = {
	pending: "Checking for a workspace checkpoint…",
	available: "Rewind conversation, reset code edits",
	unavailable: "No workspace checkpoint was created for this message.",
}

const UserMessage: React.FC<UserMessageProps> = ({
	text: rawText,
	images,
	files,
	messageTs,
	messageReferences,
	canRestoreWorkspace,
	sentMode,
}) => {
	// The host parses the blocks out already; parsing here too keeps a block from ever showing as text.
	const parsed = useMemo(() => parseMessageReferences(rawText ?? ""), [rawText])
	const text = rawText === undefined ? undefined : parsed.text
	const references = useMemo(() => [...(messageReferences ?? []), ...parsed.references], [messageReferences, parsed.references])
	// Tags stay on the message when it is edited and resent, unless the user removes them.
	const [editedReferences, setEditedReferences] = useState<MessageReferenceInfo[]>(references)
	const { navigateToSettings, enableCheckpointsSetting, subagentView } = useExtensionState()
	const [isEditing, setIsEditing] = useState(false)
	const [editedText, setEditedText] = useState(text ?? "")
	const [editedImages, setEditedImages] = useState(images ?? [])
	const [editedFiles, setEditedFiles] = useState(files ?? [])
	const [savingMode, setSavingMode] = useState<"chat" | "workspace" | undefined>()
	const [errorMessage, setErrorMessage] = useState<string | undefined>()
	const [workspaceRestorePopoverOpen, setWorkspaceRestorePopoverOpen] = useState(false)
	const [hasWorkspaceCheckpoint, setHasWorkspaceCheckpoint] = useState<boolean | undefined>()
	// Why files can't be reset although a checkpoint exists (a worktree other threads share).
	const [restoreBlock, setRestoreBlock] = useState("")
	const [copied, setCopied] = useState(false)
	const copiedTimer = useRef<ReturnType<typeof setTimeout>>()
	useEffect(() => () => clearTimeout(copiedTimer.current), [])
	const workspaceRestoreAvailability: WorkspaceRestoreAvailability | undefined = !canRestoreWorkspace
		? undefined
		: hasWorkspaceCheckpoint === undefined
			? { state: "pending" }
			: hasWorkspaceCheckpoint
				? { state: "available" }
				: restoreBlock
					? { state: "unavailable", reason: "blocked", message: restoreBlock }
					: {
							state: "unavailable",
							reason: enableCheckpointsSetting === false ? "checkpoints_disabled" : "checkpoint_unavailable",
						}
	const workspaceRestoreTooltip =
		workspaceRestoreAvailability &&
		((workspaceRestoreAvailability.state === "unavailable" && workspaceRestoreAvailability.message) ||
			WORKSPACE_RESTORE_TOOLTIPS[workspaceRestoreAvailability.state])
	const workspaceRestorePending = workspaceRestoreAvailability?.state === "pending"

	// The checkpoint is looked up when the user opens the editor, not pushed
	// with every state update, so the answer covers the checkpoint written for
	// the latest turn. A failed lookup is reported as no checkpoint.
	useEffect(() => {
		setHasWorkspaceCheckpoint(undefined)
		setRestoreBlock("")
		if (!isEditing || !canRestoreWorkspace || messageTs === undefined) {
			return
		}
		let cancelled = false
		CheckpointsServiceClient.checkpointExistsForMessage(Int64Request.create({ value: messageTs }))
			.then(
				(result) => result.value,
				(error) => {
					console.error("Failed to look up the workspace checkpoint for this message:", error)
					return false
				},
			)
			.then(async (exists) => {
				// Only a "no" needs a reason; a failed lookup keeps the generic one.
				const block = exists
					? ""
					: await Promise.resolve()
							.then(() =>
								CheckpointsServiceClient.checkpointRestoreBlockForMessage(
									Int64Request.create({ value: messageTs }),
								),
							)
							.then((result) => result?.value ?? "")
							// The reason is a nicety: any failure keeps the generic one rather than leaving the button pending.
							.catch(() => "")
				if (!cancelled) {
					setRestoreBlock(block)
					setHasWorkspaceCheckpoint(exists)
				}
			})
		return () => {
			cancelled = true
		}
	}, [isEditing, canRestoreWorkspace, messageTs])

	const editable = !!messageTs && !isEditing && !subagentView

	// Copies what the user typed, not the rendered page.
	const copyRaw = () => {
		if (!text) return
		navigator.clipboard
			.writeText(text)
			.then(() => {
				setCopied(true)
				clearTimeout(copiedTimer.current)
				copiedTimer.current = setTimeout(() => setCopied(false), 1500)
			})
			.catch((error) => console.error("Copy failed", error))
	}

	const startEditing = () => {
		setEditedText(text ?? "")
		setEditedReferences(references)
		setEditedImages(images ?? [])
		setEditedFiles(files ?? [])
		setErrorMessage(undefined)
		setIsEditing(true)
	}

	const cancelEditing = () => {
		if (savingMode) {
			return
		}
		setIsEditing(false)
	}

	const handleEditingKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape") {
			return
		}

		event.preventDefault()
		event.stopPropagation()
		cancelEditing()
	}

	const handleSave = async (restoreWorkspace: boolean) => {
		if (!messageTs || savingMode || (restoreWorkspace && workspaceRestoreAvailability?.state !== "available")) {
			return
		}
		setSavingMode(restoreWorkspace ? "workspace" : "chat")
		setErrorMessage(undefined)
		try {
			await TaskServiceClient.editMessageAndRegenerate(
				EditMessageAndRegenerateRequest.create({
					messageTs,
					text: editedText,
					images: editedImages,
					files: editedFiles,
					restoreWorkspace,
					// Carried verbatim: the linked message may be past the rewind point by now.
					provenance:
						editedReferences.length > 0
							? ComposerProvenance.create({
									messageLinks: editedReferences.map((reference) =>
										MessageLinkRef.create({
											threadId: reference.threadId,
											// -1: sent before references kept their position, so there's nothing to scroll to.
											messageIndex: reference.messageIndex ?? -1,
											toolCallId: reference.toolCallId,
											block: reference.block,
											threadTitle: reference.threadTitle,
											author: reference.author,
											text: reference.text,
										}),
									),
								})
							: undefined,
				}),
			)
			setIsEditing(false)
			setSavingMode(undefined)
		} catch (error) {
			console.error("Failed to edit and regenerate message:", error)
			setErrorMessage(error instanceof Error ? error.message : "Failed to edit and regenerate message")
			setSavingMode(undefined)
		}
	}

	// Pending and unavailable states keep the button focusable, so the tooltip
	// or explanation popover can still be opened from the keyboard.
	const resetCodeButton = workspaceRestoreAvailability ? (
		<button
			aria-busy={workspaceRestorePending || undefined}
			aria-disabled={workspaceRestoreAvailability.state !== "available" || undefined}
			className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap px-2 py-1 rounded-xs border border-vscode-button-border bg-transparent text-badge-foreground cursor-pointer disabled:opacity-60 aria-disabled:opacity-60 aria-disabled:cursor-not-allowed aria-busy:cursor-progress text-xs"
			disabled={!!savingMode}
			onClick={() => handleSave(true)}
			type="button">
			{workspaceRestorePending && (
				<i aria-hidden="true" className="codicon codicon-loading codicon-modifier-spin text-xs" />
			)}
			{savingMode === "workspace" ? "Restoring..." : "Reset Code"}
		</button>
	) : null

	return (
		<div
			className={`group relative p-2.5 my-1 text-badge-foreground rounded-xs ${
				editable ? "cursor-pointer pr-16" : !isEditing && text ? "pr-7" : ""
			}`}
			data-sent-mode={sentMode === "plan" ? "plan" : undefined}
			onClick={
				editable
					? (event) => {
							// Links, mentions and code buttons do their own thing; selecting text is for copying.
							const target = event.target as HTMLElement
							if (target.closest?.("a, button, [data-user-mention]")) return
							if (window.getSelection?.()?.toString()) return
							startEditing()
						}
					: undefined
			}
			onKeyDown={
				editable
					? (event) => {
							if (event.target !== event.currentTarget) return
							if (event.key === "Enter" || event.key === " ") {
								event.preventDefault()
								startEditing()
							}
						}
					: undefined
			}
			role={editable ? "button" : undefined}
			style={{
				...userBubbleStyle(sentMode),
				wordWrap: "break-word",
			}}
			tabIndex={editable ? 0 : undefined}
			title={editable ? "Edit and regenerate from here" : undefined}>
			{!isEditing && (editable || text) && (
				// One small toolbar: every action is a 20px button with a 12px icon, side by side.
				<span className="absolute right-1.5 top-1.5 flex items-center gap-0.5 text-badge-foreground">
					{text && (
						<Tooltip>
							<TooltipContent side="left">{copied ? "Copied" : "Copy message"}</TooltipContent>
							<TooltipTrigger asChild>
								<button
									aria-label={copied ? "Copied" : "Copy message"}
									className="flex size-5 items-center justify-center opacity-0 group-hover:opacity-80 hover:opacity-100 focus-visible:opacity-100 bg-transparent border-0 text-badge-foreground cursor-pointer p-0"
									data-testid="user-message-copy"
									onClick={(event) => {
										event.stopPropagation()
										copyRaw()
									}}
									type="button">
									{copied ? (
										<CheckIcon aria-hidden className="size-3" />
									) : (
										<CopyIcon aria-hidden className="size-3" />
									)}
								</button>
							</TooltipTrigger>
						</Tooltip>
					)}
					{editable && (
						<>
							<Tooltip>
								<TooltipContent side="left">Copy link to this message</TooltipContent>
								<TooltipTrigger asChild>
									<span className="flex size-5 items-center justify-center opacity-0 group-hover:opacity-80 hover:opacity-100">
										<MessageLinkButton className="scale-100" iconClassName="size-3!" messageTs={messageTs} />
									</span>
								</TooltipTrigger>
							</Tooltip>
							<Tooltip>
								<TooltipContent side="left">Edit and regenerate from here</TooltipContent>
								<TooltipTrigger asChild>
									<button
										aria-label="Edit and regenerate from this message"
										className="flex size-5 items-center justify-center opacity-0 group-hover:opacity-80 hover:opacity-100 bg-transparent border-0 text-badge-foreground cursor-pointer p-0"
										onClick={(event) => {
											event.stopPropagation()
											startEditing()
										}}
										type="button">
										<PencilIcon aria-hidden className="size-3" />
									</button>
								</TooltipTrigger>
							</Tooltip>
						</>
					)}
				</span>
			)}
			{isEditing ? (
				<div className="flex flex-col gap-2" onKeyDown={handleEditingKeyDown}>
					{editedReferences.length > 0 && (
						<MessageReferenceTags
							onRemove={(index) => setEditedReferences((current) => current.filter((_, i) => i !== index))}
							references={editedReferences}
						/>
					)}
					<StyledTextarea
						boxClassName="block w-full box-border rounded-xs border border-solid p-2 text-sm"
						className="border-vscode-input-border resize-vertical"
						disabled={!!savingMode}
						findTokens={mentionTokens}
						onChange={(event) => setEditedText(event.target.value)}
						rows={Math.max(3, editedText.split("\n").length)}
						value={editedText}
						wrapperClassName="rounded-xs bg-vscode-input-background"
					/>
					{(editedImages.length > 0 || editedFiles.length > 0) && (
						<Thumbnails
							files={editedFiles}
							images={editedImages}
							setFiles={setEditedFiles}
							setImages={setEditedImages}
						/>
					)}
					{errorMessage && <div className="text-xs text-(--vscode-errorForeground)">{errorMessage}</div>}
					<div className="flex items-center justify-between gap-1.5">
						<button
							className="shrink-0 whitespace-nowrap px-1 py-1 rounded-xs border-0 bg-transparent text-badge-foreground/80 hover:text-badge-foreground cursor-pointer text-xs"
							disabled={!!savingMode}
							onClick={cancelEditing}
							type="button">
							Cancel
						</button>
						<div className="flex items-center gap-1.5">
							<Tooltip>
								<TooltipContent side="top">Rewind conversation, keep current code edits</TooltipContent>
								<TooltipTrigger asChild>
									<span className="inline-flex shrink-0">
										<button
											className="whitespace-nowrap px-2 py-1 rounded-xs border border-vscode-button-border bg-transparent text-badge-foreground cursor-pointer disabled:opacity-60 text-xs"
											disabled={!!savingMode}
											onClick={() => handleSave(false)}
											type="button">
											{savingMode === "chat" ? "Running..." : "Reset Chat"}
										</button>
									</span>
								</TooltipTrigger>
							</Tooltip>
							{workspaceRestoreAvailability &&
								(workspaceRestoreAvailability.state === "unavailable" &&
								workspaceRestoreAvailability.reason === "checkpoints_disabled" ? (
									<Popover onOpenChange={setWorkspaceRestorePopoverOpen} open={workspaceRestorePopoverOpen}>
										<PopoverContent className="max-w-xs w-auto text-xs" side="top">
											No checkpoint is available for this message. Enable Checkpoints in{" "}
											<button
												className="cursor-pointer border-0 bg-transparent p-0 text-[inherit] text-[var(--vscode-textLink-foreground)] underline hover:text-[var(--vscode-textLink-activeForeground)]"
												onClick={() => {
													setWorkspaceRestorePopoverOpen(false)
													navigateToSettings("checkpoints")
												}}
												type="button">
												Settings
											</button>{" "}
											to create checkpoints for future messages.
										</PopoverContent>
										<PopoverTrigger asChild>{resetCodeButton}</PopoverTrigger>
									</Popover>
								) : (
									<Tooltip>
										<TooltipContent className="max-w-xs" side="top">
											{workspaceRestoreTooltip}
										</TooltipContent>
										<TooltipTrigger asChild>{resetCodeButton}</TooltipTrigger>
									</Tooltip>
								))}
						</div>
					</div>
				</div>
			) : (
				<>
					{references.length > 0 && <MessageReferenceTags references={references} />}
					{text && <UserMarkdown className="ph-no-capture" text={text} />}
				</>
			)}
			{!isEditing && ((images && images.length > 0) || (files && files.length > 0)) && (
				<Thumbnails files={files ?? []} images={images ?? []} style={{ marginTop: "8px" }} />
			)}
		</div>
	)
}

export default UserMessage
