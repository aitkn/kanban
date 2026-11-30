// sked fork: `kanban task link` on cards that are already running, against a real runtime and the CLI.
// A running card's agent often finds out mid-work that it depends on another card. Upstream refused the
// link unless one card was in Backlog, and with exactly one Backlog card it made that card the waiting
// one, which is the opposite of `--task-id <running> --linked-task-id <backlog>`.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardCard, RuntimeBoardColumnId, RuntimeBoardData } from "../../src/core/api-contract";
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

function board(cards: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>): RuntimeBoardData {
	const columns: Array<{ id: RuntimeBoardColumnId; title: string }> = [
		{ id: "backlog", title: "Backlog" },
		{ id: "in_progress", title: "In Progress" },
		{ id: "review", title: "Review" },
		{ id: "trash", title: "Done" },
	];
	return { columns: columns.map((column) => ({ ...column, cards: cards[column.id] ?? [] })), dependencies: [] };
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
	dependsOn: Array<{ taskId: string; ref: string }>;
}

interface ListedDependency {
	backlogTaskId: string;
	linkedTaskId: string;
}

describe.sequential("sked fork: task link on cards that are already running", () => {
	it(
		"keeps the caller's order in any column, auto-starts only a Backlog waiter, and unlinks",
		{ timeout: 120_000 },
		async () => {
			const { path: home, cleanup: cleanupHome } = createTempDir("kanban-home-link-");
			const { path: root, cleanup: cleanupRoot } = createTempDir("kanban-link-");
			try {
				const repoPath = createRepository(root, "skedai-web");
				await withHome(home, async () => {
					await loadWorkspaceContext(repoPath);
					await saveWorkspaceState(repoPath, {
						board: board({
							backlog: [card("back1"), card("back2")],
							in_progress: [card("run01")],
							review: [card("rev01")],
							trash: [card("done1")],
						}),
						sessions: {},
					});
				});

				const port = String(await getAvailablePort());
				const env = createGitTestEnv({
					HOME: home,
					USERPROFILE: home,
					KANBAN_RUNTIME_PORT: port,
					KANBAN_PTY_HOST: "0",
					KANBAN_TASK_START_SELF_CHECK: "0",
				});
				for (const key of Object.keys(env)) {
					if (key.startsWith("KANBAN_HOOK_")) {
						delete env[key];
					}
				}

				const server = spawnCli(["--no-open"], repoPath, env, { ipc: true });
				try {
					await waitForServerStart(server);
					const kanban = async (...args: string[]) =>
						await runCli(["task", ...args, "--project-path", repoPath], repoPath, env);
					const listBoard = async () => {
						const { json } = await kanban("list");
						return {
							tasks: json.tasks as ListedTask[],
							dependencies: json.dependencies as ListedDependency[],
						};
					};
					const dependsOnOf = async (taskId: string) =>
						(await listBoard()).tasks.find((task) => task.id === taskId)?.dependsOn.map((ref) => ref.taskId);

					// In Progress waits on Backlog: upstream made the Backlog card wait instead.
					const runningOnBacklog = await kanban("link", "--task-id", "run01", "--linked-task-id", "back1");
					expect(runningOnBacklog.exitCode).toBe(0);
					expect(runningOnBacklog.json).toEqual({
						ok: true,
						workspacePath: repoPath,
						taskId: "run01",
						dependsOn: { taskId: "back1", ref: "back1", column: "backlog" },
						dependency: null,
					});

					// Review waits on In Progress: upstream refused it (no Backlog card).
					const reviewOnRunning = await kanban("link", "--task-id", "rev01", "--linked-task-id", "run01");
					expect(reviewOnRunning.exitCode).toBe(0);
					expect(reviewOnRunning.json).toMatchObject({
						ok: true,
						taskId: "rev01",
						dependsOn: { taskId: "run01", column: "in_progress" },
						dependency: null,
					});

					// A Backlog waiter still gets the live link that auto-starts it.
					const backlogOnRunning = await kanban("link", "--task-id", "back2", "--linked-task-id", "run01");
					expect(backlogOnRunning.exitCode).toBe(0);
					expect(backlogOnRunning.json).toMatchObject({
						ok: true,
						taskId: "back2",
						dependsOn: { taskId: "run01", column: "in_progress" },
						dependency: {
							backlogTaskId: "back2",
							backlogTaskColumn: "backlog",
							linkedTaskId: "run01",
							linkedTaskColumn: "in_progress",
						},
					});

					const duplicate = await kanban("link", "--task-id", "run01", "--linked-task-id", "back1");
					expect(duplicate.exitCode).toBe(1);
					expect(duplicate.json).toMatchObject({ ok: false });
					expect(String(duplicate.json.error)).toContain("These tasks are already linked.");
					const withDone = await kanban("link", "--task-id", "run01", "--linked-task-id", "done1");
					expect(withDone.exitCode).toBe(1);
					expect(String(withDone.json.error)).toContain("Links cannot include done tasks.");

					const linked = await listBoard();
					expect(linked.tasks.find((task) => task.id === "run01")?.dependsOn).toEqual([
						{ taskId: "back1", ref: "back1" },
					]);
					expect(await dependsOnOf("rev01")).toEqual(["run01"]);
					expect(await dependsOnOf("back1")).toEqual([]);
					expect(await dependsOnOf("back2")).toEqual(["run01"]);
					expect(linked.dependencies).toEqual([
						expect.objectContaining({ backlogTaskId: "back2", linkedTaskId: "run01" }),
					]);

					// Unchanged: a Backlog card with an open prerequisite is refused.
					const blockedStart = await kanban("start", "--task-id", "back2");
					expect(blockedStart.exitCode).toBe(1);
					expect(blockedStart.json).toMatchObject({
						ok: false,
						openPrerequisites: [{ taskId: "run01", column: "in_progress" }],
					});

					const unlinked = await kanban("unlink", "--task-id", "run01", "--linked-task-id", "back1");
					expect(unlinked.exitCode).toBe(0);
					expect(unlinked.json).toMatchObject({ ok: true, unlinked: { taskId: "run01", linkedTaskId: "back1" } });
					expect(await dependsOnOf("run01")).toEqual([]);
					expect(await dependsOnOf("rev01")).toEqual(["run01"]);
					expect((await listBoard()).dependencies).toHaveLength(1);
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
		},
	);
});
