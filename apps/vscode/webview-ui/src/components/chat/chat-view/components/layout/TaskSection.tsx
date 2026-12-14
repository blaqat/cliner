import { ClineMessage } from "@shared/ExtensionMessage"
import React from "react"
import TaskHeader from "@/components/chat/task-header/TaskHeader"
import { MessageHandlers } from "../../types/chatTypes"

interface TaskSectionProps {
	task: ClineMessage
	messageHandlers: MessageHandlers
	/** Opens the task page from the breadcrumb. */
	onOpenTaskGroup?: (taskGroupId: string) => void
}

/**
 * Task section shown when there's an active task
 * Includes the task header and manages task-specific UI
 */
export const TaskSection: React.FC<TaskSectionProps> = ({ task, messageHandlers, onOpenTaskGroup }) => {
	return <TaskHeader onClose={messageHandlers.handleTaskCloseButtonClick} onOpenTaskGroup={onOpenTaskGroup} task={task} />
}
