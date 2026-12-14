import { useEffect, useState } from "react"

const EVENT = "cline:automation-send-error"

interface Detail {
	taskId: string
	/** Empty once a send went through. */
	message: string
}

/**
 * Why the automation thread's composer couldn't send (the draft is back in the box), or "" once a send
 * went through. The composer shows it, so a refused send never looks like nothing happened.
 */
export function reportAutomationSendError(taskId: string | undefined, message: string): void {
	if (!taskId) return
	document.dispatchEvent(new CustomEvent<Detail>(EVENT, { detail: { taskId, message } }))
}

/** The last send error for this automation thread; cleared by a successful send or another thread. */
export function useAutomationSendError(taskId: string | undefined): string {
	const [error, setError] = useState<{ taskId: string; message: string } | undefined>()
	useEffect(() => {
		const onError = (event: Event) => setError((event as CustomEvent<Detail>).detail)
		document.addEventListener(EVENT, onError)
		return () => document.removeEventListener(EVENT, onError)
	}, [])
	return error && error.taskId === taskId ? error.message : ""
}
