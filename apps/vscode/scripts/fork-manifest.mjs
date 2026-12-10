export const FORK_NAME = "cliner"

/**
 * The manifest text with the fork's IDs, so it installs beside the Marketplace Cline: view and
 * container IDs ("claude-dev*") and command IDs ("cline.*"). A `when` clause's `cline.*` names
 * are context keys the code sets as `cline.*` (cline.webviewFocused, cline.paneCommand.*,
 * cline.isDevMode, …), not command IDs, so they keep their name; renamed, the clause is never true.
 */
export function renameForkIds(manifest) {
	return manifest.replaceAll("claude-dev", FORK_NAME).replace(/(?<!"when":\s*)"cline\./g, `"${FORK_NAME}.`)
}
