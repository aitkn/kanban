// sked fork: every task start in this runtime (web UI, CLI, cross-project auto-start, the self-check)
// goes through one guard. It runs one start of a task at a time, so two starters cannot both launch an
// agent in one worktree; it tells the self-check which starts are still running; and it records a start
// that failed, on the card (the session turns "failed", shown in red) and in the start log, because the
// web UI's own reaction (a toast and a local move back to Backlog) is lost when a board conflict reloads
// the board or the page goes away.
import type { RuntimeWorktreeEnsureResponse } from "../core/api-contract";
import { appendTaskStartLog, type TaskStartLogEntry, type TaskStartStep } from "./task-start-log";

export interface TaskStartFailure {
	workspaceId: string;
	taskId: string;
	step: TaskStartStep;
	error: string;
}

export interface TaskStartGuardDependencies {
	/** Marks the task's session "failed" with this message, unless a session is live. */
	markTaskStartFailed: (workspaceId: string, taskId: string, message: string) => Promise<void>;
	appendLog?: (entry: TaskStartLogEntry) => Promise<void>;
}

export interface TaskStartGuard {
	/** Runs one start step of a task after the task's earlier steps have settled. */
	run: <T>(workspaceId: string, taskId: string, operation: () => Promise<T>) => Promise<T>;
	isInFlight: (workspaceId: string, taskId: string) => boolean;
	recordFailure: (failure: TaskStartFailure) => Promise<void>;
}

export function formatTaskStartFailureMessage(step: TaskStartStep, error: string): string {
	return `Failed to start (${step}): ${error}`;
}

export function createTaskStartGuard(deps: TaskStartGuardDependencies): TaskStartGuard {
	const appendLog = deps.appendLog ?? ((entry: TaskStartLogEntry) => appendTaskStartLog(entry));
	// The tail of each task's chain of start steps, and how many steps are queued or running.
	const tails = new Map<string, Promise<unknown>>();
	const pending = new Map<string, number>();
	const keyOf = (workspaceId: string, taskId: string) => `${workspaceId}\u0000${taskId}`;

	return {
		run: async (workspaceId, taskId, operation) => {
			const key = keyOf(workspaceId, taskId);
			pending.set(key, (pending.get(key) ?? 0) + 1);
			const previous = tails.get(key) ?? Promise.resolve();
			const result = previous.then(operation);
			const settled = result.then(
				() => undefined,
				() => undefined,
			);
			tails.set(key, settled);
			try {
				return await result;
			} finally {
				const remaining = (pending.get(key) ?? 1) - 1;
				if (remaining <= 0) {
					pending.delete(key);
					tails.delete(key);
				} else {
					pending.set(key, remaining);
				}
			}
		},
		isInFlight: (workspaceId, taskId) => pending.has(keyOf(workspaceId, taskId)),
		recordFailure: async (failure) => {
			await deps
				.markTaskStartFailed(
					failure.workspaceId,
					failure.taskId,
					formatTaskStartFailureMessage(failure.step, failure.error),
				)
				.catch(() => undefined);
			await appendLog({
				workspaceId: failure.workspaceId,
				taskId: failure.taskId,
				step: failure.step,
				outcome: "failed",
				error: failure.error,
			});
		},
	};
}

export interface GuardedWorktreeEnsureInput {
	workspaceId: string;
	taskId: string;
	cwd: string;
	baseRef: string;
}

/**
 * Creates a task's worktree as one start step: after the task's earlier steps, and recorded on the card
 * and in the start log when it fails. Every starter that creates a worktree itself goes through this.
 */
export async function ensureTaskWorktreeThroughGuard(
	guard: TaskStartGuard,
	input: GuardedWorktreeEnsureInput,
	ensure: (input: { cwd: string; taskId: string; baseRef: string }) => Promise<RuntimeWorktreeEnsureResponse>,
): Promise<RuntimeWorktreeEnsureResponse> {
	return await guard.run(input.workspaceId, input.taskId, async () => {
		const ensured = await ensure({ cwd: input.cwd, taskId: input.taskId, baseRef: input.baseRef });
		if (!ensured.ok) {
			await guard.recordFailure({
				workspaceId: input.workspaceId,
				taskId: input.taskId,
				step: "worktree",
				error: ensured.error ?? "Worktree setup failed.",
			});
		}
		return ensured;
	});
}
