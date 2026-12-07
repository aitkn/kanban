import { useCallback, useEffect, useMemo, useState } from "react";

import {
	type CrossProjectTaskReferences,
	resolveCrossProjectDependents,
	resolveCrossProjectTaskReference,
} from "@/components/dependencies/cross-project-task-references";
import {
	buildTaskReferenceIndex,
	openResolvedTaskReference,
	showDeletedTaskReferenceToast,
	showDoneTaskReferenceToast,
	type TaskReferenceOpenHandlers,
} from "@/components/dependencies/use-task-reference-navigation";
import {
	buildDetailTaskUrl,
	buildProjectPathname,
	buildProjectUrlKeepingView,
	parseAllProjectsViewFromSearch,
	parseDetailTaskIdFromSearch,
	parseProjectIdFromPathname,
} from "@/hooks/app-utils";
import type { RuntimeProjectSummary } from "@/runtime/types";
import type { BoardCard, BoardData } from "@/types";
import { useWindowEvent } from "@/utils/react-use";

/**
 * A card to open once its project is the current one and that project's board has loaded.
 * `link` came from a chip, or from a card on the "All projects" board, and opens the card the way
 * clicking it does; `history` came from Back/Forward and restores the detail selection the URL names.
 */
interface PendingProjectTaskOpen {
	projectId: string;
	taskId: string;
	source: "link" | "history";
}

/** sked fork: `CrossProjectTaskReferences` plus the entry point of the "All projects" board. */
export interface CrossProjectTaskNavigation extends CrossProjectTaskReferences {
	/**
	 * Opens a card from the "All projects" board: switches to its project when needed and opens the
	 * card there the way clicking it on that board does. The view stays in the URL, so closing the
	 * detail view returns to it; a Backlog card opens in its board's editor and leaves the view.
	 */
	openOverviewTask: (projectId: string, taskId: string) => void;
}

interface UseCrossProjectTaskNavigationInput {
	projects: readonly RuntimeProjectSummary[];
	currentProjectId: string | null;
	board: BoardData;
	/** True while `board` is not yet the board of `currentProjectId` (switching, awaiting snapshot, hydrating). */
	isBoardLoading: boolean;
	isProjectSwitching: boolean;
	handleSelectProject: (projectId: string) => void;
	setSelectedTaskId: (taskId: string | null) => void;
	onCardSelect: (taskId: string) => void;
	onEditTask?: (card: BoardCard) => void;
	/** sked fork: leaves the "All projects" view without a history entry of its own. */
	onLeaveAllProjectsView?: () => void;
}

/** Puts `?task=<id>` in the current entry so selecting it does not push a second history entry. */
function replaceUrlDetailTask(taskId: string): void {
	const url = new URL(window.location.href);
	window.history.replaceState(
		window.history.state,
		"",
		buildDetailTaskUrl({ pathname: url.pathname, search: url.search, hash: url.hash, taskId }),
	);
}

/**
 * sked fork: opens a card on another project's board. Switching projects closes the detail view
 * (`use-detail-task-navigation.ts`) and replaces the URL, so the card to open is kept here and
 * opened after the switch, once the new board has loaded. The jump pushes one history entry,
 * and Back to a card on another project goes through the same pending open. A jump made while the
 * "All projects" view is shown keeps it in the URL, so the detail view closes back to that view.
 */
export function useCrossProjectTaskNavigation({
	projects,
	currentProjectId,
	board,
	isBoardLoading,
	isProjectSwitching,
	handleSelectProject,
	setSelectedTaskId,
	onCardSelect,
	onEditTask,
	onLeaveAllProjectsView,
}: UseCrossProjectTaskNavigationInput): CrossProjectTaskNavigation {
	const [pendingOpen, setPendingOpen] = useState<PendingProjectTaskOpen | null>(null);

	const resolveProjectTask = useCallback(
		(projectId: string, taskId: string) => resolveCrossProjectTaskReference(projects, projectId, taskId),
		[projects],
	);

	const resolveProjectTaskDependents = useCallback(
		(taskId: string) => resolveCrossProjectDependents(projects, currentProjectId, taskId),
		[currentProjectId, projects],
	);

	const startProjectTaskOpen = useCallback(
		(projectId: string, taskId: string) => {
			// Project switches replace the URL; this entry is what Back returns from.
			window.history.pushState({}, "", buildProjectUrlKeepingView(projectId, window.location.search));
			// Close this project's detail view now. Left open, it renders for a moment under the new
			// project id and its terminal connects with the wrong workspace. The entry pushed above
			// already holds the URL for Back, so closing does not touch it.
			setSelectedTaskId(null);
			setPendingOpen({ projectId, taskId, source: "link" });
			handleSelectProject(projectId);
		},
		[handleSelectProject, setSelectedTaskId],
	);

	const openProjectTask = useCallback(
		(projectId: string, taskId: string) => {
			// A second click while a jump is in flight would push a second history entry.
			if (pendingOpen) {
				return;
			}
			const reference = resolveCrossProjectTaskReference(projects, projectId, taskId);
			if (!reference.task) {
				showDeletedTaskReferenceToast();
				return;
			}
			if (reference.task.columnId === "trash") {
				showDoneTaskReferenceToast(reference.label, reference.task.columnTitle);
				return;
			}
			startProjectTaskOpen(projectId, taskId);
		},
		[pendingOpen, projects, startProjectTaskOpen],
	);

	// The "All projects" board lists every card, so there is nothing to resolve before the switch:
	// the card is looked up on its own board once that has loaded, like a chip's.
	const openOverviewTask = useCallback(
		(projectId: string, taskId: string) => {
			if (pendingOpen) {
				return;
			}
			startProjectTaskOpen(projectId, taskId);
		},
		[pendingOpen, startProjectTaskOpen],
	);

	const handlePopState = useCallback(() => {
		const projectId = parseProjectIdFromPathname(window.location.pathname);
		const taskId = parseDetailTaskIdFromSearch(window.location.search);
		setPendingOpen(
			projectId && taskId && projectId !== currentProjectId ? { projectId, taskId, source: "history" } : null,
		);
	}, [currentProjectId]);
	useWindowEvent("popstate", handlePopState);

	useEffect(() => {
		if (!pendingOpen) {
			return;
		}
		if (currentProjectId !== pendingOpen.projectId) {
			// The switch was abandoned (the project went away, or the user picked another one).
			if (!isProjectSwitching && !isBoardLoading) {
				setPendingOpen(null);
				// A project that could not be opened leaves the URL on it, and the project URL
				// effect only runs when the current project changes, which it did not.
				if (currentProjectId && window.location.pathname === buildProjectPathname(pendingOpen.projectId)) {
					window.history.replaceState(
						window.history.state,
						"",
						buildProjectUrlKeepingView(currentProjectId, window.location.search),
					);
				}
			}
			return;
		}
		if (isBoardLoading) {
			return;
		}
		setPendingOpen(null);
		const reference = buildTaskReferenceIndex(board.columns).get(pendingOpen.taskId) ?? null;
		if (pendingOpen.source === "history") {
			if (reference && reference.columnId !== "trash") {
				replaceUrlDetailTask(pendingOpen.taskId);
				setSelectedTaskId(pendingOpen.taskId);
			}
			return;
		}
		const handlers: TaskReferenceOpenHandlers = {
			onCardSelect: (taskId) => {
				replaceUrlDetailTask(taskId);
				onCardSelect(taskId);
			},
			onEditTask: onEditTask
				? (card) => {
						// The editor is part of the project's own board, which the "All projects" view hides.
						if (parseAllProjectsViewFromSearch(window.location.search)) {
							onLeaveAllProjectsView?.();
						}
						onEditTask(card);
					}
				: undefined,
		};
		openResolvedTaskReference(pendingOpen.taskId, reference, handlers);
	}, [
		board,
		currentProjectId,
		isBoardLoading,
		isProjectSwitching,
		onCardSelect,
		onEditTask,
		onLeaveAllProjectsView,
		pendingOpen,
		setSelectedTaskId,
	]);

	return useMemo(
		() => ({ resolveProjectTask, resolveProjectTaskDependents, openProjectTask, openOverviewTask }),
		[openOverviewTask, openProjectTask, resolveProjectTask, resolveProjectTaskDependents],
	);
}
