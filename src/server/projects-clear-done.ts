// sked fork: "Clear Done" on the "All projects" board: every project's Done column in one go. The
// browser holds only the current project's board, so the runtime edits each board, as
// `kanban task delete --column done --project-path <project>` does: under the board lock, then it
// tells open browsers and deletes the cards' worktrees. "Done" is what the board shows: the saved
// Done column plus cards whose agent was interrupted (`resolveLiveTaskColumnId`), which a project
// board moves to Done as soon as it sees them, and its own Clear Done then deletes.

import type {
	RuntimeBoardData,
	RuntimeProjectsClearDoneResponse,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
	RuntimeWorktreeDeleteResponse,
} from "../core/api-contract";
import { deleteTasksFromBoard } from "../core/task-board-mutations";
import { resolveLiveTaskColumnId } from "../core/task-prerequisites";
import type {
	RuntimeWorkspaceAtomicMutationResponse,
	RuntimeWorkspaceAtomicMutationResult,
	RuntimeWorkspaceIndexEntry,
} from "../state/workspace-state";

export interface ClearDoneDependencies {
	listProjects: () => Promise<RuntimeWorkspaceIndexEntry[]>;
	/** The sessions this runtime holds for a project; empty when it has not loaded that project. */
	getLiveSessions: (workspaceId: string) => ReadonlyMap<string, RuntimeTaskSessionSummary>;
	mutateWorkspaceState: <T>(
		repoPath: string,
		mutate: (state: RuntimeWorkspaceStateResponse) => RuntimeWorkspaceAtomicMutationResult<T>,
	) => Promise<RuntimeWorkspaceAtomicMutationResponse<T>>;
	/** Tells open browsers that this project's board changed. */
	notifyWorkspaceStateUpdated: (scope: { workspaceId: string; workspacePath: string }) => void;
	/** Tells open browsers that the project list (task counts) changed. */
	notifyProjectsUpdated: () => void;
	deleteTaskWorktree: (input: { repoPath: string; taskId: string }) => Promise<RuntimeWorktreeDeleteResponse>;
	warn: (message: string) => void;
}

/**
 * The cards the "All projects" board shows in Done, by the same rule and the same sessions
 * (`buildProjectsOverview`): saved there, or with an interrupted agent this runtime holds.
 */
export function selectDoneTaskIds(
	board: RuntimeBoardData,
	liveSessions: ReadonlyMap<string, RuntimeTaskSessionSummary>,
): string[] {
	return board.columns.flatMap((column) =>
		column.cards
			.filter((card) => resolveLiveTaskColumnId(column.id, liveSessions.get(card.id)) === "trash")
			.map((card) => card.id),
	);
}

export interface ClearDoneOnAllProjectsResult {
	response: RuntimeProjectsClearDoneResponse;
	/** Settles when every cleared card's worktree deletion has finished (they run after the response). */
	worktreeCleanup: Promise<void>;
}

export async function clearDoneOnAllProjects(deps: ClearDoneDependencies): Promise<ClearDoneOnAllProjectsResult> {
	const cleared: { repoPath: string; taskIds: string[] }[] = [];
	const failedProjects: RuntimeProjectsClearDoneResponse["failedProjects"] = [];
	for (const project of await deps.listProjects()) {
		const liveSessions = deps.getLiveSessions(project.workspaceId);
		try {
			const mutation = await deps.mutateWorkspaceState(project.repoPath, (state) => {
				const taskIds = selectDoneTaskIds(state.board, liveSessions);
				if (taskIds.length === 0) {
					return { board: state.board, value: [] as string[], save: false };
				}
				const deleted = deleteTasksFromBoard(state.board, taskIds);
				const deletedTaskIds = new Set(deleted.deletedTaskIds);
				const sessions = Object.fromEntries(
					Object.entries(state.sessions).filter(([taskId]) => !deletedTaskIds.has(taskId)),
				);
				return { board: deleted.board, sessions, value: deleted.deletedTaskIds };
			});
			if (!mutation.saved || mutation.value.length === 0) {
				continue;
			}
			cleared.push({ repoPath: project.repoPath, taskIds: mutation.value });
			deps.notifyWorkspaceStateUpdated({ workspaceId: project.workspaceId, workspacePath: project.repoPath });
		} catch (error) {
			failedProjects.push({
				projectId: project.workspaceId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (cleared.length > 0) {
		deps.notifyProjectsUpdated();
	}
	// One at a time, after the response, as removing a project does: the cards are already gone.
	const worktreeCleanup = (async () => {
		for (const { repoPath, taskIds } of cleared) {
			for (const taskId of taskIds) {
				const deleted = await deps.deleteTaskWorktree({ repoPath, taskId }).catch((error: unknown) => ({
					ok: false,
					removed: false,
					error: error instanceof Error ? error.message : String(error),
				}));
				if (!deleted.ok) {
					deps.warn(deleted.error ?? `Could not delete the worktree of task "${taskId}" in ${repoPath}.`);
				}
			}
		}
	})();
	return {
		response: {
			clearedTaskCount: cleared.reduce((count, project) => count + project.taskIds.length, 0),
			clearedProjectCount: cleared.length,
			failedProjects,
		},
		worktreeCleanup,
	};
}
