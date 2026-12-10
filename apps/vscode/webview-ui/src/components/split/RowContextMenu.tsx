import * as PopoverPrimitive from "@radix-ui/react-popover"
import { type MouseEvent, type ReactNode, type RefObject, useCallback, useMemo, useState } from "react"
import { handleMenuKeyDown } from "@/components/chat/composer/menuKeyboard"
import { MenuItem } from "@/components/common/MenuItem"
import { HEADER_MENU_CLASS, MENU_SEPARATOR_CLASS } from "@/components/common/menuStyles"
import { Popover, PopoverContent } from "@/components/ui/popover"
import { NARROW_SPLIT_HINT, openInSplit, SPLIT_HINT, type SplitItem, useSplitState } from "./splitStore"

/** One row of a right-click (or ⋯) menu on a list row. */
export interface RowMenuEntry {
	/** Codicon name without the `codicon-` prefix. */
	icon: string
	label: string
	onSelect: () => void
	disabled?: boolean
	/** Why a disabled row can't be used (shown under it). */
	reason?: string
	/** Tooltip. */
	title?: string
	/** Small right-aligned text. */
	hint?: string
	destructive?: boolean
	testId?: string
}

/**
 * "Open in split", the same on every row kind. Without room for two panes it says it opens the
 * item full width instead, and does. The Classic layout has no split, so no entry.
 */
export function useSplitEntry(item: SplitItem | undefined): RowMenuEntry | undefined {
	const { available, room } = useSplitState()
	return useMemo(
		() =>
			available && item
				? {
						icon: "split-horizontal",
						label: "Open in split",
						hint: room ? undefined : "full width",
						title: room ? SPLIT_HINT : NARROW_SPLIT_HINT,
						onSelect: () => void openInSplit(item),
						testId: "open-in-split",
					}
				: undefined,
		[available, item, room],
	)
}

/** A row's hover actions (Stash, Settle) as menu rows: the verb as the label, the tooltip as its hint. */
export function rowActionEntries(
	actions: readonly { icon: string; label: string; tooltip: string; onClick: () => void; disabled?: boolean }[],
	title: string,
): RowMenuEntry[] {
	return actions.map((action) => ({
		icon: action.icon,
		label: action.label.endsWith(` ${title}`) ? action.label.slice(0, -title.length - 1) : action.label,
		onSelect: action.onClick,
		disabled: action.disabled,
		reason: action.disabled ? action.tooltip : undefined,
		title: action.tooltip,
	}))
}

/** The menu's rows, the ⋯ menus' look: entries, then destructive ones under a divider. */
export const RowMenuItems = ({ entries, onDone }: { entries: readonly RowMenuEntry[]; onDone: () => void }) => {
	const plain = entries.filter((entry) => !entry.destructive)
	const destructive = entries.filter((entry) => entry.destructive)
	const row = (entry: RowMenuEntry) => (
		<MenuItem
			data-testid={entry.testId}
			destructive={entry.destructive}
			disabled={entry.disabled}
			hint={entry.hint}
			icon={entry.icon}
			key={`${entry.icon}:${entry.label}`}
			label={entry.label}
			onClick={() => {
				onDone()
				entry.onSelect()
			}}
			reason={entry.reason}
			title={entry.title}
		/>
	)
	return (
		<div className="flex flex-col" role="menu">
			{plain.map(row)}
			{plain.length > 0 && destructive.length > 0 && <hr className={MENU_SEPARATOR_CLASS} />}
			{destructive.map(row)}
		</div>
	)
}

/**
 * A right-click menu for a list row: the webview's own popover menu at the pointer, in place of
 * the browser's. Only rows that use it lose the browser menu. The keyboard's menu key (Shift+F10)
 * opens it at the row.
 */
export function useRowContextMenu(entries: readonly (RowMenuEntry | undefined | false)[]): {
	onContextMenu: (event: MouseEvent<HTMLElement>) => void
	menu: ReactNode
} {
	const [point, setPoint] = useState<{ x: number; y: number }>()
	const shown = entries.filter((entry): entry is RowMenuEntry => !!entry)
	const hasEntries = shown.length > 0
	const onContextMenu = useCallback(
		(event: MouseEvent<HTMLElement>) => {
			// With nothing to offer, the browser's own menu stays.
			if (!hasEntries) return
			event.preventDefault()
			event.stopPropagation()
			// A keyboard-opened menu has no pointer position: anchor it to the row.
			if (event.clientX === 0 && event.clientY === 0) {
				const rect = event.currentTarget.getBoundingClientRect()
				setPoint({ x: rect.left + 8, y: rect.bottom })
				return
			}
			setPoint({ x: event.clientX, y: event.clientY })
		},
		[hasEntries],
	)
	const close = useCallback(() => setPoint(undefined), [])
	const menu = point && shown.length > 0 && <RowContextMenu entries={shown} onClose={close} point={point} />
	return { onContextMenu, menu }
}

const RowContextMenu = ({
	point,
	entries,
	onClose,
}: {
	point: { x: number; y: number }
	entries: readonly RowMenuEntry[]
	onClose: () => void
}) => {
	const anchor = useMemo(
		() => ({ current: { getBoundingClientRect: () => DOMRect.fromRect({ x: point.x, y: point.y, width: 0, height: 0 }) } }),
		[point.x, point.y],
	)
	return (
		<Popover onOpenChange={(open) => !open && onClose()} open>
			<PopoverPrimitive.Anchor virtualRef={anchor as unknown as RefObject<HTMLElement>} />
			<PopoverContent
				align="start"
				className={HEADER_MENU_CLASS}
				collisionPadding={8}
				data-testid="row-context-menu"
				// The menu lives in a portal, but React events still bubble to the row: keep them there.
				onClick={(event) => event.stopPropagation()}
				onContextMenu={(event) => {
					event.preventDefault()
					event.stopPropagation()
				}}
				onKeyDown={(event) => {
					event.stopPropagation()
					handleMenuKeyDown(event)
				}}
				side="bottom"
				sideOffset={2}>
				<RowMenuItems entries={entries} onDone={onClose} />
			</PopoverContent>
		</Popover>
	)
}
