import {
	type AgentToolResult,
	IMAGE_OMITTED_PLACEHOLDER,
	type ImageContent,
	readImageContent,
	type TextContent,
} from "@cline/shared";

type McpResultContent = Array<TextContent | ImageContent>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function normalizeContent(
	value: unknown,
): McpResultContent[number] | undefined {
	const block = asRecord(value);
	if (block?.type === "text" && typeof block.text === "string") {
		return { type: "text", text: block.text };
	}
	if (block?.type === "image") {
		return (
			readImageContent(block) ?? {
				type: "text",
				text: IMAGE_OMITTED_PLACEHOLDER,
			}
		);
	}
	if (block?.type === "resource_link") {
		return { type: "text", text: JSON.stringify(block) };
	}
	if (block?.type !== "resource") return undefined;

	const resource = asRecord(block.resource);
	if (typeof resource?.text === "string") {
		return { type: "text", text: resource.text };
	}
	if (
		typeof resource?.blob === "string" &&
		typeof resource.mimeType === "string" &&
		resource.mimeType.toLowerCase().startsWith("image/")
	) {
		return { type: "image", data: resource.blob, mediaType: resource.mimeType };
	}
	return undefined;
}

export function normalizeMcpToolResult(
	value: unknown,
): AgentToolResult<McpResultContent> | undefined {
	const response = asRecord(value);
	if (
		!response ||
		(!Array.isArray(response.content) &&
			!asRecord(response.structuredContent) &&
			typeof response.isError !== "boolean")
	) {
		return undefined;
	}

	const output: McpResultContent = [];
	for (const value of Array.isArray(response.content) ? response.content : []) {
		const block = normalizeContent(value);
		if (block) output.push(block);
	}
	if (output.length === 0 && asRecord(response.structuredContent)) {
		output.push({
			type: "text",
			text: JSON.stringify(response.structuredContent),
		});
	}
	if (output.length === 0 && response.isError === true) {
		output.push({ type: "text", text: "MCP tool failed." });
	}
	return {
		output,
		isError:
			typeof response.isError === "boolean" ? response.isError : undefined,
	};
}

/** Older transcripts stored the whole MCP response as a JSON string. */
export function readPersistedMcpToolResult(
	value: string,
): ReturnType<typeof normalizeMcpToolResult> {
	if (!value.trimStart().startsWith("{")) return undefined;
	try {
		return normalizeMcpToolResult(JSON.parse(value));
	} catch {
		return undefined;
	}
}
