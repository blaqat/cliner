import {
	type CSSProperties,
	forwardRef,
	type RefObject,
	type TextareaHTMLAttributes,
	useCallback,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react"
import { StyledSourceRenderer, type TokenFinder } from "@/components/chat/styledSource"
import { cn } from "@/lib/utils"

const noTokens: TokenFinder = () => []

/**
 * Drives a styled source layer (styledSource.ts) behind a textarea: the layer
 * draws the text with markdown styled in place, the textarea's own text is
 * transparent, and its caret, selection and wrapping stay native. The composer
 * and every markdown editor use this.
 */
export function useStyledSourceLayer(
	textAreaRef: RefObject<HTMLTextAreaElement | null>,
	layerRef: RefObject<HTMLDivElement | null>,
	renderer: StyledSourceRenderer,
) {
	const syncScroll = useCallback(() => {
		const textArea = textAreaRef.current
		const layer = layerRef.current
		if (!textArea || !layer) return
		layer.scrollTop = textArea.scrollTop
		layer.scrollLeft = textArea.scrollLeft
	}, [textAreaRef, layerRef])

	const update = useCallback(() => {
		const textArea = textAreaRef.current
		const layer = layerRef.current
		if (!textArea || !layer) return
		const text = textArea.value
		try {
			renderer.update(layer, text)
		} catch (error) {
			// The textarea's text is transparent, so the layer must always show the text.
			console.error("Styled source failed; showing plain text", error)
			layer.textContent = text.replace(/\n$/, "\n\n")
		}
		syncScroll()
	}, [renderer, syncScroll, textAreaRef, layerRef])

	// IME composition text is drawn by the textarea itself until it's committed.
	const setComposing = useCallback(
		(composing: boolean) => {
			for (const el of [textAreaRef.current, layerRef.current]) {
				if (!el) continue
				if (composing) el.setAttribute("data-composing", "")
				else el.removeAttribute("data-composing")
			}
		},
		[textAreaRef, layerRef],
	)

	return { update, syncScroll, setComposing }
}

/** The layer element. It must have the textarea's exact box: border width, padding, font and line height. */
export const StyledSourceLayer = forwardRef<
	HTMLDivElement,
	{ className?: string; style?: CSSProperties; "data-testid"?: string }
>(({ className, style, ...rest }, ref) => (
	<div
		aria-hidden
		className={cn(
			"composer-ss-layer pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words",
			className,
		)}
		ref={ref}
		style={style}
		{...rest}
	/>
))
StyledSourceLayer.displayName = "StyledSourceLayer"

export interface StyledTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
	value: string
	/**
	 * Classes for the box both the textarea and the layer share: border width,
	 * padding, font, text size, line height, radius. Anything that moves glyphs
	 * belongs here, never in `className`.
	 */
	boxClassName: string
	/** Textarea-only classes: border color, focus, resize, min height. */
	className?: string
	/** The wrapper; carries the background, since the textarea is see-through. */
	wrapperClassName?: string
	/** Mentions or commands to highlight; none by default. */
	findTokens?: TokenFinder
	/** A plain textarea, for text that isn't markdown. */
	plain?: boolean
}

/**
 * A textarea with the composer's styled typing: markdown is styled in place
 * while its markers stay visible, and fenced code gets syntax colors. The
 * value is untouched; this is display only.
 */
export const StyledTextarea = forwardRef<HTMLTextAreaElement, StyledTextareaProps>(
	(
		{
			value,
			boxClassName,
			className,
			wrapperClassName,
			findTokens = noTokens,
			plain,
			style,
			onScroll,
			onCompositionStart,
			onCompositionEnd,
			onBlur,
			...rest
		},
		ref,
	) => {
		const textAreaRef = useRef<HTMLTextAreaElement>(null)
		const layerRef = useRef<HTMLDivElement>(null)
		useImperativeHandle(ref, () => textAreaRef.current as HTMLTextAreaElement)
		const renderer = useMemo(() => new StyledSourceRenderer(findTokens), [findTokens])
		const { update, syncScroll, setComposing } = useStyledSourceLayer(textAreaRef, layerRef, renderer)

		// The value is controlled: redraw the layer before paint whenever it changes.
		// biome-ignore lint/correctness/useExhaustiveDependencies: redraw on every value change
		useLayoutEffect(() => {
			if (!plain) update()
		}, [value, plain, update])

		if (plain) {
			return (
				<textarea
					className={cn(boxClassName, "text-input-foreground", wrapperClassName, className)}
					onBlur={onBlur}
					onCompositionEnd={onCompositionEnd}
					onCompositionStart={onCompositionStart}
					onScroll={onScroll}
					ref={textAreaRef}
					style={style}
					value={value}
					{...rest}
				/>
			)
		}

		return (
			<div className={cn("relative min-w-0", wrapperClassName)} data-styled-textarea="">
				<StyledSourceLayer className={cn(boxClassName, "border-transparent")} ref={layerRef} />
				<textarea
					className={cn(boxClassName, "composer-ss-input relative z-[1] bg-transparent", className)}
					onBlur={(event) => {
						setComposing(false)
						onBlur?.(event)
					}}
					onCompositionEnd={(event) => {
						setComposing(false)
						update()
						onCompositionEnd?.(event)
					}}
					onCompositionStart={(event) => {
						setComposing(true)
						onCompositionStart?.(event)
					}}
					onScroll={(event) => {
						syncScroll()
						onScroll?.(event)
					}}
					ref={textAreaRef}
					// A scrollbar would narrow the textarea's text but not the layer's.
					style={{ scrollbarWidth: "none", ...style }}
					value={value}
					{...rest}
				/>
			</div>
		)
	},
)
StyledTextarea.displayName = "StyledTextarea"
