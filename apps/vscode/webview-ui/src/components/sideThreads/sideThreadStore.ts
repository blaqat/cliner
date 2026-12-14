import { useSyncExternalStore } from "react"

/** Session-only card state. Side threads themselves are saved as regular threads. */
export interface SideThreadSlots {
	/** Thread id → its open side question. */
	question: Readonly<Record<string, string>>
	/** Side thread id → Wrap up was asked; the card shows the answer as a draft once it lands. */
	wrapUp: Readonly<Record<string, true>>
}

let slots: SideThreadSlots = { question: {}, wrapUp: {} }
const listeners = new Set<() => void>()

function update(next: Partial<SideThreadSlots>): void {
	slots = { ...slots, ...next }
	for (const listener of listeners) listener()
}

function without(map: Readonly<Record<string, string>>, key: string): Record<string, string> {
	const { [key]: _removed, ...rest } = map
	return rest
}

export function getSideThreadSlots(): SideThreadSlots {
	return slots
}

export function useSideThreadSlots(): SideThreadSlots {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		() => slots,
	)
}

export function showQuestion(threadId: string, questionId: string): void {
	update({ question: { ...slots.question, [threadId]: questionId } })
}

export function clearQuestion(threadId: string): void {
	if (slots.question[threadId]) update({ question: without(slots.question, threadId) })
}

export function markWrapUp(sideId: string, asked: boolean): void {
	if (!!slots.wrapUp[sideId] === asked) return
	const { [sideId]: _removed, ...rest } = slots.wrapUp
	update({ wrapUp: asked ? { ...rest, [sideId]: true } : rest })
}

/** Forgets a side thread everywhere it's shown (closed or deleted). */
export function forgetSideThread(sideId: string): void {
	const drop = (map: Readonly<Record<string, string>>) =>
		Object.fromEntries(Object.entries(map).filter(([, value]) => value !== sideId))
	const { [sideId]: _removed, ...wrapUp } = slots.wrapUp
	update({ question: drop(slots.question), wrapUp })
}

/** Tests only. */
export function resetSideThreadSlots(): void {
	slots = { question: {}, wrapUp: {} }
	for (const listener of listeners) listener()
}
