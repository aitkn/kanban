// sked fork: the read-only "All projects" board built from project boards and live sessions.
import { describe, expect, it } from "vitest";

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeProjectsOverviewResponse,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import {
	buildProjectsOverview,
	OVERVIEW_DONE_CARDS_PER_PROJECT,
	type ProjectBoardForOverview,
} from "../../../src/server/projects-overview";

function card(id: string, overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id,
		title: `Title ${id}`,
		prompt: id,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function board(cards: Partial<Record<RuntimeBoardColumnId, string[]>>): RuntimeBoardData {
	const columns: Array<{ id: RuntimeBoardColumnId; title: string }> = [
		{ id: "backlog", title: "Backlog" },
		{ id: "in_progress", title: "In Progress" },
		{ id: "review", title: "Review" },
		{ id: "trash", title: "Done" },
	];
	return {
		columns: columns.map((column) => ({ ...column, cards: (cards[column.id] ?? []).map((id) => card(id)) })),
		dependencies: [],
	};
}

function session(taskId: string, state: RuntimeTaskSessionSummary["state"]): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId: "claude",
		workspacePath: null,
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function project(
	workspaceId: string,
	repoPath: string,
	projectBoard: RuntimeBoardData | null,
	sessions: RuntimeTaskSessionSummary[] = [],
): ProjectBoardForOverview {
	return {
		workspaceId,
		repoPath,
		board: projectBoard,
		sessionsByTaskId: new Map(sessions.map((summary) => [summary.taskId, summary])),
	};
}

/** Each column as `<projectId>:<taskId>` refs, in order. */
function refsByColumn(overview: RuntimeProjectsOverviewResponse): Record<string, string[]> {
	return Object.fromEntries(
		overview.columns.map((column) => [column.id, column.cards.map((item) => `${item.projectId}:${item.card.id}`)]),
	);
}

describe("sked fork: buildProjectsOverview", () => {
	it("puts every project's cards in the four columns, projects by path, each in its board's order", () => {
		const overview = buildProjectsOverview([
			project("web", "/repos/web", board({ backlog: ["w1", "w2"], review: ["w3"] })),
			project("db", "/repos/db", board({ backlog: ["d1"], in_progress: ["d2"], trash: ["d3"] })),
		]);

		expect(overview.columns.map((column) => [column.id, column.title])).toEqual([
			["backlog", "Backlog"],
			["in_progress", "In Progress"],
			["review", "Review"],
			["trash", "Done"],
		]);
		expect(refsByColumn(overview)).toEqual({
			backlog: ["db:d1", "web:w1", "web:w2"],
			in_progress: ["db:d2"],
			review: ["web:w3"],
			trash: ["db:d3"],
		});
		expect(overview.columns.map((column) => column.totalCount)).toEqual([3, 1, 1, 1]);
	});

	it("shows each card in its live column, with its session, as cross-project chips do", () => {
		const overview = buildProjectsOverview([
			project("db", "/repos/db", board({ in_progress: ["ended", "busy", "gone"], review: ["resumed"] }), [
				// The agent ended its turn; no browser has db open to move the saved card.
				session("ended", "awaiting_review"),
				session("busy", "running"),
				session("resumed", "running"),
				session("gone", "interrupted"),
			]),
		]);

		expect(refsByColumn(overview)).toEqual({
			backlog: [],
			in_progress: ["db:busy", "db:resumed"],
			review: ["db:ended"],
			trash: ["db:gone"],
		});
		const ended = overview.columns[2]?.cards[0];
		expect(ended?.session?.state).toBe("awaiting_review");
		// A card with no live session (its project not loaded in this runtime) shows its saved column.
		const noSessions = buildProjectsOverview([project("db", "/repos/db", board({ in_progress: ["ended"] }))]);
		expect(refsByColumn(noSessions).in_progress).toEqual(["db:ended"]);
		expect(noSessions.columns[1]?.cards[0]?.session).toBeNull();
	});

	it("shows only each project's most recent Done cards and counts them all", () => {
		const doneIds = Array.from({ length: OVERVIEW_DONE_CARDS_PER_PROJECT + 3 }, (_, index) => `done${index}`);
		const overview = buildProjectsOverview([
			project("web", "/repos/web", board({ trash: doneIds })),
			project("db", "/repos/db", board({ trash: ["d1"] })),
		]);

		const done = overview.columns.find((column) => column.id === "trash");
		// A board keeps its newest Done card first.
		expect(done?.cards.map((item) => `${item.projectId}:${item.card.id}`)).toEqual([
			"db:d1",
			...doneIds.slice(0, OVERVIEW_DONE_CARDS_PER_PROJECT).map((id) => `web:${id}`),
		]);
		expect(done?.totalCount).toBe(doneIds.length + 1);
	});

	it("leaves out a project whose board could not be read, and every card's images", () => {
		const withImage = board({ review: ["img"] });
		const reviewCard = withImage.columns[2]?.cards[0];
		if (reviewCard) {
			reviewCard.images = [{ id: "i1", data: "x".repeat(1000), mimeType: "image/png" }];
		}
		const overview = buildProjectsOverview([
			project("broken", "/repos/broken", null),
			project("web", "/repos/web", withImage),
		]);

		expect(refsByColumn(overview).review).toEqual(["web:img"]);
		expect(overview.columns[2]?.cards[0]?.card).not.toHaveProperty("images");
		expect(overview.columns.map((column) => column.totalCount)).toEqual([0, 0, 1, 0]);
	});
});
