// sked fork: the "All projects" board is read-only but for Start on Backlog cards and Clear Done; it labels
// every card with its project and shows its link chips.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AllProjectsBoard } from "@/components/all-projects/all-projects-board";
import { TooltipProvider } from "@/components/ui/tooltip";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeProjectSummary,
	RuntimeProjectsOverviewCard,
	RuntimeProjectsOverviewResponse,
} from "@/runtime/types";

const mockShowAppToast = vi.hoisted(() => vi.fn());
vi.mock("@/components/app-toaster", () => ({ showAppToast: mockShowAppToast }));
const clearDoneMock = vi.hoisted(() => vi.fn());
const startTaskMock = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		projects: {
			clearDone: { mutate: () => clearDoneMock() },
			startTask: { mutate: (input: unknown) => startTaskMock(input) },
		},
	}),
}));

function boardCard(id: string, dependsOn?: RuntimeBoardCard["dependsOn"]): RuntimeBoardCard {
	return {
		id,
		title: `Title ${id}`,
		prompt: `Title ${id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...(dependsOn ? { dependsOn } : {}),
	};
}

function item(projectId: string, id: string, dependsOn?: RuntimeBoardCard["dependsOn"]): RuntimeProjectsOverviewCard {
	return { projectId, card: boardCard(id, dependsOn), session: null };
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
		// back1 waits on a card on its own board, one on web's, and a Done card of web's left out by the cap.
		column("backlog", "Backlog", [
			item("skedai-db", "back1", [
				{ taskId: "revw1" },
				{ projectId: "skedai-web", taskId: "prog1" },
				{ projectId: "skedai-web", taskId: "old9" },
			]),
		]),
		column("in_progress", "In Progress", [item("skedai-web", "prog1")]),
		column("review", "Review", [item("skedai-db", "revw1")]),
		column("trash", "Done", [item("skedai-web", "done1")], 9),
	],
	linkedDoneCards: [{ projectId: "skedai-web", card: boardCard("old9") }],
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
		mockShowAppToast.mockReset();
		clearDoneMock.mockReset();
		startTaskMock.mockReset();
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

	it("offers no card actions but Start on Backlog cards: no create, done, restore or title edit", async () => {
		await render();

		for (const label of [
			"Create task",
			"Start all backlog tasks",
			"Move task to done",
			"Restore task from done",
			"Edit task title",
		]) {
			expect(container.querySelector(`[aria-label="${label}"]`), label).toBeNull();
		}
		expect(cardElement("back1").querySelector('[aria-label="Start task"]')).not.toBeNull();
		expect(container.querySelectorAll('[aria-label="Start task"]')).toHaveLength(1);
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

	function chip(group: "Depends on" | "Needed by", taskId: string, label: string): HTMLButtonElement {
		const row = cardElement(taskId).querySelector(`[role="group"][aria-label="${group}"]`);
		const button = [...(row?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(candidate) => candidate.textContent === label,
		);
		if (!button) {
			throw new Error(`No ${group} chip ${label} on ${taskId}`);
		}
		return button;
	}

	it("shows each card's links in both directions, on its own board and others', in their live columns", async () => {
		await render();

		expect(chip("Depends on", "back1", "revw1").dataset.referenceState).toBe("review");
		expect(chip("Depends on", "back1", "web#prog1").dataset.referenceState).toBe("in_progress");
		// A Done card the cap left out still resolves; it does not read "card deleted".
		expect(chip("Depends on", "back1", "web#old9").dataset.referenceState).toBe("trash");
		expect(chip("Needed by", "revw1", "back1").dataset.referenceState).toBe("backlog");
		expect(chip("Needed by", "prog1", "db#back1").dataset.referenceState).toBe("backlog");
		expect(container.querySelector('[title="Remove link"]')).toBeNull();
	});

	it("opens a chip's card as clicking that card does, and explains a Done one instead", async () => {
		await render();

		await act(async () => {
			chip("Depends on", "back1", "web#prog1").click();
			chip("Needed by", "revw1", "back1").click();
			chip("Depends on", "back1", "web#old9").click();
		});

		expect(onOpenCard.mock.calls).toEqual([
			["skedai-web", "prog1"],
			["skedai-db", "back1"],
		]);
		expect(mockShowAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining("web#old9") }),
		);
	});

	it("edges each card in its project's colour, a different one per project", async () => {
		await render();

		const dbColor = cardElement("back1").querySelector("[data-project-color]")?.getAttribute("data-project-color");
		const webColor = cardElement("prog1").querySelector("[data-project-color]")?.getAttribute("data-project-color");
		expect(dbColor).toBeTruthy();
		expect(cardElement("revw1").querySelector("[data-project-color]")?.getAttribute("data-project-color")).toBe(
			dbColor,
		);
		expect(webColor).toBeTruthy();
		expect(webColor).not.toBe(dbColor);
	});

	it("clears Done on every project after confirming, and says what it cleared", async () => {
		clearDoneMock.mockResolvedValue({ clearedTaskCount: 9, clearedProjectCount: 2, failedProjects: [] });
		await render();

		const clearButton = container.querySelector<HTMLButtonElement>('[aria-label="Clear done"]');
		expect(clearButton?.disabled).toBe(false);
		await act(async () => {
			clearButton?.click();
		});
		expect(document.body.textContent).toContain("permanently delete 9 tasks from Done on every project.");
		expect(clearDoneMock).not.toHaveBeenCalled();

		const confirm = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Clear Done",
		);
		await act(async () => {
			confirm?.click();
		});

		expect(clearDoneMock).toHaveBeenCalledTimes(1);
		expect(mockShowAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ intent: "success", message: "Cleared 9 cards from Done on 2 projects." }),
		);
	});

	it("names the projects it could not clear", async () => {
		clearDoneMock.mockResolvedValue({
			clearedTaskCount: 1,
			clearedProjectCount: 1,
			failedProjects: [{ projectId: "skedai-web", error: "board locked" }],
		});
		await render();

		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label="Clear done"]')?.click();
		});
		await act(async () => {
			[...document.body.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Clear Done")
				?.click();
		});

		expect(mockShowAppToast).toHaveBeenCalledWith(
			expect.objectContaining({
				intent: "danger",
				message: "Could not clear Done on skedai-web (board locked). Cleared 1 card elsewhere.",
			}),
		);
	});

	function startButton(taskId: string): HTMLButtonElement {
		const button = cardElement(taskId).querySelector<HTMLButtonElement>('[aria-label="Start task"]');
		if (!button) {
			throw new Error(`No Start on ${taskId}`);
		}
		return button;
	}

	function dialogButton(label: string): HTMLButtonElement | undefined {
		return [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
			(button) => button.textContent === label,
		);
	}

	it("starts a Backlog card on its own project, without opening it", async () => {
		startTaskMock.mockResolvedValue({ ok: true });
		await render();

		await act(async () => {
			startButton("back1").click();
		});

		expect(startTaskMock).toHaveBeenCalledWith({ projectId: "skedai-db", taskId: "back1" });
		expect(onOpenCard).not.toHaveBeenCalled();
		expect(mockShowAppToast).not.toHaveBeenCalled();
		expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
	});

	it("sends one start while the first is under way", async () => {
		let resolveStart: (value: { ok: boolean }) => void = () => {};
		startTaskMock.mockReturnValue(
			new Promise((resolve) => {
				resolveStart = resolve;
			}),
		);
		await render();

		await act(async () => {
			startButton("back1").click();
		});
		expect(startButton("back1").disabled).toBe(true);
		await act(async () => {
			startButton("back1").click();
			resolveStart({ ok: true });
		});

		expect(startTaskMock).toHaveBeenCalledTimes(1);
		expect(startButton("back1").disabled).toBe(false);
	});

	it("asks before starting a blocked card, naming every prerequisite with its project; cancel starts nothing", async () => {
		startTaskMock.mockResolvedValue({
			ok: false,
			openPrerequisites: [
				{ taskId: "revw1", columnId: "review", title: "Title revw1" },
				{ taskId: "prog1", projectId: "skedai-web", columnId: "in_progress", title: "Title prog1" },
			],
		});
		await render();

		await act(async () => {
			startButton("back1").click();
		});

		const dialog = document.body.querySelector('[role="alertdialog"]');
		expect(dialog?.textContent).toContain("Start a blocked task?");
		const refs = [...(dialog?.querySelectorAll('[aria-label="Open prerequisites"] li') ?? [])].map(
			(row) => row.textContent,
		);
		expect(refs).toEqual(["db#revw1ReviewTitle revw1", "web#prog1In ProgressTitle prog1"]);

		await act(async () => {
			dialogButton("Cancel")?.click();
		});

		expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
		expect(startTaskMock).toHaveBeenCalledTimes(1);
		expect(mockShowAppToast).not.toHaveBeenCalled();
	});

	it("starts a blocked card with force after Start anyway", async () => {
		startTaskMock
			.mockResolvedValueOnce({
				ok: false,
				openPrerequisites: [{ taskId: "revw1", columnId: "review", title: "Title revw1" }],
			})
			.mockResolvedValueOnce({ ok: true });
		await render();

		await act(async () => {
			startButton("back1").click();
		});
		await act(async () => {
			dialogButton("Start anyway")?.click();
		});

		expect(startTaskMock.mock.calls).toEqual([
			[{ projectId: "skedai-db", taskId: "back1" }],
			[{ projectId: "skedai-db", taskId: "back1", force: true }],
		]);
		expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
	});

	it("names the card in a toast when it could not be started", async () => {
		startTaskMock.mockResolvedValueOnce({ ok: false, error: "No runnable agent command is configured." });
		await render();

		await act(async () => {
			startButton("back1").click();
		});
		startTaskMock.mockRejectedValueOnce(new Error("runtime unreachable"));
		await act(async () => {
			startButton("back1").click();
		});

		expect(mockShowAppToast.mock.calls.map(([toast]) => toast)).toEqual([
			expect.objectContaining({
				intent: "danger",
				message: "Could not start db#back1: No runnable agent command is configured.",
			}),
			expect.objectContaining({ intent: "danger", message: "Could not start db#back1: runtime unreachable" }),
		]);
	});
});
