// sked fork: the runtime starts cards on other boards when their last open prerequisite finishes.
import { describe, expect, it } from "vitest";

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskDependsOnRef,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import { resolveProjectShortNames } from "../../../src/core/project-short-name";
import { getTaskColumnId, moveTaskToColumn } from "../../../src/core/task-board-mutations";
import {
	type CrossProjectAutoStartScope,
	createCrossProjectAutoStarter,
	moveBacklogTaskToInProgressOnBoard,
} from "../../../src/server/cross-project-auto-start";
import {
	createRunningDependentNotifier,
	type RunningDependentNotice,
} from "../../../src/server/running-dependent-notifier";
import type { ProjectBoardSnapshot } from "../../../src/server/workspace-registry";

function card(id: string, dependsOn?: RuntimeTaskDependsOnRef[]): RuntimeBoardCard {
	return {
		id,
		title: `Title of ${id}`,
		prompt: `Prompt for ${id}`,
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

function running(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "claude",
		workspacePath: "/tmp/x",
		pid: 1,
		startedAt: 2,
		updatedAt: 2,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

/**
 * In-memory projects whose boards the fake dependencies read and write. Running cards are told through
 * the real notifier; `liveSessions` (`<projectId>/<taskId>`) are the cards whose agent can be messaged.
 */
function createHarness(
	boards: Record<string, RuntimeBoardData>,
	sessions: Record<string, RuntimeTaskSessionSummary[]> = {},
	liveSessions: ReadonlySet<string> = new Set(),
) {
	const started: Array<{ projectId: string; request: RuntimeTaskSessionStartRequest }> = [];
	const notified: string[] = [];
	const messaged: Array<{ projectId: string; workspacePath: string; taskId: string; text: string }> = [];
	const reported: RunningDependentNotice[] = [];
	let failStartFor: string | null = null;
	const pathOf = (projectId: string) => `/repos/${projectId}`;
	const notifier = createRunningDependentNotifier({
		loadProjectShortNames: async () =>
			resolveProjectShortNames(Object.keys(boards).map((workspaceId) => ({ workspaceId }))),
		submitPrompt: async (scope, taskId, text) => {
			// Yield, so two runs would interleave here if they were not serialized.
			await new Promise((resolve) => setTimeout(resolve, 5));
			if (!liveSessions.has(`${scope.workspaceId}/${taskId}`)) {
				return "Task session is not running.";
			}
			messaged.push({ projectId: scope.workspaceId, workspacePath: scope.workspacePath, taskId, text });
			return null;
		},
		reportNotice: (notice) => {
			reported.push(notice);
		},
	});
	const starter = createCrossProjectAutoStarter({
		loadProjectBoards: async (): Promise<ProjectBoardSnapshot[]> =>
			Object.entries(boards).map(([workspaceId, projectBoard]) => ({
				workspaceId,
				repoPath: pathOf(workspaceId),
				board: projectBoard,
				sessionsByTaskId: new Map((sessions[workspaceId] ?? []).map((summary) => [summary.taskId, summary])),
			})),
		ensureTaskWorktree: async ({ cwd, taskId, baseRef }) => ({
			ok: true,
			path: `${cwd}/worktrees/${taskId}`,
			baseRef,
			baseCommit: "abc",
		}),
		moveBacklogTaskToInProgress: async (repoPath, taskId) => {
			const projectId = repoPath.replace("/repos/", "");
			const projectBoard = boards[projectId];
			const moved = projectBoard ? moveBacklogTaskToInProgressOnBoard(projectBoard, taskId) : null;
			if (moved) {
				boards[projectId] = moved;
			}
			return moved !== null;
		},
		notifyWorkspaceStateUpdated: (scope) => {
			notified.push(scope.workspaceId);
		},
		notifyRunningDependents: notifier.notify,
	});
	const startTaskSession = async (scope: CrossProjectAutoStartScope, request: RuntimeTaskSessionStartRequest) => {
		// Yield, so two runs would interleave here if they were not serialized.
		await new Promise((resolve) => setTimeout(resolve, 5));
		if (request.taskId === failStartFor) {
			return { ok: false, summary: null, error: "No runnable agent command is configured." };
		}
		started.push({ projectId: scope.workspaceId, request });
		return { ok: true, summary: running(request.taskId) };
	};
	return {
		boards,
		started,
		notified,
		messaged,
		reported,
		failStart: (taskId: string) => {
			failStartFor = taskId;
		},
		finish: (projectId: string, taskId: string, startingTaskIds?: string[]) =>
			starter.startDependents({ projectId, taskId, startingTaskIds, startTaskSession }),
	};
}

const WEB = "skedai-web";
const DB = "skedai-db";
const API = "skedai-api";

describe("createCrossProjectAutoStarter", () => {
	it("starts a waiting card on another board with a session, then moves it to In Progress", async () => {
		const harness = createHarness({
			[DB]: board({ trash: [card("db1")] }),
			[WEB]: board({ backlog: [card("web1", [{ taskId: "db1", projectId: DB }])] }),
		});
		const response = await harness.finish(DB, "db1");
		expect(response).toEqual({
			ok: true,
			startedTasks: [{ projectId: WEB, taskId: "web1", title: "Title of web1" }],
			failedTasks: [],
			notifiedTasks: [],
			notifyFailedTasks: [],
		});
		expect(harness.messaged).toEqual([]);
		expect(harness.started).toEqual([
			{
				projectId: WEB,
				request: expect.objectContaining({ taskId: "web1", prompt: "Prompt for web1", baseRef: "main" }),
			},
		]);
		expect(getTaskColumnId(harness.boards[WEB] as RuntimeBoardData, "web1")).toBe("in_progress");
		expect(harness.notified).toEqual([WEB]);
	});

	it("leaves a card that something else still blocks, on its own board or a third one", async () => {
		const harness = createHarness({
			[DB]: board({ trash: [card("db1")] }),
			[API]: board({ review: [card("api1")] }),
			[WEB]: board({
				backlog: [
					card("sameBoardOpen", [{ taskId: "db1", projectId: DB }, { taskId: "web9" }]),
					card("thirdBoardOpen", [
						{ taskId: "db1", projectId: DB },
						{ taskId: "api1", projectId: API },
					]),
				],
				in_progress: [card("web9")],
			}),
		});
		const response = await harness.finish(DB, "db1");
		expect(response.startedTasks).toEqual([]);
		expect(harness.started).toEqual([]);
	});

	it("starts nothing when the finished card is not Done after all (the move was lost)", async () => {
		const harness = createHarness({
			[DB]: board({ review: [card("db1")] }),
			[WEB]: board({ backlog: [card("web1", [{ taskId: "db1", projectId: DB }])] }),
		});
		expect((await harness.finish(DB, "db1")).startedTasks).toEqual([]);
	});

	it("never starts a card on the finished card's own board, or one whose session already runs", async () => {
		const harness = createHarness(
			{
				[DB]: board({ trash: [card("db1")], backlog: [card("db2", [{ taskId: "db1", projectId: DB }])] }),
				[WEB]: board({ backlog: [card("web1", [{ taskId: "db1", projectId: DB }])] }),
			},
			{ [WEB]: [running("web1")] },
		);
		expect((await harness.finish(DB, "db1")).startedTasks).toEqual([]);
	});

	it("starts a card once when its two cross-project prerequisites finish at the same time", async () => {
		const harness = createHarness({
			[DB]: board({ trash: [card("db1")] }),
			[API]: board({ trash: [card("api1")] }),
			[WEB]: board({
				backlog: [
					card("web1", [
						{ taskId: "db1", projectId: DB },
						{ taskId: "api1", projectId: API },
					]),
				],
			}),
		});
		const [first, second] = await Promise.all([harness.finish(DB, "db1"), harness.finish(API, "api1")]);
		expect([...first.startedTasks, ...second.startedTasks].map((task) => task.taskId)).toEqual(["web1"]);
		expect(harness.started).toHaveLength(1);
	});

	it("reports a card it could not start and leaves it in Backlog", async () => {
		const harness = createHarness({
			[DB]: board({ trash: [card("db1")] }),
			[WEB]: board({ backlog: [card("web1", [{ taskId: "db1", projectId: DB }])] }),
		});
		harness.failStart("web1");
		const response = await harness.finish(DB, "db1");
		expect(response).toMatchObject({
			ok: false,
			startedTasks: [],
			failedTasks: [{ projectId: WEB, taskId: "web1", error: "No runnable agent command is configured." }],
		});
		expect(getTaskColumnId(harness.boards[WEB] as RuntimeBoardData, "web1")).toBe("backlog");
	});
});

const DONE_MESSAGE_END = ". Re-check what blocked you and continue.";

function doneMessage(refs: string): string {
	return `[kanban] All prerequisites of this card are done: ${refs}${DONE_MESSAGE_END}`;
}

describe("telling running cards that their last prerequisite is done", () => {
	it("messages a running card on the finished card's own board through its session", async () => {
		const harness = createHarness(
			{ [DB]: board({ trash: [card("db1")], in_progress: [card("db2", [{ taskId: "db1" }])] }) },
			{},
			new Set([`${DB}/db2`]),
		);
		const response = await harness.finish(DB, "db1");
		expect(harness.messaged).toEqual([
			{ projectId: DB, workspacePath: "/repos/skedai-db", taskId: "db2", text: doneMessage("db1") },
		]);
		expect(response).toMatchObject({
			ok: true,
			notifiedTasks: [{ projectId: DB, taskId: "db2", title: "Title of db2" }],
			notifyFailedTasks: [],
		});
		expect(harness.reported).toEqual([
			expect.objectContaining({ projectId: DB, projectName: DB, taskId: "db2", error: null }),
		]);
	});

	it("names every prerequisite as `task list` does: same-board ids, then <project>#<id>", async () => {
		const harness = createHarness(
			{
				[DB]: board({ trash: [card("db1")] }),
				[API]: board({ trash: [card("api1")] }),
				[WEB]: board({
					trash: [card("web2")],
					review: [
						card("web1", [
							{ taskId: "web2" },
							{ taskId: "db1", projectId: DB },
							{ taskId: "api1", projectId: API },
						]),
					],
				}),
			},
			{},
			new Set([`${WEB}/web1`]),
		);
		await harness.finish(DB, "db1");
		expect(harness.messaged.map((entry) => entry.text)).toEqual([doneMessage("web2, db#db1, api#api1")]);
		expect(harness.reported[0]).toMatchObject({ projectId: WEB, projectName: "web", taskId: "web1" });
	});

	it("messages cards in In Progress and Review only: Backlog cards start instead, Done cards are left", async () => {
		const waiting = () => [{ taskId: "db1", projectId: DB }];
		const harness = createHarness(
			{
				[DB]: board({ trash: [card("db1")] }),
				[WEB]: board({
					backlog: [card("webBacklog", waiting())],
					in_progress: [card("webInProgress", waiting())],
					review: [card("webReview", waiting())],
					trash: [card("webDone", waiting())],
				}),
			},
			{},
			new Set([`${WEB}/webInProgress`, `${WEB}/webReview`, `${WEB}/webDone`, `${WEB}/webBacklog`]),
		);
		const response = await harness.finish(DB, "db1");
		expect(harness.messaged.map((entry) => entry.taskId).sort()).toEqual(["webInProgress", "webReview"]);
		expect(response.startedTasks.map((task) => task.taskId)).toEqual(["webBacklog"]);
	});

	it("leaves a running card that another prerequisite, on any board, still blocks", async () => {
		const harness = createHarness(
			{
				[DB]: board({ trash: [card("db1")] }),
				[API]: board({ review: [card("api1")] }),
				[WEB]: board({
					in_progress: [
						card("sameBoardOpen", [{ taskId: "db1", projectId: DB }, { taskId: "web9" }]),
						card("thirdBoardOpen", [
							{ taskId: "db1", projectId: DB },
							{ taskId: "api1", projectId: API },
						]),
						card("web9"),
					],
				}),
			},
			{},
			new Set([`${WEB}/sameBoardOpen`, `${WEB}/thirdBoardOpen`]),
		);
		const response = await harness.finish(DB, "db1");
		expect(harness.messaged).toEqual([]);
		expect(response.notifiedTasks).toEqual([]);
	});

	it("counts a deleted prerequisite, or one on a removed project, as done", async () => {
		const harness = createHarness(
			{
				[DB]: board({ trash: [card("db1")] }),
				[WEB]: board({
					in_progress: [
						card("web1", [
							{ taskId: "deletedCard" },
							{ taskId: "db1", projectId: DB },
							{ taskId: "gone1", projectId: "skedai-removed" },
						]),
					],
				}),
			},
			{},
			new Set([`${WEB}/web1`]),
		);
		await harness.finish(DB, "db1");
		expect(harness.messaged.map((entry) => entry.text)).toEqual([
			doneMessage("deletedCard, db#db1, skedai-removed#gone1"),
		]);
	});

	it("leaves a card that does not name the finished card, even when nothing blocks it", async () => {
		const harness = createHarness(
			{ [DB]: board({ trash: [card("db1"), card("db0")], in_progress: [card("db2", [{ taskId: "db0" }])] }) },
			{},
			new Set([`${DB}/db2`]),
		);
		await harness.finish(DB, "db1");
		expect(harness.messaged).toEqual([]);
	});

	it("does not message the cards the mover is auto-starting on the finished card's board", async () => {
		const harness = createHarness(
			{
				[DB]: board({
					trash: [card("db1")],
					in_progress: [card("justStarted", [{ taskId: "db1" }]), card("db2", [{ taskId: "db1" }])],
				}),
			},
			{},
			new Set([`${DB}/justStarted`, `${DB}/db2`]),
		);
		await harness.finish(DB, "db1", ["justStarted"]);
		expect(harness.messaged.map((entry) => entry.taskId)).toEqual(["db2"]);
	});

	it("messages nothing when the finished card is not Done after all (the move was lost)", async () => {
		const harness = createHarness(
			{ [DB]: board({ review: [card("db1")], in_progress: [card("db2", [{ taskId: "db1" }])] }) },
			{},
			new Set([`${DB}/db2`]),
		);
		await harness.finish(DB, "db1");
		expect(harness.messaged).toEqual([]);
	});

	it("reports a card whose session is not running, without failing, retrying or starting anything", async () => {
		const harness = createHarness({
			[DB]: board({ trash: [card("db1")] }),
			[WEB]: board({ review: [card("web1", [{ taskId: "db1", projectId: DB }])] }),
		});
		const response = await harness.finish(DB, "db1");
		expect(response).toEqual({
			ok: true,
			startedTasks: [],
			failedTasks: [],
			notifiedTasks: [],
			notifyFailedTasks: [
				{ projectId: WEB, taskId: "web1", title: "Title of web1", error: "Task session is not running." },
			],
		});
		expect(harness.reported).toEqual([
			expect.objectContaining({ projectId: WEB, taskId: "web1", error: "Task session is not running." }),
		]);
		expect(harness.started).toEqual([]);
		// The same unblocking seen again (another Done move of an unrelated card's run) is not tried again.
		await harness.finish(DB, "db1");
		expect(harness.reported).toHaveLength(1);
	});

	it("messages a card once when its two prerequisites finish at the same time", async () => {
		const harness = createHarness(
			{
				[DB]: board({ trash: [card("db1")] }),
				[API]: board({ trash: [card("api1")] }),
				[WEB]: board({
					in_progress: [
						card("web1", [
							{ taskId: "db1", projectId: DB },
							{ taskId: "api1", projectId: API },
						]),
					],
				}),
			},
			{},
			new Set([`${WEB}/web1`]),
		);
		const [first, second] = await Promise.all([harness.finish(DB, "db1"), harness.finish(API, "api1")]);
		expect(harness.messaged).toHaveLength(1);
		expect([...first.notifiedTasks, ...second.notifiedTasks].map((task) => task.taskId)).toEqual(["web1"]);
	});

	it("messages the card again when a prerequisite is reopened and finished again", async () => {
		const harness = createHarness(
			{ [DB]: board({ trash: [card("db1")], in_progress: [card("db2", [{ taskId: "db1" }])] }) },
			{},
			new Set([`${DB}/db2`]),
		);
		await harness.finish(DB, "db1");
		const reopened = moveTaskToColumn(harness.boards[DB] as RuntimeBoardData, "db1", "review", 100).board;
		harness.boards[DB] = moveTaskToColumn(reopened, "db1", "trash", 200).board;
		await harness.finish(DB, "db1");
		expect(harness.messaged.map((entry) => entry.taskId)).toEqual(["db2", "db2"]);
	});
});
