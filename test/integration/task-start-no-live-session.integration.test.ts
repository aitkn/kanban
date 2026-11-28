// sked fork: `kanban task start` on an In Progress card with no live session, against a real runtime and
// the CLI. A runtime restart reloads every summary from sessions.json as it was saved, so a card can say
// "running" with no process behind it; `task start` trusted that and printed "already in progress"
// without starting anything (sked_ai, card 4fe16). The agent is a stand-in `claude` on PATH.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionSummary,
} from "../../src/core/api-contract";
import { loadWorkspaceContext, saveWorkspaceState } from "../../src/state/workspace-state";
import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

const requireFromHere = createRequire(import.meta.url);

function runGit(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env: createGitTestEnv() });
	if (result.status !== 0) {
		throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
	}
	return result.stdout.trim();
}

function createRepository(root: string, name: string): string {
	const path = join(root, name);
	mkdirSync(path, { recursive: true });
	runGit(path, ["init", "-q"]);
	runGit(path, ["checkout", "-q", "-B", "main"]);
	writeFileSync(join(path, "README.md"), `# ${name}\n`, "utf8");
	runGit(path, ["add", "."]);
	runGit(path, ["commit", "-qm", "init"]);
	return path;
}

function card(id: string): RuntimeBoardCard {
	return {
		id,
		title: `Task ${id}`,
		prompt: `Task ${id}`,
		startInPlanMode: false,
		agentId: "claude",
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function staleRunningSummary(taskId: string, workspacePath: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "claude",
		workspacePath,
		pid: 999_999,
		startedAt: 2,
		updatedAt: 2,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
	};
}

function board(
	cards: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>,
	dependencies: RuntimeBoardData["dependencies"] = [],
): RuntimeBoardData {
	const columns: Array<{ id: RuntimeBoardColumnId; title: string }> = [
		{ id: "backlog", title: "Backlog" },
		{ id: "in_progress", title: "In Progress" },
		{ id: "review", title: "Review" },
		{ id: "trash", title: "Done" },
	];
	return { columns: columns.map((column) => ({ ...column, cards: cards[column.id] ?? [] })), dependencies };
}

async function getAvailablePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
	const address = server.address();
	await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
	if (!address || typeof address !== "object") {
		throw new Error("Could not allocate a test port.");
	}
	return address.port;
}

function spawnCli(args: string[], cwd: string, env: NodeJS.ProcessEnv, extra: { ipc?: boolean } = {}): ChildProcess {
	return spawn(
		process.execPath,
		[
			...(extra.ipc ? ["--require", resolve(process.cwd(), "test/integration/shutdown-ipc-hook.cjs")] : []),
			"--import",
			pathToFileURL(requireFromHere.resolve("tsx")).href,
			resolve(process.cwd(), "src/cli.ts"),
			...args,
		],
		{ cwd, env, stdio: extra.ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"] },
	);
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (child.exitCode !== null) {
		return true;
	}
	return await new Promise<boolean>((resolveExit) => {
		const timeoutId = setTimeout(() => resolveExit(false), timeoutMs);
		child.once("exit", () => {
			clearTimeout(timeoutId);
			resolveExit(true);
		});
	});
}

async function waitForServerStart(child: ChildProcess): Promise<void> {
	let output = "";
	await new Promise<void>((resolveStart, rejectStart) => {
		const timeoutId = setTimeout(() => rejectStart(new Error(`Server did not start:\n${output}`)), 20_000);
		const onData = (chunk: Buffer) => {
			output += chunk.toString();
			if (output.includes("Cline Kanban running at ")) {
				clearTimeout(timeoutId);
				resolveStart();
			}
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.once("exit", () => rejectStart(new Error(`Server exited before startup:\n${output}`)));
	});
}

interface CliResult {
	exitCode: number | null;
	json: Record<string, unknown>;
}

async function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<CliResult> {
	const child = spawnCli(args, cwd, env);
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	if (!(await waitForExit(child, 30_000))) {
		child.kill("SIGKILL");
		throw new Error(`kanban ${args.join(" ")} did not exit.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
	}
	try {
		return { exitCode: child.exitCode, json: JSON.parse(stdout) as Record<string, unknown> };
	} catch {
		throw new Error(`kanban ${args.join(" ")} printed no JSON.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
	}
}

/** Runs `run` with HOME pointing at `home`, so the in-process board helpers use the sandbox. */
async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		return await run();
	} finally {
		process.env.HOME = previousHome;
		process.env.USERPROFILE = previousUserProfile;
	}
}

interface ListedTask {
	id: string;
	column: string;
	session: { state: string; pid: number | null } | null;
}

describe.sequential("sked fork: task start on an In Progress card with no live session", () => {
	it("starts the session, says so, and is a no-op only while a session is running", { timeout: 120_000 }, async () => {
		const { path: home, cleanup: cleanupHome } = createTempDir("kanban-home-start-");
		const { path: root, cleanup: cleanupRoot } = createTempDir("kanban-start-");
		try {
			const repoPath = createRepository(root, "skedai-web");
			await withHome(home, async () => {
				await loadWorkspaceContext(repoPath);
				await saveWorkspaceState(repoPath, {
					board: board({ in_progress: [card("stale"), card("never")] }),
					sessions: { stale: staleRunningSummary("stale", join(home, ".cline", "worktrees", "stale")) },
				});
			});

			const binDir = join(root, "bin");
			mkdirSync(binDir);
			writeFileSync(join(binDir, "claude"), "#!/bin/sh\nexec sleep 600\n", "utf8");
			chmodSync(join(binDir, "claude"), 0o755);

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: home,
				USERPROFILE: home,
				KANBAN_RUNTIME_PORT: port,
				KANBAN_PTY_HOST: "0",
				KANBAN_TASK_START_SELF_CHECK: "0",
				PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
			});
			for (const key of Object.keys(env)) {
				if (key.startsWith("KANBAN_HOOK_")) {
					delete env[key];
				}
			}

			const server = spawnCli(["--no-open"], repoPath, env, { ipc: true });
			try {
				await waitForServerStart(server);
				const listTasks = async () =>
					(await runCli(["task", "list", "--project-path", repoPath], repoPath, env)).json.tasks as ListedTask[];
				expect((await listTasks()).find((task) => task.id === "stale")?.session).toMatchObject({
					state: "running",
					pid: 999_999,
				});

				for (const taskId of ["stale", "never"]) {
					const startedNow = await runCli(
						["task", "start", "--task-id", taskId, "--project-path", repoPath],
						repoPath,
						env,
					);
					expect(startedNow.exitCode).toBe(0);
					expect(startedNow.json).toMatchObject({
						ok: true,
						sessionStarted: true,
						task: { id: taskId, column: "in_progress" },
					});
					expect(String(startedNow.json.message ?? "")).not.toContain("already");
					const session = (await listTasks()).find((task) => task.id === taskId)?.session;
					expect(session?.state).toBe("running");
					expect(session?.pid).not.toBe(999_999);
					expect(existsSync(join(home, ".cline", "worktrees", taskId))).toBe(true);
					expect(readdirSync(join(home, ".cline", "worktrees", taskId))).toHaveLength(1);
				}

				const pidBefore = (await listTasks()).find((task) => task.id === "stale")?.session?.pid;
				const again = await runCli(
					["task", "start", "--task-id", "stale", "--project-path", repoPath],
					repoPath,
					env,
				);
				expect(again.exitCode).toBe(0);
				expect(again.json).toMatchObject({ ok: true, sessionStarted: false });
				expect(String(again.json.message)).toContain("already running");
				expect((await listTasks()).find((task) => task.id === "stale")?.session?.pid).toBe(pidBefore);
			} finally {
				if (server.connected) {
					server.send({ type: "kanban.shutdown" });
				} else {
					server.kill("SIGINT");
				}
				if (!(await waitForExit(server, 10_000))) {
					server.kill("SIGKILL");
					await waitForExit(server, 5_000);
				}
			}
		} finally {
			cleanupRoot();
			cleanupHome();
		}
	});
});
