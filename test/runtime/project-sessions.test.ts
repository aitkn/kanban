import { describe, expect, it } from "vitest";

import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import { selectProjectSessions } from "../../src/core/project-sessions";

function summary(taskId: string, workspacePath: string | null = null): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "idle",
		agentId: null,
		workspacePath,
		pid: null,
		startedAt: null,
		updatedAt: 1,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function sessionsOf(...summaries: RuntimeTaskSessionSummary[]): Record<string, RuntimeTaskSessionSummary> {
	return Object.fromEntries(summaries.map((entry) => [entry.taskId, entry]));
}

function boardWith(...columns: string[][]) {
	return { columns: columns.map((ids) => ({ cards: ids.map((id) => ({ id })) })) };
}

const scope = { workspaceId: "alpha", repoPath: "/repos/alpha", board: boardWith(["card1"], [], ["card2"], ["done1"]) };

function select(
	sessions: Record<string, RuntimeTaskSessionSummary>,
	overrides: { liveTaskIds?: Iterable<string>; repoPath?: string } = {},
): string[] {
	return Object.keys(selectProjectSessions(sessions, { ...scope, ...overrides })).sort();
}

describe("selectProjectSessions", () => {
	it("keeps the sessions of the board's cards in every column, done included", () => {
		const sessions = sessionsOf(summary("card1"), summary("card2"), summary("done1"), summary("foreign"));
		expect(select(sessions)).toEqual(["card1", "card2", "done1"]);
	});

	it("keeps this project's sidebar agents and drops other projects', also with a common id prefix", () => {
		const own = ["__home_agent__:alpha:claude", "__home_agent__:alpha:codex"];
		const foreign = ["__home_agent__:beta:claude", "__home_agent__:alpha-2:claude"];
		expect(select(sessionsOf(...[...own, ...foreign].map((id) => summary(id))))).toEqual(own);
	});

	it("keeps the terminal of a card on the board and drops a deleted card's", () => {
		const sessions = sessionsOf(summary("__detail_terminal__:card1"), summary("__detail_terminal__:gone"));
		expect(select(sessions)).toEqual(["__detail_terminal__:card1"]);
	});

	it("keeps the project terminal unless it ran in another project's directory", () => {
		expect(select(sessionsOf(summary("__home_terminal__", "/repos/alpha")))).toEqual(["__home_terminal__"]);
		expect(select(sessionsOf(summary("__home_terminal__", null)))).toEqual(["__home_terminal__"]);
		expect(select(sessionsOf(summary("__home_terminal__", "/repos/beta")))).toEqual([]);
		// The browser may not know the project's directory yet.
		expect(select(sessionsOf(summary("__home_terminal__", "/repos/beta")), { repoPath: undefined })).toEqual([
			"__home_terminal__",
		]);
	});

	it("keeps a live session whatever its id or directory", () => {
		const sessions = sessionsOf(summary("gone"), summary("__home_terminal__", "/repos/moved"), summary("foreign"));
		expect(select(sessions, { liveTaskIds: ["gone", "__home_terminal__"] })).toEqual(["__home_terminal__", "gone"]);
	});

	it("keeps the summaries themselves untouched", () => {
		const sessions = sessionsOf(summary("card1"));
		expect(selectProjectSessions(sessions, scope).card1).toBe(sessions.card1);
	});
});
