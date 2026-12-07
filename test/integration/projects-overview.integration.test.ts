// sked fork: the "All projects" board as a browser reads it (`projects.overview`), from a real
// project registry and real boards.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { loadGlobalRuntimeConfig, loadRuntimeConfig } from "../../src/config/runtime-config";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeProjectsOverviewResponse,
	RuntimeTaskSessionSummary,
} from "../../src/core/api-contract";
import { createWorkspaceRegistry, type WorkspaceRegistry } from "../../src/server/workspace-registry";
import { loadWorkspaceContext, saveWorkspaceState } from "../../src/state/workspace-state";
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

function card(id: string): RuntimeBoardCard {
	return { id, title: `Title ${id}`, prompt: id, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt: 1 };
}

function board(cards: Partial<Record<RuntimeBoardColumnId, string[]>>): RuntimeBoardData {
	const columns: Array<{ id: RuntimeBoardColumnId; title: string }> = [
		{ id: "backlog", title: "Backlog" },
		{ id: "in_progress", title: "In Progress" },
		{ id: "review", title: "Review" },
		{ id: "trash", title: "Done" },
	];
	return {
		columns: columns.map((column) => ({ ...column, cards: (cards[column.id] ?? []).map(card) })),
		dependencies: [],
	};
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

function refsByColumn(overview: RuntimeProjectsOverviewResponse): Record<string, string[]> {
	return Object.fromEntries(
		overview.columns.map((column) => [column.id, column.cards.map((item) => `${item.projectId}:${item.card.id}`)]),
	);
}

interface Sandbox {
	registry: WorkspaceRegistry;
	webId: string;
	dbId: string;
	dbPath: string;
}

async function withSandbox(run: (sandbox: Sandbox) => Promise<void>): Promise<void> {
	await withTemporaryHome(async () => {
		const { path: root, cleanup } = createTempDir("kanban-projects-overview-");
		try {
			const webPath = createRepository(root, "skedai-web");
			const dbPath = createRepository(root, "skedai-db");
			const web = await loadWorkspaceContext(webPath);
			const db = await loadWorkspaceContext(dbPath);
			await saveWorkspaceState(dbPath, {
				board: board({ in_progress: ["dbProg"], trash: ["dbDone"] }),
				// The agent ended its turn, but no browser had db open to move the card.
				sessions: { dbProg: session("dbProg", "awaiting_review") },
			});
			await saveWorkspaceState(webPath, { board: board({ backlog: ["webBack"] }), sessions: {} });
			const registry = await createWorkspaceRegistry({
				cwd: webPath,
				loadGlobalRuntimeConfig,
				loadRuntimeConfig,
				hasGitRepository: (path) => existsSync(join(path, ".git")),
				pathIsDirectory: async (path) => existsSync(path) && statSync(path).isDirectory(),
			});
			await run({ registry, webId: web.workspaceId, dbId: db.workspaceId, dbPath });
		} finally {
			cleanup();
		}
	});
}

describe.sequential("sked fork: the All projects board from the workspace registry", () => {
	it("shows every registered project's cards, the saved column for a project whose sessions are not loaded", async () => {
		await withSandbox(async ({ registry, webId, dbId }) => {
			await registry.buildProjectsPayload(webId);
			const overview = await registry.buildProjectsOverview();

			// Projects by path: skedai-db before skedai-web.
			expect(refsByColumn(overview)).toEqual({
				backlog: [`${webId}:webBack`],
				in_progress: [`${dbId}:dbProg`],
				review: [],
				trash: [`${dbId}:dbDone`],
			});
		});
	});

	it("applies a loaded project's live sessions, though no browser has that project open", async () => {
		await withSandbox(async ({ registry, webId, dbId, dbPath }) => {
			await registry.ensureTerminalManagerForWorkspace(dbId, dbPath);
			await registry.buildProjectsPayload(webId);
			const overview = await registry.buildProjectsOverview();

			expect(refsByColumn(overview).review).toEqual([`${dbId}:dbProg`]);
			expect(refsByColumn(overview).in_progress).toEqual([]);
			expect(overview.columns[2]?.cards[0]?.session?.state).toBe("awaiting_review");
		});
	});

	it("reads no board itself: it shows the boards the last projects payload read", async () => {
		await withSandbox(async ({ registry, webId, dbId, dbPath }) => {
			await registry.buildProjectsPayload(webId);
			await saveWorkspaceState(dbPath, { board: board({ backlog: ["dbNew"] }), sessions: {} });

			expect(refsByColumn(await registry.buildProjectsOverview()).backlog).toEqual([`${webId}:webBack`]);

			// The save is followed by a projects_updated, whose payload reads the new board.
			await registry.buildProjectsPayload(webId);
			expect(refsByColumn(await registry.buildProjectsOverview()).backlog).toEqual([
				`${dbId}:dbNew`,
				`${webId}:webBack`,
			]);
		});
	});
});
