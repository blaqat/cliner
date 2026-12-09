import { describe, expect, it } from "vitest"
import { findDuplicates, itemName, placeOf } from "./duplicateNames"

describe("duplicateNames", () => {
	it("names a skill by its folder and a workflow or rule by its file", () => {
		expect(itemName("skill", "/h/.agents/skills/review/SKILL.md")).toBe("review")
		expect(itemName("workflow", "C:\\w\\.clinerules\\workflows\\deploy.md")).toBe("deploy")
		expect(itemName("rule", "/w/.clinerules/style.txt")).toBe("style")
	})

	it("says where each one lives", () => {
		expect(placeOf("skill", { path: "/w/.claude/skills/review/SKILL.md", isGlobal: false, enabled: true })).toBe(
			"Workspace .claude/skills",
		)
		expect(placeOf("workflow", { path: "/h/Documents/Cline/Workflows/deploy.md", isGlobal: true, enabled: true })).toBe(
			"Global Cline/Workflows",
		)
	})

	it("pairs items that share a name across places, ignoring case, and leaves the rest out", () => {
		const global = { path: "/h/.agents/skills/review/SKILL.md", isGlobal: true, enabled: true }
		const workspace = { path: "/w/.claude/skills/Review/SKILL.md", isGlobal: false, enabled: false }
		const alone = { path: "/w/.cline/skills/sql/SKILL.md", isGlobal: false, enabled: true }
		const found = findDuplicates("skill", [global, workspace, alone])
		expect(found.get(global.path)).toEqual([{ ...workspace, place: "Workspace .claude/skills" }])
		expect(found.get(workspace.path)).toEqual([{ ...global, place: "Global .agents/skills" }])
		expect(found.has(alone.path)).toBe(false)
	})

	it("pairs global and workspace automations by their name", () => {
		const workspace = { path: "/w/.clinerules/automations/review.md", isGlobal: false, enabled: true, name: "review" }
		const global = { path: "/h/.cline/automations/custom-file.md", isGlobal: true, enabled: true, name: "review" }
		const alone = { path: "/h/.cline/automations/ship.md", isGlobal: true, enabled: true, name: "ship" }
		const found = findDuplicates("automation", [workspace, global, alone])
		expect(found.get(workspace.path)).toEqual([{ ...global, place: "Global .cline/automations" }])
		expect(found.get(global.path)).toEqual([{ ...workspace, place: "Workspace .clinerules/automations" }])
		expect(found.has(alone.path)).toBe(false)
	})
})
