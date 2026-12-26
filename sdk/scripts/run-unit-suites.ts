import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const suites = [
	["@cline/agents", "test"],
	["@cline/llms", "test"],
	["@cline/core", "test:unit"],
	["@cline/cli", "test:unit"],
	["@cline/cline-hub", "test"],
	["@cline/vscode", "test"],
] as const;

const root = join(import.meta.dir, "..", "..");
const isWindows = process.platform === "win32";

function signalGroup(pid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
			console.error(`[unit] Could not send ${signal} to group ${pid}:`, error);
		}
	}
}

async function stopSuite(child: ChildProcess, signal: NodeJS.Signals) {
	const pid = child.pid;
	if (pid === undefined) return;

	if (isWindows) {
		const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
			stdio: "ignore",
		});
		await new Promise<void>((resolve) => {
			taskkill.on("error", () => child.kill(signal));
			taskkill.once("close", () => resolve());
		});
		return;
	}

	// Bun launches a script shell and the test runner may fork workers of its own.
	// Signal the whole group, even when the suite's launcher has already exited.
	signalGroup(pid, signal);
	await setTimeout(1000);
	signalGroup(pid, "SIGKILL");
}

async function runSuites(concurrency: number) {
	const queue = [...suites];
	const active = new Set<ChildProcess>();
	let exitCode = 0;
	let cleanup: Promise<unknown> | undefined;

	function stop(code: number, signal: NodeJS.Signals = "SIGTERM") {
		if (exitCode !== 0) return;
		exitCode = code;
		cleanup = Promise.all([...active].map((child) => stopSuite(child, signal)));
	}

	async function worker() {
		while (exitCode === 0) {
			const suite = queue.shift();
			if (!suite) return;
			const [workspace, script] = suite;
			console.log(`[unit] Starting ${workspace} ${script}`);

			const child = spawn(process.execPath, ["-F", workspace, script], {
				cwd: root,
				detached: !isWindows,
				stdio: ["ignore", "inherit", "inherit"],
			});
			active.add(child);
			await new Promise<void>((resolve) => {
				child.once("error", (error) => {
					console.error(`[unit] Could not start ${workspace}:`, error);
					stop(1);
				});
				child.once("close", (code, signal) => {
					if (exitCode === 0) {
						if (code === 0) {
							console.log(`[unit] Passed ${workspace}`);
						} else {
							console.error(
								`[unit] Failed ${workspace} (${signal ?? `exit ${code}`})`,
							);
							stop(code ?? 1);
						}
					}
					active.delete(child);
					resolve();
				});
			});
		}
	}

	const onInterrupt = () => stop(130, "SIGINT");
	const onTerminate = () => stop(143);
	process.on("SIGINT", onInterrupt);
	process.on("SIGTERM", onTerminate);
	try {
		await Promise.all(Array.from({ length: concurrency }, worker));
		await cleanup;
	} finally {
		process.off("SIGINT", onInterrupt);
		process.off("SIGTERM", onTerminate);
	}
	return exitCode;
}

const concurrency = Number(process.env.CLINER_UNIT_CONCURRENCY ?? "2");
if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
	console.error("CLINER_UNIT_CONCURRENCY must be a positive integer.");
	process.exitCode = 1;
} else {
	process.exitCode = await runSuites(Math.min(concurrency, suites.length));
}
