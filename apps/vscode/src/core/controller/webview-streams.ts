import { getRequestRegistry } from "./grpc-handler"

/**
 * Which webview opened each streaming request. A webview's document can go away without cancelling its
 * streams ("Developer: Reload Webviews", a crash, the view being disposed), and a stream left open keeps
 * getting posts built for it that nothing reads. So streams are tracked by their owner (a webview
 * provider) and the document (`client_id`) that opened them, and ended when that document is replaced
 * or the view goes.
 */
const streams = new Map<string, { owner: object; clientId?: string }>()
const documents = new WeakMap<object, string>()

export function trackWebviewStream(owner: object, requestId: string, clientId: string | undefined): void {
	streams.set(requestId, { owner, clientId })
}

export function untrackWebviewStream(requestId: string): void {
	streams.delete(requestId)
}

/** Ends the owner's streams (all, or all but those `keep` opened). Returns how many were open. */
export function endWebviewStreams(owner: object, keep?: string): number {
	let ended = 0
	for (const [requestId, stream] of [...streams]) {
		if (stream.owner !== owner || (keep !== undefined && stream.clientId === keep)) continue
		streams.delete(requestId)
		if (getRequestRegistry().cancelRequest(requestId)) ended++
	}
	return ended
}

/**
 * A request from one of the owner's documents. When it's a new document (the webview reloaded), the
 * streams the earlier ones opened end before the new one's are accepted.
 */
export function noteWebviewDocument(owner: object, clientId: string | undefined): number {
	if (!clientId || documents.get(owner) === clientId) return 0
	documents.set(owner, clientId)
	return endWebviewStreams(owner, clientId)
}

/** The owner's view went away: end every stream it opened, and forget its document. */
export function endWebviewDocument(owner: object): number {
	documents.delete(owner)
	return endWebviewStreams(owner)
}

/** How many tracked streams the owner has open (for tests and diagnostics). */
export function openWebviewStreams(owner: object): number {
	let count = 0
	for (const stream of streams.values()) if (stream.owner === owner) count++
	return count
}
