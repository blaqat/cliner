import { useState } from "react"
import { InlineNotice } from "@/components/common/InlineNotice"
import { Button } from "@/components/ui/button"
import { useReducedMotionPreference } from "@/hooks/useReducedMotionPreference"
import { pickSkillset } from "./skillsetImport"

/**
 * Import skillset and Export skillset: one action bar at the bottom of Rules & workflows, the same on
 * every tab (a set can hold skills, workflows, rules, hooks and automations). Its line teaches the drop:
 * VS Code needs Shift held to drop files into a panel, and the panel can't hint during the drag.
 */
export function SkillsetToolbar({ onExport, onImported }: { onExport: () => void; onImported: (setId: string) => void }) {
	const still = useReducedMotionPreference()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string>()
	const importSet = async () => {
		setBusy(true)
		setError(undefined)
		try {
			const result = await pickSkillset(still)
			if (result.set) onImported(result.set.id)
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error))
		} finally {
			setBusy(false)
		}
	}
	return (
		<div
			className="flex-shrink-0 border-0 border-t border-solid border-(--vscode-panel-border) px-3 py-2"
			data-testid="skillset-toolbar">
			<div className="flex flex-wrap items-center justify-end gap-1.5">
				<Button disabled={busy} onClick={() => void importSet()} size="xs" variant="secondary">
					<span aria-hidden className="codicon codicon-cloud-download text-[12px]!" />
					Import skillset
				</Button>
				<Button onClick={onExport} size="xs" variant="secondary">
					<span aria-hidden className="codicon codicon-export text-[12px]!" />
					Export skillset
				</Button>
			</div>
			<p className="m-0 mt-1 text-right text-[11px] text-description">
				Got a <span className="font-mono">.skillset.zip</span>? Hold <kbd className="font-sans">Shift</kbd> and drop it
				anywhere on Cline.
			</p>
			{error && (
				<InlineNotice className="mt-1.5" tone="error">
					{error}
				</InlineNotice>
			)}
		</div>
	)
}
