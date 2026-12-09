import { AgentRuntime } from "@cline/agents";
import { createGateway } from "@cline/llms";
import { IMAGE_UNSUPPORTED_PLACEHOLDER } from "@cline/shared";
import { describe, expect, it } from "vitest";
import {
	agentMessagesToMessagesWithMetadata,
	messagesToAgentMessages,
} from "../../runtime/config/agent-message-codec";
import { MessageBuilder } from "../../session/services/message-builder";
import { createMcpTools } from "./tools";

const IMAGE_DATA = "aW1hZ2UgYnl0ZXM=";
const imageBlock = { type: "image", data: IMAGE_DATA, mimeType: "image/png" };
const caption = { type: "text" as const, text: "Screenshot attached" };

async function runMcpTool(output: unknown) {
	const [tool] = await createMcpTools({
		serverName: "example",
		provider: {
			listTools: async () => [
				{ name: "capture", inputSchema: { type: "object" } },
			],
			callTool: async () => output,
		},
	});
	const runtime = new AgentRuntime({
		tools: [tool],
		model: {
			async *stream({ messages }) {
				if (messages.some((message) => message.role === "tool")) {
					yield { type: "text-delta", text: "Done" };
					yield { type: "finish", reason: "stop" };
				} else {
					yield {
						type: "tool-call-delta",
						toolCallId: "call_1",
						toolName: tool.name,
						input: {},
					};
					yield { type: "finish", reason: "tool-calls" };
				}
			},
		},
	});
	const run = await runtime.run("Capture a screenshot");
	return { messages: run.messages, tool };
}

describe("MCP result policy", () => {
	it("opts in independently of naming", async () => {
		const output = { content: [{ type: "text", text: "original" }] };
		const tools = await createMcpTools({
			serverName: "github",
			nameTransform: () => "custom_name",
			provider: {
				listTools: async () => [
					{ name: "get_diff", inputSchema: { type: "object" } },
				],
				callTool: async () => output,
			},
		});
		expect(tools[0].resultPolicy).toBe("cache-oversized");
	});
});

describe("MCP tool results", () => {
	it("keeps text, resource images, and the MCP error flag through persistence", async () => {
		const { messages } = await runMcpTool({
			isError: true,
			content: [
				caption,
				imageBlock,
				{
					type: "resource",
					resource: { uri: "file:///message.txt", text: "Partial result" },
				},
				{
					type: "resource",
					resource: {
						uri: "file:///image.png",
						blob: "YWJj",
						mimeType: "image/png",
					},
				},
			],
			structuredContent: { ignored: true },
		});
		const persisted = JSON.parse(
			JSON.stringify(agentMessagesToMessagesWithMetadata(messages)),
		);
		const expected = [
			caption,
			{ type: "image", data: IMAGE_DATA, mediaType: "image/png" },
			{ type: "text", text: "Partial result" },
			{ type: "image", data: "YWJj", mediaType: "image/png" },
		];
		expect(
			persisted.find((message: { content: Array<{ type: string }> }) =>
				message.content.some((block) => block.type === "tool_result"),
			)?.content,
		).toEqual([
			expect.objectContaining({
				type: "tool_result",
				content: expected,
				is_error: true,
			}),
		]);
		const restored = messagesToAgentMessages(persisted);
		expect(
			restored.find((message) => message.role === "tool")?.content,
		).toEqual([
			expect.objectContaining({
				type: "tool-result",
				output: expected,
				isError: true,
			}),
		]);
	});

	it.each([
		{
			block: { type: "audio", mimeType: "audio/wav", data: "YWJj" },
			placeholder: "[audio (audio/wav), not shown]",
		},
		{
			block: { type: "audio", mimeType: "  ", data: "YWJj" },
			placeholder: "[audio, not shown]",
		},
		{
			block: {
				type: "resource",
				resource: {
					uri: "file:///report.pdf",
					mimeType: "application/pdf",
					blob: "YWJj",
				},
			},
			placeholder:
				"[MCP resource: file:///report.pdf (application/pdf), not shown]",
		},
		{
			block: {
				type: "resource",
				resource: {
					uri: "file:///archive.bin",
					blob: "YWJj",
				},
			},
			placeholder: "[MCP resource: file:///archive.bin, not shown]",
		},
	])("keeps a $block.type placeholder in the tool result and persisted transcript", async ({
		block,
		placeholder,
	}) => {
		const { messages } = await runMcpTool({ content: [block] });
		const expected = [{ type: "text", text: placeholder }];
		expect(
			messages.find((message) => message.role === "tool")?.content,
		).toEqual([expect.objectContaining({ output: expected })]);
		const persisted = agentMessagesToMessagesWithMetadata(messages);
		expect(persisted.flatMap((message) => message.content)).toContainEqual(
			expect.objectContaining({ type: "tool_result", content: expected }),
		);
	});

	it.each([
		{
			name: "empty content",
			content: [],
			expected: [{ type: "text", text: '{"status":"ready"}' }],
		},
		{
			name: "unsupported media only",
			content: [{ type: "audio", mimeType: "audio/wav", data: "YWJj" }],
			expected: [
				{ type: "text", text: "[audio (audio/wav), not shown]" },
				{ type: "text", text: '{"status":"ready"}' },
			],
		},
	])("keeps structured content when content has $name", async ({
		content,
		expected,
	}) => {
		const { messages } = await runMcpTool({
			content,
			structuredContent: { status: "ready" },
		});
		expect(
			messages.find((message) => message.role === "tool")?.content,
		).toEqual([
			expect.objectContaining({
				output: expected,
			}),
		]);
	});

	it.each([
		{ providerId: "openai-native", supportsImages: true },
		{ providerId: "openai-compatible", supportsImages: true },
		{ providerId: "openai-compatible", supportsImages: false },
	])("sends the MCP result to $providerId with images=$supportsImages", async ({
		providerId,
		supportsImages,
	}) => {
		const { messages, tool } = await runMcpTool({
			content: [caption, imageBlock],
		});
		const persisted = agentMessagesToMessagesWithMetadata(
			messages.slice(0, -1),
		);
		const prepared = new MessageBuilder().buildForApi(persisted);
		const requests: RequestInit[] = [];
		const gateway = createGateway({
			providerConfigs: [
				{
					providerId,
					apiKey: "test-key",
					baseUrl: "https://model.example/v1",
					models: [
						{
							id: "test-model",
							name: "Test model",
							capabilities: supportsImages ? ["tools", "images"] : ["tools"],
						},
					],
				},
			],
			fetch: async (_url, init) => {
				requests.push(init ?? {});
				return Response.json(
					{ error: { message: "Request captured for test" } },
					{ status: 400 },
				);
			},
		});
		const send = async () => {
			const events = await gateway.stream({
				providerId,
				modelId: "test-model",
				messages: messagesToAgentMessages(prepared),
				tools: [tool],
			});
			for await (const event of events) {
				if (event.type === "finish" && event.reason === "error") {
					throw new Error(event.error);
				}
			}
		};
		await expect(send()).rejects.toThrow("Request captured for test");
		expect(requests).toHaveLength(1);
		const request = JSON.parse(String(requests[0].body));
		const imageUrl = `data:image/png;base64,${IMAGE_DATA}`;
		if (providerId === "openai-native") {
			expect(request.input).toContainEqual(
				expect.objectContaining({
					type: "function_call_output",
					call_id: "call_1",
					output: [
						{ type: "input_text", text: caption.text },
						expect.objectContaining({
							type: "input_image",
							image_url: imageUrl,
						}),
					],
				}),
			);
			return;
		}
		const toolIndex = request.messages.findIndex(
			(message: { role: string }) => message.role === "tool",
		);
		expect(toolIndex).toBeGreaterThan(-1);
		const toolText = request.messages[toolIndex].content;
		expect(toolText).toContain(caption.text);
		expect(toolText).not.toContain(IMAGE_DATA);
		if (supportsImages) {
			expect(toolText).toContain("see following user message for image");
			expect(request.messages[toolIndex + 1]).toMatchObject({
				role: "user",
				content: [{ type: "image_url", image_url: { url: imageUrl } }],
			});
		} else {
			expect(toolText).toContain(IMAGE_UNSUPPORTED_PLACEHOLDER);
			expect(String(requests[0].body)).not.toContain(IMAGE_DATA);
		}
	});
});

describe("MCP Apps tool visibility", () => {
	const listTools = async () => [
		{
			name: "show_weather",
			inputSchema: { type: "object" },
			_meta: { ui: { resourceUri: "ui://weather/view.html" } },
		},
		{
			name: "refresh_view",
			inputSchema: { type: "object" },
			_meta: { ui: { visibility: ["app"] } },
		},
	];

	it("leaves app-only tools out of the model's tool list", async () => {
		const tools = await createMcpTools({
			serverName: "weather",
			provider: {
				listTools,
				callTool: async () => ({ content: [] }),
			},
		});
		expect(tools.map((tool) => tool.name)).toEqual(["weather__show_weather"]);
	});
});
