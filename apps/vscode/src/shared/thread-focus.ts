/**
 * A request named a thread (a pane's Send, approval or Stop) that isn't the focused one by the time
 * it arrived: focus moved meanwhile. The host refuses it rather than acting on another thread.
 */
export const THREAD_NOT_FOCUSED = "That thread isn't the focused one any more, so nothing was sent to it."
