// sked fork: a project's terminal manager, its state snapshots and its sessions.json hold only that
// project's sessions, and cleaning a bloated file loses no live or reattachable one (sked_ai#7635).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimeConfigState } from "../../src/config/runtime-config";
import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import { createWorkspaceRegistry, type WorkspaceRegistry } from "../../src/server/workspace-registry";
import { loadWorkspaceContext } from "../../src/state/workspace-state";
import type { DetachedPtySession, PtyBackend, PtyProcess } from "../../src/terminal/pty-backend";
import { createWorkspaceApi } from "../../src/trpc/workspace-api";
import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

function board(taskIds: string[]): RuntimeBoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: taskIds.map((id) => ({
					id,
					title: id,
					prompt: id,
					startInPlanMode: false,
					baseRef: "main",
					createdAt: 1,
					updatedAt: 1,
				})),
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

function summary(taskId: string, overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "claude",
		workspacePath: `/worktrees/${taskId}`,
		pid: 1234,
		startedAt: 100,
		updatedAt: 200,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

function sessionsOf(...summaries: RuntimeTaskSessionSummary[]): Record<string, RuntimeTaskSessionSummary> {
	return Object.fromEntries(summaries.map((entry) => [entry.taskId, entry]));
}

function detached(namespace: string, taskId: string): DetachedPtySession {
	return {
		id: `pty-${taskId}`,
		namespace,
		taskId,
		pid: 4321,
		cols: 80,
		rows: 24,
		exit: null,
		meta: {
			version: 1,
			kind: "task",
			startedAt: 100,
			request: { taskId, agentId: "claude", binary: "claude", args: [], cwd: `/worktrees/${taskId}`, prompt: "" },
		},
	};
}

/** A PTY host that still holds the given sessions; like the real one, it lists only those not attached yet. */
function hostWith(sessions: DetachedPtySession[]): PtyBackend {
	const attached = new Set<string>();
	const process: PtyProcess = {
		pid: 4321,
		write: () => {},
		resize: () => {},
		pause: () => {},
		resume: () => {},
		stop: () => {},
		wasInterrupted: () => false,
	};
	return {
		spawn: async () => process,
		listDetachedSessions: async (namespace) =>
			sessions.filter(
				(session) => !attached.has(session.id) && (namespace === null || session.namespace === namespace),
			),
		attach: async (id) => {
			attached.add(id);
			return { process, snapshot: "", cols: 80, rows: 24 };
		},
	};
}

describe.sequential("workspace registry sessions", () => {
	const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	let cleanups: Array<() => void> = [];
	let root: string;

	beforeEach(() => {
		const home = createTempDir("kanban-registry-home-");
		const repos = createTempDir("kanban-registry-");
		cleanups = [home.cleanup, repos.cleanup];
		root = repos.path;
		process.env.HOME = home.path;
		process.env.USERPROFILE = home.path;
	});

	afterEach(() => {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
		for (const cleanup of cleanups) {
			cleanup();
		}
	});

	interface Project {
		workspaceId: string;
		repoPath: string;
		statePath: string;
	}

	async function createProject(
		name: string,
		cards: string[],
		sessions: Record<string, RuntimeTaskSessionSummary>,
		liveSessions?: Record<string, RuntimeTaskSessionSummary>,
	): Promise<Project> {
		const path = join(root, name);
		mkdirSync(path, { recursive: true });
		spawnSync("git", ["init", "-q"], { cwd: path, env: createGitTestEnv() });
		const { workspaceId, repoPath, statePath } = await loadWorkspaceContext(path);
		mkdirSync(statePath, { recursive: true });
		writeFileSync(join(statePath, "board.json"), JSON.stringify(board(cards)), "utf8");
		writeFileSync(join(statePath, "sessions.json"), JSON.stringify(sessions), "utf8");
		writeFileSync(join(statePath, "meta.json"), JSON.stringify({ revision: 1, updatedAt: 1 }), "utf8");
		if (liveSessions) {
			writeFileSync(join(statePath, "live-sessions.json"), JSON.stringify(liveSessions), "utf8");
		}
		return { workspaceId, repoPath, statePath };
	}

	async function createRegistry(ptyBackend?: PtyBackend): Promise<WorkspaceRegistry> {
		const config = {} as RuntimeConfigState;
		return await createWorkspaceRegistry({
			cwd: root,
			loadGlobalRuntimeConfig: async () => config,
			loadRuntimeConfig: async () => config,
			hasGitRepository: (path) => path !== root,
			pathIsDirectory: async () => true,
			ptyBackend,
		});
	}

	function readSessions(project: Project): Record<string, RuntimeTaskSessionSummary> {
		return JSON.parse(readFileSync(join(project.statePath, "sessions.json"), "utf8"));
	}

	it("loads only this project's sessions into its terminal manager", async () => {
		const alpha = await createProject(
			"alpha",
			["card1"],
			sessionsOf(
				summary("card1"),
				summary("foreign"),
				summary("__home_agent__:alpha:claude"),
				summary("__home_agent__:beta:claude"),
			),
		);
		const registry = await createRegistry();

		const manager = await registry.ensureTerminalManagerForWorkspace(alpha.workspaceId, alpha.repoPath);

		expect(
			manager
				.listSummaries()
				.map((entry) => entry.taskId)
				.sort(),
		).toEqual(["__home_agent__:alpha:claude", "card1"]);
	});

	it("reattaches a session whose card is gone in the state it was saved with", async () => {
		const review = { state: "awaiting_review", reviewReason: "hook" } as const;
		const alpha = await createProject(
			"alpha",
			["card1"],
			sessionsOf(summary("orphan", review), summary("foreign", review)),
		);
		const registry = await createRegistry(hostWith([detached("alpha", "orphan")]));

		const manager = await registry.ensureTerminalManagerForWorkspace(alpha.workspaceId, alpha.repoPath);

		expect(manager.getSummary("orphan")).toMatchObject({ ...review, pid: 4321 });
		expect(manager.getSummary("foreign")).toBeNull();
	});

	it("still lays live-sessions.json over the saved sessions", async () => {
		const alpha = await createProject(
			"alpha",
			["card1"],
			sessionsOf(summary("card1", { updatedAt: 200 }), summary("foreign")),
			sessionsOf(summary("card1", { state: "awaiting_review", reviewReason: "hook", updatedAt: 300 })),
		);
		const registry = await createRegistry(hostWith([detached("alpha", "card1")]));

		const manager = await registry.ensureTerminalManagerForWorkspace(alpha.workspaceId, alpha.repoPath);

		expect(manager.getSummary("card1")).toMatchObject({ state: "awaiting_review", reviewReason: "hook", pid: 4321 });
	});

	it("leaves deleted cards and other projects out of a state snapshot, and keeps a live session", async () => {
		const alpha = await createProject(
			"alpha",
			["card1"],
			sessionsOf(summary("card1"), summary("foreign"), summary("orphan")),
		);
		const registry = await createRegistry(hostWith([detached("alpha", "orphan")]));

		const snapshot = await registry.buildWorkspaceStateSnapshot(alpha.workspaceId, alpha.repoPath);

		expect(Object.keys(snapshot.sessions).sort()).toEqual(["card1", "orphan"]);
	});

	it("leaves a card that was deleted after the project loaded out of a state snapshot", async () => {
		const alpha = await createProject("alpha", ["card1", "card2"], sessionsOf(summary("card1"), summary("card2")));
		const registry = await createRegistry();
		await registry.buildWorkspaceStateSnapshot(alpha.workspaceId, alpha.repoPath);
		writeFileSync(join(alpha.statePath, "board.json"), JSON.stringify(board(["card1"])), "utf8");

		const snapshot = await registry.buildWorkspaceStateSnapshot(alpha.workspaceId, alpha.repoPath);

		expect(Object.keys(snapshot.sessions)).toEqual(["card1"]);
	});

	it("cleans every project's bloated file, loaded or not, without losing a live or reattachable session", async () => {
		const bloat = [
			summary("a-card"),
			summary("b-card"),
			summary("c-card"),
			summary("a-orphan"),
			summary("b-orphan"),
			summary("deleted"),
			summary("__home_agent__:alpha:claude"),
			summary("__home_agent__:beta:claude"),
		];
		const alpha = await createProject("alpha", ["a-card"], sessionsOf(...bloat));
		const beta = await createProject(
			"beta",
			["b-card"],
			sessionsOf(...bloat),
			sessionsOf(summary("b-orphan", { updatedAt: 300 })),
		);
		const gamma = await createProject("gamma", ["c-card"], sessionsOf(...bloat));
		// Alpha is loaded, with a reattached agent whose card is gone; beta's agent of a deleted card is only in
		// its live-sessions.json; nothing has loaded gamma, whose agent of a deleted card is still in the host.
		const hostSessions = [detached("alpha", "a-orphan")];
		const registry = await createRegistry(hostWith(hostSessions));
		hostSessions.push(detached("gamma", "deleted"));

		await registry.pruneSavedSessions();

		expect(registry.getTerminalManagerForWorkspace(alpha.workspaceId)).not.toBeNull();
		expect(registry.getTerminalManagerForWorkspace(gamma.workspaceId)).toBeNull();

		expect(Object.keys(readSessions(alpha)).sort()).toEqual(["__home_agent__:alpha:claude", "a-card", "a-orphan"]);
		expect(Object.keys(readSessions(beta)).sort()).toEqual(["__home_agent__:beta:claude", "b-card", "b-orphan"]);
		expect(Object.keys(readSessions(gamma)).sort()).toEqual(["c-card", "deleted"]);
		expect(readSessions(alpha)["a-card"]).toEqual(bloat[0]);
	});

	async function saveBoardFromBrowser(registry: WorkspaceRegistry, project: Project, cards: string[]): Promise<void> {
		await createApi(registry).saveState(
			{ workspaceId: project.workspaceId, workspacePath: project.repoPath },
			{ board: board(cards), sessions: {}, expectedRevision: 1 },
		);
	}

	function createApi(registry: WorkspaceRegistry) {
		return createWorkspaceApi({
			ensureTerminalManagerForWorkspace: registry.ensureTerminalManagerForWorkspace,
			getScopedClineTaskSessionService: async () => {
				throw new Error("not used");
			},
			broadcastRuntimeWorkspaceStateUpdated: () => {},
			broadcastRuntimeProjectsUpdated: () => {},
			buildWorkspaceStateSnapshot: registry.buildWorkspaceStateSnapshot,
		});
	}

	it("a board save keeps a session the host still runs but could not hand over", async () => {
		const orphan = summary("orphan", { state: "awaiting_review", reviewReason: "hook" });
		const alpha = await createProject("alpha", ["card1"], sessionsOf(summary("card1"), orphan, summary("foreign")));
		const registry = await createRegistry({
			...hostWith([detached("alpha", "orphan")]),
			attach: async () => {
				throw new Error("The PTY host connection closed.");
			},
		});

		await saveBoardFromBrowser(registry, alpha, ["card1"]);

		expect(Object.keys(readSessions(alpha)).sort()).toEqual(["card1", "orphan"]);
		expect(readSessions(alpha).orphan).toEqual(orphan);
	});

	it("a board save drops nothing while the PTY host cannot say what it holds", async () => {
		const alpha = await createProject("alpha", ["card1"], sessionsOf(summary("card1"), summary("maybe-live")));
		const registry = await createRegistry({
			...hostWith([]),
			listDetachedSessions: async () => {
				throw new Error("The PTY host did not answer.");
			},
		});

		await saveBoardFromBrowser(registry, alpha, ["card1"]);

		expect(Object.keys(readSessions(alpha)).sort()).toEqual(["card1", "maybe-live"]);
	});

	it("a board save drops a reattached session of a deleted card once its agent has exited", async () => {
		let exit: () => void = () => {};
		const host = hostWith([detached("alpha", "orphan")]);
		const alpha = await createProject("alpha", ["card1"], sessionsOf(summary("card1"), summary("orphan")));
		const registry = await createRegistry({
			...host,
			attach: async (id, callbacks) => {
				exit = () => callbacks.onExit?.({ exitCode: 0 });
				return await host.attach(id, callbacks);
			},
		});

		exit();
		await saveBoardFromBrowser(registry, alpha, ["card1"]);

		expect(Object.keys(readSessions(alpha))).toEqual(["card1"]);
	});

	it("a board save from a browser stores this project's sessions only, whatever the browser posts", async () => {
		const alpha = await createProject("alpha", ["card1"], sessionsOf(summary("card1")));
		const registry = await createRegistry(hostWith([detached("alpha", "orphan")]));

		const saved = await createApi(registry).saveState(
			{ workspaceId: alpha.workspaceId, workspacePath: alpha.repoPath },
			{
				board: board(["card1", "card2"]),
				// What a tab that has visited several projects posts.
				sessions: sessionsOf(summary("card2"), summary("foreign"), summary("__home_agent__:beta:claude")),
				expectedRevision: 1,
			},
		);

		expect(Object.keys(readSessions(alpha)).sort()).toEqual(["card1", "card2", "orphan"]);
		expect(Object.keys(saved.sessions).sort()).toEqual(["card1", "card2", "orphan"]);
	});

	it("neither cleans nor drops anything while the PTY host cannot say what it holds", async () => {
		const sessions = sessionsOf(summary("card1"), summary("maybe-live"));
		const alpha = await createProject("alpha", ["card1"], sessions);
		const registry = await createRegistry({
			...hostWith([]),
			listDetachedSessions: async () => {
				throw new Error("The PTY host did not answer.");
			},
		});

		await registry.pruneSavedSessions();
		expect(readSessions(alpha)).toEqual(sessions);

		const manager = await registry.ensureTerminalManagerForWorkspace(alpha.workspaceId, alpha.repoPath);
		expect(manager.getSummary("maybe-live")).not.toBeNull();
	});

	it("one project that cannot be read does not stop the others from being cleaned", async () => {
		const alpha = await createProject("alpha", ["a-card"], {});
		writeFileSync(join(alpha.statePath, "sessions.json"), "{ not json", "utf8");
		const beta = await createProject("beta", ["b-card"], sessionsOf(summary("b-card"), summary("foreign")));
		const registry = await createRegistry();

		await registry.pruneSavedSessions();

		expect(Object.keys(readSessions(beta))).toEqual(["b-card"]);
		expect(readFileSync(join(alpha.statePath, "sessions.json"), "utf8")).toBe("{ not json");
	});
});
