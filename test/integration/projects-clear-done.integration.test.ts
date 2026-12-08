// sked fork: "Clear Done" on the "All projects" board, against real project boards on disk.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionSummary,
} from "../../src/core/api-contract";
import { type ClearDoneDependencies, clearDoneOnAllProjects } from "../../src/server/projects-clear-done";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceContext,
	loadWorkspaceState,
	mutateWorkspaceState,
	saveWorkspaceState,
} from "../../src/state/workspace-state";
import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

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

function createRepository(root: string, name: string): string {
	const path = join(root, name);
	mkdirSync(path, { recursive: true });
	const init = spawnSync("git", ["init"], { cwd: path, stdio: "ignore", env: createGitTestEnv() });
	if (init.status !== 0) {
		throw new Error(`Failed to initialize git repository at ${path}`);
	}
	return path;
}

function card(id: string, dependsOn?: RuntimeBoardCard["dependsOn"]): RuntimeBoardCard {
	return {
		id,
		title: `Title ${id}`,
		prompt: id,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...(dependsOn ? { dependsOn } : {}),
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

function session(taskId: string, state: RuntimeTaskSessionSummary["state"]): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId: "claude",
		workspacePath: null,
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function idsByColumn(projectBoard: RuntimeBoardData): Record<string, string[]> {
	return Object.fromEntries(projectBoard.columns.map((column) => [column.id, column.cards.map((item) => item.id)]));
}

describe.sequential("sked fork: Clear Done on every project", () => {
	it("deletes every project's Done cards, their sessions and worktrees, and nothing else", async () => {
		await withTemporaryHome(async () => {
			const { path: root, cleanup } = createTempDir("kanban-clear-done-");
			try {
				const webPath = createRepository(root, "skedai-web");
				const dbPath = createRepository(root, "skedai-db");
				const emptyPath = createRepository(root, "skedai-empty");
				const web = await loadWorkspaceContext(webPath);
				const db = await loadWorkspaceContext(dbPath);
				const empty = await loadWorkspaceContext(emptyPath);
				await saveWorkspaceState(webPath, {
					// webBack waits on webDone: clearing webDone keeps its permanent dependsOn record.
					board: board({
						backlog: [card("webBack", [{ taskId: "webDone" }])],
						in_progress: [card("webGone"), card("webStale")],
						trash: [card("webDone")],
					}),
					sessions: {
						webDone: session("webDone", "idle"),
						webGone: session("webGone", "interrupted"),
						// Saved as interrupted, but this runtime holds no such session: the board shows
						// In Progress, so Clear Done leaves it.
						webStale: session("webStale", "interrupted"),
					},
				});
				await saveWorkspaceState(dbPath, {
					board: board({ review: [card("dbRevw")], trash: [card("dbDone1"), card("dbDone2")] }),
					sessions: {},
				});
				await saveWorkspaceState(emptyPath, { board: board({ backlog: [card("emptyBack")] }), sessions: {} });
				const emptyRevisionBefore = (await loadWorkspaceState(emptyPath)).revision;

				const notifyWorkspaceStateUpdated = vi.fn();
				const notifyProjectsUpdated = vi.fn();
				const deleteTaskWorktree = vi.fn(async (_input: { repoPath: string; taskId: string }) => ({
					ok: true,
					removed: true,
				}));
				const deps: ClearDoneDependencies = {
					listProjects: listWorkspaceIndexEntries,
					getLiveSessions: (workspaceId) =>
						workspaceId === web.workspaceId
							? new Map([["webGone", session("webGone", "interrupted")]])
							: new Map(),
					mutateWorkspaceState,
					notifyWorkspaceStateUpdated,
					notifyProjectsUpdated,
					deleteTaskWorktree,
					warn: vi.fn(),
				};

				const { response, worktreeCleanup } = await clearDoneOnAllProjects(deps);
				await worktreeCleanup;

				expect(response).toEqual({ clearedTaskCount: 4, clearedProjectCount: 2, failedProjects: [] });
				const webState = await loadWorkspaceState(webPath);
				expect(idsByColumn(webState.board)).toEqual({
					backlog: ["webBack"],
					in_progress: ["webStale"],
					review: [],
					trash: [],
				});
				expect(Object.keys(webState.sessions)).toEqual(["webStale"]);
				expect(webState.board.columns[0]?.cards[0]?.dependsOn).toEqual([{ taskId: "webDone" }]);
				expect(idsByColumn((await loadWorkspaceState(dbPath)).board)).toEqual({
					backlog: [],
					in_progress: [],
					review: ["dbRevw"],
					trash: [],
				});
				// A project with nothing in Done is not rewritten, so its open tabs see no change.
				expect((await loadWorkspaceState(emptyPath)).revision).toBe(emptyRevisionBefore);
				expect(notifyWorkspaceStateUpdated.mock.calls.map(([scope]) => scope.workspaceId).sort()).toEqual(
					[web.workspaceId, db.workspaceId].sort(),
				);
				expect(notifyWorkspaceStateUpdated).not.toHaveBeenCalledWith(
					expect.objectContaining({ workspaceId: empty.workspaceId }),
				);
				expect(notifyProjectsUpdated).toHaveBeenCalledTimes(1);
				expect(
					deleteTaskWorktree.mock.calls.map(([input]) => input).sort((a, b) => a.taskId.localeCompare(b.taskId)),
				).toEqual([
					{ repoPath: dbPath, taskId: "dbDone1" },
					{ repoPath: dbPath, taskId: "dbDone2" },
					{ repoPath: webPath, taskId: "webDone" },
					{ repoPath: webPath, taskId: "webGone" },
				]);
			} finally {
				cleanup();
			}
		});
	});

	it("clears the other projects when one board cannot be changed, and says which failed", async () => {
		await withTemporaryHome(async () => {
			const { path: root, cleanup } = createTempDir("kanban-clear-done-");
			try {
				const dbPath = createRepository(root, "skedai-db");
				const db = await loadWorkspaceContext(dbPath);
				await saveWorkspaceState(dbPath, { board: board({ trash: [card("dbDone")] }), sessions: {} });
				const warn = vi.fn();
				const { response, worktreeCleanup } = await clearDoneOnAllProjects({
					listProjects: async () => [
						{ workspaceId: "gone", repoPath: join(root, "no-such-repo") },
						...(await listWorkspaceIndexEntries()),
					],
					getLiveSessions: () => new Map(),
					mutateWorkspaceState,
					notifyWorkspaceStateUpdated: vi.fn(),
					notifyProjectsUpdated: vi.fn(),
					deleteTaskWorktree: async () => ({ ok: false, removed: false, error: "worktree busy" }),
					warn,
				});
				await worktreeCleanup;

				expect(response.clearedTaskCount).toBe(1);
				expect(response.failedProjects.map((failure) => failure.projectId)).toEqual(["gone"]);
				expect(idsByColumn((await loadWorkspaceState(dbPath)).board).trash).toEqual([]);
				// A worktree that could not be deleted is reported, not retried; the card is already gone.
				expect(warn).toHaveBeenCalledWith("worktree busy");
				expect(db.workspaceId).toBeTruthy();
			} finally {
				cleanup();
			}
		});
	});
});
