import { NO_CROSS_PROJECT_TASKS, type PrerequisiteContext } from "@runtime-task-prerequisites";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useLinkedBacklogTaskActions } from "@/hooks/use-linked-backlog-task-actions";
import { getDetailTerminalTaskId } from "@/hooks/use-terminal-panels";
import type { RuntimeCrossProjectAutoStartResponse } from "@/runtime/types";
import type { BoardCard, BoardData, BoardDependency } from "@/types";

const trackTaskDependencyCreatedMock = vi.hoisted(() => vi.fn());
const trackTasksAutoStartedFromDependencyMock = vi.hoisted(() => vi.fn());
const waitForTaskDoneOnServerMock = vi.hoisted(() => vi.fn(async (_taskId: string) => true));
const showAppToastMock = vi.hoisted(() => vi.fn());

vi.mock("@/stores/board-persistence-confirmations", () => ({
	waitForTaskDoneOnServer: waitForTaskDoneOnServerMock,
}));

vi.mock("@/components/app-toaster", () => ({
	showAppToast: showAppToastMock,
}));

vi.mock("@/telemetry/events", () => ({
	trackTaskDependencyCreated: trackTaskDependencyCreatedMock,
	trackTasksAutoStartedFromDependency: trackTasksAutoStartedFromDependencyMock,
}));

function createTask(taskId: string, prompt: string, createdAt: number): BoardCard {
	return {
		id: taskId,
		title: prompt,
		prompt,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt,
		updatedAt: createdAt,
	};
}

function createBoard(dependencies: BoardDependency[] = []): BoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: [createTask("task-1", "Backlog task", 1), createTask("task-3", "Second backlog task", 3)],
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{
				id: "review",
				title: "Review",
				cards: [createTask("task-2", "Review task", 2)],
			},
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies,
	};
}

const SAME_BOARD_ONLY: PrerequisiteContext = { lookupCrossProjectTask: NO_CROSS_PROJECT_TASKS };
const NO_CROSS_PROJECT_AUTO_START = async (): Promise<RuntimeCrossProjectAutoStartResponse | null> => null;

interface HookSnapshot {
	board: BoardData;
	handleCreateDependency: (fromTaskId: string, toTaskId: string) => void;
	confirmMoveTaskToTrash: (task: BoardCard, currentBoard?: BoardData) => Promise<void>;
	requestMoveTaskToTrash: (
		taskId: string,
		fromColumnId: "backlog" | "in_progress" | "review" | "trash",
	) => Promise<void>;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((nextResolve) => {
		resolve = nextResolve;
	});
	return { promise, resolve };
}

function HookHarness({
	boardFactory,
	onSnapshot,
	kickoffTaskInProgress,
	startBacklogTaskWithAnimation,
	waitForBacklogStartAnimationAvailability,
	stopTaskSession,
	cleanupTaskWorkspace,
	prerequisites = SAME_BOARD_ONLY,
	startCrossProjectDependents = NO_CROSS_PROJECT_AUTO_START,
}: {
	boardFactory?: () => BoardData;
	onSnapshot: (snapshot: HookSnapshot) => void;
	kickoffTaskInProgress?: (
		task: BoardCard,
		taskId: string,
		fromColumnId: "backlog" | "in_progress" | "review" | "trash",
		options?: { optimisticMove?: boolean },
	) => Promise<boolean>;
	startBacklogTaskWithAnimation?: (task: BoardCard) => Promise<boolean>;
	waitForBacklogStartAnimationAvailability?: () => Promise<void>;
	stopTaskSession?: (taskId: string) => Promise<void>;
	cleanupTaskWorkspace?: (taskId: string) => Promise<unknown>;
	prerequisites?: PrerequisiteContext;
	startCrossProjectDependents?: (
		taskId: string,
		startingTaskIds: readonly string[],
	) => Promise<RuntimeCrossProjectAutoStartResponse | null>;
}): null {
	const [board, setBoard] = useState<BoardData>(() => (boardFactory ? boardFactory() : createBoard()));
	const actions = useLinkedBacklogTaskActions({
		board,
		setBoard,
		setSelectedTaskId: () => {},
		stopTaskSession: stopTaskSession ?? (async () => {}),
		cleanupTaskWorkspace: cleanupTaskWorkspace ?? (async () => null),
		maybeRequestNotificationPermissionForTaskStart: () => {},
		kickoffTaskInProgress: kickoffTaskInProgress ?? (async (_task: BoardCard, _taskId: string) => true),
		startBacklogTaskWithAnimation,
		waitForBacklogStartAnimationAvailability,
		prerequisites,
		startCrossProjectDependents,
	});

	useEffect(() => {
		onSnapshot({
			board,
			handleCreateDependency: actions.handleCreateDependency,
			confirmMoveTaskToTrash: actions.confirmMoveTaskToTrash,
			requestMoveTaskToTrash: actions.requestMoveTaskToTrash,
		});
	}, [
		actions.confirmMoveTaskToTrash,
		actions.handleCreateDependency,
		actions.requestMoveTaskToTrash,
		board,
		onSnapshot,
	]);

	return null;
}

describe("useLinkedBacklogTaskActions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		trackTaskDependencyCreatedMock.mockReset();
		trackTasksAutoStartedFromDependencyMock.mockReset();
		waitForTaskDoneOnServerMock.mockReset();
		waitForTaskDoneOnServerMock.mockImplementation(async () => true);
		showAppToastMock.mockReset();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("tracks dependency creation after a valid link is added", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;

		await act(async () => {
			initialSnapshot.handleCreateDependency("task-1", "task-2");
		});

		if (latestSnapshot === null) {
			throw new Error("Expected an updated hook snapshot.");
		}
		const snapshot = latestSnapshot as HookSnapshot;

		expect(trackTaskDependencyCreatedMock).toHaveBeenCalledTimes(1);
		expect(snapshot.board.dependencies).toHaveLength(1);
		expect(snapshot.board.dependencies[0]).toMatchObject({
			fromTaskId: "task-1",
			toTaskId: "task-2",
		});
	});

	it("links two cards outside Backlog: the first depends on the second, with no live link", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const boardWithRunningCard = (): BoardData => {
			const board = createBoard();
			return {
				...board,
				columns: board.columns.map((column) =>
					column.id === "in_progress" ? { ...column, cards: [createTask("task-4", "Running task", 4)] } : column,
				),
			};
		};

		await act(async () => {
			root.render(
				<HookHarness
					boardFactory={boardWithRunningCard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		await act(async () => {
			(latestSnapshot as HookSnapshot | null)?.handleCreateDependency("task-4", "task-2");
		});

		const snapshot = latestSnapshot as HookSnapshot | null;
		const running = snapshot?.board.columns
			.find((column) => column.id === "in_progress")
			?.cards.find((card) => card.id === "task-4");
		expect(showAppToastMock).not.toHaveBeenCalled();
		expect(trackTaskDependencyCreatedMock).toHaveBeenCalledTimes(1);
		expect(running?.dependsOn).toEqual([{ taskId: "task-2" }]);
		expect(snapshot?.board.dependencies).toEqual([]);
	});

	it("tracks how many linked tasks were auto-started when a parent task is trashed", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const kickoffTaskInProgress = vi.fn(async () => true);
		const boardFactory = () =>
			createBoard([
				{ id: "dep-1", fromTaskId: "task-1", toTaskId: "task-2", createdAt: 10 },
				{ id: "dep-2", fromTaskId: "task-3", toTaskId: "task-2", createdAt: 11 },
			]);

		await act(async () => {
			root.render(
				<HookHarness
					boardFactory={boardFactory}
					kickoffTaskInProgress={kickoffTaskInProgress}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;
		const reviewTask = initialSnapshot.board.columns.find((column) => column.id === "review")?.cards[0];
		if (!reviewTask) {
			throw new Error("Expected a review task.");
		}

		await act(async () => {
			await initialSnapshot.confirmMoveTaskToTrash(reviewTask, initialSnapshot.board);
		});

		expect(kickoffTaskInProgress).toHaveBeenCalledTimes(2);
		expect(trackTasksAutoStartedFromDependencyMock).toHaveBeenCalledWith(2);
	});

	it("uses animated backlog starts for dependency-unblocked tasks when available", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const kickoffTaskInProgress = vi.fn(async () => true);
		const startBacklogTaskWithAnimation = vi.fn(async (task: BoardCard) => task.id === "task-1");
		const waitForBacklogStartAnimationAvailability = vi.fn(async () => {});
		const boardFactory = () =>
			createBoard([
				{ id: "dep-1", fromTaskId: "task-1", toTaskId: "task-2", createdAt: 10 },
				{ id: "dep-2", fromTaskId: "task-3", toTaskId: "task-2", createdAt: 11 },
			]);

		await act(async () => {
			root.render(
				<HookHarness
					boardFactory={boardFactory}
					kickoffTaskInProgress={kickoffTaskInProgress}
					startBacklogTaskWithAnimation={startBacklogTaskWithAnimation}
					waitForBacklogStartAnimationAvailability={waitForBacklogStartAnimationAvailability}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;
		const reviewTask = initialSnapshot.board.columns.find((column) => column.id === "review")?.cards[0];
		if (!reviewTask) {
			throw new Error("Expected a review task.");
		}

		await act(async () => {
			await initialSnapshot.confirmMoveTaskToTrash(reviewTask, initialSnapshot.board);
		});

		expect(startBacklogTaskWithAnimation).toHaveBeenCalledTimes(2);
		expect(startBacklogTaskWithAnimation.mock.calls[0]?.[0]).toMatchObject({ id: "task-1" });
		expect(startBacklogTaskWithAnimation.mock.calls[1]?.[0]).toMatchObject({ id: "task-3" });
		expect(waitForBacklogStartAnimationAvailability).toHaveBeenCalledTimes(1);
		expect(kickoffTaskInProgress).not.toHaveBeenCalled();
		expect(trackTasksAutoStartedFromDependencyMock).toHaveBeenCalledWith(1);
	});

	it("stops the main task session and its detail terminal shell when a task is trashed", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const stopTaskSession = vi.fn(async (_taskId: string) => {});

		await act(async () => {
			root.render(
				<HookHarness
					stopTaskSession={stopTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;
		const reviewTask = initialSnapshot.board.columns.find((column) => column.id === "review")?.cards[0];
		if (!reviewTask) {
			throw new Error("Expected a review task.");
		}

		await act(async () => {
			await initialSnapshot.confirmMoveTaskToTrash(reviewTask, initialSnapshot.board);
		});

		expect(stopTaskSession).toHaveBeenCalledTimes(2);
		expect(stopTaskSession).toHaveBeenNthCalledWith(1, reviewTask.id);
		expect(stopTaskSession).toHaveBeenNthCalledWith(2, getDetailTerminalTaskId(reviewTask.id));
	});

	it("trashes tasks directly through the request handler", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const cleanupTaskWorkspace = vi.fn(async (_taskId: string) => null);

		await act(async () => {
			root.render(
				<HookHarness
					cleanupTaskWorkspace={cleanupTaskWorkspace}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;

		await act(async () => {
			await initialSnapshot.requestMoveTaskToTrash("task-2", "review");
		});

		if (latestSnapshot === null) {
			throw new Error("Expected an updated hook snapshot.");
		}
		const nextSnapshot = latestSnapshot as HookSnapshot;
		expect(nextSnapshot.board.columns.find((column) => column.id === "review")?.cards).toHaveLength(0);
		expect(nextSnapshot.board.columns.find((column) => column.id === "trash")?.cards[0]?.id).toBe("task-2");
		expect(cleanupTaskWorkspace).toHaveBeenCalledWith("task-2");
	});

	it("can queue the next dependency-unblocked animation before the previous start resolves", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const firstKickoff = createDeferred<boolean>();
		const secondKickoff = createDeferred<boolean>();
		const waitForSecondAnimation = createDeferred<void>();
		const startBacklogTaskWithAnimation = vi.fn((task: BoardCard) => {
			if (task.id === "task-1") {
				return firstKickoff.promise;
			}
			return secondKickoff.promise;
		});
		const waitForBacklogStartAnimationAvailability = vi.fn(async () => {
			await waitForSecondAnimation.promise;
		});
		const boardFactory = () =>
			createBoard([
				{ id: "dep-1", fromTaskId: "task-1", toTaskId: "task-2", createdAt: 10 },
				{ id: "dep-2", fromTaskId: "task-3", toTaskId: "task-2", createdAt: 11 },
			]);

		await act(async () => {
			root.render(
				<HookHarness
					boardFactory={boardFactory}
					startBacklogTaskWithAnimation={startBacklogTaskWithAnimation}
					waitForBacklogStartAnimationAvailability={waitForBacklogStartAnimationAvailability}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;
		const reviewTask = initialSnapshot.board.columns.find((column) => column.id === "review")?.cards[0];
		if (!reviewTask) {
			throw new Error("Expected a review task.");
		}

		let movePromise: Promise<void> | null = null;
		await act(async () => {
			movePromise = initialSnapshot.confirmMoveTaskToTrash(reviewTask, initialSnapshot.board);
			await Promise.resolve();
		});

		expect(startBacklogTaskWithAnimation).toHaveBeenCalledTimes(1);
		expect(startBacklogTaskWithAnimation.mock.calls[0]?.[0]).toMatchObject({ id: "task-1" });

		await act(async () => {
			waitForSecondAnimation.resolve();
			await Promise.resolve();
		});

		expect(startBacklogTaskWithAnimation).toHaveBeenCalledTimes(2);
		expect(startBacklogTaskWithAnimation.mock.calls[1]?.[0]).toMatchObject({ id: "task-3" });

		await act(async () => {
			firstKickoff.resolve(true);
			secondKickoff.resolve(true);
			await movePromise;
		});

		expect(trackTasksAutoStartedFromDependencyMock).toHaveBeenCalledWith(2);
	});
	it("stops, cleans up and auto-starts nothing until the server has the move to Done", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const saved = createDeferred<boolean>();
		waitForTaskDoneOnServerMock.mockImplementation(() => saved.promise);
		const stopTaskSession = vi.fn(async (_taskId: string) => {});
		const cleanupTaskWorkspace = vi.fn(async (_taskId: string) => null);
		const kickoffTaskInProgress = vi.fn(async () => true);
		const boardFactory = () =>
			createBoard([{ id: "dep-1", fromTaskId: "task-1", toTaskId: "task-2", createdAt: 10 }]);

		await act(async () => {
			root.render(
				<HookHarness
					boardFactory={boardFactory}
					stopTaskSession={stopTaskSession}
					cleanupTaskWorkspace={cleanupTaskWorkspace}
					kickoffTaskInProgress={kickoffTaskInProgress}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		const initialSnapshot = latestSnapshot as unknown as HookSnapshot;

		let movePromise: Promise<void> | null = null;
		await act(async () => {
			movePromise = initialSnapshot.requestMoveTaskToTrash("task-2", "review");
			await Promise.resolve();
		});

		expect(waitForTaskDoneOnServerMock).toHaveBeenCalledWith("task-2");
		expect(
			(latestSnapshot as unknown as HookSnapshot).board.columns.find((c) => c.id === "trash")?.cards[0]?.id,
		).toBe("task-2");
		expect(stopTaskSession).not.toHaveBeenCalled();
		expect(cleanupTaskWorkspace).not.toHaveBeenCalled();
		expect(kickoffTaskInProgress).not.toHaveBeenCalled();

		await act(async () => {
			saved.resolve(true);
			await movePromise;
		});

		expect(kickoffTaskInProgress).toHaveBeenCalledTimes(1);
		expect(stopTaskSession).toHaveBeenCalledWith("task-2");
		expect(cleanupTaskWorkspace).toHaveBeenCalledWith("task-2");
	});

	it("leaves the session and worktree alone and warns when the move to Done is not saved", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		waitForTaskDoneOnServerMock.mockImplementation(async () => false);
		const stopTaskSession = vi.fn(async (_taskId: string) => {});
		const cleanupTaskWorkspace = vi.fn(async (_taskId: string) => null);
		const kickoffTaskInProgress = vi.fn(async () => true);
		const boardFactory = () =>
			createBoard([{ id: "dep-1", fromTaskId: "task-1", toTaskId: "task-2", createdAt: 10 }]);

		await act(async () => {
			root.render(
				<HookHarness
					boardFactory={boardFactory}
					stopTaskSession={stopTaskSession}
					cleanupTaskWorkspace={cleanupTaskWorkspace}
					kickoffTaskInProgress={kickoffTaskInProgress}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		const initialSnapshot = latestSnapshot as unknown as HookSnapshot;

		await act(async () => {
			await initialSnapshot.requestMoveTaskToTrash("task-2", "review");
		});

		expect(stopTaskSession).not.toHaveBeenCalled();
		expect(cleanupTaskWorkspace).not.toHaveBeenCalled();
		expect(kickoffTaskInProgress).not.toHaveBeenCalled();
		expect(trackTasksAutoStartedFromDependencyMock).not.toHaveBeenCalled();
		expect(showAppToastMock).toHaveBeenCalledTimes(1);
		expect(showAppToastMock.mock.calls[0]?.[0]).toMatchObject({ intent: "warning" });
	});

	it("starts a join card once when its prerequisites are trashed back to back before a re-render", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const kickoffTaskInProgress = vi.fn(async (_task: BoardCard, _taskId: string) => true);
		const boardFactory = (): BoardData => {
			const board = createBoard([
				{ id: "dep-1", fromTaskId: "task-1", toTaskId: "task-2", createdAt: 10 },
				{ id: "dep-2", fromTaskId: "task-1", toTaskId: "task-4", createdAt: 11 },
			]);
			return {
				...board,
				columns: board.columns.map((column) =>
					column.id === "review"
						? { ...column, cards: [...column.cards, createTask("task-4", "Second review task", 4)] }
						: column,
				),
			};
		};

		await act(async () => {
			root.render(
				<HookHarness
					boardFactory={boardFactory}
					kickoffTaskInProgress={kickoffTaskInProgress}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (latestSnapshot === null) {
			throw new Error("Expected a hook snapshot.");
		}
		const initialSnapshot = latestSnapshot as HookSnapshot;

		await act(async () => {
			// Both requests start in the same tick, so React has not re-rendered in between.
			const firstMove = initialSnapshot.requestMoveTaskToTrash("task-2", "review");
			const secondMove = initialSnapshot.requestMoveTaskToTrash("task-4", "review");
			await Promise.all([firstMove, secondMove]);
		});

		expect(kickoffTaskInProgress).toHaveBeenCalledTimes(1);
		expect(kickoffTaskInProgress.mock.calls[0]?.[1]).toBe("task-1");
		if (latestSnapshot === null) {
			throw new Error("Expected an updated hook snapshot.");
		}
		const finalBoard = (latestSnapshot as HookSnapshot).board;
		expect(
			finalBoard.columns
				.find((column) => column.id === "trash")
				?.cards.map((card) => card.id)
				.sort(),
		).toEqual(["task-2", "task-4"]);
	});

	describe("sked fork: cross-project prerequisites", () => {
		const DB_REF = { taskId: "db001", projectId: "skedai-db" };
		const dbTaskIn = (columnId: "in_progress" | "trash"): PrerequisiteContext => ({
			lookupCrossProjectTask: (projectId, taskId) =>
				projectId === DB_REF.projectId && taskId === DB_REF.taskId ? { columnId, title: "Migrate schema" } : null,
		});
		// task-1 waits on task-2 (same board, in Review) and on db001 (another project's board).
		const boardFactory = (): BoardData => {
			const board = createBoard([{ id: "dep-1", fromTaskId: "task-1", toTaskId: "task-2", createdAt: 10 }]);
			return {
				...board,
				columns: board.columns.map((column) =>
					column.id === "backlog"
						? {
								...column,
								cards: column.cards.map((card) =>
									card.id === "task-1" ? { ...card, dependsOn: [DB_REF] } : card,
								),
							}
						: column,
				),
			};
		};

		async function moveTask2ToDone(
			prerequisites: PrerequisiteContext,
			fromColumnId: "review" | "in_progress" = "review",
		): Promise<{
			kickoffTaskInProgress: ReturnType<typeof vi.fn>;
			startCrossProjectDependents: ReturnType<typeof vi.fn>;
		}> {
			let latestSnapshot: HookSnapshot | null = null;
			const kickoffTaskInProgress = vi.fn(async (_task: BoardCard, _taskId: string) => true);
			const startCrossProjectDependents = vi.fn(
				async (
					_taskId: string,
					_startingTaskIds: readonly string[],
				): Promise<RuntimeCrossProjectAutoStartResponse> => ({
					ok: true,
					startedTasks: [{ projectId: "skedai-web", taskId: "web01", title: "Use the new schema" }],
					failedTasks: [],
					notifiedTasks: [],
					notifyFailedTasks: [],
				}),
			);
			const factory = (): BoardData => {
				const board = boardFactory();
				if (fromColumnId === "review") {
					return board;
				}
				const task2 = board.columns.find((column) => column.id === "review")?.cards[0];
				return {
					...board,
					columns: board.columns.map((column) =>
						column.id === "review"
							? { ...column, cards: [] }
							: column.id === "in_progress" && task2
								? { ...column, cards: [task2] }
								: column,
					),
				};
			};
			await act(async () => {
				root.render(
					<HookHarness
						boardFactory={factory}
						kickoffTaskInProgress={kickoffTaskInProgress}
						prerequisites={prerequisites}
						startCrossProjectDependents={startCrossProjectDependents}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});
			await act(async () => {
				await (latestSnapshot as HookSnapshot | null)?.requestMoveTaskToTrash("task-2", fromColumnId);
			});
			return { kickoffTaskInProgress, startCrossProjectDependents };
		}

		it("holds back a waiting card while its cross-project prerequisite is open", async () => {
			const { kickoffTaskInProgress } = await moveTask2ToDone(dbTaskIn("in_progress"));
			expect(kickoffTaskInProgress).not.toHaveBeenCalled();
		});

		it("starts the waiting card when its cross-project prerequisite is already done", async () => {
			const { kickoffTaskInProgress } = await moveTask2ToDone(dbTaskIn("trash"));
			expect(kickoffTaskInProgress).toHaveBeenCalledTimes(1);
			expect(kickoffTaskInProgress.mock.calls[0]?.[1]).toBe("task-1");
		});

		it("asks the runtime to start waiting cards on other boards after a saved Review to Done move", async () => {
			const { startCrossProjectDependents } = await moveTask2ToDone(dbTaskIn("in_progress"));
			expect(startCrossProjectDependents).toHaveBeenCalledWith("task-2", []);
			expect(showAppToastMock).toHaveBeenCalledWith(
				expect.objectContaining({ intent: "success", message: expect.stringContaining('"Use the new schema"') }),
			);
		});

		it("names the cards it auto-starts itself, so the runtime does not also message them", async () => {
			const { kickoffTaskInProgress, startCrossProjectDependents } = await moveTask2ToDone(dbTaskIn("trash"));
			expect(kickoffTaskInProgress.mock.calls[0]?.[1]).toBe("task-1");
			expect(startCrossProjectDependents).toHaveBeenCalledWith("task-2", ["task-1"]);
		});

		it("warns when the runtime could not be asked", async () => {
			let latestSnapshot: HookSnapshot | null = null;
			await act(async () => {
				root.render(
					<HookHarness
						boardFactory={boardFactory}
						prerequisites={dbTaskIn("in_progress")}
						startCrossProjectDependents={async () => null}
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});
			await act(async () => {
				await (latestSnapshot as HookSnapshot | null)?.requestMoveTaskToTrash("task-2", "review");
			});
			expect(showAppToastMock).toHaveBeenCalledWith(
				expect.objectContaining({
					intent: "warning",
					message: expect.stringContaining("Could not check other projects"),
				}),
			);
		});

		it("does not ask the runtime when the card reached Done from another column", async () => {
			const { startCrossProjectDependents } = await moveTask2ToDone(dbTaskIn("in_progress"), "in_progress");
			expect(startCrossProjectDependents).not.toHaveBeenCalled();
		});

		it("does not ask the runtime when the move to Done was not saved", async () => {
			waitForTaskDoneOnServerMock.mockResolvedValueOnce(false);
			const { startCrossProjectDependents } = await moveTask2ToDone(dbTaskIn("in_progress"));
			expect(startCrossProjectDependents).not.toHaveBeenCalled();
		});
	});
});
