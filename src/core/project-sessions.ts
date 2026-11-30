// sked fork: which session summaries belong to a project.
//
// Every project's sessions.json used to collect every other project's sessions, and those of every card ever
// deleted: 24 MB for a board of 20 cards, posted and rewritten with each board save (sked_ai#7635). A browser
// tab merged the sessions of each project it visited and saved them all into whichever it was on, the runtime
// loaded them all into that project's terminal manager, and nothing removed a deleted card's. The browser and
// the runtime use this one rule for what they post, save, load and stream.
import type { RuntimeTaskSessionSummary } from "./api-contract";
import { isHomeAgentSessionId, isHomeAgentSessionIdForWorkspace } from "./home-agent-session";

/** The terminal at the bottom of a project's board. Every project uses the same id. */
export const HOME_TERMINAL_TASK_ID = "__home_terminal__";
/** The terminal under an open card: this prefix, then the card's id. */
export const DETAIL_TERMINAL_TASK_PREFIX = "__detail_terminal__:";

export interface ProjectSessionScope {
	workspaceId: string;
	board: { columns: ReadonlyArray<{ cards: ReadonlyArray<{ id: string }> }> };
	/** The project's directory, which tells its own board terminal from another project's. */
	repoPath?: string;
	/** Sessions with a process behind them. They belong to the project whatever the board says. */
	liveTaskIds?: Iterable<string>;
}

/**
 * The sessions of a project: those of its cards (in any column: a Done card is resumed from its summary), of
 * their terminals, of its own board terminal and sidebar agents, and every live one.
 */
export function selectProjectSessions(
	sessions: Readonly<Record<string, RuntimeTaskSessionSummary>>,
	scope: ProjectSessionScope,
): Record<string, RuntimeTaskSessionSummary> {
	const liveTaskIds = new Set(scope.liveTaskIds);
	const cardIds = new Set(scope.board.columns.flatMap((column) => column.cards.map((card) => card.id)));

	const belongsToProject = (taskId: string, summary: RuntimeTaskSessionSummary): boolean => {
		if (liveTaskIds.has(taskId) || cardIds.has(taskId)) {
			return true;
		}
		if (isHomeAgentSessionId(taskId)) {
			return isHomeAgentSessionIdForWorkspace(taskId, scope.workspaceId);
		}
		if (taskId.startsWith(DETAIL_TERMINAL_TASK_PREFIX)) {
			return cardIds.has(taskId.slice(DETAIL_TERMINAL_TASK_PREFIX.length));
		}
		return (
			taskId === HOME_TERMINAL_TASK_ID &&
			(!scope.repoPath || !summary.workspacePath || summary.workspacePath === scope.repoPath)
		);
	};

	return Object.fromEntries(Object.entries(sessions).filter(([taskId, summary]) => belongsToProject(taskId, summary)));
}
