// sked fork: a card opened from the "All projects" board closes back to that board.
import { act, useCallback, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseProjectIdFromPathname } from "@/hooks/app-utils";
import { useAllProjectsView } from "@/hooks/use-all-projects-view";
import {
	type CrossProjectTaskNavigation,
	useCrossProjectTaskNavigation,
} from "@/hooks/use-cross-project-task-navigation";
import { useDetailTaskNavigation } from "@/hooks/use-detail-task-navigation";
import type { RuntimeProjectSummary } from "@/runtime/types";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import { useWindowEvent } from "@/utils/react-use";

const mockShowAppToast = vi.hoisted(() => vi.fn());
vi.mock("@/components/app-toaster", () => ({ showAppToast: mockShowAppToast }));

function card(id: string): BoardCard {
	return {
		id,
		title: `Title ${id}`,
		prompt: `Title ${id}`,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function board(cards: Partial<Record<BoardColumnId, string[]>>): BoardData {
	const column = (id: BoardColumnId, title: string) => ({ id, title, cards: (cards[id] ?? []).map(card) });
	return {
		columns: [
			column("backlog", "Backlog"),
			column("in_progress", "In Progress"),
			column("review", "Review"),
			column("trash", "Done"),
		],
		dependencies: [],
	};
}

const webBoard = board({ in_progress: ["webProg"], review: ["webRevw"] });
const dbBoard = board({ backlog: ["dbBack"], review: ["dbRevw"] });
const boards: Record<string, BoardData> = { web: webBoard, db: dbBoard };

const projects: RuntimeProjectSummary[] = ["web", "db"].map((id) => ({
	id,
	path: `/repos/${id}`,
	name: id,
	shortName: id,
	taskCounts: { backlog: 0, in_progress: 0, review: 0, trash: 0 },
	// What a chip to db's review card resolves against.
	referencedTasks: id === "db" ? [{ taskId: "dbRevw", title: "Title dbRevw", columnId: "review" }] : [],
}));

interface Snapshot {
	selectedTaskId: string | null;
	isAllProjectsView: boolean;
	navigation: CrossProjectTaskNavigation;
	enterAllProjectsView: () => void;
	/** The top bar's Back button. */
	closeDetail: () => void;
	/** Picking a project in the sidebar, as App does it. */
	selectProjectFromNavigation: (projectId: string) => void;
}

let snapshot: Snapshot | null = null;

/**
 * The hooks as App wires them: the "All projects" view in the URL, the detail navigation, and the
 * jump to a card on its own project. The test plays the stream: it renders the new
 * `currentProjectId`, then the new board.
 */
function Harness({
	currentProjectId,
	board: currentBoard,
	isBoardLoading = false,
	onEditTask,
}: {
	currentProjectId: string;
	board: BoardData;
	isBoardLoading?: boolean;
	onEditTask: (card: BoardCard) => void;
}): null {
	const [requestedProjectId, setRequestedProjectId] = useState(currentProjectId);
	const isProjectSwitching = requestedProjectId !== currentProjectId;
	// `useProjectNavigation` puts the current project in the path once the stream has switched.
	useEffect(() => {
		const url = new URL(window.location.href);
		const pathname = `/${currentProjectId}`;
		if (url.pathname !== pathname) {
			window.history.replaceState({}, "", `${pathname}${url.search}${url.hash}`);
		}
	}, [currentProjectId]);
	useWindowEvent("popstate", () => {
		setRequestedProjectId(parseProjectIdFromPathname(window.location.pathname) ?? currentProjectId);
	});
	const { isAllProjectsView, enterAllProjectsView, leaveAllProjectsView } = useAllProjectsView();
	const { selectedTaskId, setSelectedTaskId, handleBack } = useDetailTaskNavigation({
		board: currentBoard,
		currentProjectId,
		isAwaitingWorkspaceSnapshot: false,
		isInitialRuntimeLoad: false,
		isProjectSwitching,
		isWorkspaceMetadataPending: isBoardLoading,
	});
	const navigation = useCrossProjectTaskNavigation({
		projects,
		currentProjectId,
		board: currentBoard,
		isBoardLoading: isProjectSwitching || isBoardLoading,
		isProjectSwitching,
		handleSelectProject: setRequestedProjectId,
		setSelectedTaskId,
		onCardSelect: setSelectedTaskId,
		onEditTask,
		onLeaveAllProjectsView: () => leaveAllProjectsView("replace"),
	});
	const selectProjectFromNavigation = useCallback(
		(projectId: string) => {
			if (isAllProjectsView) {
				leaveAllProjectsView("push");
			}
			setRequestedProjectId(projectId);
		},
		[isAllProjectsView, leaveAllProjectsView],
	);
	useEffect(() => {
		snapshot = {
			selectedTaskId,
			isAllProjectsView,
			navigation,
			enterAllProjectsView,
			closeDetail: handleBack,
			selectProjectFromNavigation,
		};
	});
	return null;
}

function current(): Snapshot {
	if (!snapshot) {
		throw new Error("Harness has not rendered.");
	}
	return snapshot;
}

function location(): string {
	return `${window.location.pathname}${window.location.search}`;
}

describe("the All projects view (sked fork)", () => {
	let container: HTMLDivElement;
	let root: Root;
	let onEditTask: ReturnType<typeof vi.fn<(card: BoardCard) => void>>;
	let shownProjectId = "web";

	async function render(props: { currentProjectId: string; board: BoardData; isBoardLoading?: boolean }) {
		shownProjectId = props.currentProjectId;
		await act(async () => {
			root.render(<Harness {...props} onEditTask={onEditTask} />);
		});
	}

	/** The stream catching up with a requested project: its id arrives first, its board one update later. */
	async function switchTo(projectId: string): Promise<void> {
		const fromBoard = boards[shownProjectId] ?? webBoard;
		await render({ currentProjectId: projectId, board: fromBoard, isBoardLoading: true });
		await render({ currentProjectId: projectId, board: boards[projectId] ?? webBoard });
	}

	async function goBack(): Promise<void> {
		await act(async () => {
			const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
			window.history.back();
			await popped;
		});
	}

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		mockShowAppToast.mockReset();
		onEditTask = vi.fn<(card: BoardCard) => void>();
		snapshot = null;
		window.history.replaceState({}, "", "/web");
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	async function openAllProjectsFromWeb(): Promise<void> {
		await render({ currentProjectId: "web", board: webBoard });
		act(() => current().enterAllProjectsView());
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/web?view=all");
	}

	it("is entered with one history entry and left with Back", async () => {
		await render({ currentProjectId: "web", board: webBoard });
		const historyLength = window.history.length;

		act(() => current().enterAllProjectsView());
		expect(window.history.length).toBe(historyLength + 1);
		expect(current().isAllProjectsView).toBe(true);

		await goBack();
		expect(location()).toBe("/web");
		expect(current().isAllProjectsView).toBe(false);
	});

	it("returns to the view when the detail view of a card on another project is closed", async () => {
		await openAllProjectsFromWeb();

		act(() => current().navigation.openOverviewTask("db", "dbRevw"));
		expect(location()).toBe("/db?view=all");
		await switchTo("db");
		expect(current().selectedTaskId).toBe("dbRevw");
		expect(location()).toBe("/db?view=all&task=dbRevw");

		act(() => current().closeDetail());
		expect(current().selectedTaskId).toBeNull();
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/db?view=all");
	});

	it("returns to the view on browser Back from the detail view", async () => {
		await openAllProjectsFromWeb();
		act(() => current().navigation.openOverviewTask("db", "dbRevw"));
		await switchTo("db");
		expect(current().selectedTaskId).toBe("dbRevw");

		await goBack();
		expect(location()).toBe("/web?view=all");
		await switchTo("web");
		expect(current().selectedTaskId).toBeNull();
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/web?view=all");
	});

	it("returns to the view from a card on the current project, by the Back button and by browser Back", async () => {
		await openAllProjectsFromWeb();
		const historyLength = window.history.length;

		act(() => current().navigation.openOverviewTask("web", "webProg"));
		await render({ currentProjectId: "web", board: webBoard });
		expect(current().selectedTaskId).toBe("webProg");
		expect(location()).toBe("/web?view=all&task=webProg");
		expect(window.history.length).toBe(historyLength + 1);

		act(() => current().closeDetail());
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/web?view=all");

		act(() => current().navigation.openOverviewTask("web", "webRevw"));
		await render({ currentProjectId: "web", board: webBoard });
		expect(current().selectedTaskId).toBe("webRevw");
		await goBack();
		expect(current().selectedTaskId).toBeNull();
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/web?view=all");
	});

	it("keeps the view when a chip in a card opened from it jumps to another project", async () => {
		await openAllProjectsFromWeb();
		act(() => current().navigation.openOverviewTask("web", "webProg"));
		await render({ currentProjectId: "web", board: webBoard });

		act(() => current().navigation.openProjectTask("db", "dbRevw"));
		expect(location()).toBe("/db?view=all");
		await switchTo("db");
		act(() => current().closeDetail());

		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/db?view=all");
	});

	it("opens a backlog card in its board's editor and leaves the view; Back returns to it", async () => {
		await openAllProjectsFromWeb();

		act(() => current().navigation.openOverviewTask("db", "dbBack"));
		await switchTo("db");
		expect(onEditTask).toHaveBeenCalledWith(expect.objectContaining({ id: "dbBack" }));
		expect(current().isAllProjectsView).toBe(false);
		expect(location()).toBe("/db");

		await goBack();
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/web?view=all");
	});

	it("stays in the view after a refresh, with or without a card open", async () => {
		window.history.replaceState({}, "", "/db?view=all&task=dbRevw");
		await render({ currentProjectId: "db", board: dbBoard });
		expect(current().isAllProjectsView).toBe(true);
		expect(current().selectedTaskId).toBe("dbRevw");

		act(() => current().closeDetail());
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/db?view=all");
	});

	it("is left for a project picked in the sidebar, and Back returns to it", async () => {
		await openAllProjectsFromWeb();

		act(() => current().selectProjectFromNavigation("db"));
		expect(current().isAllProjectsView).toBe(false);
		await switchTo("db");
		expect(location()).toBe("/db");

		await goBack();
		expect(current().isAllProjectsView).toBe(true);
		expect(location()).toBe("/web?view=all");
	});

	it("still closes a card opened from a project board's chip back to that board", async () => {
		window.history.replaceState({}, "", "/web?task=webProg");
		await render({ currentProjectId: "web", board: webBoard });

		act(() => current().navigation.openProjectTask("db", "dbRevw"));
		expect(location()).toBe("/db");
		await switchTo("db");
		expect(current().selectedTaskId).toBe("dbRevw");
		act(() => current().closeDetail());

		expect(current().isAllProjectsView).toBe(false);
		expect(location()).toBe("/db");
	});
});
