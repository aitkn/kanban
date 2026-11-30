// sked fork: when a card moves from Review to Done, tell the agents of running cards (In Progress or
// Review, on any board) that it was the last open prerequisite of. Backlog cards waiting on it are
// started instead (`cross-project-auto-start.ts` and the caller that moved the card). The runtime does
// this because a waiting card may be on a board nobody has open.

import { formatProjectTaskRef } from "../core/project-short-name";
import {
	type CrossProjectTaskLookup,
	findCard,
	findRunningTasksUnblockedBy,
	formatPrerequisitesDoneMessage,
	listPrerequisiteRefs,
	type PrerequisiteRef,
} from "../core/task-prerequisites";
import type { ProjectBoardSnapshot } from "./workspace-registry";

export interface RunningDependentScope {
	workspaceId: string;
	workspacePath: string;
}

/** One running card that was told, or could not be told (`error`), that its prerequisites are done. */
export interface RunningDependentNotice {
	projectId: string;
	/** The project's short name, as `task list` shows it. */
	projectName: string;
	taskId: string;
	title: string;
	message: string;
	error: string | null;
}

export interface RunningDependentNotifierDependencies {
	loadProjectShortNames: () => Promise<ReadonlyMap<string, string>>;
	/** Submits `text` to the card's live agent session. Returns null when delivered, otherwise why not. */
	submitPrompt: (scope: RunningDependentScope, taskId: string, text: string) => Promise<string | null>;
	/** Logs the outcome and tells open browsers. */
	reportNotice: (notice: RunningDependentNotice) => void;
}

export interface NotifyRunningDependentsInput {
	/** Every project's board, read after the move to Done was saved. */
	snapshots: readonly ProjectBoardSnapshot[];
	lookupCrossProjectTask: CrossProjectTaskLookup;
	/** The project whose card just moved from Review to Done. */
	projectId: string;
	taskId: string;
	/** Cards on the finished card's board that its mover is auto-starting; they are not told. */
	startingTaskIds?: readonly string[];
}

export interface RunningDependentNotifier {
	/**
	 * Tells each running card it finds once. The caller runs one call at a time (the cross-project
	 * auto-starter's queue), so two prerequisites finishing together tell a card once, not twice.
	 */
	notify: (input: NotifyRunningDependentsInput) => Promise<RunningDependentNotice[]>;
}

interface RunningDependent {
	snapshot: ProjectBoardSnapshot;
	taskId: string;
	title: string;
	prerequisites: PrerequisiteRef[];
}

function findRunningDependents(input: NotifyRunningDependentsInput): RunningDependent[] {
	const startingTaskIds = new Set(input.startingTaskIds ?? []);
	return input.snapshots.flatMap((snapshot) => {
		const { board } = snapshot;
		if (!board) {
			return [];
		}
		const sameBoard = snapshot.workspaceId === input.projectId;
		const finished: PrerequisiteRef = sameBoard
			? { taskId: input.taskId }
			: { taskId: input.taskId, projectId: input.projectId };
		const context = {
			lookupCrossProjectTask: input.lookupCrossProjectTask,
			sessions: Object.fromEntries(snapshot.sessionsByTaskId),
		};
		return findRunningTasksUnblockedBy(board, finished, context)
			.filter((taskId) => !(sameBoard && startingTaskIds.has(taskId)))
			.map((taskId) => ({
				snapshot,
				taskId,
				title: findCard(board, taskId)?.card.title ?? taskId,
				prerequisites: listPrerequisiteRefs(board, taskId),
			}));
	});
}

/**
 * Identifies one unblocking of a card: its prerequisites and when each last moved. Two runs that see the
 * same moves are the same event; a prerequisite reopened and finished again is a new one.
 */
function fingerprintUnblocking(snapshots: readonly ProjectBoardSnapshot[], dependent: RunningDependent): string {
	return dependent.prerequisites
		.map((ref) => {
			const board =
				ref.projectId === undefined
					? dependent.snapshot.board
					: snapshots.find((snapshot) => snapshot.workspaceId === ref.projectId)?.board;
			const updatedAt = board ? findCard(board, ref.taskId)?.card.updatedAt : undefined;
			return `${ref.projectId ?? ""}#${ref.taskId}@${updatedAt ?? "gone"}`;
		})
		.sort()
		.join(",");
}

export function createRunningDependentNotifier(deps: RunningDependentNotifierDependencies): RunningDependentNotifier {
	// The last unblocking each card was told about, keyed by project and task.
	const lastToldUnblocking = new Map<string, string>();

	const notify = async (input: NotifyRunningDependentsInput): Promise<RunningDependentNotice[]> => {
		const dependents = findRunningDependents(input).filter((dependent) => {
			const key = `${dependent.snapshot.workspaceId}\u0000${dependent.taskId}`;
			const fingerprint = fingerprintUnblocking(input.snapshots, dependent);
			if (lastToldUnblocking.get(key) === fingerprint) {
				return false;
			}
			lastToldUnblocking.set(key, fingerprint);
			return true;
		});
		if (dependents.length === 0) {
			return [];
		}
		const shortNames = await deps.loadProjectShortNames();
		const notices: RunningDependentNotice[] = [];
		for (const dependent of dependents) {
			const { snapshot } = dependent;
			const message = formatPrerequisitesDoneMessage(
				dependent.prerequisites.map((ref) => formatProjectTaskRef(ref, shortNames)),
			);
			// One attempt: a card whose session is gone is reported, never retried or restarted.
			const error = await deps
				.submitPrompt(
					{ workspaceId: snapshot.workspaceId, workspacePath: snapshot.repoPath },
					dependent.taskId,
					message,
				)
				.catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
			const notice: RunningDependentNotice = {
				projectId: snapshot.workspaceId,
				projectName: shortNames.get(snapshot.workspaceId) ?? snapshot.workspaceId,
				taskId: dependent.taskId,
				title: dependent.title,
				message,
				error,
			};
			deps.reportNotice(notice);
			notices.push(notice);
		}
		return notices;
	};

	return { notify };
}
