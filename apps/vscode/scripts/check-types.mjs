import { createRequire } from "node:module"
import path from "node:path"

const require = createRequire(import.meta.url)
const vscodeDir = path.resolve(import.meta.dirname, "..")
const useTsc = process.argv.includes("--tsc") || ["true", "1"].includes(process.env.CI)
const compilerPackage = useTsc ? "typescript" : "typescript-7"
// Resolve the compiler directly so the TS 7 alias never needs to own the `tsc` bin link.
const compiler = path.join(path.dirname(require.resolve(`${compilerPackage}/package.json`)), "bin", "tsc")

const protos = Bun.spawn([process.execPath, "run", "protos"], {
	cwd: vscodeDir,
	stdout: "inherit",
	stderr: "inherit",
})
const protoStatus = await protos.exited
if (protoStatus !== 0) {
	process.exit(protoStatus)
}

// TS 7 defaults to an empty `types` list. The extension relies on the ambient types in its typeRoots.
const mainTypes = useTsc ? [] : ["--types", "*"]
const passes = [
	{ name: "extension", cwd: vscodeDir, args: ["-p", "tsconfig.json", ...mainTypes] },
	{ name: "compatibility", cwd: vscodeDir, args: ["-p", "tsconfig.vscode-compat.json"] },
	{ name: "webview", cwd: path.join(vscodeDir, "webview-ui"), args: ["-p", "tsconfig.app.json"] },
]

console.log(`Checking extension, compatibility, and webview types with TypeScript ${useTsc ? "5" : "7"}...`)
const results = await Promise.all(
	passes.map(async ({ name, cwd, args }) => {
		const check = Bun.spawn(["node", compiler, "--noEmit", ...args], {
			cwd,
			stdout: "inherit",
			stderr: "inherit",
		})
		const status = await check.exited
		if (status !== 0) {
			console.error(`TypeScript ${name} check failed (exit ${status}).`)
		}
		return status
	}),
)

process.exitCode = results.find((status) => status !== 0) ?? 0
