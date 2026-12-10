import { type RefObject, useLayoutEffect, useState } from "react"

/** The element's width, kept current; 0 until it's laid out (or while hidden). */
export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
	const [width, setWidth] = useState(0)
	useLayoutEffect(() => {
		const element = ref.current
		if (!element) return
		if (element.clientWidth > 0) setWidth(element.clientWidth)
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0]
			if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width)
		})
		observer.observe(element)
		return () => observer.disconnect()
	}, [ref])
	return width
}
