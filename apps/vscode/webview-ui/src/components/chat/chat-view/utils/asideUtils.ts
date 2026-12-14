import type { ClineMessage } from "@shared/ExtensionMessage"
import { type ComposerProvenance, StringRequest } from "@shared/proto/cline/common"
import {
	SendSideThreadNoteRequest,
	SendToSideThreadRequest,
	StartSideThreadRequest,
	UpdateSideThreadRequest,
} from "@shared/proto/cline/side_thread"
import type { SideThreadKind } from "@shared/sideThreads"
import { fitSizes, layoutFits, splitPane } from "@/components/panes/paneLayout"
import {
	findThreadPane,
	focusPane,
	getPanesState,
	openInNewPane,
	paneToReplace,
	retargetFocusedPane,
} from "@/components/panes/paneStore"
import { clearQuestion, forgetSideThread, getSideThreadSlots, showQuestion } from "@/components/sideThreads/sideThreadStore"
import { noteThreadStopped } from "@/components/toasts/threadToastRules"
import { SideThreadServiceClient, TaskServiceClient } from "@/services/grpc-client"

export interface AsideRequest {
	/** Task to fork. */
	taskId: string
	/** Conversation is copied through this message. */
	messageTs: number
	text?: string
	images?: string[]
	files?: string[]
	/** What the user explicitly picked or ran in the composer for `text`. */
	provenance?: ComposerProvenance
}

/** The message an Alt+Enter side thread forks from: the latest one in the transcript. */
export function latestMessageTs(messages: readonly ClineMessage[]): number | undefined {
	return messages.at(-1)?.ts
}

function startRequest(request: AsideRequest, kind: SideThreadKind) {
	return StartSideThreadRequest.create({
		taskId: request.taskId,
		messageTs: request.messageTs,
		kind,
		text: request.text?.trim() ?? "",
		images: request.images ?? [],
		files: request.files ?? [],
		provenance: request.provenance,
		background: true,
	})
}

/** Starts the side thread's first turn independently of which pane is focused. */
export async function startSideThread(request: AsideRequest): Promise<string> {
	let wentHome = false
	const markHome = () => {
		wentHome = true
	}
	document.addEventListener("cline:home", markHome)
	try {
		const { value: sideId } = await SideThreadServiceClient.startSideThread(startRequest(request, "side"))
		if (!wentHome) await openSideThread(sideId)
		return sideId
	} finally {
		document.removeEventListener("cline:home", markHome)
	}
}

const pendingQuestions = new Map<string, symbol>()

/** /btw: a side question answered in a card above the composer. Main is never interrupted. */
export async function startSideQuestion(request: AsideRequest): Promise<string> {
	const { taskId } = request
	void dismissSideQuestion(taskId)
	const pending = Symbol()
	pendingQuestions.set(taskId, pending)
	try {
		const { value: questionId } = await SideThreadServiceClient.startSideThread(startRequest(request, "btw"))
		if (pendingQuestions.get(taskId) === pending) showQuestion(taskId, questionId)
		else await closeDismissedQuestion(questionId)
		return questionId
	} finally {
		if (pendingQuestions.get(taskId) === pending) pendingQuestions.delete(taskId)
	}
}

/** Opens a side thread in a normal pane, or in the current view when the pane layout can't fit. */
export async function openSideThread(sideId: string): Promise<void> {
	const panes = getPanesState()
	if (panes.available) {
		const open = findThreadPane(sideId, panes)
		if (open) {
			focusPane(open)
			return
		}
		const { width, height } = panes.size
		// The store refits shares to each pane's minimum after a split, so judge the layout as refitted.
		const split = paneToReplace(panes) ? panes.root : splitPane(panes.root, panes.focusedId, "new-side-pane", "right")
		const nextLayout = fitSizes(split, width, height)
		if (panes.room && layoutFits(nextLayout, width, height) && openInNewPane({ kind: "thread", id: sideId })) return
		retargetFocusedPane({ kind: "thread", id: sideId })
	}
	await TaskServiceClient.showTaskWithId(StringRequest.create({ value: sideId }))
}

export async function sendToSideThread(
	threadId: string,
	text: string,
	provenance?: ComposerProvenance,
	images: string[] = [],
	files: string[] = [],
): Promise<void> {
	await SideThreadServiceClient.sendToSideThread(SendToSideThreadRequest.create({ threadId, text, images, files, provenance }))
}

/** Sends a note the user approved to the side thread's main thread. */
export async function sendSideThreadNote(threadId: string, text: string): Promise<void> {
	await SideThreadServiceClient.sendSideThreadNote(SendSideThreadNoteRequest.create({ threadId, text }))
}

/** Keeps a side question as a side thread and opens it. */
export async function keepSideQuestion(threadId: string, questionId: string): Promise<void> {
	await SideThreadServiceClient.updateSideThread(UpdateSideThreadRequest.create({ threadId: questionId, kind: "side" }))
	clearQuestion(threadId)
	await openSideThread(questionId)
}

/** Closes a side thread or side question (stopping it if it runs). It stays listed under Main. */
export async function closeSideThread(sideId: string): Promise<void> {
	// Closing stops it on purpose: its running → done is not a finish worth a toast.
	noteThreadStopped(sideId)
	forgetSideThread(sideId)
	await SideThreadServiceClient.updateSideThread(UpdateSideThreadRequest.create({ threadId: sideId, closed: true }))
}

/** Reopens a closed side thread: listed as open again. */
export async function reopenSideThread(sideId: string): Promise<void> {
	await SideThreadServiceClient.updateSideThread(UpdateSideThreadRequest.create({ threadId: sideId, closed: false }))
}

/** Dismisses the quick card on the user's next action, stopping its answer if needed. */
export async function dismissSideQuestion(threadId: string): Promise<void> {
	pendingQuestions.delete(threadId)
	const questionId = getSideThreadSlots().question[threadId]
	if (questionId) await closeDismissedQuestion(questionId)
}

async function closeDismissedQuestion(questionId: string): Promise<void> {
	try {
		await closeSideThread(questionId)
	} catch (error) {
		console.error("Failed to close side question:", error)
	}
}
