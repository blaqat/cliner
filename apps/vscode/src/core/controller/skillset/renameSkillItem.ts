import type { RenameSkillItemRequest } from "@shared/proto/cline/skillset"
import { SkillsetJson } from "@shared/proto/cline/skillset"
import { renameItem } from "@/sdk/skills/skillset-handlers"
import type { Controller } from ".."

/** Rename… on a skill, workflow or rule that shares its name with one elsewhere. */
export async function renameSkillItem(controller: Controller, request: RenameSkillItemRequest): Promise<SkillsetJson> {
	const result = await renameItem(controller, {
		kind: request.kind,
		path: request.path,
		isGlobal: request.isGlobal,
		enabled: request.enabled,
		name: request.name,
	})
	return SkillsetJson.create({ json: JSON.stringify(result) })
}
