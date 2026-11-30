import { describe, expect, it } from "vitest";

import { type RuntimeBoardColumnId, type RuntimeBoardData, runtimeBoardDataSchema } from "../../src/core/api-contract";
import {
	addTaskDependency,
	addTaskToColumn,
	canAddTaskDependency,
	countPendingPrerequisites,
	deleteTasksFromBoard,
	moveTaskToColumn,
	recordLinkedPrerequisites,
	recordTaskPrerequisite,
	removeTaskDependency,
	removeTaskPrerequisite,
	type TaskLinkDirection,
	trashTaskAndGetReadyLinkedTaskIds,
	updateTask,
	updateTaskDependencies,
} from "../../src/core/task-board-mutations";
import { NO_CROSS_PROJECT_TASKS, type PrerequisiteContext } from "../../src/core/task-prerequisites";

const SAME_BOARD_ONLY: PrerequisiteContext = { lookupCrossProjectTask: NO_CROSS_PROJECT_TASKS };

function createBoard(): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

describe("deleteTasksFromBoard", () => {
	it("removes a trashed task and any dependencies that reference it", () => {
		const createA = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task A", baseRef: "main" },
			() => "aaaaa111",
		);
		const createB = addTaskToColumn(createA.board, "review", { prompt: "Task B", baseRef: "main" }, () => "bbbbb111");
		const linked = addTaskDependency(createB.board, "aaaaa", "bbbbb");
		if (!linked.added) {
			throw new Error("Expected dependency to be created.");
		}
		const trashed = trashTaskAndGetReadyLinkedTaskIds(linked.board, "bbbbb", SAME_BOARD_ONLY);
		const deleted = deleteTasksFromBoard(trashed.board, ["bbbbb"]);

		expect(deleted.deleted).toBe(true);
		expect(deleted.deletedTaskIds).toEqual(["bbbbb"]);
		expect(deleted.board.columns.find((column) => column.id === "trash")?.cards).toEqual([]);
		expect(deleted.board.dependencies).toEqual([]);
	});

	it("removes multiple trashed tasks at once", () => {
		const createA = addTaskToColumn(createBoard(), "trash", { prompt: "Task A", baseRef: "main" }, () => "aaaaa111");
		const createB = addTaskToColumn(createA.board, "trash", { prompt: "Task B", baseRef: "main" }, () => "bbbbb111");

		const deleted = deleteTasksFromBoard(createB.board, ["aaaaa", "bbbbb"]);

		expect(deleted.deleted).toBe(true);
		expect(deleted.deletedTaskIds.sort()).toEqual(["aaaaa", "bbbbb"]);
		expect(deleted.board.columns.find((column) => column.id === "trash")?.cards).toEqual([]);
	});
});

describe("task images", () => {
	it("preserves images when creating and updating tasks", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task with image",
				baseRef: "main",
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
			},
			() => "aaaaa111",
		);

		expect(created.task.images).toEqual([
			{
				id: "img-1",
				data: "abc123",
				mimeType: "image/png",
			},
		]);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task with updated image",
			baseRef: "main",
			images: [
				{
					id: "img-2",
					data: "def456",
					mimeType: "image/jpeg",
				},
			],
		});

		expect(updated.task?.images).toEqual([
			{
				id: "img-2",
				data: "def456",
				mimeType: "image/jpeg",
			},
		]);
	});
});

describe("per-task agent/model/provider overrides", () => {
	it("persists agentId on the card when creating a task", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Smart task", baseRef: "main", agentId: "claude" },
			() => "aaaaa111",
		);

		expect(created.task.agentId).toBe("claude");
	});

	it("persists task-level Cline settings on the card when creating a task", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Dumb task",
				baseRef: "main",
				agentId: "cline",
				clineSettings: {
					providerId: "anthropic",
					modelId: "claude-sonnet-4-20250514",
					reasoningEffort: "high",
				},
			},
			() => "aaaaa111",
		);

		expect(created.task.agentId).toBe("cline");
		expect(created.task.clineSettings).toEqual({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-20250514",
			reasoningEffort: "high",
		});
	});

	it("leaves override fields undefined when not provided", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Default task", baseRef: "main" },
			() => "aaaaa111",
		);

		expect(created.task.agentId).toBeUndefined();
		expect(created.task.clineSettings).toBeUndefined();
	});

	it("updates agentId from undefined to a value", () => {
		const created = addTaskToColumn(createBoard(), "backlog", { prompt: "Task", baseRef: "main" }, () => "aaaaa111");
		expect(created.task.agentId).toBeUndefined();

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task",
			baseRef: "main",
			agentId: "codex",
		});

		expect(updated.updated).toBe(true);
		expect(updated.task?.agentId).toBe("codex");
	});

	it("updates clineModelId", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{ prompt: "Task", baseRef: "main", clineSettings: { modelId: "old-model" } },
			() => "aaaaa111",
		);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task",
			baseRef: "main",
			clineSettings: { modelId: "new-model" },
		});

		expect(updated.task?.clineSettings?.modelId).toBe("new-model");
	});

	it("preserves existing overrides when update input omits them (undefined)", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task",
				baseRef: "main",
				agentId: "claude",
				clineSettings: {
					providerId: "anthropic",
					modelId: "claude-sonnet-4-20250514",
					reasoningEffort: "low",
				},
			},
			() => "aaaaa111",
		);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Updated prompt",
			baseRef: "main",
			// agentId and clineSettings are undefined, so existing overrides should persist
		});

		expect(updated.task?.agentId).toBe("claude");
		expect(updated.task?.clineSettings).toEqual({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-20250514",
			reasoningEffort: "low",
		});
	});

	it("clears overrides when update input provides null", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Task",
				baseRef: "main",
				agentId: "codex",
				clineSettings: {
					providerId: "openai",
					modelId: "gpt-4",
					reasoningEffort: "medium",
				},
			},
			() => "aaaaa111",
		);

		const updated = updateTask(created.board, created.task.id, {
			prompt: "Task",
			baseRef: "main",
			agentId: null,
			clineSettings: null,
		});

		expect(updated.task?.agentId).toBeUndefined();
		expect(updated.task?.clineSettings).toBeUndefined();
	});

	it("preserves overrides across move operations", () => {
		const created = addTaskToColumn(
			createBoard(),
			"backlog",
			{
				prompt: "Movable task",
				baseRef: "main",
				agentId: "claude",
				clineSettings: {
					providerId: "anthropic",
					modelId: "claude-sonnet-4-20250514",
					reasoningEffort: "high",
				},
			},
			() => "aaaaa111",
		);

		const moved = moveTaskToColumn(created.board, created.task.id, "in_progress");

		expect(moved.moved).toBe(true);
		expect(moved.task?.agentId).toBe("claude");
		expect(moved.task?.clineSettings).toEqual({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-20250514",
			reasoningEffort: "high",
		});
	});
});

function columnOf(board: RuntimeBoardData, taskId: string): string | undefined {
	return board.columns.find((column) => column.cards.some((card) => card.id === taskId))?.id;
}

// Builds a board with each task id placed in the given column.
function boardWithTasks(placements: Array<[taskId: string, column: RuntimeBoardColumnId]>): RuntimeBoardData {
	let board = createBoard();
	for (const [taskId, column] of placements) {
		board = addTaskToColumn(board, column, { taskId, prompt: `Task ${taskId}`, baseRef: "main" }, () => taskId).board;
	}
	return board;
}

function link(board: RuntimeBoardData, waitingTaskId: string, prerequisiteTaskId: string): RuntimeBoardData {
	const linked = addTaskDependency(board, waitingTaskId, prerequisiteTaskId);
	if (!linked.added) {
		throw new Error(`Expected link ${waitingTaskId} -> ${prerequisiteTaskId}, got ${linked.reason}.`);
	}
	return linked.board;
}

describe("linked task auto-start waits for ALL prerequisites", () => {
	it("starts a single-prerequisite card when its prerequisite moves review -> done", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
		);

		const trashed = trashTaskAndGetReadyLinkedTaskIds(board, "prereq", SAME_BOARD_ONLY);

		expect(trashed.readyTaskIds).toEqual(["waiting"]);
		expect(trashed.board.dependencies).toEqual([]);
	});

	it("starts a card only after its last review prerequisite moves to done", () => {
		let board = boardWithTasks([
			["waiting", "backlog"],
			["first", "review"],
			["second", "review"],
		]);
		board = link(board, "waiting", "first");
		board = link(board, "waiting", "second");

		const afterFirst = trashTaskAndGetReadyLinkedTaskIds(board, "first", SAME_BOARD_ONLY);
		expect(afterFirst.readyTaskIds).toEqual([]);
		expect(afterFirst.board.dependencies).toEqual([
			expect.objectContaining({ fromTaskId: "waiting", toTaskId: "second" }),
		]);

		const afterSecond = trashTaskAndGetReadyLinkedTaskIds(afterFirst.board, "second", SAME_BOARD_ONLY);
		expect(afterSecond.readyTaskIds).toEqual(["waiting"]);
	});

	it("keeps waiting while a backlog prerequisite is unfinished", () => {
		let board = boardWithTasks([
			["waiting", "backlog"],
			["queued", "backlog"],
			["reviewed", "review"],
		]);
		board = link(board, "waiting", "queued");
		board = link(board, "waiting", "reviewed");

		const trashed = trashTaskAndGetReadyLinkedTaskIds(board, "reviewed", SAME_BOARD_ONLY);

		expect(trashed.readyTaskIds).toEqual([]);
	});

	describe("prerequisite finished from a column other than review (case 1)", () => {
		it("does not start a single-link card when the prerequisite is trashed from in_progress", () => {
			const board = link(
				boardWithTasks([
					["waiting", "backlog"],
					["prereq", "in_progress"],
				]),
				"waiting",
				"prereq",
			);

			const trashed = trashTaskAndGetReadyLinkedTaskIds(board, "prereq", SAME_BOARD_ONLY);

			expect(trashed.readyTaskIds).toEqual([]);
			expect(trashed.board.dependencies).toEqual([]);
		});

		it("does not start the card when its last prerequisite is trashed from in_progress", () => {
			let board = boardWithTasks([
				["waiting", "backlog"],
				["reviewed", "review"],
				["running", "in_progress"],
			]);
			board = link(board, "waiting", "reviewed");
			board = link(board, "waiting", "running");

			const afterReviewed = trashTaskAndGetReadyLinkedTaskIds(board, "reviewed", SAME_BOARD_ONLY);
			expect(afterReviewed.readyTaskIds).toEqual([]);

			const afterRunning = trashTaskAndGetReadyLinkedTaskIds(afterReviewed.board, "running", SAME_BOARD_ONLY);
			expect(afterRunning.readyTaskIds).toEqual([]);
			expect(afterRunning.board.dependencies).toEqual([]);
		});

		it("starts the card when an in_progress prerequisite was dropped first and the last one finishes review", () => {
			let board = boardWithTasks([
				["waiting", "backlog"],
				["reviewed", "review"],
				["running", "in_progress"],
			]);
			board = link(board, "waiting", "reviewed");
			board = link(board, "waiting", "running");

			const afterRunning = trashTaskAndGetReadyLinkedTaskIds(board, "running", SAME_BOARD_ONLY);
			expect(afterRunning.readyTaskIds).toEqual([]);

			const afterReviewed = trashTaskAndGetReadyLinkedTaskIds(afterRunning.board, "reviewed", SAME_BOARD_ONLY);
			expect(afterReviewed.readyTaskIds).toEqual(["waiting"]);
		});
	});

	describe("prerequisite deleted (case 2)", () => {
		it("starts the card when the remaining prerequisite finishes review after the other was deleted", () => {
			let board = boardWithTasks([
				["waiting", "backlog"],
				["deleted", "review"],
				["reviewed", "review"],
			]);
			board = link(board, "waiting", "deleted");
			board = link(board, "waiting", "reviewed");

			const deleted = deleteTasksFromBoard(board, ["deleted"]);
			expect(deleted.board.dependencies).toEqual([
				expect.objectContaining({ fromTaskId: "waiting", toTaskId: "reviewed" }),
			]);

			const trashed = trashTaskAndGetReadyLinkedTaskIds(deleted.board, "reviewed", SAME_BOARD_ONLY);
			expect(trashed.readyTaskIds).toEqual(["waiting"]);
		});

		it("leaves the card in backlog when its last prerequisite is deleted", () => {
			let board = boardWithTasks([
				["waiting", "backlog"],
				["reviewed", "review"],
				["deleted", "review"],
			]);
			board = link(board, "waiting", "reviewed");
			board = link(board, "waiting", "deleted");

			const trashed = trashTaskAndGetReadyLinkedTaskIds(board, "reviewed", SAME_BOARD_ONLY);
			expect(trashed.readyTaskIds).toEqual([]);

			const deleted = deleteTasksFromBoard(trashed.board, ["deleted"]);
			expect(deleted.board.dependencies).toEqual([]);
			expect(columnOf(deleted.board, "waiting")).toBe("backlog");
		});
	});

	it("starts the card exactly once when every prerequisite is trashed in sequence (case 3, bulk done)", () => {
		let board = boardWithTasks([
			["waiting", "backlog"],
			["first", "review"],
			["second", "review"],
			["third", "review"],
		]);
		board = link(board, "waiting", "first");
		board = link(board, "waiting", "second");
		board = link(board, "waiting", "third");

		// Mirrors `task done --column review`: each task is trashed against the latest board.
		const readyPerStep: string[][] = [];
		for (const taskId of ["first", "second", "third"]) {
			const trashed = trashTaskAndGetReadyLinkedTaskIds(board, taskId, SAME_BOARD_ONLY);
			readyPerStep.push(trashed.readyTaskIds);
			board = trashed.board;
		}

		expect(readyPerStep).toEqual([[], [], ["waiting"]]);
	});

	it("starts the join card of a diamond only after both branches are done (case 4)", () => {
		// a -> {b, c} -> d: b and c wait on a; d waits on b and c.
		let board = boardWithTasks([
			["a", "review"],
			["b", "backlog"],
			["c", "backlog"],
			["d", "backlog"],
		]);
		board = link(board, "b", "a");
		board = link(board, "c", "a");
		board = link(board, "d", "b");
		board = link(board, "d", "c");

		const afterA = trashTaskAndGetReadyLinkedTaskIds(board, "a", SAME_BOARD_ONLY);
		expect([...afterA.readyTaskIds].sort()).toEqual(["b", "c"]);
		board = afterA.board;

		for (const taskId of afterA.readyTaskIds) {
			board = moveTaskToColumn(board, taskId, "in_progress").board;
		}
		board = moveTaskToColumn(board, "b", "review").board;
		board = moveTaskToColumn(board, "c", "review").board;
		expect(board.dependencies).toHaveLength(2);

		const afterB = trashTaskAndGetReadyLinkedTaskIds(board, "b", SAME_BOARD_ONLY);
		expect(afterB.readyTaskIds).toEqual([]);

		const afterC = trashTaskAndGetReadyLinkedTaskIds(afterB.board, "c", SAME_BOARD_ONLY);
		expect(afterC.readyTaskIds).toEqual(["d"]);
	});

	it("does not start or error when the waiting card was started manually first (case 5)", () => {
		let board = boardWithTasks([
			["waiting", "backlog"],
			["first", "review"],
			["second", "review"],
		]);
		board = link(board, "waiting", "first");
		board = link(board, "waiting", "second");

		const startedEarly = moveTaskToColumn(board, "waiting", "in_progress");
		expect(startedEarly.board.dependencies).toEqual([]);

		const afterFirst = trashTaskAndGetReadyLinkedTaskIds(startedEarly.board, "first", SAME_BOARD_ONLY);
		expect(afterFirst.moved).toBe(true);
		expect(afterFirst.readyTaskIds).toEqual([]);

		const afterSecond = trashTaskAndGetReadyLinkedTaskIds(afterFirst.board, "second", SAME_BOARD_ONLY);
		expect(afterSecond.moved).toBe(true);
		expect(afterSecond.readyTaskIds).toEqual([]);
	});

	it("starts several cards that each had the trashed card as their only prerequisite", () => {
		let board = boardWithTasks([
			["solo-1", "backlog"],
			["solo-2", "backlog"],
			["joined", "backlog"],
			["shared", "review"],
			["other", "review"],
		]);
		board = link(board, "solo-1", "shared");
		board = link(board, "solo-2", "shared");
		board = link(board, "joined", "shared");
		board = link(board, "joined", "other");

		const trashed = trashTaskAndGetReadyLinkedTaskIds(board, "shared", SAME_BOARD_ONLY);

		expect([...trashed.readyTaskIds].sort()).toEqual(["solo-1", "solo-2"]);
	});
});

describe("countPendingPrerequisites", () => {
	it("counts the unfinished prerequisites a backlog card still waits on", () => {
		let board = boardWithTasks([
			["waiting", "backlog"],
			["first", "review"],
			["second", "in_progress"],
			["third", "backlog"],
		]);
		expect(countPendingPrerequisites(board, "waiting", SAME_BOARD_ONLY)).toBe(0);
		board = link(board, "waiting", "first");
		board = link(board, "waiting", "second");
		board = link(board, "waiting", "third");

		expect(countPendingPrerequisites(board, "waiting", SAME_BOARD_ONLY)).toBe(3);
		expect(countPendingPrerequisites(board, "third", SAME_BOARD_ONLY)).toBe(0);
		expect(
			countPendingPrerequisites(
				trashTaskAndGetReadyLinkedTaskIds(board, "first", SAME_BOARD_ONLY).board,
				"waiting",
				SAME_BOARD_ONLY,
			),
		).toBe(2);
	});
});

describe("dependsOn (sked fork: persistent prerequisite record)", () => {
	function dependsOnOf(board: RuntimeBoardData, taskId: string) {
		for (const column of board.columns) {
			const card = column.cards.find((candidate) => candidate.id === taskId);
			if (card) {
				return card.dependsOn ?? [];
			}
		}
		throw new Error(`Task ${taskId} not found.`);
	}

	it("records the prerequisite on the waiting card when a link is created", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
		);

		expect(dependsOnOf(board, "waiting")).toEqual([{ taskId: "prereq" }]);
		expect(dependsOnOf(board, "prereq")).toEqual([]);
	});

	it("uses the backlog card as the waiting side whatever order the link arguments come in", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "in_progress"],
			]),
			"prereq",
			"waiting",
		);

		expect(dependsOnOf(board, "waiting")).toEqual([{ taskId: "prereq" }]);
		expect(dependsOnOf(board, "prereq")).toEqual([]);
	});

	it("does not duplicate a prerequisite that is linked again", () => {
		let board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
		);
		// Starting the waiting card prunes the live link; sending it back to backlog allows linking again.
		board = moveTaskToColumn(board, "waiting", "in_progress").board;
		board = moveTaskToColumn(board, "waiting", "backlog").board;
		expect(board.dependencies).toEqual([]);
		board = link(board, "waiting", "prereq");

		expect(dependsOnOf(board, "waiting")).toEqual([{ taskId: "prereq" }]);
		expect(dependsOnOf(recordTaskPrerequisite(board, "waiting", "prereq"), "waiting")).toEqual([
			{ taskId: "prereq" },
		]);
	});

	it("removes only the unlinked prerequisite", () => {
		let board = boardWithTasks([
			["waiting", "backlog"],
			["first", "review"],
			["second", "in_progress"],
		]);
		board = link(board, "waiting", "first");
		board = link(board, "waiting", "second");
		const firstLink = board.dependencies.find((dependency) => dependency.toTaskId === "first");
		if (!firstLink) {
			throw new Error("Expected the first link.");
		}

		const unlinked = removeTaskDependency(board, firstLink.id);

		expect(unlinked.removed).toBe(true);
		expect(dependsOnOf(unlinked.board, "waiting")).toEqual([{ taskId: "second" }]);
		expect(unlinked.board.dependencies).toEqual([
			expect.objectContaining({ fromTaskId: "waiting", toTaskId: "second" }),
		]);
	});

	it("leaves dependsOn alone when the dependency id is unknown", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
		);

		const unlinked = removeTaskDependency(board, "missing");

		expect(unlinked.removed).toBe(false);
		expect(unlinked.board).toBe(board);
	});

	it("survives the prerequisite moving to done", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["first", "review"],
				["second", "review"],
			]),
			"waiting",
			"first",
		);
		const linkedBoth = link(board, "waiting", "second");

		const trashed = trashTaskAndGetReadyLinkedTaskIds(linkedBoth, "first", SAME_BOARD_ONLY);

		expect(trashed.board.dependencies).toEqual([
			expect.objectContaining({ fromTaskId: "waiting", toTaskId: "second" }),
		]);
		expect(dependsOnOf(trashed.board, "waiting")).toEqual([{ taskId: "first" }, { taskId: "second" }]);
	});

	it("survives the dependent card starting", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
		);

		const started = moveTaskToColumn(board, "waiting", "in_progress");
		const reviewed = moveTaskToColumn(started.board, "waiting", "review");
		const done = moveTaskToColumn(reviewed.board, "waiting", "trash");

		expect(started.board.dependencies).toEqual([]);
		expect(dependsOnOf(started.board, "waiting")).toEqual([{ taskId: "prereq" }]);
		expect(dependsOnOf(done.board, "waiting")).toEqual([{ taskId: "prereq" }]);
	});

	it("keeps the reference when the prerequisite card is deleted", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
		);

		const deleted = deleteTasksFromBoard(trashTaskAndGetReadyLinkedTaskIds(board, "prereq", SAME_BOARD_ONLY).board, [
			"prereq",
		]);

		expect(dependsOnOf(deleted.board, "waiting")).toEqual([{ taskId: "prereq" }]);
	});

	it("backfills links created before dependsOn existed, and is a no-op once recorded", () => {
		let board = boardWithTasks([
			["waiting", "backlog"],
			["first", "review"],
			["second", "backlog"],
		]);
		// A pre-upgrade board: live links, no dependsOn on any card.
		board = {
			...board,
			dependencies: [
				{ id: "dep-1", fromTaskId: "waiting", toTaskId: "first", createdAt: 1 },
				{ id: "dep-2", fromTaskId: "waiting", toTaskId: "second", createdAt: 2 },
			],
		};

		const backfilled = recordLinkedPrerequisites(board);

		expect(dependsOnOf(backfilled, "waiting")).toEqual([{ taskId: "first" }, { taskId: "second" }]);
		expect(dependsOnOf(backfilled, "first")).toEqual([]);
		expect(backfilled.dependencies).toBe(board.dependencies);
		expect(recordLinkedPrerequisites(backfilled)).toBe(backfilled);
	});

	describe("a link flipped by the waiting card starting while its prerequisite is in backlog", () => {
		function flippedBoard(): RuntimeBoardData {
			const linked = link(
				boardWithTasks([
					["waiting", "backlog"],
					["prereq", "backlog"],
				]),
				"waiting",
				"prereq",
			);
			const started = moveTaskToColumn(linked, "waiting", "in_progress").board;
			// Unchanged upstream behaviour: the backlog card becomes the link's waiting side.
			expect(started.dependencies).toEqual([expect.objectContaining({ fromTaskId: "prereq", toTaskId: "waiting" })]);
			return started;
		}

		it("is not backfilled the other way round", () => {
			const board = flippedBoard();

			const backfilled = recordLinkedPrerequisites(board);

			expect(backfilled).toBe(board);
			expect(dependsOnOf(backfilled, "prereq")).toEqual([]);
			expect(dependsOnOf(backfilled, "waiting")).toEqual([{ taskId: "prereq" }]);
		});

		it("is forgotten on the card that recorded it when unlinked", () => {
			const board = flippedBoard();
			const flipped = board.dependencies[0];
			if (!flipped) {
				throw new Error("Expected the flipped link.");
			}

			const unlinked = removeTaskDependency(board, flipped.id);

			expect(unlinked.board.dependencies).toEqual([]);
			expect(dependsOnOf(unlinked.board, "waiting")).toEqual([]);
			expect(dependsOnOf(unlinked.board, "prereq")).toEqual([]);
		});
	});

	it("backfills a pre-upgrade link even when one of its cards was linked after the upgrade", () => {
		let board = boardWithTasks([
			["old-waiting", "backlog"],
			["shared", "review"],
			["new-waiting", "backlog"],
		]);
		board = {
			...board,
			dependencies: [{ id: "legacy", fromTaskId: "old-waiting", toTaskId: "shared", createdAt: 1 }],
		};
		board = link(board, "new-waiting", "shared");

		const backfilled = recordLinkedPrerequisites(board);

		expect(dependsOnOf(backfilled, "old-waiting")).toEqual([{ taskId: "shared" }]);
		expect(dependsOnOf(backfilled, "new-waiting")).toEqual([{ taskId: "shared" }]);
		expect(dependsOnOf(backfilled, "shared")).toEqual([]);
	});

	it("round-trips through the board schema, and loads cards saved before the field existed", () => {
		const board = link(
			boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
		);

		const parsed = runtimeBoardDataSchema.parse(JSON.parse(JSON.stringify(board)));

		expect(dependsOnOf(parsed, "waiting")).toEqual([{ taskId: "prereq" }]);
		expect(parsed.columns.find((column) => column.id === "review")?.cards[0]?.dependsOn).toBeUndefined();
	});

	describe("unlink by task IDs (removeTaskPrerequisite)", () => {
		function removed(result: ReturnType<typeof removeTaskPrerequisite>): RuntimeBoardData {
			if (!result.removed) {
				throw new Error(`Expected the prerequisite to be removed, got ${result.reason}.`);
			}
			return result.board;
		}

		it("removes the live link and the dependsOn entry", () => {
			let board = boardWithTasks([
				["waiting", "backlog"],
				["prereq", "review"],
				["other", "review"],
			]);
			board = link(board, "waiting", "prereq");
			board = link(board, "waiting", "other");

			const unlinked = removed(removeTaskPrerequisite(board, "waiting", "prereq"));

			expect(dependsOnOf(unlinked, "waiting")).toEqual([{ taskId: "other" }]);
			expect(unlinked.dependencies).toEqual([expect.objectContaining({ fromTaskId: "waiting", toTaskId: "other" })]);
		});

		it("removes an entry whose live link is already gone", () => {
			let board = link(
				boardWithTasks([
					["waiting", "backlog"],
					["prereq", "review"],
				]),
				"waiting",
				"prereq",
			);
			board = trashTaskAndGetReadyLinkedTaskIds(board, "prereq", SAME_BOARD_ONLY).board;
			expect(board.dependencies).toEqual([]);
			expect(dependsOnOf(board, "waiting")).toEqual([{ taskId: "prereq" }]);

			const unlinked = removed(removeTaskPrerequisite(board, "waiting", "prereq"));

			expect(dependsOnOf(unlinked, "waiting")).toEqual([]);
		});

		it("removes a link flipped by the waiting card starting", () => {
			let board = link(
				boardWithTasks([
					["waiting", "backlog"],
					["prereq", "backlog"],
				]),
				"waiting",
				"prereq",
			);
			board = moveTaskToColumn(board, "waiting", "in_progress").board;
			expect(board.dependencies).toEqual([expect.objectContaining({ fromTaskId: "prereq", toTaskId: "waiting" })]);

			const unlinked = removed(removeTaskPrerequisite(board, "waiting", "prereq"));

			expect(unlinked.dependencies).toEqual([]);
			expect(dependsOnOf(unlinked, "waiting")).toEqual([]);
		});

		it("removes a flipped link named the way task list shows it, with the other card's entry", () => {
			let board = link(
				boardWithTasks([
					["waiting", "backlog"],
					["prereq", "backlog"],
				]),
				"waiting",
				"prereq",
			);
			board = moveTaskToColumn(board, "waiting", "in_progress").board;
			// task list now shows prereq waiting on waiting.

			const unlinked = removed(removeTaskPrerequisite(board, "prereq", "waiting"));

			expect(unlinked.dependencies).toEqual([]);
			expect(dependsOnOf(unlinked, "waiting")).toEqual([]);
			expect(dependsOnOf(unlinked, "prereq")).toEqual([]);
		});

		it("keeps a link in which the other card waits on this one", () => {
			const board = link(
				boardWithTasks([
					["first", "backlog"],
					["second", "backlog"],
				]),
				"second",
				"first",
			);

			expect(removeTaskPrerequisite(board, "first", "second")).toEqual({ removed: false, reason: "not_linked" });
			expect(board.dependencies).toHaveLength(1);
			expect(removeTaskPrerequisite(board, "missing", "second")).toEqual({
				removed: false,
				reason: "missing_task",
			});
		});

		it("leaves a cross-project ref with the same task ID alone", () => {
			const board = boardWithTasks([["waiting", "backlog"]]);
			const card = board.columns[0]?.cards[0];
			if (!card) {
				throw new Error("Expected the card.");
			}
			card.dependsOn = [{ taskId: "c64f9", projectId: "skedai-db" }];

			expect(removeTaskPrerequisite(board, "waiting", "c64f9")).toEqual({ removed: false, reason: "not_linked" });
		});
	});
});

describe("sked fork: linking cards that are already running", () => {
	type OpenColumn = "backlog" | "in_progress" | "review";
	const OPEN_COLUMNS: OpenColumn[] = ["backlog", "in_progress", "review"];
	const COMBINATIONS = OPEN_COLUMNS.flatMap((first) => OPEN_COLUMNS.map((second) => [first, second] as const));

	function dependsOnOf(board: RuntimeBoardData, taskId: string) {
		const card = board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === taskId);
		if (!card) {
			throw new Error(`Task ${taskId} not found.`);
		}
		return card.dependsOn ?? [];
	}

	function columnOf(board: RuntimeBoardData, taskId: string): RuntimeBoardColumnId | undefined {
		return board.columns.find((column) => column.cards.some((card) => card.id === taskId))?.id;
	}

	function linkIn(
		board: RuntimeBoardData,
		firstTaskId: string,
		secondTaskId: string,
		direction: TaskLinkDirection,
	): RuntimeBoardData {
		const linked = addTaskDependency(board, firstTaskId, secondTaskId, direction);
		if (!linked.added) {
			throw new Error(`Expected link ${firstTaskId} -> ${secondTaskId}, got ${linked.reason}.`);
		}
		return linked.board;
	}

	/** Every way a saved board is normalised when it is read or written. */
	function normalise(board: RuntimeBoardData): RuntimeBoardData {
		return recordLinkedPrerequisites(updateTaskDependencies(board));
	}

	describe("as given (kanban task link): the first card depends on the second, in any columns", () => {
		it.each(COMBINATIONS)("waiting card in %s, prerequisite in %s", (waitingColumn, prerequisiteColumn) => {
			const board = boardWithTasks([
				["waiting", waitingColumn],
				["prereq", prerequisiteColumn],
			]);

			const linked = addTaskDependency(board, "waiting", "prereq", "as_given");

			expect(linked.added).toBe(true);
			expect(linked.link).toEqual({ waitingTaskId: "waiting", prerequisiteTaskId: "prereq" });
			expect(dependsOnOf(linked.board, "waiting")).toEqual([{ taskId: "prereq" }]);
			expect(dependsOnOf(linked.board, "prereq")).toEqual([]);
			if (waitingColumn === "backlog") {
				expect(linked.dependency).toMatchObject({ fromTaskId: "waiting", toTaskId: "prereq" });
				expect(linked.board.dependencies).toEqual([linked.dependency]);
			} else {
				// Only a Backlog card gets the live link that would auto-start it.
				expect(linked.dependency).toBeUndefined();
				expect(linked.board.dependencies).toEqual([]);
			}
			// Reading the board back neither drops, flips nor mirrors the link.
			expect(normalise(linked.board)).toBe(linked.board);
			expect(canAddTaskDependency(linked.board, "waiting", "prereq", "as_given")).toBe(false);
			expect(addTaskDependency(linked.board, "waiting", "prereq", "as_given")).toMatchObject({
				added: false,
				reason: "duplicate",
			});
		});
	});

	describe("backlog waits (the web UI's link gesture)", () => {
		it.each(COMBINATIONS)("first card in %s, second card in %s", (firstColumn, secondColumn) => {
			const board = boardWithTasks([
				["first", firstColumn],
				["second", secondColumn],
			]);
			// Unchanged upstream: with only the second card in Backlog, that card waits on the other.
			const reoriented = firstColumn !== "backlog" && secondColumn === "backlog";
			const waiting = reoriented ? "second" : "first";
			const prerequisite = reoriented ? "first" : "second";

			expect(canAddTaskDependency(board, "first", "second")).toBe(true);
			const linked = addTaskDependency(board, "first", "second");

			expect(linked.added).toBe(true);
			expect(linked.link).toEqual({ waitingTaskId: waiting, prerequisiteTaskId: prerequisite });
			expect(dependsOnOf(linked.board, waiting)).toEqual([{ taskId: prerequisite }]);
			expect(dependsOnOf(linked.board, prerequisite)).toEqual([]);
			expect(linked.board.dependencies).toHaveLength(columnOf(board, waiting) === "backlog" ? 1 : 0);
			expect(normalise(linked.board)).toBe(linked.board);
			expect(canAddTaskDependency(linked.board, "first", "second")).toBe(false);
		});
	});

	it("still refuses a done card, the same card twice and a missing card", () => {
		const board = boardWithTasks([
			["running", "in_progress"],
			["done", "trash"],
		]);
		for (const direction of ["as_given", "backlog_waits"] as const) {
			expect(addTaskDependency(board, "running", "done", direction)).toMatchObject({
				added: false,
				reason: "trash_task",
			});
			expect(addTaskDependency(board, "done", "running", direction)).toMatchObject({
				added: false,
				reason: "trash_task",
			});
			expect(addTaskDependency(board, "running", "running", direction)).toMatchObject({ reason: "same_task" });
			expect(addTaskDependency(board, "running", "nope", direction)).toMatchObject({ reason: "missing_task" });
			expect(canAddTaskDependency(board, "running", "done", direction)).toBe(false);
		}
	});

	it.each(["in_progress", "review"] as const)(
		"never starts or moves a waiting card in %s when its prerequisite finishes",
		(waitingColumn) => {
			const board = linkIn(
				boardWithTasks([
					["waiting", waitingColumn],
					["prereq", "review"],
				]),
				"waiting",
				"prereq",
				"as_given",
			);

			const trashed = trashTaskAndGetReadyLinkedTaskIds(board, "prereq", SAME_BOARD_ONLY);

			expect(trashed.moved).toBe(true);
			expect(trashed.readyTaskIds).toEqual([]);
			expect(columnOf(trashed.board, "waiting")).toBe(waitingColumn);
			expect(dependsOnOf(trashed.board, "waiting")).toEqual([{ taskId: "prereq" }]);
		},
	);

	it("never flips the link while either card moves between columns", () => {
		let board = linkIn(
			boardWithTasks([
				["waiting", "in_progress"],
				["prereq", "backlog"],
			]),
			"waiting",
			"prereq",
			"as_given",
		);
		const moves: Array<[string, RuntimeBoardColumnId]> = [
			["prereq", "in_progress"],
			["waiting", "review"],
			["prereq", "review"],
			["waiting", "in_progress"],
		];
		for (const [taskId, column] of moves) {
			board = normalise(moveTaskToColumn(board, taskId, column).board);
			expect(board.dependencies).toEqual([]);
			expect(dependsOnOf(board, "waiting")).toEqual([{ taskId: "prereq" }]);
			expect(dependsOnOf(board, "prereq")).toEqual([]);
		}
	});

	it("blocks and later auto-starts the waiting card once it is moved back to Backlog, like any Backlog card", () => {
		const linked = linkIn(
			boardWithTasks([
				["waiting", "in_progress"],
				["prereq", "review"],
			]),
			"waiting",
			"prereq",
			"as_given",
		);
		const backInBacklog = moveTaskToColumn(linked, "waiting", "backlog").board;

		expect(countPendingPrerequisites(backInBacklog, "waiting", SAME_BOARD_ONLY)).toBe(1);
		expect(trashTaskAndGetReadyLinkedTaskIds(backInBacklog, "prereq", SAME_BOARD_ONLY).readyTaskIds).toEqual([
			"waiting",
		]);
	});

	it("is removed by unlinking the two task IDs, in the waiting card's order only", () => {
		const board = linkIn(
			boardWithTasks([
				["waiting", "review"],
				["prereq", "in_progress"],
			]),
			"waiting",
			"prereq",
			"as_given",
		);

		expect(removeTaskPrerequisite(board, "prereq", "waiting")).toEqual({ removed: false, reason: "not_linked" });
		const unlinked = removeTaskPrerequisite(board, "waiting", "prereq");
		if (!unlinked.removed) {
			throw new Error(`Expected the link to be removed, got ${unlinked.reason}.`);
		}
		expect(dependsOnOf(unlinked.board, "waiting")).toEqual([]);
		expect(unlinked.board.dependencies).toEqual([]);
	});

	describe("a running card that a Backlog card already waits on", () => {
		// The web UI's gesture made the Backlog card wait on the running one; the running card's agent
		// then finds out it needs the Backlog card too.
		function boardWithBothLinks(): { before: RuntimeBoardData; after: RuntimeBoardData } {
			const before = linkIn(
				boardWithTasks([
					["running", "in_progress"],
					["queued", "backlog"],
				]),
				"running",
				"queued",
				"backlog_waits",
			);
			expect(before.dependencies).toEqual([expect.objectContaining({ fromTaskId: "queued", toTaskId: "running" })]);
			return { before, after: linkIn(before, "running", "queued", "as_given") };
		}

		it("records the running card's dependency without touching the Backlog card's live link", () => {
			const { before, after } = boardWithBothLinks();

			expect(after.dependencies).toEqual(before.dependencies);
			expect(dependsOnOf(after, "running")).toEqual([{ taskId: "queued" }]);
			expect(dependsOnOf(after, "queued")).toEqual([{ taskId: "running" }]);
			expect(normalise(after)).toBe(after);
		});

		it("unlinks each direction on its own", () => {
			const { before, after } = boardWithBothLinks();

			const unlinked = removeTaskPrerequisite(after, "running", "queued");
			if (!unlinked.removed) {
				throw new Error(`Expected the link to be removed, got ${unlinked.reason}.`);
			}
			expect(unlinked.board.dependencies).toEqual(before.dependencies);
			expect(dependsOnOf(unlinked.board, "running")).toEqual([]);
			expect(dependsOnOf(unlinked.board, "queued")).toEqual([{ taskId: "running" }]);
		});
	});
});
