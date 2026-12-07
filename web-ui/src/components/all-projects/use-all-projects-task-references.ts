// sked fork: the link chips on the "All projects" board. Every card there belongs to some project,
// so its chips resolve the way they do on that project's board (`c64f9` is on the same board,
// `db#c64f9` on db's), but from the overview's own cards, which carry every project's live
// columns. Read-only: no chip removes a link.
import { formatProjectTaskRef } from "@runtime-project-short-name";
import { useCallback, useMemo } from "react";

import {
	type CrossProjectTaskReference,
	resolveCrossProjectTaskReference,
} from "@/components/dependencies/cross-project-task-references";
import {
	type ResolvedTaskReference,
	showDeletedTaskReferenceToast,
	showDoneTaskReferenceToast,
	type TaskReferences,
} from "@/components/dependencies/use-task-reference-navigation";
import { getBoardColumnTitle } from "@/data/board-data";
import type { RuntimeProjectSummary, RuntimeProjectsOverviewResponse } from "@/runtime/types";

interface OverviewTaskReference extends ResolvedTaskReference {
	projectId: string;
}

function cardKey(projectId: string, taskId: string): string {
	return `${projectId}\u0000${taskId}`;
}

interface OverviewTaskIndex {
	byKey: ReadonlyMap<string, OverviewTaskReference>;
	/** For each card, the cards on any board whose `dependsOn` names it, in overview order. */
	dependentsByKey: ReadonlyMap<string, OverviewTaskReference[]>;
}

/** Every card the overview sent: the shown ones in their live columns, and the linked Done cards left out by the cap. */
export function buildOverviewTaskIndex(overview: RuntimeProjectsOverviewResponse | null): OverviewTaskIndex {
	const byKey = new Map<string, OverviewTaskReference>();
	for (const column of overview?.columns ?? []) {
		for (const { projectId, card } of column.cards) {
			byKey.set(cardKey(projectId, card.id), { projectId, card, columnId: column.id, columnTitle: column.title });
		}
	}
	for (const { projectId, card } of overview?.linkedDoneCards ?? []) {
		byKey.set(cardKey(projectId, card.id), {
			projectId,
			card,
			columnId: "trash",
			columnTitle: getBoardColumnTitle("trash"),
		});
	}
	const dependentsByKey = new Map<string, OverviewTaskReference[]>();
	for (const reference of byKey.values()) {
		for (const ref of reference.card.dependsOn ?? []) {
			const key = cardKey(ref.projectId ?? reference.projectId, ref.taskId);
			const dependents = dependentsByKey.get(key) ?? [];
			dependents.push(reference);
			dependentsByKey.set(key, dependents);
		}
	}
	return { byKey, dependentsByKey };
}

const NO_DEPENDENTS: OverviewTaskReference[] = [];

/**
 * sked fork: `TaskReferences` for the cards of each project on the "All projects" board. A chip
 * opens its card the way clicking that card on this board does (`onOpenCard`), so closing it
 * returns here; a Done or deleted card explains why it does not open, as on a project board.
 */
export function useAllProjectsTaskReferences({
	overview,
	projects,
	onOpenCard,
}: {
	overview: RuntimeProjectsOverviewResponse | null;
	projects: readonly RuntimeProjectSummary[];
	onOpenCard: (projectId: string, taskId: string) => void;
}): (projectId: string) => TaskReferences {
	const index = useMemo(() => buildOverviewTaskIndex(overview), [overview]);
	const shortNames = useMemo(
		() => new Map(projects.map((project) => [project.id, project.shortName ?? project.id])),
		[projects],
	);

	const openTask = useCallback(
		(projectId: string, taskId: string) => {
			const reference = index.byKey.get(cardKey(projectId, taskId));
			if (!reference) {
				showDeletedTaskReferenceToast();
				return;
			}
			if (reference.columnId === "trash") {
				showDoneTaskReferenceToast(formatProjectTaskRef({ projectId, taskId }, shortNames), reference.columnTitle);
				return;
			}
			onOpenCard(projectId, taskId);
		},
		[index, onOpenCard, shortNames],
	);

	const toCrossProjectReference = useCallback(
		(projectId: string, taskId: string): CrossProjectTaskReference => {
			// The label and project name as everywhere else; the title and live column from the overview.
			const base = resolveCrossProjectTaskReference(projects, projectId, taskId);
			const reference = index.byKey.get(cardKey(projectId, taskId));
			return reference
				? {
						...base,
						task: {
							title: reference.card.title,
							columnId: reference.columnId,
							columnTitle: reference.columnTitle,
						},
					}
				: base;
		},
		[index, projects],
	);

	return useMemo(() => {
		const referencesByProjectId = new Map<string, TaskReferences>();
		return (projectId: string): TaskReferences => {
			const cached = referencesByProjectId.get(projectId);
			if (cached) {
				return cached;
			}
			const dependentsOf = (taskId: string) =>
				index.dependentsByKey.get(cardKey(projectId, taskId)) ?? NO_DEPENDENTS;
			const references: TaskReferences = {
				resolveTask: (taskId) => index.byKey.get(cardKey(projectId, taskId)) ?? null,
				resolveDependents: (taskId) =>
					dependentsOf(taskId).filter((dependent) => dependent.projectId === projectId),
				openTask: (taskId) => openTask(projectId, taskId),
				crossProject: {
					resolveProjectTask: toCrossProjectReference,
					resolveProjectTaskDependents: (taskId) =>
						dependentsOf(taskId)
							.filter((dependent) => dependent.projectId !== projectId)
							.map((dependent) => toCrossProjectReference(dependent.projectId, dependent.card.id)),
					openProjectTask: openTask,
				},
			};
			referencesByProjectId.set(projectId, references);
			return references;
		};
	}, [index, openTask, toCrossProjectReference]);
}
