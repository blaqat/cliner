import { useEffect, useState } from "react"
import { useReducedMotionPreference } from "@/hooks/useReducedMotionPreference"
import snowAnimated from "./santa/cline-santa-snow.webp"
import snowStill from "./santa/cline-santa-snow-still.png"

const readDarkTheme = () => {
	if (typeof document === "undefined") return false
	const classes = document.body.classList
	return (
		classes.contains("vscode-dark") ||
		(classes.contains("vscode-high-contrast") && !classes.contains("vscode-high-contrast-light"))
	)
}

/** True while VS Code's theme is dark or high-contrast dark (body classes set by VS Code). */
export function useDarkVscodeTheme(): boolean {
	const [dark, setDark] = useState(readDarkTheme)
	useEffect(() => {
		const observer = new MutationObserver(() => setDark(readDarkTheme()))
		observer.observe(document.body, { attributes: true, attributeFilter: ["class"] })
		setDark(readDarkTheme())
		return () => observer.disconnect()
	}, [])
	return dark
}

/**
 * Santa Cline standing in a snow drift: an animated loop (bob, two hops that kick up snow, a blink),
 * or its first frame under reduced motion. The art is light line work on a transparent background,
 * so it's only meant for dark themes.
 */
const ClineLogoSantaSnow = ({ className }: { className?: string }) => {
	const reduceMotion = useReducedMotionPreference()
	return (
		<img
			alt="Cline wearing a Santa hat"
			className={className}
			draggable={false}
			src={reduceMotion ? snowStill : snowAnimated}
			style={{ objectFit: "contain" }}
		/>
	)
}

export default ClineLogoSantaSnow
