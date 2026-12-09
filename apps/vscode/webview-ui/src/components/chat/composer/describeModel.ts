import type { ApiFormat } from "@shared/model-settings"
import { compatibleApiFormat } from "@shared/model-settings-cleanup"

export const PROVIDER_LABELS: Record<string, string> = {
	openai: "OpenAI Compatible",
	anthropic: "Anthropic",
	bedrock: "Amazon Bedrock",
	"openai-native": "OpenAI",
}

const API_FORMAT_LABELS: Record<ApiFormat, string> = {
	chat: "Chat Completions",
	responses: "Responses",
}

/** "Anthropic · claude-x", with the API format for OpenAI-compatible models when the connection is known. */
export function describeModel(model: { provider: string; modelId: string; apiFormat?: ApiFormat; baseUrl?: string }): string {
	const parts = [PROVIDER_LABELS[model.provider] ?? model.provider, model.modelId || "no model"]
	if (model.provider === "openai") {
		const format = model.apiFormat ?? (model.baseUrl !== undefined ? compatibleApiFormat(model.baseUrl) : undefined)
		if (format) {
			parts.push(API_FORMAT_LABELS[format])
		}
	}
	return parts.join(" · ")
}
