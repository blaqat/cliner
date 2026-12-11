import { execFileSync } from "node:child_process"
import { existsSync, promises as fs } from "node:fs"
import path from "node:path"
import { ThreadWorktreeManager } from "./thread-worktree-manager"

export const mmPath = process.env.CLINE_TEST_MM_PATH ?? ""
export const hasRealMm = Boolean(mmPath && existsSync(mmPath))

const FAKE_MM_MODULES_SCRIPT = `const fs = require("node:fs");
const path = require("node:path");
const fail = (code, message, configFile) => {
	process.stdout.write(JSON.stringify({ error: { code, message, ...(configFile ? { configFile } : {}) } }));
	process.exit(1);
};
if (process.argv[2] !== "modules" || !process.argv.includes("--json")) {
	fail("UNSUPPORTED", "Fake mm only implements modules --json");
}
let dir = process.cwd();
let configFile;
while (true) {
	for (const name of [".mm.json", ".mmrc"]) {
		const candidate = path.join(dir, name);
		if (fs.existsSync(candidate)) {
			configFile = candidate;
			break;
		}
	}
	if (configFile) break;
	const parent = path.dirname(dir);
	if (parent === dir) fail("NO_CONFIG", "No mm configuration found");
	dir = parent;
}
const raw = fs.readFileSync(configFile, "utf8");
const base = path.basename(configFile);
let entries;
if (base === ".mm.json" || /^[{\\[]/.test(raw.trim())) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		fail("INVALID_CONFIG", \`\${base} is not valid JSON\`, configFile);
	}
	entries = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.modules) ? parsed.modules : null;
	if (!entries) fail("INVALID_CONFIG", \`\${base} must list modules\`, configFile);
} else {
	entries = raw.split(/\\r?\\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}
const modules = entries.map((entry) => {
	const relativePath = typeof entry === "string" ? entry : entry.path;
	const name = typeof entry === "string" ? path.basename(relativePath) : entry.name || path.basename(relativePath);
	return {
		name,
		relativePath,
		absolutePath: path.resolve(dir, relativePath),
		isolateFolder: path.basename(relativePath),
	};
});
process.stdout.write(JSON.stringify({
	root: dir,
	configFile,
	isolatesRoot: path.join(dir, "isolates"),
	modules,
}));
`

/** Writes a self-contained stub implementing `mm modules --json` for discovery tests. */
export async function writeFakeMmModulesScript(dir: string): Promise<string> {
	const scriptPath = path.join(dir, "fake-mm.cjs")
	await fs.writeFile(scriptPath, FAKE_MM_MODULES_SCRIPT)
	return scriptPath
}

/** All callers supply a newly allocated temporary directory. */
export async function worktreeProject(temp: string, mode: "git" | "mm") {
	const workspace = path.join(await fs.realpath(temp), "workspace")
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
	for (const module of mode === "mm" ? ["api", "web"] : [""]) {
		const dir = path.join(workspace, module)
		await fs.mkdir(dir, { recursive: true })
		git(dir, "init", "-b", "main")
		git(dir, "config", "user.name", "Worktree test")
		git(dir, "config", "user.email", "test@example.invalid")
		await fs.writeFile(path.join(dir, "file.txt"), "base\n")
		git(dir, "add", ".")
		git(dir, "commit", "-m", "base")
	}
	if (mode === "mm") await fs.writeFile(path.join(workspace, ".mmrc"), "api\nweb\n")
	const storage = path.join(temp, "storage")
	const manager = new ThreadWorktreeManager(storage)
	await manager.configure({ mode: "git", mmPath: mode === "mm" ? mmPath : "", nodePath: "node" })
	return { workspace, storage, manager }
}
