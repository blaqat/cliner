import { createContext, useContext } from "react"

/**
 * True inside the split pane. Pages shown there (a task page, a notebook) leave out their own
 * header and the main-view side effects (the composer's task), since the split has its own.
 */
export const InSplitContext = createContext(false)

export function useInSplit(): boolean {
	return useContext(InSplitContext)
}
