import { useCallback, useEffect, useRef, useState } from "react"

/**
 * Border-box heights of elements by key, kept current with one ResizeObserver. `measure(key)` is a
 * stable ref callback per key. Without ResizeObserver (tests) nothing is measured and layouts estimate.
 */
export function useMeasuredHeights(): {
	heights: Readonly<Record<string, number>>
	measure: (key: string) => (element: HTMLElement | null) => void
} {
	const [heights, setHeights] = useState<Record<string, number>>({})
	const observer = useRef<ResizeObserver | null>(null)
	const keys = useRef(new WeakMap<Element, string>())
	const elements = useRef(new Map<string, Element>())
	const callbacks = useRef(new Map<string, (element: HTMLElement | null) => void>())

	const getObserver = useCallback(() => {
		if (typeof ResizeObserver === "undefined") return null
		observer.current ??= new ResizeObserver((entries) =>
			setHeights((previous) => {
				let next = previous
				for (const entry of entries) {
					const key = keys.current.get(entry.target)
					if (!key || elements.current.get(key) !== entry.target) continue
					const height = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height)
					if (previous[key] === height) continue
					if (next === previous) next = { ...previous }
					next[key] = height
				}
				return next
			}),
		)
		return observer.current
	}, [])

	const measure = useCallback(
		(key: string) => {
			let callback = callbacks.current.get(key)
			if (!callback) {
				callback = (element) => {
					const current = getObserver()
					const previous = elements.current.get(key)
					if (previous && previous !== element) {
						current?.unobserve(previous)
						elements.current.delete(key)
					}
					if (element) {
						keys.current.set(element, key)
						elements.current.set(key, element)
						current?.observe(element)
					}
				}
				callbacks.current.set(key, callback)
			}
			return callback
		},
		[getObserver],
	)

	useEffect(() => () => observer.current?.disconnect(), [])
	return { heights, measure }
}
