import { BooleanRequest } from "@shared/proto/cline/common"
import { useEffect } from "react"
import { UiServiceClient } from "@/services/grpc-client"

/** Whether keyboard focus is inside this webview: its window has focus and the page is shown. */
export function webviewHasFocus(doc: Document = document): boolean {
	return doc.visibilityState !== "hidden" && doc.hasFocus()
}

/**
 * Tells the host whether keyboard focus is inside this webview, so Cline's keybindings (⌘S stash,
 * ⌘K search, the pane shortcuts) claim their key only then. VS Code can't tell: it hosts a
 * webview view outside the view's DOM, so `focusedView` stays empty while the composer has focus.
 */
export function useWebviewFocusReport(): void {
	useEffect(() => {
		let last: boolean | undefined
		const report = () => {
			const focused = webviewHasFocus()
			if (focused === last) return
			last = focused
			UiServiceClient.setWebviewFocused(BooleanRequest.create({ value: focused })).catch((error) =>
				console.error("Failed to report webview focus:", error),
			)
		}
		report()
		window.addEventListener("focus", report)
		window.addEventListener("blur", report)
		document.addEventListener("visibilitychange", report)
		return () => {
			window.removeEventListener("focus", report)
			window.removeEventListener("blur", report)
			document.removeEventListener("visibilitychange", report)
			if (last) UiServiceClient.setWebviewFocused(BooleanRequest.create({ value: false })).catch(() => {})
		}
	}, [])
}
