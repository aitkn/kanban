// sked fork: the read-only "All projects" board. Every registered project's cards in the four
// columns, each in its live column: the same rule cross-project chips use
// (`resolveLiveTaskColumnId`), so a card whose agent ended its turn shows Review even while no
// browser has that project open. Built from boards and sessions the caller already holds; it
// reads nothing itself.

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeProjectsOverviewCard,
	RuntimeProjectsOverviewResponse,
} from "../core/api-contract";
import { resolveLiveTaskColumnId } from "../core/task-prerequisites";
import { BOARD_COLUMNS } from "../state/workspace-state";
import type { ProjectBoardForTaskRefs } from "./cross-project-task-refs";

/**
 * Done cards shown per project. The project board renders its whole Done column; across every
 * project that is hundreds of cards nobody reads here. A board keeps its newest Done card first,
 * so these are each project's most recent ones.
 */
export const OVERVIEW_DONE_CARDS_PER_PROJECT = 5;

export interface ProjectBoardForOverview extends ProjectBoardForTaskRefs {
	repoPath: string;
}

/** The card without its images: they can be large and the overview card never shows them. */
function toOverviewCard(card: RuntimeBoardCard): RuntimeBoardCard {
	const { images: _images, ...rest } = card;
	return rest;
}

function cardKey(projectId: string, taskId: string): string {
	return `${projectId}\u0000${taskId}`;
}

/** The cards `card` (on `projectId`'s board) depends on, as keys: a ref without a project is on the same board. */
function prerequisiteKeys(projectId: string, card: RuntimeBoardCard): string[] {
	return (card.dependsOn ?? []).map((ref) => cardKey(ref.projectId ?? projectId, ref.taskId));
}

/**
 * The capped-out Done cards that a shown card depends on, or that depend on a shown card. Their
 * link chips would otherwise read "card deleted" or go missing from "Needed by".
 */
function selectLinkedDoneCards(
	shownCards: readonly RuntimeProjectsOverviewCard[],
	hiddenDoneCards: readonly { projectId: string; card: RuntimeBoardCard }[],
): RuntimeProjectsOverviewResponse["linkedDoneCards"] {
	if (hiddenDoneCards.length === 0) {
		return [];
	}
	const shownKeys = new Set(shownCards.map(({ projectId, card }) => cardKey(projectId, card.id)));
	const shownPrerequisiteKeys = new Set(
		shownCards.flatMap(({ projectId, card }) => prerequisiteKeys(projectId, card)),
	);
	return hiddenDoneCards
		.filter(
			({ projectId, card }) =>
				shownPrerequisiteKeys.has(cardKey(projectId, card.id)) ||
				prerequisiteKeys(projectId, card).some((key) => shownKeys.has(key)),
		)
		.map(({ projectId, card }) => ({ projectId, card: toOverviewCard(card) }));
}

/**
 * Projects in the order the project list shows them (by path), each project's cards in its
 * board's order. A project whose board could not be read contributes nothing.
 */
export function buildProjectsOverview(projects: readonly ProjectBoardForOverview[]): RuntimeProjectsOverviewResponse {
	const cardsByColumnId = new Map<RuntimeBoardColumnId, RuntimeProjectsOverviewCard[]>(
		BOARD_COLUMNS.map((column) => [column.id, []]),
	);
	const totalCountByColumnId = new Map<RuntimeBoardColumnId, number>(BOARD_COLUMNS.map((column) => [column.id, 0]));
	const hiddenDoneCards: { projectId: string; card: RuntimeBoardCard }[] = [];
	const sortedProjects = [...projects].sort((a, b) => a.repoPath.localeCompare(b.repoPath));
	for (const { workspaceId, board, sessionsByTaskId } of sortedProjects) {
		let doneCardCount = 0;
		for (const column of board?.columns ?? []) {
			for (const card of column.cards) {
				const session = sessionsByTaskId?.get(card.id) ?? null;
				const columnId = resolveLiveTaskColumnId(column.id, session ?? undefined);
				totalCountByColumnId.set(columnId, (totalCountByColumnId.get(columnId) ?? 0) + 1);
				if (columnId === "trash") {
					doneCardCount += 1;
					if (doneCardCount > OVERVIEW_DONE_CARDS_PER_PROJECT) {
						hiddenDoneCards.push({ projectId: workspaceId, card });
						continue;
					}
				}
				cardsByColumnId.get(columnId)?.push({ projectId: workspaceId, card: toOverviewCard(card), session });
			}
		}
	}
	return {
		columns: BOARD_COLUMNS.map((column) => ({
			id: column.id,
			title: column.title,
			cards: cardsByColumnId.get(column.id) ?? [],
			totalCount: totalCountByColumnId.get(column.id) ?? 0,
		})),
		linkedDoneCards: selectLinkedDoneCards([...cardsByColumnId.values()].flat(), hiddenDoneCards),
	};
}
