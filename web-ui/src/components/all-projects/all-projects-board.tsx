import { DragDropContext, Droppable } from "@hello-pangea/dnd";
import { formatProjectTaskRef } from "@runtime-project-short-name";
import { Trash2 } from "lucide-react";
import { useMemo } from "react";

import { useAllProjectsTaskReferences } from "@/components/all-projects/use-all-projects-task-references";
import { useClearAllProjectsDone } from "@/components/all-projects/use-clear-all-projects-done";
import {
	type StartAllProjectsTask,
	useStartAllProjectsTask,
} from "@/components/all-projects/use-start-all-projects-task";
import { BoardCard } from "@/components/board-card";
import { ClearTrashDialog } from "@/components/clear-trash-dialog";
import { BlockedTaskStartDialog } from "@/components/dependencies/blocked-task-start-dialog";
import type { TaskReferences } from "@/components/dependencies/use-task-reference-navigation";
import { Button } from "@/components/ui/button";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { Spinner } from "@/components/ui/spinner";
import type {
	RuntimeProjectSummary,
	RuntimeProjectsOverviewColumn,
	RuntimeProjectsOverviewResponse,
} from "@/runtime/types";
import { buildProjectColorById } from "@/utils/project-colors";

const noop = (): void => {};

function overviewCardKey(projectId: string, taskId: string): string {
	return `${projectId}:${taskId}`;
}

function AllProjectsColumn({
	column,
	shortNames,
	projectPathById,
	projectColorById,
	taskReferencesFor,
	onOpenCard,
	onClearDone,
	isClearingDone,
	startTask,
}: {
	column: RuntimeProjectsOverviewColumn;
	shortNames: ReadonlyMap<string, string>;
	projectPathById: ReadonlyMap<string, string>;
	projectColorById: ReadonlyMap<string, string>;
	taskReferencesFor: (projectId: string) => TaskReferences;
	onOpenCard: (projectId: string, taskId: string) => void;
	onClearDone: () => void;
	isClearingDone: boolean;
	startTask: StartAllProjectsTask;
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
				{column.id === "trash" ? (
					<div className="ml-auto">
						<Button
							icon={isClearingDone ? <Spinner size={13} /> : <Trash2 size={14} />}
							variant="ghost"
							size="sm"
							className="text-status-red hover:text-status-red"
							onClick={onClearDone}
							disabled={column.totalCount === 0 || isClearingDone}
							aria-label="Clear done"
							title={column.totalCount > 0 ? "Clear done items permanently, on every project" : "Done is empty"}
						/>
					</div>
				) : null}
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
								projectColor={projectColorById.get(item.projectId)}
								taskReferences={taskReferencesFor(item.projectId)}
								taskRefLabel={formatProjectTaskRef(
									{ projectId: item.projectId, taskId: item.card.id },
									shortNames,
								)}
								onClick={() => onOpenCard(item.projectId, item.card.id)}
								// Start is the one card action here, and only on Backlog cards.
								onStart={
									column.id === "backlog" ? () => startTask.requestStart(item.projectId, item.card) : undefined
								}
								isStartLoading={column.id === "backlog" && startTask.isStarting(item.projectId, item.card.id)}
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
 * labelled `<shortName>#<taskId>`, edged in its project's colour, with their link chips. The only
 * edits are Start on a Backlog card (on its own project, after the same blocked-start question as
 * on its board) and Clear Done, on every project at once; clicking a card or a chip opens that card
 * on its own project the way clicking it there does.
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
	const projectColorById = useMemo(() => buildProjectColorById(projects), [projects]);
	const taskReferencesFor = useAllProjectsTaskReferences({ overview, projects, onOpenCard });
	const clearDone = useClearAllProjectsDone();
	const startTask = useStartAllProjectsTask({ shortNames });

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
							projectColorById={projectColorById}
							taskReferencesFor={taskReferencesFor}
							onOpenCard={onOpenCard}
							onClearDone={clearDone.openConfirm}
							isClearingDone={clearDone.isClearing}
							startTask={startTask}
						/>
					))}
				</section>
			</div>
			<ClearTrashDialog
				open={clearDone.isConfirmOpen}
				taskCount={overview.columns.find((column) => column.id === "trash")?.totalCount ?? 0}
				acrossAllProjects
				onCancel={clearDone.cancelConfirm}
				onConfirm={clearDone.confirmClear}
			/>
			<BlockedTaskStartDialog
				request={startTask.pending}
				projects={projects}
				onCancel={startTask.cancel}
				onConfirm={startTask.confirm}
			/>
		</DragDropContext>
	);
}
