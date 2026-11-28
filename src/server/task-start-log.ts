// sked fork: one JSON line per task start that failed or was abandoned, in ~/.cline/kanban/task-start.log.
// The runtime's stdout usually goes to a terminal nobody keeps, so a card left In Progress with no
// session and no worktree used to leave no trace of why.
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { getRuntimeHomePath } from "../state/workspace-state";

/** Where the start failed: creating the worktree, launching the agent, or found by the self-check. */
export type TaskStartStep = "worktree" | "session" | "self-check";

/**
 * - `failed`: a start request failed at `step`.
 * - `abandoned`: the self-check found an In Progress card whose start never ran to the end.
 * - `retried`: the self-check started that card's session again.
 */
export type TaskStartOutcome = "failed" | "abandoned" | "retried";

export interface TaskStartLogEntry {
	workspaceId: string;
	taskId: string;
	step: TaskStartStep;
	outcome: TaskStartOutcome;
	error: string | null;
}

export const TASK_START_LOG_FILE_NAME = "task-start.log";
/** Past this size the log moves to `task-start.log.1` (replacing the previous one) before the next line. */
export const TASK_START_LOG_MAX_BYTES = 5 * 1024 * 1024;

export function getTaskStartLogPath(): string {
	return join(getRuntimeHomePath(), TASK_START_LOG_FILE_NAME);
}

async function rotateIfFull(path: string): Promise<void> {
	const size = await stat(path).then(
		(stats) => stats.size,
		() => 0,
	);
	if (size > TASK_START_LOG_MAX_BYTES) {
		await rename(path, `${path}.1`);
	}
}

export async function appendTaskStartLog(
	entry: TaskStartLogEntry,
	options: { path?: string; now?: () => number } = {},
): Promise<void> {
	const path = options.path ?? getTaskStartLogPath();
	const line = {
		at: new Date((options.now ?? Date.now)()).toISOString(),
		workspaceId: entry.workspaceId,
		taskId: entry.taskId,
		step: entry.step,
		outcome: entry.outcome,
		error: entry.error,
	};
	try {
		await mkdir(dirname(path), { recursive: true });
		await rotateIfFull(path);
		await appendFile(path, `${JSON.stringify(line)}\n`);
	} catch {
		// Logging a failed start must never fail the start's own error handling.
	}
}
