/**
 * Pieces shared by the chat's markdown renderers (MarkdownBlock for Cline's
 * messages, UserMarkdown for the user's): remark plugins, code blocks with a
 * copy button, and inline code that links to a file when it names one.
 */

import { StringRequest } from "@shared/proto/cline/common"
import { SquareArrowOutUpRightIcon } from "lucide-react"
import type React from "react"
import type { ComponentProps } from "react"
import { useEffect, useRef, useState } from "react"
import type { Node } from "unist"
import { visit } from "unist-util-visit"
import { Button } from "@/components/ui/button"
import { FileServiceClient } from "@/services/grpc-client"
import { WithCopyButton } from "./CopyButton"

/**
 * Custom remark plugin that converts plain URLs in text into clickable links
 *
 * The original bug: We were converting text nodes into paragraph nodes,
 * which broke the markdown structure because text nodes should remain as text nodes
 * within their parent elements (like paragraphs, list items, etc.).
 * This caused the entire content to disappear because the structure became invalid.
 */
export const remarkUrlToLink = () => {
	return (tree: Node) => {
		// Visit all "text" nodes in the markdown AST (Abstract Syntax Tree)
		visit(tree, "text", (node: any, index, parent) => {
			const urlRegex = /https?:\/\/[^\s<>)"]+/g
			const matches = node.value.match(urlRegex)
			if (!matches) {
				return
			}

			const parts = node.value.split(urlRegex)
			const children: any[] = []

			parts.forEach((part: string, i: number) => {
				if (part) {
					children.push({ type: "text", value: part })
				}
				if (matches[i]) {
					children.push({
						type: "link",
						url: matches[i],
						children: [{ type: "text", value: matches[i] }],
					})
				}
			})

			// Fix: Instead of converting the node to a paragraph (which broke things),
			// we replace the original text node with our new nodes in the parent's children array.
			// This preserves the document structure while adding our links.
			if (parent) {
				parent.children.splice(index, 1, ...children)
			}
		})
	}
}

/**
 * Custom remark plugin that prevents filenames with extensions from being parsed as bold text
 * For example: __init__.py should not be rendered as bold "init" followed by ".py"
 * Solves https://github.com/cline/cline/issues/1028
 */
export const remarkPreventBoldFilenames = () => {
	return (tree: any) => {
		visit(tree, "strong", (node: any, index: number | undefined, parent: any) => {
			// Only process if there's a next node (potential file extension)
			if (!parent || typeof index === "undefined" || index === parent.children.length - 1) {
				return
			}

			const nextNode = parent.children[index + 1]

			// Check if next node is text and starts with . followed by extension
			if (nextNode.type !== "text" || !nextNode.value.match(/^\.[a-zA-Z0-9]+/)) {
				return
			}

			// If the strong node has multiple children, something weird is happening
			if (node.children?.length !== 1) {
				return
			}

			// Get the text content from inside the strong node
			const strongContent = node.children?.[0]?.value
			if (!strongContent || typeof strongContent !== "string") {
				return
			}

			// Validate that the strong content is a valid filename
			if (!strongContent.match(/^[a-zA-Z0-9_-]+$/)) {
				return
			}

			// Combine into a single text node
			const newNode = {
				type: "text",
				value: `__${strongContent}__${nextNode.value}`,
			}

			// Replace both nodes with the combined text node
			parent.children.splice(index, 2, newNode)
		})
	}
}

export const PreWithCopyButton = ({ children, ...preProps }: React.HTMLAttributes<HTMLPreElement>) => {
	const preRef = useRef<HTMLPreElement>(null)

	const handleCopy = () => {
		if (preRef.current) {
			const codeElement = preRef.current.querySelector("code")
			const textToCopy = codeElement ? codeElement.textContent : preRef.current.textContent

			if (!textToCopy) {
				return
			}
			return textToCopy
		}
		return null
	}

	return (
		<WithCopyButton ariaLabel="Copy code" onCopy={handleCopy} position="top-right">
			<pre {...preProps} ref={preRef}>
				{children}
			</pre>
		</WithCopyButton>
	)
}

// Regex to detect potential file paths (used in both remark plugin and component)
const FILE_PATH_REGEX = /^(?!\/)[\w\-./]+(?<!\/)$/

/**
 * Custom remark plugin that marks potential file paths in inline code blocks
 * This is synchronous - actual file existence checking happens in the React component
 */
export const remarkMarkPotentialFilePaths = () => {
	return (tree: Node) => {
		visit(tree, "inlineCode", (node: Node & { value: string; data?: any }) => {
			if (FILE_PATH_REGEX.test(node.value) && !node.value.includes("\n")) {
				// Mark as potential file path - actual checking happens in React component
				node.data = node.data || {}
				node.data.hProperties = node.data.hProperties || {}
				node.data.hProperties["data-potential-file-path"] = "true"
			}
		})
	}
}

/**
 * Component that renders inline code and checks if it's a valid file path asynchronously
 * Shows the code immediately, then adds the file link icon when confirmed
 */
export const InlineCodeWithFileCheck: React.FC<ComponentProps<"code"> & { [key: string]: any }> = (props) => {
	const [isFilePath, setIsFilePath] = useState<boolean | null>(null)
	const filePath = typeof props.children === "string" ? props.children : String(props.children || "")
	const isPotentialFilePath = props["data-potential-file-path"] === "true"

	useEffect(() => {
		if (!isPotentialFilePath) {
			return
		}

		let cancelled = false

		// Check file existence asynchronously
		FileServiceClient.ifFileExistsRelativePath(StringRequest.create({ value: filePath }))
			.then((exists) => {
				if (!cancelled) {
					setIsFilePath(exists.value)
				}
			})
			.catch((err) => {
				console.debug(`Failed to check file existence for ${filePath}:`, err)
				if (!cancelled) {
					setIsFilePath(false)
				}
			})

		return () => {
			cancelled = true
		}
	}, [filePath, isPotentialFilePath])

	// If confirmed as a file path, render as clickable button
	if (isFilePath) {
		return (
			<Button
				className="p-0 ml-0.5 leading-none align-middle transition-opacity text-preformat gap-0.5 inline text-left"
				onClick={() => FileServiceClient.openFileRelativePath({ value: filePath })}
				size="icon"
				title={`Open ${filePath} in editor`}
				type="button"
				variant="icon">
				<code {...props} />
				<SquareArrowOutUpRightIcon className="inline align-middle ml-0.5" />
			</Button>
		)
	}

	// Otherwise render as regular code (shows immediately, before file check completes)
	return <code {...props} />
}
