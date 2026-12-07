import { DragDropContext, Droppable } from "@hello-pangea/dnd";
import { formatProjectTaskRef } from "@runtime-project-short-name";
import { useMemo } from "react";

import { useAllProjectsTaskReferences } from "@/components/all-projects/use-all-projects-task-references";
import { BoardCard } from "@/components/board-card";
import type { TaskReferences } from "@/components/dependencies/use-task-reference-navigation";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { Spinner } from "@/components/ui/spinner";
import type {
	RuntimeProjectSummary,
	RuntimeProjectsOverviewColumn,
	RuntimeProjectsOverviewResponse,
} from "@/runtime/types";

const noop = (): void => {};

function overviewCardKey(projectId: string, taskId: string): string {
	return `${projectId}:${taskId}`;
}

function AllProjectsColumn({
	column,
	shortNames,
	projectPathById,
	taskReferencesFor,
	onOpenCard,
}: {
	column: RuntimeProjectsOverviewColumn;
	shortNames: ReadonlyMap<string, string>;
	projectPathById: ReadonlyMap<string, string>;
	taskReferencesFor: (projectId: string) => TaskReferences;
	onOpenCard: (projectId: string, taskId: string) => void;
}): React.ReactElement {
	const hiddenCount = column.totalCount - column.cards.length;
	return (
		<section
			data-column-id={column.id}
			className="flex flex-col min-w-0 min-h-0 bg-surface-1 rounded-lg overflow-hidden border border-border"
			style={{ flex: "1 1 0" }}
		>
			<div className="flex items-center gap-2 h-10 px-3 shrink-0">
				<ColumnIndicator columnId={column.id} />
				<span className="font-semibold text-sm">{column.title}</span>
				<span className="text-text-secondary text-xs">{column.totalCount}</span>
			</div>
			<Droppable droppableId={`all-projects-${column.id}`} type="CARD" isDropDisabled>
				{(provided) => (
					<div ref={provided.innerRef} {...provided.droppableProps} className="kb-column-cards">
						{column.cards.map((item, index) => (
							<BoardCard
								key={overviewCardKey(item.projectId, item.card.id)}
								draggableId={overviewCardKey(item.projectId, item.card.id)}
								card={item.card}
								index={index}
								columnId={column.id}
								sessionSummary={item.session ?? undefined}
								workspacePath={projectPathById.get(item.projectId) ?? null}
								readOnly
								taskReferences={taskReferencesFor(item.projectId)}
								taskRefLabel={formatProjectTaskRef(
									{ projectId: item.projectId, taskId: item.card.id },
									shortNames,
								)}
								onClick={() => onOpenCard(item.projectId, item.card.id)}
							/>
						))}
						{provided.placeholder}
						{hiddenCount > 0 ? (
							<p className="m-0 px-1 py-2 text-xs text-text-tertiary">
								{`Each project's most recent shown; ${hiddenCount} more on the project boards.`}
							</p>
						) : null}
					</div>
				)}
			</Droppable>
		</section>
	);
}

/**
 * sked fork: the read-only "All projects" board: every project's cards in their live columns,
 * labelled `<shortName>#<taskId>`, with their link chips. Nothing here edits a board; clicking a
 * card or a chip opens that card on its own project the way clicking it there does.
 */
export function AllProjectsBoard({
	overview,
	errorMessage,
	projects,
	onOpenCard,
}: {
	overview: RuntimeProjectsOverviewResponse | null;
	errorMessage: string | null;
	projects: readonly RuntimeProjectSummary[];
	onOpenCard: (projectId: string, taskId: string) => void;
}): React.ReactElement {
	const shortNames = useMemo(
		() => new Map(projects.map((project) => [project.id, project.shortName ?? project.id])),
		[projects],
	);
	const projectPathById = useMemo(() => new Map(projects.map((project) => [project.id, project.path])), [projects]);
	const taskReferencesFor = useAllProjectsTaskReferences({ overview, projects, onOpenCard });

	if (!overview) {
		return (
			<div className="flex flex-1 min-h-0 items-center justify-center bg-surface-0 text-sm text-text-secondary">
				{errorMessage ? `Could not load all projects: ${errorMessage}` : <Spinner size={30} />}
			</div>
		);
	}
	return (
		<DragDropContext onDragEnd={noop}>
			<div className="flex flex-1 min-h-0 min-w-0 flex-col">
				{/* The last good board stays up; a failed refresh says so instead of hiding behind it. */}
				{errorMessage ? (
					<div role="alert" className="px-3 pt-2 text-xs text-status-red">
						Could not refresh all projects: {errorMessage}
					</div>
				) : null}
				<section className="kb-board" data-testid="all-projects-board" aria-label="All projects">
					{overview.columns.map((column) => (
						<AllProjectsColumn
							key={column.id}
							column={column}
							shortNames={shortNames}
							projectPathById={projectPathById}
							taskReferencesFor={taskReferencesFor}
							onOpenCard={onOpenCard}
						/>
					))}
				</section>
			</div>
		</DragDropContext>
	);
}
