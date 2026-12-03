import {
	DEFAULT_HIDDEN_TOP_BAR_BUTTONS,
	TOP_BAR_BUTTONS,
	type TopBarButtonId,
	topBarHiddenContextKey,
} from "@shared/topBarButtons"

type SetContext = (key: string, value: boolean) => unknown

let setContext: SetContext | undefined
let applied: string | undefined
let latest: readonly TopBarButtonId[] | undefined

/**
 * The host's way to set a `when`-clause context key (VS Code's `setContext`). Hosts without a
 * title bar never register one, and hiding buttons is then a no-op.
 */
export function registerTopBarContextSetter(setter: SetContext | undefined): void {
	setContext = setter
	applied = undefined
	if (latest) applyTopBarButtons(latest)
}

/** Shows and hides the title-bar buttons; only touches the context keys when the list changed. */
export function applyTopBarButtons(saved: readonly TopBarButtonId[] | undefined): void {
	const hidden = saved ?? DEFAULT_HIDDEN_TOP_BAR_BUTTONS
	latest = hidden
	const key = hidden.join(",")
	if (!setContext || applied === key) return
	applied = key
	for (const button of TOP_BAR_BUTTONS) {
		void Promise.resolve(setContext(topBarHiddenContextKey(button.id), hidden.includes(button.id))).catch(() => {
			// The next change retries.
			applied = undefined
		})
	}
}

/** Tests only. */
export function resetTopBarButtonsContext(): void {
	setContext = undefined
	applied = undefined
	latest = undefined
}
