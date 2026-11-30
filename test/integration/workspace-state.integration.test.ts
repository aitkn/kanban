import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import type { WorkspaceStateConflictError } from "../../src/state/workspace-state";
import {
	getWorkspacesRootPath,
	listWorkspaceIndexEntries,
	loadWorkspaceContext,
	loadWorkspaceContextById,
	loadWorkspaceState,
	pruneWorkspaceSessions,
	removeWorkspaceIndexEntry,
	saveWorkspaceState,
} from "../../src/state/workspace-state";
import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

function createBoard(title: string): RuntimeBoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: [
					{
						id: "task-1",
						title: title,
						prompt: title,
						startInPlanMode: false,
						baseRef: "main",
						createdAt: Date.now(),
						updatedAt: Date.now(),
					},
				],
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

function createSessionSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "idle",
		agentId: null,
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: Date.now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

async function withTemporaryHome<T>(run: () => Promise<T>): Promise<T> {
	const { path: tempHome, cleanup } = createTempDir("kanban-home-");
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
	try {
		return await run();
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		cleanup();
	}
}

function initGitRepository(path: string): void {
	const init = spawnSync("git", ["init"], {
		cwd: path,
		stdio: "ignore",
		env: createGitTestEnv(),
	});
	if (init.status !== 0) {
		throw new Error(`Failed to initialize git repository at ${path}`);
	}
}

describe.sequential("workspace-state integration", () => {
	it("persists revision numbers and rejects stale writes", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-workspace-");
			try {
				const workspacePath = join(sandboxRoot, "project-a");
				mkdirSync(workspacePath, { recursive: true });
				initGitRepository(workspacePath);

				const initial = await loadWorkspaceState(workspacePath);
				expect(initial.revision).toBe(0);

				const firstSave = await saveWorkspaceState(workspacePath, {
					board: createBoard("Task One"),
					sessions: {},
					expectedRevision: initial.revision,
				});
				expect(firstSave.revision).toBe(1);
				expect(firstSave.board.columns[0]?.cards[0]?.prompt).toBe("Task One");

				const secondSave = await saveWorkspaceState(workspacePath, {
					board: createBoard("Task Two"),
					sessions: {},
					expectedRevision: firstSave.revision,
				});
				expect(secondSave.revision).toBe(2);
				expect(secondSave.board.columns[0]?.cards[0]?.prompt).toBe("Task Two");

				await expect(
					saveWorkspaceState(workspacePath, {
						board: createBoard("Stale Task"),
						sessions: {},
						expectedRevision: firstSave.revision,
					}),
				).rejects.toMatchObject({
					name: "WorkspaceStateConflictError",
					currentRevision: secondSave.revision,
				} satisfies Partial<WorkspaceStateConflictError>);

				const loadedAfterConflict = await loadWorkspaceState(workspacePath);
				expect(loadedAfterConflict.revision).toBe(2);
				expect(loadedAfterConflict.board.columns[0]?.cards[0]?.prompt).toBe("Task Two");
			} finally {
				cleanup();
			}
		});
	});

	it("lists and removes workspace index entries across multiple projects", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-workspaces-");
			try {
				const workspaceAPath = join(sandboxRoot, "alpha");
				const workspaceBPath = join(sandboxRoot, "beta");
				mkdirSync(workspaceAPath, { recursive: true });
				mkdirSync(workspaceBPath, { recursive: true });
				initGitRepository(workspaceAPath);
				initGitRepository(workspaceBPath);

				const contextA = await loadWorkspaceContext(workspaceAPath);
				const contextB = await loadWorkspaceContext(workspaceBPath);

				const entries = await listWorkspaceIndexEntries();
				expect(entries).toHaveLength(2);
				expect(entries.map((entry) => entry.workspaceId).sort()).toEqual(
					[contextA.workspaceId, contextB.workspaceId].sort(),
				);

				expect(await loadWorkspaceContextById(contextA.workspaceId)).not.toBeNull();
				expect(await removeWorkspaceIndexEntry(contextA.workspaceId)).toBe(true);
				expect(await loadWorkspaceContextById(contextA.workspaceId)).toBeNull();
				expect(await removeWorkspaceIndexEntry(contextA.workspaceId)).toBe(false);

				const entriesAfterRemoval = await listWorkspaceIndexEntries();
				expect(entriesAfterRemoval).toHaveLength(1);
				expect(entriesAfterRemoval[0]?.workspaceId).toBe(contextB.workspaceId);
			} finally {
				cleanup();
			}
		});
	});

	it("keeps all workspace index entries when projects are added concurrently", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-workspaces-concurrent-");
			try {
				const workspaceAPath = join(sandboxRoot, "alpha");
				const workspaceBPath = join(sandboxRoot, "beta");
				mkdirSync(workspaceAPath, { recursive: true });
				mkdirSync(workspaceBPath, { recursive: true });
				initGitRepository(workspaceAPath);
				initGitRepository(workspaceBPath);

				const [contextA, contextB] = await Promise.all([
					loadWorkspaceContext(workspaceAPath),
					loadWorkspaceContext(workspaceBPath),
				]);

				const entries = await listWorkspaceIndexEntries();
				expect(entries).toHaveLength(2);
				expect(entries.map((entry) => entry.workspaceId).sort()).toEqual(
					[contextA.workspaceId, contextB.workspaceId].sort(),
				);
			} finally {
				cleanup();
			}
		});
	});

	it("creates readable workspace ids from folder names with random suffix on collisions", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-workspace-id-format-");
			try {
				const workspaceAPath = join(sandboxRoot, "one", "vscrui");
				const workspaceBPath = join(sandboxRoot, "two", "vscrui");
				const workspaceCPath = join(sandboxRoot, "three", "My Cool Repo");
				mkdirSync(workspaceAPath, { recursive: true });
				mkdirSync(workspaceBPath, { recursive: true });
				mkdirSync(workspaceCPath, { recursive: true });
				initGitRepository(workspaceAPath);
				initGitRepository(workspaceBPath);
				initGitRepository(workspaceCPath);

				const contextA = await loadWorkspaceContext(workspaceAPath);
				const contextB = await loadWorkspaceContext(workspaceBPath);
				const contextC = await loadWorkspaceContext(workspaceCPath);

				expect(contextA.workspaceId).toBe("vscrui");
				expect(contextB.workspaceId).toMatch(/^vscrui-[a-z0-9]{4}$/);
				expect(contextB.workspaceId).not.toBe(contextA.workspaceId);
				expect(contextC.workspaceId).toBe("my-cool-repo");

				const contextAAgain = await loadWorkspaceContext(workspaceAPath);
				expect(contextAAgain.workspaceId).toBe(contextA.workspaceId);
			} finally {
				cleanup();
			}
		});
	});

	it("can require an existing project without auto-creating workspace entries", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-workspace-autocreate-");
			try {
				const workspacePath = join(sandboxRoot, "gamma");
				mkdirSync(workspacePath, { recursive: true });
				initGitRepository(workspacePath);

				await expect(
					loadWorkspaceContext(workspacePath, {
						autoCreateIfMissing: false,
					}),
				).rejects.toThrow("is not added to Kanban yet");

				const created = await loadWorkspaceContext(workspacePath);
				expect(created.repoPath).toBeTruthy();

				const existing = await loadWorkspaceContext(workspacePath, {
					autoCreateIfMissing: false,
				});
				expect(existing.workspaceId).toBe(created.workspaceId);
			} finally {
				cleanup();
			}
		});
	});

	// sked fork: links made before cards kept dependsOn are recorded when the board is read.
	it("backfills dependsOn from live links in a board saved before the field existed", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-depends-on-backfill-");
			try {
				const workspacePath = join(sandboxRoot, "project-legacy-links");
				mkdirSync(workspacePath, { recursive: true });
				initGitRepository(workspacePath);

				const context = await loadWorkspaceContext(workspacePath);
				mkdirSync(context.statePath, { recursive: true });
				const card = (id: string) => ({
					id,
					prompt: `Task ${id}`,
					startInPlanMode: false,
					baseRef: "main",
					createdAt: 1,
					updatedAt: 1,
				});
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify({
						columns: [
							{ id: "backlog", title: "Backlog", cards: [card("waiting")] },
							{ id: "in_progress", title: "In Progress", cards: [card("prereq")] },
							{ id: "review", title: "Review", cards: [] },
							{ id: "trash", title: "Done", cards: [] },
						],
						dependencies: [{ id: "dep-1", fromTaskId: "waiting", toTaskId: "prereq", createdAt: 1 }],
					}),
					"utf8",
				);

				const loaded = await loadWorkspaceState(workspacePath);

				expect(loaded.revision).toBe(0);
				expect(loaded.board.columns[0]?.cards[0]?.dependsOn).toEqual([{ taskId: "prereq" }]);
				expect(loaded.board.columns[1]?.cards[0]?.dependsOn).toBeUndefined();
				expect(loaded.board.dependencies).toEqual([
					expect.objectContaining({ fromTaskId: "waiting", toTaskId: "prereq" }),
				]);
			} finally {
				cleanup();
			}
		});
	});

	it("fails loudly when persisted board data is malformed", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-malformed-board-");
			try {
				const workspacePath = join(sandboxRoot, "project-bad-board");
				mkdirSync(workspacePath, { recursive: true });
				initGitRepository(workspacePath);

				const context = await loadWorkspaceContext(workspacePath);
				mkdirSync(context.statePath, { recursive: true });
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify(
						{
							columns: [
								{
									id: "backlog",
									title: "Backlog",
									cards: [
										{
											prompt: "Missing ID and baseRef",
											startInPlanMode: false,
											createdAt: Date.now(),
											updatedAt: Date.now(),
										},
									],
								},
								{ id: "in_progress", title: "In Progress", cards: [] },
								{ id: "review", title: "Review", cards: [] },
								{ id: "trash", title: "Done", cards: [] },
							],
						},
						null,
						2,
					),
					"utf8",
				);

				await expect(loadWorkspaceState(workspacePath)).rejects.toThrow("board.json");
				await expect(loadWorkspaceState(workspacePath)).rejects.toThrow(/id|baseRef/);
			} finally {
				cleanup();
			}
		});
	});

	it("fails loudly when persisted sessions include unknown states", async () => {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-malformed-sessions-");
			try {
				const workspacePath = join(sandboxRoot, "project-bad-sessions");
				mkdirSync(workspacePath, { recursive: true });
				initGitRepository(workspacePath);

				const context = await loadWorkspaceContext(workspacePath);
				mkdirSync(context.statePath, { recursive: true });
				writeFileSync(
					join(context.statePath, "board.json"),
					JSON.stringify(createBoard("Valid board"), null, 2),
					"utf8",
				);
				writeFileSync(
					join(context.statePath, "sessions.json"),
					JSON.stringify(
						{
							"task-1": {
								...createSessionSummary("task-1"),
								state: "not-a-valid-state",
							},
						},
						null,
						2,
					),
					"utf8",
				);

				await expect(loadWorkspaceState(workspacePath)).rejects.toThrow("sessions.json");
				await expect(loadWorkspaceState(workspacePath)).rejects.toThrow("state");
			} finally {
				cleanup();
			}
		});
	});

	it("fails loudly when persisted workspace index data is malformed", async () => {
		await withTemporaryHome(async () => {
			mkdirSync(getWorkspacesRootPath(), { recursive: true });
			writeFileSync(
				join(getWorkspacesRootPath(), "index.json"),
				JSON.stringify(
					{
						version: 1,
						entries: {
							"workspace-a": {
								workspaceId: "workspace-a",
							},
						},
						repoPathToId: {},
					},
					null,
					2,
				),
				"utf8",
			);

			await expect(listWorkspaceIndexEntries()).rejects.toThrow("index.json");
			await expect(listWorkspaceIndexEntries()).rejects.toThrow("repoPath");
		});
	});
});

// sked fork: sessions.json holds only its own project's sessions (sked_ai#7635).
describe.sequential("sked fork: sessions.json is scoped to its project", () => {
	async function withProject(
		run: (project: { repoPath: string; workspaceId: string; sessionsPath: string }) => Promise<void>,
	): Promise<void> {
		await withTemporaryHome(async () => {
			const { path: sandboxRoot, cleanup } = createTempDir("kanban-sessions-scope-");
			try {
				const repoDirectory = join(sandboxRoot, "alpha");
				mkdirSync(repoDirectory, { recursive: true });
				initGitRepository(repoDirectory);
				const context = await loadWorkspaceContext(repoDirectory);
				mkdirSync(context.statePath, { recursive: true });
				await run({
					repoPath: context.repoPath,
					workspaceId: context.workspaceId,
					sessionsPath: join(context.statePath, "sessions.json"),
				});
			} finally {
				cleanup();
			}
		});
	}

	function sessionsOf(...taskIds: string[]): Record<string, RuntimeTaskSessionSummary> {
		return Object.fromEntries(taskIds.map((taskId) => [taskId, createSessionSummary(taskId)]));
	}

	function readIds(path: string): string[] {
		return Object.keys(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>).sort();
	}

	it("a save drops the sessions of other projects and of deleted cards", async () => {
		await withProject(async ({ repoPath, sessionsPath }) => {
			const saved = await saveWorkspaceState(repoPath, {
				board: createBoard("Task"),
				sessions: sessionsOf(
					"task-1",
					"deleted-card",
					"__home_agent__:alpha:claude",
					"__home_agent__:beta:claude",
					"__detail_terminal__:task-1",
					"__detail_terminal__:deleted-card",
				),
			});

			const expected = ["__detail_terminal__:task-1", "__home_agent__:alpha:claude", "task-1"];
			expect(readIds(sessionsPath)).toEqual(expected);
			expect(Object.keys(saved.sessions).sort()).toEqual(expected);
		});
	});

	it("a save stays bounded as cards are created and deleted", async () => {
		await withProject(async ({ repoPath, sessionsPath }) => {
			let sessions: Record<string, RuntimeTaskSessionSummary> = {};
			for (let round = 0; round < 5; round += 1) {
				const board = createBoard("Task");
				const card = board.columns[0]?.cards[0];
				if (!card) {
					throw new Error("Expected a card.");
				}
				card.id = `card-${round}`;
				sessions = { ...sessions, ...sessionsOf(card.id) };
				await saveWorkspaceState(repoPath, { board, sessions });
			}
			expect(readIds(sessionsPath)).toEqual(["card-4"]);
		});
	});

	it("a save keeps a live session whose card is gone", async () => {
		await withProject(async ({ repoPath, sessionsPath }) => {
			await saveWorkspaceState(
				repoPath,
				{ board: createBoard("Task"), sessions: sessionsOf("task-1", "live-orphan", "dead-orphan") },
				{ liveTaskIds: ["live-orphan"] },
			);
			expect(readIds(sessionsPath)).toEqual(["live-orphan", "task-1"]);
		});
	});

	it("pruning cleans a bloated file under the same revision, and keeps every protected session", async () => {
		await withProject(async ({ repoPath, workspaceId, sessionsPath }) => {
			await saveWorkspaceState(repoPath, { board: createBoard("Task"), sessions: {} });
			const bloated = sessionsOf("task-1", "live-orphan", "foreign-1", "foreign-2", "__home_agent__:beta:claude");
			writeFileSync(sessionsPath, JSON.stringify(bloated), "utf8");

			const prune = () => pruneWorkspaceSessions({ workspaceId, repoPath, liveTaskIds: ["live-orphan"] });

			expect(await prune()).toBe(3);
			expect(readIds(sessionsPath)).toEqual(["live-orphan", "task-1"]);
			const state = await loadWorkspaceState(repoPath);
			expect(state.revision).toBe(1);
			expect(state.sessions["task-1"]).toEqual(bloated["task-1"]);

			expect(await prune()).toBe(0);
		});
	});

	it("pruning creates no directory for a project that has no saved state", async () => {
		await withProject(async ({ repoPath, workspaceId, sessionsPath }) => {
			rmdirSync(dirname(sessionsPath));
			expect(await pruneWorkspaceSessions({ workspaceId, repoPath, liveTaskIds: [] })).toBe(0);
			expect(existsSync(dirname(sessionsPath))).toBe(false);
		});
	});

	it("pruning leaves the file alone when there is no board to say whose sessions they are", async () => {
		await withProject(async ({ repoPath, workspaceId, sessionsPath }) => {
			writeFileSync(sessionsPath, JSON.stringify(sessionsOf("task-1")), "utf8");
			expect(await pruneWorkspaceSessions({ workspaceId, repoPath, liveTaskIds: [] })).toBe(0);
			expect(readIds(sessionsPath)).toEqual(["task-1"]);
		});
	});

	it("pruning writes nothing when there is nothing to remove", async () => {
		await withProject(async ({ repoPath, workspaceId, sessionsPath }) => {
			const boardPath = join(dirname(sessionsPath), "board.json");
			writeFileSync(boardPath, JSON.stringify(createBoard("Task")), "utf8");
			const prune = () => pruneWorkspaceSessions({ workspaceId, repoPath, liveTaskIds: [] });

			expect(await prune()).toBe(0);
			expect(existsSync(sessionsPath)).toBe(false);

			const unformatted = JSON.stringify(sessionsOf("task-1"));
			writeFileSync(sessionsPath, unformatted, "utf8");
			expect(await prune()).toBe(0);
			expect(readFileSync(sessionsPath, "utf8")).toBe(unformatted);
		});
	});
});
