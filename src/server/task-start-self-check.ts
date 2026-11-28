// sked fork: finds In Progress cards whose start never ran to the end and starts them once more.
//
// The web UI moves a card to In Progress first and saves that, then asks the runtime to create the worktree
// and launch the agent. When one of those steps fails, its move back to Backlog is a local edit that a
// board conflict reload drops; when the page goes away mid-start, nothing is asked at all. Either way the
// card stayed In Progress with a spinner, no session and often no worktree (sked_ai, card 4fe16). This
// runs on startup and then periodically, and gives such a card the start the user asked for: a card that
// no agent was ever launched for, whose worktree is missing or untouched, that nobody is starting now
// and that was moved more than a grace period ago. A retry that fails is recorded by the start guard: the
// card turns red ("Failed to start ...") and the start log names the step and the error. Each card is
// retried once per move, so a start that keeps failing is not looped.
import type {
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import type { TaskStartLogEntry } from "./task-start-log";

/** A card moved less than this long ago may still be mid-start in a browser that is slow to ask. */
export const TASK_START_SELF_CHECK_GRACE_MS = 90_000;
export const TASK_START_SELF_CHECK_INTERVAL_MS = 60_000;
/** The first check waits for browsers to reconnect after a runtime restart. */
export const TASK_START_SELF_CHECK_FIRST_DELAY_MS = 30_000;

export interface TaskStartSelfCheckProject {
	workspaceId: string;
	repoPath: string;
}

export interface TaskStartSelfCheckDependencies {
	listProjects: () => Promise<TaskStartSelfCheckProject[]>;
	loadBoard: (workspaceId: string) => Promise<RuntimeBoardData>;
	/** The task's session as this runtime knows it, after the project's agents are reattached. */
	getSessionSummary: (project: TaskStartSelfCheckProject, taskId: string) => Promise<RuntimeTaskSessionSummary | null>;
	isStartInFlight: (workspaceId: string, taskId: string) => boolean;
	/**
	 * True when the card has no worktree, or one with no changes and no commits of its own. A board that no
	 * browser has open never saves its sessions, so an agent that ran and then died (a reboot) can leave no
	 * summary at all; its worktree is what shows that it ran, and such a card needs a resume, not a fresh
	 * start with the original prompt.
	 */
	isWorktreeUntouched: (project: TaskStartSelfCheckProject, card: RuntimeBoardCard) => Promise<boolean>;
	startTask: (
		scope: { workspaceId: string; workspacePath: string },
		request: RuntimeTaskSessionStartRequest,
	) => Promise<RuntimeTaskSessionStartResponse>;
	appendLog: (entry: TaskStartLogEntry) => Promise<void>;
	now?: () => number;
}

export interface TaskStartSelfCheckResult {
	workspaceId: string;
	taskId: string;
	outcome: "retried" | "failed";
	error: string | null;
}

export interface TaskStartSelfCheck {
	runOnce: () => Promise<TaskStartSelfCheckResult[]>;
	/** Runs after a first delay, then on an interval. Returns a function that stops it. */
	schedule: (options?: { firstDelayMs?: number; intervalMs?: number }) => () => void;
}

/**
 * True when no agent was ever launched for this card: no summary, the default one an opened terminal
 * creates, or one a failed start left. A summary that keeps an agent id with no start time is a session
 * that ran in an earlier runtime and was reset (`recoverStaleSession`): that card needs a resume, not a
 * fresh start with the original prompt, so it is not touched.
 */
function hasNeverStarted(summary: RuntimeTaskSessionSummary | null): boolean {
	if (!summary) {
		return true;
	}
	if (summary.startedAt !== null || summary.state === "running" || summary.state === "awaiting_review") {
		return false;
	}
	return summary.agentId === null || summary.state === "failed";
}

function toStartRequest(card: RuntimeBoardCard): RuntimeTaskSessionStartRequest {
	return {
		taskId: card.id,
		prompt: card.prompt,
		taskTitle: card.title,
		images: card.images,
		startInPlanMode: card.startInPlanMode,
		baseRef: card.baseRef,
		agentId: card.agentId,
		clineSettings: card.clineSettings,
	};
}

export function createTaskStartSelfCheck(deps: TaskStartSelfCheckDependencies): TaskStartSelfCheck {
	const now = deps.now ?? Date.now;
	// workspaceId + taskId -> the card's updatedAt when it was retried. A new move gives it a new chance.
	const retriedAtMove = new Map<string, number>();
	let running = false;

	const checkProject = async (project: TaskStartSelfCheckProject): Promise<TaskStartSelfCheckResult[]> => {
		const board = await deps.loadBoard(project.workspaceId);
		const inProgress = board.columns.find((column) => column.id === "in_progress")?.cards ?? [];
		const results: TaskStartSelfCheckResult[] = [];
		for (const card of inProgress) {
			const key = `${project.workspaceId}\u0000${card.id}`;
			if (
				retriedAtMove.get(key) === card.updatedAt ||
				now() - card.updatedAt < TASK_START_SELF_CHECK_GRACE_MS ||
				deps.isStartInFlight(project.workspaceId, card.id) ||
				!hasNeverStarted(await deps.getSessionSummary(project, card.id)) ||
				!(await deps.isWorktreeUntouched(project, card))
			) {
				continue;
			}
			retriedAtMove.set(key, card.updatedAt);
			await deps.appendLog({
				workspaceId: project.workspaceId,
				taskId: card.id,
				step: "self-check",
				outcome: "abandoned",
				error: null,
			});
			const response = await deps
				.startTask({ workspaceId: project.workspaceId, workspacePath: project.repoPath }, toStartRequest(card))
				.catch(
					(error: unknown): RuntimeTaskSessionStartResponse => ({
						ok: false,
						summary: null,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			if (response.ok) {
				await deps.appendLog({
					workspaceId: project.workspaceId,
					taskId: card.id,
					step: "self-check",
					outcome: "retried",
					error: null,
				});
				results.push({ workspaceId: project.workspaceId, taskId: card.id, outcome: "retried", error: null });
			} else {
				results.push({
					workspaceId: project.workspaceId,
					taskId: card.id,
					outcome: "failed",
					error: response.error ?? "Task session start failed.",
				});
			}
		}
		return results;
	};

	const runOnce = async (): Promise<TaskStartSelfCheckResult[]> => {
		if (running) {
			return [];
		}
		running = true;
		try {
			const results: TaskStartSelfCheckResult[] = [];
			for (const project of await deps.listProjects()) {
				results.push(...(await checkProject(project).catch(() => [])));
			}
			return results;
		} finally {
			running = false;
		}
	};

	return {
		runOnce,
		schedule: (options = {}) => {
			let interval: NodeJS.Timeout | null = null;
			const first = setTimeout(() => {
				void runOnce().catch(() => undefined);
				interval = setInterval(() => {
					void runOnce().catch(() => undefined);
				}, options.intervalMs ?? TASK_START_SELF_CHECK_INTERVAL_MS);
				interval.unref?.();
			}, options.firstDelayMs ?? TASK_START_SELF_CHECK_FIRST_DELAY_MS);
			first.unref?.();
			return () => {
				clearTimeout(first);
				if (interval) {
					clearInterval(interval);
				}
			};
		},
	};
}
