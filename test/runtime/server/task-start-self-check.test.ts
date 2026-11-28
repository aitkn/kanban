import { describe, expect, it, vi } from "vitest";

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import {
	createTaskStartSelfCheck,
	TASK_START_SELF_CHECK_GRACE_MS,
	type TaskStartSelfCheckDependencies,
} from "../../../src/server/task-start-self-check";

const NOW = 1_795_760_000_000;
const LONG_AGO = NOW - TASK_START_SELF_CHECK_GRACE_MS - 1;

function card(id: string, updatedAt = LONG_AGO): RuntimeBoardCard {
	return {
		id,
		title: `Card ${id}`,
		prompt: `Prompt for ${id}`,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt: updatedAt - 1000,
		updatedAt,
	};
}

function board(columns: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>): RuntimeBoardData {
	return {
		columns: (["backlog", "in_progress", "review", "trash"] as const).map((id) => ({
			id,
			title: id,
			cards: columns[id] ?? [],
		})),
		dependencies: [],
	};
}

function summary(overrides: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
	return {
		taskId: "t",
		state: "idle",
		agentId: null,
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: NOW,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

const started: RuntimeTaskSessionStartResponse = { ok: true, summary: summary({ state: "running", startedAt: NOW }) };

function setup(input: {
	boards: Record<string, RuntimeBoardData>;
	summaries?: Record<string, RuntimeTaskSessionSummary>;
	inFlight?: string[];
	worktreesWithWork?: string[];
	startResult?: RuntimeTaskSessionStartResponse;
	now?: () => number;
}) {
	const startTask = vi.fn<TaskStartSelfCheckDependencies["startTask"]>(async () => input.startResult ?? started);
	const appendLog = vi.fn<TaskStartSelfCheckDependencies["appendLog"]>(async () => {});
	const deps: TaskStartSelfCheckDependencies = {
		listProjects: async () =>
			Object.keys(input.boards).map((workspaceId) => ({ workspaceId, repoPath: `/repos/${workspaceId}` })),
		loadBoard: async (workspaceId) => {
			const found = input.boards[workspaceId];
			if (!found) {
				throw new Error(`no board ${workspaceId}`);
			}
			return found;
		},
		getSessionSummary: async (_project, taskId) => input.summaries?.[taskId] ?? null,
		isStartInFlight: (_workspaceId, taskId) => input.inFlight?.includes(taskId) ?? false,
		isWorktreeUntouched: async (_project, card) => !(input.worktreesWithWork?.includes(card.id) ?? false),
		startTask,
		appendLog,
		now: input.now ?? (() => NOW),
	};
	return { selfCheck: createTaskStartSelfCheck(deps), startTask, appendLog };
}

describe("task start self-check", () => {
	it("starts an In Progress card that never started, and logs that its start was abandoned", async () => {
		const { selfCheck, startTask, appendLog } = setup({
			boards: { "skedai-web": board({ in_progress: [card("4fe16")] }) },
		});

		const results = await selfCheck.runOnce();

		expect(results).toEqual([{ workspaceId: "skedai-web", taskId: "4fe16", outcome: "retried", error: null }]);
		expect(startTask).toHaveBeenCalledWith(
			{ workspaceId: "skedai-web", workspacePath: "/repos/skedai-web" },
			{
				taskId: "4fe16",
				prompt: "Prompt for 4fe16",
				taskTitle: "Card 4fe16",
				images: undefined,
				startInPlanMode: false,
				baseRef: "main",
				agentId: undefined,
				clineSettings: undefined,
			},
		);
		expect(appendLog.mock.calls.map(([entry]) => [entry.taskId, entry.step, entry.outcome])).toEqual([
			["4fe16", "self-check", "abandoned"],
			["4fe16", "self-check", "retried"],
		]);
	});

	it("treats a card whose earlier start failed, or whose terminal was only opened, as never started", async () => {
		const { selfCheck, startTask } = setup({
			boards: { w: board({ in_progress: [card("failed"), card("opened")] }) },
			summaries: {
				failed: summary({ state: "failed", agentId: "claude", reviewReason: "error" }),
				opened: summary({ state: "idle" }),
			},
		});

		await selfCheck.runOnce();

		expect(startTask.mock.calls.map(([, request]) => request.taskId)).toEqual(["failed", "opened"]);
	});

	it("leaves alone cards moved within the grace period, starts in flight, and other columns", async () => {
		const { selfCheck, startTask } = setup({
			boards: {
				w: board({
					backlog: [card("backlog")],
					in_progress: [card("just-moved", NOW - 5_000), card("in-flight")],
					review: [card("review")],
				}),
			},
			inFlight: ["in-flight"],
		});

		expect(await selfCheck.runOnce()).toEqual([]);
		expect(startTask).not.toHaveBeenCalled();
	});

	it("leaves alone a card whose agent ran, even if it is not running now (that is a resurrect, not a start)", async () => {
		const { selfCheck, startTask } = setup({
			boards: { w: board({ in_progress: [card("running"), card("ran-before-restart"), card("waiting")] }) },
			summaries: {
				running: summary({ state: "running", agentId: "claude", pid: 10, startedAt: NOW - 60_000 }),
				// recoverStaleSession() leaves this after a reboot: startedAt cleared, agentId kept.
				"ran-before-restart": summary({ state: "idle", agentId: "claude", startedAt: null }),
				waiting: summary({ state: "awaiting_review", agentId: "claude", startedAt: NOW - 60_000 }),
			},
		});

		expect(await selfCheck.runOnce()).toEqual([]);
		expect(startTask).not.toHaveBeenCalled();
	});

	it("leaves alone a card with no saved session whose worktree already has work in it", async () => {
		// A board nobody has open in a browser never saves its sessions, so an agent that ran and then died
		// (a reboot) can leave no summary at all. Its worktree shows it ran: that needs a resume.
		const { selfCheck, startTask } = setup({
			boards: { w: board({ in_progress: [card("worked-on"), card("untouched")] }) },
			worktreesWithWork: ["worked-on"],
		});

		await selfCheck.runOnce();

		expect(startTask.mock.calls.map(([, request]) => request.taskId)).toEqual(["untouched"]);
	});

	it("retries a card once per move, and again after it is moved again", async () => {
		const failedStart: RuntimeTaskSessionStartResponse = {
			ok: false,
			summary: null,
			error: "Lock file is already being held",
		};
		const boards = { w: board({ in_progress: [card("t", LONG_AGO)] }) };
		const { selfCheck, startTask, appendLog } = setup({ boards, startResult: failedStart });

		expect(await selfCheck.runOnce()).toEqual([
			{ workspaceId: "w", taskId: "t", outcome: "failed", error: "Lock file is already being held" },
		]);
		expect(await selfCheck.runOnce()).toEqual([]);
		expect(startTask).toHaveBeenCalledTimes(1);
		// The failure itself is logged by the start guard; the self-check logs only that it found the card.
		expect(appendLog.mock.calls.map(([entry]) => entry.outcome)).toEqual(["abandoned"]);

		boards.w = board({ in_progress: [card("t", LONG_AGO + 1)] });
		await selfCheck.runOnce();
		expect(startTask).toHaveBeenCalledTimes(2);
	});

	it("checks the other projects when one board cannot be read", async () => {
		const { selfCheck, startTask } = setup({
			boards: { good: board({ in_progress: [card("t")] }) },
		});
		const failing = createTaskStartSelfCheck({
			listProjects: async () => [
				{ workspaceId: "broken", repoPath: "/repos/broken" },
				{ workspaceId: "good", repoPath: "/repos/good" },
			],
			loadBoard: async (workspaceId) => {
				if (workspaceId === "broken") {
					throw new Error("unreadable");
				}
				return board({ in_progress: [card("t")] });
			},
			getSessionSummary: async () => null,
			isStartInFlight: () => false,
			isWorktreeUntouched: async () => true,
			startTask,
			appendLog: async () => {},
			now: () => NOW,
		});

		expect(await failing.runOnce()).toEqual([{ workspaceId: "good", taskId: "t", outcome: "retried", error: null }]);
		expect(selfCheck).toBeDefined();
	});

	it("does not overlap runs", async () => {
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const startTask = vi.fn(async () => {
			await gate;
			return started;
		});
		const selfCheck = createTaskStartSelfCheck({
			listProjects: async () => [{ workspaceId: "w", repoPath: "/repos/w" }],
			loadBoard: async () => board({ in_progress: [card("t")] }),
			getSessionSummary: async () => null,
			isStartInFlight: () => false,
			isWorktreeUntouched: async () => true,
			startTask,
			appendLog: async () => {},
			now: () => NOW,
		});

		const first = selfCheck.runOnce();
		expect(await selfCheck.runOnce()).toEqual([]);
		release();
		await first;
		expect(startTask).toHaveBeenCalledTimes(1);
	});
});
