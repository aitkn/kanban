// sked fork: Start on a Backlog card of the "All projects" board. The card's project is usually not
// the one open here, so the runtime starts it on that project (`projects.startTask`): it checks the
// prerequisites with the same rule as the card's own board and `kanban task start`, then sets up the
// worktree, starts the agent and moves the card to In Progress. A blocked card waits for "Start
// anyway" in the same dialog as on its own board; the board refreshes from the projects_updated that
// follows a start.
import { formatProjectTaskRef } from "@runtime-project-short-name";
import { useCallback, useRef, useState } from "react";

import { showAppToast } from "@/components/app-toaster";
import type { BlockedTaskStartRequest } from "@/hooks/use-blocked-task-start-gate";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { BoardCard } from "@/types";

/** A blocked start awaiting "Start anyway", with the project the card is on. */
export interface AllProjectsBlockedTaskStart extends BlockedTaskStartRequest {
	projectId: string;
}

export interface StartAllProjectsTask {
	/** The blocked start awaiting confirmation, or null. */
	pending: AllProjectsBlockedTaskStart | null;
	isStarting: (projectId: string, taskId: string) => boolean;
	/** Starts the card right away when nothing blocks it, otherwise once the user confirms. */
	requestStart: (projectId: string, task: BoardCard) => void;
	confirm: () => void;
	cancel: () => void;
}

function startKey(projectId: string, taskId: string): string {
	return `${projectId}:${taskId}`;
}

export function useStartAllProjectsTask({
	shortNames,
}: {
	shortNames: ReadonlyMap<string, string>;
}): StartAllProjectsTask {
	const [pending, setPending] = useState<AllProjectsBlockedTaskStart | null>(null);
	const [startingKeys, setStartingKeys] = useState<ReadonlySet<string>>(() => new Set());
	// A second click before the first answer must not send a second start (it would fail as "not in Backlog").
	const startingKeysRef = useRef(new Set<string>());

	const setStarting = useCallback((key: string, isStarting: boolean) => {
		if (isStarting) {
			startingKeysRef.current.add(key);
		} else {
			startingKeysRef.current.delete(key);
		}
		setStartingKeys(new Set(startingKeysRef.current));
	}, []);

	const start = useCallback(
		(projectId: string, task: BoardCard, force: boolean) => {
			const key = startKey(projectId, task.id);
			if (startingKeysRef.current.has(key)) {
				return;
			}
			setStarting(key, true);
			const showFailure = (error: string) => {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: `Could not start ${formatProjectTaskRef({ projectId, taskId: task.id }, shortNames)}: ${error}`,
					timeout: 7000,
				});
			};
			void getRuntimeTrpcClient(null)
				.projects.startTask.mutate({ projectId, taskId: task.id, ...(force ? { force: true } : {}) })
				.then((response) => {
					if (response.ok) {
						return;
					}
					if (response.openPrerequisites && response.openPrerequisites.length > 0) {
						setPending({
							projectId,
							task,
							// Every card here is labelled with its project, so a same-board prerequisite is too.
							openPrerequisites: response.openPrerequisites.map((prerequisite) => ({
								...prerequisite,
								projectId: prerequisite.projectId ?? projectId,
							})),
						});
						return;
					}
					showFailure(response.error ?? "The runtime did not start it.");
				})
				.catch((error: unknown) => {
					showFailure(error instanceof Error ? error.message : String(error));
				})
				.finally(() => setStarting(key, false));
		},
		[setStarting, shortNames],
	);

	const isStarting = useCallback(
		(projectId: string, taskId: string) => startingKeys.has(startKey(projectId, taskId)),
		[startingKeys],
	);

	const requestStart = useCallback((projectId: string, task: BoardCard) => start(projectId, task, false), [start]);

	const confirm = useCallback(() => {
		if (!pending) {
			return;
		}
		setPending(null);
		// The runtime starts it only if it is still in Backlog.
		start(pending.projectId, pending.task, true);
	}, [pending, start]);

	const cancel = useCallback(() => setPending(null), []);

	return { pending, isStarting, requestStart, confirm, cancel };
}
