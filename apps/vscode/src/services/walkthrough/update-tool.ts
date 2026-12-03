import { createTool } from "@cline/shared"
import type { WalkthroughUpdateInput } from "@shared/Walkthrough"
import { reviewSchema } from "./review"
import { applyWalkthroughUpdate, readStoredWalkthrough, updatedReady, writeStoredWalkthrough } from "./update"

export function createUpdateWalkthroughTool() {
	return createTool<WalkthroughUpdateInput, string>({
		name: "update_walkthrough",
		description:
			"Revise an existing walkthrough in place from the user's feedback, instead of presenting a new one. walkthroughId is the authoredId from present_walkthrough's result, or the id the user's update request gives (like local:thread). " +
			"Pass chapters as the full new order. Keep a stop by passing only its id; add title, prose or hunkIds to change it; leave id out for a new stop (title and prose required). Stops you leave out are removed. " +
			"hunkIds are the existing aliases (h1, h2…). New patches (hunks) can be added only to walkthroughs from present_walkthrough. " +
			"summary is one short line on what changed. Pass review only to replace Cline's review notes. This changes no files.",
		inputSchema: {
			type: "object",
			properties: {
				walkthroughId: { type: "string" },
				summary: { type: "string" },
				title: { type: "string" },
				focus: { type: "string" },
				review: reviewSchema,
				chapters: {
					type: "array",
					maxItems: 8,
					items: {
						type: "object",
						properties: {
							title: { type: "string" },
							stops: {
								type: "array",
								items: {
									type: "object",
									properties: {
										id: { type: "string" },
										title: { type: "string" },
										prose: { type: "string" },
										hunkIds: { type: "array", items: { type: "string" } },
										hunks: {
											type: "array",
											items: {
												type: "object",
												properties: { path: { type: "string" }, patch: { type: "string" } },
												required: ["path", "patch"],
											},
										},
									},
								},
							},
						},
						required: ["title", "stops"],
					},
				},
			},
			required: ["walkthroughId", "summary"],
		},
		lifecycle: { emptyResponseCompletes: true },
		retryable: false,
		execute: async (input, context) => {
			if (!context.sessionId || !/^[a-zA-Z0-9_-]+$/.test(context.sessionId)) throw new Error("A thread session is required")
			if (typeof input?.walkthroughId !== "string") throw new Error("walkthroughId is required")
			const walk = await readStoredWalkthrough(context.sessionId, input.walkthroughId)
			const next = applyWalkthroughUpdate(walk, input)
			await writeStoredWalkthrough(next)
			return JSON.stringify({
				walkthroughReady: updatedReady(next),
				message:
					"The walkthrough is updated in place and the user sees what changed. Finish the turn with one short sentence and do not repeat its content.",
			})
		},
	})
}
