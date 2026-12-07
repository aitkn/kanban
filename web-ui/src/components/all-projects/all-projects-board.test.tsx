// sked fork: the "All projects" board is read-only and labels every card with its project.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AllProjectsBoard } from "@/components/all-projects/all-projects-board";
import { TooltipProvider } from "@/components/ui/tooltip";
import type {
	RuntimeBoardColumnId,
	RuntimeProjectSummary,
	RuntimeProjectsOverviewCard,
	RuntimeProjectsOverviewResponse,
} from "@/runtime/types";

function item(projectId: string, id: string): RuntimeProjectsOverviewCard {
	return {
		projectId,
		card: {
			id,
			title: `Title ${id}`,
			prompt: `Title ${id}`,
			startInPlanMode: false,
			baseRef: "main",
			createdAt: 1,
			updatedAt: 1,
		},
		session: null,
	};
}

function column(
	id: RuntimeBoardColumnId,
	title: string,
	cards: RuntimeProjectsOverviewCard[],
	totalCount = cards.length,
) {
	return { id, title, cards, totalCount };
}

const overview: RuntimeProjectsOverviewResponse = {
	columns: [
		column("backlog", "Backlog", [item("skedai-db", "back1")]),
		column("in_progress", "In Progress", [item("skedai-web", "prog1")]),
		column("review", "Review", [item("skedai-db", "revw1")]),
		column("trash", "Done", [item("skedai-web", "done1")], 9),
	],
};

const projects: RuntimeProjectSummary[] = [
	{
		id: "skedai-db",
		path: "/repos/skedai-db",
		name: "skedai-db",
		shortName: "db",
		taskCounts: { backlog: 0, in_progress: 0, review: 0, trash: 0 },
	},
	{
		id: "skedai-web",
		path: "/repos/skedai-web",
		name: "skedai-web",
		shortName: "web",
		taskCounts: { backlog: 0, in_progress: 0, review: 0, trash: 0 },
	},
];

describe("AllProjectsBoard (sked fork)", () => {
	let container: HTMLDivElement;
	let root: Root;
	let onOpenCard: ReturnType<typeof vi.fn<(projectId: string, taskId: string) => void>>;

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		onOpenCard = vi.fn<(projectId: string, taskId: string) => void>();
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

	async function render(errorMessage: string | null = null): Promise<void> {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AllProjectsBoard
						overview={overview}
						errorMessage={errorMessage}
						projects={projects}
						onOpenCard={onOpenCard}
					/>
				</TooltipProvider>,
			);
		});
	}

	function cardElement(taskId: string): HTMLElement {
		const element = container.querySelector<HTMLElement>(`[data-task-id="${taskId}"]`);
		if (!element) {
			throw new Error(`No card ${taskId}`);
		}
		return element;
	}

	it("labels each card with its project's short name", async () => {
		await render();

		expect(cardElement("back1").textContent).toContain("db#back1");
		expect(cardElement("prog1").textContent).toContain("web#prog1");
	});

	it("offers no board actions: no create, start, done, restore or title edit", async () => {
		await render();

		for (const label of [
			"Create task",
			"Start all backlog tasks",
			"Start task",
			"Move task to done",
			"Restore task from done",
			"Clear done",
			"Edit task title",
		]) {
			expect(container.querySelector(`[aria-label="${label}"]`), label).toBeNull();
		}
	});

	it("opens a card on its project, and not a Done one", async () => {
		await render();

		await act(async () => {
			cardElement("revw1").click();
			cardElement("back1").click();
			cardElement("done1").click();
		});

		expect(onOpenCard.mock.calls).toEqual([
			["skedai-db", "revw1"],
			["skedai-db", "back1"],
		]);
	});

	it("counts every Done card and says the rest are on the project boards", async () => {
		await render();

		const done = container.querySelector('[data-column-id="trash"]');
		expect(done?.textContent).toContain("9");
		expect(done?.textContent).toContain("8 more on the project boards");
	});

	it("keeps the last board when a refresh fails, and says it failed", async () => {
		await render("runtime unreachable");

		expect(container.querySelector('[role="alert"]')?.textContent).toContain("runtime unreachable");
		expect(cardElement("revw1")).toBeTruthy();
	});
});
