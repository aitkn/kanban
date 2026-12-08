// sked fork: when a card moves from Review to Done, start the backlog cards on OTHER projects' boards
// that name it in `dependsOn` and are now blocked by nothing, and tell running cards on every board
// that it was their last open prerequisite (`running-dependent-notifier.ts`). It runs in the runtime
// because the waiting project may not be open in any browser; same-board auto-start stays with the
// caller that moved the card (`kanban task done`, the web UI), which already holds that board.
// It also starts a Backlog card by hand from the "All projects" board (`startTask`), whose project is
// usually not the one open in the browser: the same steps, behind the same prerequisite check as
// `kanban task start`, and in the same queue, so a manual start and an auto-start never race.

import type {
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeCrossProjectAutoStartedTask,
	RuntimeCrossProjectAutoStartResponse,
	RuntimeProjectsStartTaskResponse,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
	RuntimeWorktreeEnsureResponse,
} from "../core/api-contract";
import { getTaskColumnId, moveTaskToColumn } from "../core/task-board-mutations";
import {
	type CrossProjectTaskLookup,
	createCrossProjectTaskLookup,
	findBacklogTasksWaitingOnCrossProjectTask,
	findCard,
	listOpenPrerequisites,
} from "../core/task-prerequisites";
import { collectReferencedTasksByProjectId } from "./cross-project-task-refs";
import type { RunningDependentNotice, RunningDependentNotifier } from "./running-dependent-notifier";
import type { ProjectBoardSnapshot } from "./workspace-registry";

export interface CrossProjectAutoStartScope {
	workspaceId: string;
	workspacePath: string;
}

export interface CrossProjectAutoStartDependencies {
	loadProjectBoards: () => Promise<ProjectBoardSnapshot[]>;
	ensureTaskWorktree: (input: {
		/** sked fork: the project the card is on, so the start guard can serialize and record it. */
		workspaceId: string;
		cwd: string;
		taskId: string;
		baseRef: string;
	}) => Promise<RuntimeWorktreeEnsureResponse>;
	/** Moves the card from Backlog to In Progress on disk. Returns false when it is no longer in Backlog. */
	moveBacklogTaskToInProgress: (repoPath: string, taskId: string) => Promise<boolean>;
	/** Tells open browsers that this project's board and the project list changed. */
	notifyWorkspaceStateUpdated: (scope: CrossProjectAutoStartScope) => void;
	/** Tells running cards that the finished card was their last open prerequisite. */
	notifyRunningDependents: RunningDependentNotifier["notify"];
}

export interface StartCrossProjectDependentsInput {
	/** The project whose card just moved from Review to Done. */
	projectId: string;
	taskId: string;
	/** Cards on the finished card's board that the caller is auto-starting; they are not messaged. */
	startingTaskIds?: readonly string[];
	/** Starts an agent session; the request's runtime API supplies it. */
	startTaskSession: (
		scope: CrossProjectAutoStartScope,
		request: RuntimeTaskSessionStartRequest,
	) => Promise<RuntimeTaskSessionStartResponse>;
}

export interface StartProjectTaskInput {
	/** The project whose board the card is on; usually not the one open in the browser. */
	projectId: string;
	taskId: string;
	/** "Start anyway": start the card even while some of its prerequisites are not done. */
	force?: boolean;
	startTaskSession: StartCrossProjectDependentsInput["startTaskSession"];
}

export interface CrossProjectAutoStarter {
	startDependents: (input: StartCrossProjectDependentsInput) => Promise<RuntimeCrossProjectAutoStartResponse>;
	/** Starts a Backlog card by hand, on any project's board (the "All projects" board's Start). */
	startTask: (input: StartProjectTaskInput) => Promise<RuntimeProjectsStartTaskResponse>;
}

interface ReadyTask {
	scope: CrossProjectAutoStartScope;
	task: RuntimeBoardCard;
}

function isSessionActive(session: RuntimeTaskSessionSummary | undefined): boolean {
	return session?.state === "running" || session?.state === "awaiting_review";
}

function createSnapshotTaskLookup(snapshots: readonly ProjectBoardSnapshot[]): CrossProjectTaskLookup {
	const referencedTasksByProjectId = collectReferencedTasksByProjectId(snapshots);
	return createCrossProjectTaskLookup(
		[...referencedTasksByProjectId].map(([id, referencedTasks]) => ({ id, referencedTasks })),
	);
}

function isTaskDoneOnItsBoard(snapshots: readonly ProjectBoardSnapshot[], projectId: string, taskId: string): boolean {
	const board = snapshots.find((snapshot) => snapshot.workspaceId === projectId)?.board;
	return board ? getTaskColumnId(board, taskId) === "trash" : false;
}

/** The waiting backlog cards on other boards that this finished card leaves blocked by nothing. */
function findReadyDependents(
	snapshots: readonly ProjectBoardSnapshot[],
	lookupCrossProjectTask: CrossProjectTaskLookup,
	projectId: string,
	taskId: string,
): ReadyTask[] {
	const ready: ReadyTask[] = [];
	for (const snapshot of snapshots) {
		const { board } = snapshot;
		if (snapshot.workspaceId === projectId || !board) {
			continue;
		}
		const sessions = Object.fromEntries(snapshot.sessionsByTaskId);
		for (const waitingTaskId of findBacklogTasksWaitingOnCrossProjectTask(board, projectId, taskId)) {
			const task = findCard(board, waitingTaskId)?.card;
			if (
				!task ||
				isSessionActive(sessions[waitingTaskId]) ||
				listOpenPrerequisites(board, waitingTaskId, { lookupCrossProjectTask, sessions }).length > 0
			) {
				continue;
			}
			ready.push({ scope: { workspaceId: snapshot.workspaceId, workspacePath: snapshot.repoPath }, task });
		}
	}
	return ready;
}

function toStartedTask(ready: ReadyTask): RuntimeCrossProjectAutoStartedTask {
	return { projectId: ready.scope.workspaceId, taskId: ready.task.id, title: ready.task.title };
}

function toNotifiedTask(notice: RunningDependentNotice): RuntimeCrossProjectAutoStartedTask {
	return { projectId: notice.projectId, taskId: notice.taskId, title: notice.title };
}

export function createCrossProjectAutoStarter(deps: CrossProjectAutoStartDependencies): CrossProjectAutoStarter {
	// One run at a time: two prerequisites of one card finishing together must not both start it. Each
	// run reads the boards after the previous run moved its cards, so the second sees the card started.
	let queue: Promise<unknown> = Promise.resolve();

	const startReadyTask = async (
		ready: ReadyTask,
		startTaskSession: StartCrossProjectDependentsInput["startTaskSession"],
	): Promise<string | null> => {
		const { scope, task } = ready;
		const ensured = await deps.ensureTaskWorktree({
			workspaceId: scope.workspaceId,
			cwd: scope.workspacePath,
			taskId: task.id,
			baseRef: task.baseRef,
		});
		if (!ensured.ok) {
			return ensured.error ?? "Could not set up the task worktree.";
		}
		const started = await startTaskSession(scope, {
			taskId: task.id,
			prompt: task.prompt,
			taskTitle: task.title,
			images: task.images,
			startInPlanMode: task.startInPlanMode,
			baseRef: task.baseRef,
			agentId: task.agentId,
			clineSettings: task.clineSettings,
		});
		if (!started.ok) {
			return started.error ?? "Could not start the task session.";
		}
		await deps.moveBacklogTaskToInProgress(scope.workspacePath, task.id);
		deps.notifyWorkspaceStateUpdated(scope);
		return null;
	};

	const run = async (input: StartCrossProjectDependentsInput): Promise<RuntimeCrossProjectAutoStartResponse> => {
		const response: RuntimeCrossProjectAutoStartResponse = {
			ok: true,
			startedTasks: [],
			failedTasks: [],
			notifiedTasks: [],
			notifyFailedTasks: [],
		};
		const snapshots = await deps.loadProjectBoards();
		// The move may have been lost (a board conflict), or the card restored since: then nothing finished.
		if (!isTaskDoneOnItsBoard(snapshots, input.projectId, input.taskId)) {
			return response;
		}
		const lookupCrossProjectTask = createSnapshotTaskLookup(snapshots);
		// A failed message never fails the move; it is reported in `notifyFailedTasks` and not retried.
		const notices = await deps
			.notifyRunningDependents({
				snapshots,
				lookupCrossProjectTask,
				projectId: input.projectId,
				taskId: input.taskId,
				startingTaskIds: input.startingTaskIds,
			})
			.catch((cause: unknown): RunningDependentNotice[] => {
				response.error = `Could not message running cards: ${cause instanceof Error ? cause.message : String(cause)}`;
				return [];
			});
		for (const notice of notices) {
			if (notice.error === null) {
				response.notifiedTasks.push(toNotifiedTask(notice));
			} else {
				response.notifyFailedTasks.push({ ...toNotifiedTask(notice), error: notice.error });
			}
		}
		const readyTasks = findReadyDependents(snapshots, lookupCrossProjectTask, input.projectId, input.taskId);
		for (const ready of readyTasks) {
			const error = await startReadyTask(ready, input.startTaskSession).catch((cause: unknown) =>
				cause instanceof Error ? cause.message : String(cause),
			);
			if (error === null) {
				response.startedTasks.push(toStartedTask(ready));
			} else {
				response.failedTasks.push({ ...toStartedTask(ready), error });
			}
		}
		response.ok = response.failedTasks.length === 0;
		return response;
	};

	const runStartTask = async (input: StartProjectTaskInput): Promise<RuntimeProjectsStartTaskResponse> => {
		const snapshots = await deps.loadProjectBoards();
		const snapshot = snapshots.find((candidate) => candidate.workspaceId === input.projectId);
		if (!snapshot) {
			return { ok: false, error: `Project "${input.projectId}" is not in Kanban.` };
		}
		if (!snapshot.board) {
			return { ok: false, error: `Could not read the board of project "${input.projectId}".` };
		}
		const found = findCard(snapshot.board, input.taskId);
		if (!found) {
			return { ok: false, error: `Task "${input.taskId}" is no longer on its board.` };
		}
		if (found.columnId !== "backlog") {
			const title = snapshot.board.columns.find((column) => column.id === found.columnId)?.title ?? found.columnId;
			return { ok: false, error: `Task "${input.taskId}" is in ${title}; only a Backlog card can be started.` };
		}
		if (!input.force) {
			const openPrerequisites = listOpenPrerequisites(snapshot.board, input.taskId, {
				lookupCrossProjectTask: createSnapshotTaskLookup(snapshots),
				sessions: Object.fromEntries(snapshot.sessionsByTaskId),
			});
			if (openPrerequisites.length > 0) {
				return { ok: false, openPrerequisites };
			}
		}
		const error = await startReadyTask(
			{ scope: { workspaceId: snapshot.workspaceId, workspacePath: snapshot.repoPath }, task: found.card },
			input.startTaskSession,
		).catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
		return error === null ? { ok: true } : { ok: false, error };
	};

	const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
		const result = queue.then(work);
		queue = result.catch(() => undefined);
		return result;
	};

	return {
		startDependents: (input) => enqueue(() => run(input)),
		startTask: (input) => enqueue(() => runStartTask(input)),
	};
}

/** `moveBacklogTaskToInProgress` for a board on disk. */
export function moveBacklogTaskToInProgressOnBoard(board: RuntimeBoardData, taskId: string): RuntimeBoardData | null {
	if (getTaskColumnId(board, taskId) !== "backlog") {
		return null;
	}
	const moved = moveTaskToColumn(board, taskId, "in_progress");
	return moved.moved ? moved.board : null;
}
