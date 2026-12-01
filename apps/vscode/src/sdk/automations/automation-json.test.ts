import type { AutomationDefinition } from "@shared/automations"
import { describe, expect, it } from "vitest"
import { parseAutomationFile, serializeAutomation } from "./automation-file"
import { ticketToPr } from "./automation-fixtures"
import { parseDefinitionJson } from "./automation-json"

/** Every field the builder can set, so a save from the webview can't drop one. */
function everyField(): AutomationDefinition {
	const base = ticketToPr()
	return {
		...base,
		costLimit: 2.5,
		keepNotes: true,
		output: "{{steps.research}}",
		steps: [
			...base.steps,
			{
				kind: "checkpoint",
				id: "check-research",
				title: "Check the research",
				question: "Anything to add?",
				choicesFrom: "",
				choices: ["Looks right"],
				replyTo: "research",
			},
		],
	}
}

describe("parseDefinitionJson", () => {
	it("keeps every field the builder sends, including the final output and an Ask you step's reply-to", () => {
		const definition = everyField()
		expect(parseDefinitionJson(JSON.stringify(definition))).toEqual(definition)
	})

	it("survives the save path: webview JSON, the readable file, and back", () => {
		const definition = everyField()
		const parsed = parseAutomationFile(serializeAutomation(parseDefinitionJson(JSON.stringify(definition))), "fallback")
		expect(parsed.errors).toEqual([])
		expect(parsed.definition).toEqual(definition)
	})
})
