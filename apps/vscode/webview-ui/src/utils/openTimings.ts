// The panel's half of the thread-open timings (Settings › About › Copy open timings). Kept in memory only.

const MAX_LINES = 40
const lines: string[] = []
let pending: { id: string; start: number } | undefined

function clock(): string {
	return new Date().toISOString().slice(11, 23)
}

function push(line: string): void {
	lines.push(line)
	if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES)
}

/** A click asked to open `id`. A newer click replaces an open that hasn't arrived. */
export function noteOpenClicked(id: string): void {
	if (pending)
		push(`${clock()} panel ${pending.id.slice(-8)} replaced after ${Math.round(performance.now() - pending.start)}ms`)
	pending = { id, start: performance.now() }
}

/** A state post arrived. When it carries the thread being opened, time it and the paint after it. */
export function noteStateArrived(currentId: string | undefined, bytes: number, parseMs: number): void {
	const open = pending
	if (!open || currentId !== open.id) return
	pending = undefined
	const arrived = performance.now()
	requestAnimationFrame(() =>
		requestAnimationFrame(() => {
			const painted = performance.now()
			push(
				`${clock()} panel ${open.id.slice(-8)} ${Math.round(painted - open.start)}ms: state ${Math.round(arrived - open.start)} (${Math.round(bytes / 1024)} KB, parse ${Math.round(parseMs)}) · paint ${Math.round(painted - arrived)}`,
			)
		}),
	)
}

export function openTimingLines(): string[] {
	return [...lines]
}
