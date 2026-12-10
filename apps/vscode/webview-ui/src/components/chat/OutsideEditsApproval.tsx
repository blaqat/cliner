import { OutsideEditsApprovalRequest } from "@shared/proto/cline/task"
import { useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"

export const APPROVE_OUTSIDE_EDITS_LABEL = "Approve all outside this folder for this session"

export function approveOutsideEditsForSession(taskId: string, decisionId: string) {
	return TaskServiceClient.setOutsideEditsApproval(OutsideEditsApprovalRequest.create({ taskId, decisionId }))
}

export function OutsideEditsSessionStatus() {
	const { outsideEditsApproval } = useExtensionState()
	if (!outsideEditsApproval) return null
	return (
		<SessionStatus approvalId={outsideEditsApproval.id} key={outsideEditsApproval.id} taskId={outsideEditsApproval.taskId} />
	)
}

function SessionStatus({ taskId, approvalId }: { taskId: string; approvalId: string }) {
	const [turningOff, setTurningOff] = useState(false)
	const [failed, setFailed] = useState(false)

	const turnOff = async () => {
		setTurningOff(true)
		setFailed(false)
		try {
			await TaskServiceClient.setOutsideEditsApproval(OutsideEditsApprovalRequest.create({ taskId, approvalId }))
		} catch {
			setFailed(true)
		} finally {
			setTurningOff(false)
		}
	}

	return (
		<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-3.5 py-1 text-[11px] text-description">
			<span>Edits outside this folder are approved for this session.</span>
			<button
				className="cursor-pointer border-0 bg-transparent p-0 text-link hover:underline disabled:opacity-50"
				disabled={turningOff}
				onClick={() => void turnOff()}
				type="button">
				Turn off
			</button>
			{failed && (
				<span className="text-error" role="alert">
					Couldn't turn off. Try again.
				</span>
			)}
		</div>
	)
}
