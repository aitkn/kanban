import { describe, expect, it, vi } from "vitest";

import { createTaskStartGuard, ensureTaskWorktreeThroughGuard } from "../../../src/server/task-start-guard";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = (): void => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function createGuard() {
	const markTaskStartFailed = vi.fn(async () => {});
	const appendLog = vi.fn(async () => {});
	return { guard: createTaskStartGuard({ markTaskStartFailed, appendLog }), markTaskStartFailed, appendLog };
}

describe("createTaskStartGuard", () => {
	it("reports a task's start as in flight only while it runs", async () => {
		const { guard } = createGuard();
		const gate = deferred();

		const running = guard.run("skedai-web", "4fe16", async () => await gate.promise);
		expect(guard.isInFlight("skedai-web", "4fe16")).toBe(true);
		expect(guard.isInFlight("skedai-web", "402a0")).toBe(false);
		expect(guard.isInFlight("sked-ai", "4fe16")).toBe(false);

		gate.resolve();
		await running;
		expect(guard.isInFlight("skedai-web", "4fe16")).toBe(false);
	});

	it("runs one start of a task at a time, so two starts cannot both launch an agent", async () => {
		const { guard } = createGuard();
		const gate = deferred();
		const order: string[] = [];

		const first = guard.run("w", "t", async () => {
			order.push("first:start");
			await gate.promise;
			order.push("first:end");
		});
		const second = guard.run("w", "t", async () => {
			order.push("second:start");
		});
		await Promise.resolve();
		expect(order).toEqual(["first:start"]);

		gate.resolve();
		await Promise.all([first, second]);
		expect(order).toEqual(["first:start", "first:end", "second:start"]);
	});

	it("does not hold up other tasks, and a failed start does not block the next one", async () => {
		const { guard } = createGuard();
		const gate = deferred();
		const blocked = guard.run("w", "a", async () => await gate.promise);

		await expect(guard.run("w", "b", async () => "b started")).resolves.toBe("b started");
		await expect(guard.run("w", "c", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
		await expect(guard.run("w", "c", async () => "c started")).resolves.toBe("c started");

		gate.resolve();
		await blocked;
	});

	it("records a failure on the card and in the start log", async () => {
		const { guard, markTaskStartFailed, appendLog } = createGuard();

		await guard.recordFailure({
			workspaceId: "skedai-web",
			taskId: "4fe16",
			step: "worktree",
			error: "Lock file is already being held",
		});

		expect(markTaskStartFailed).toHaveBeenCalledWith(
			"skedai-web",
			"4fe16",
			"Failed to start (worktree): Lock file is already being held",
		);
		expect(appendLog).toHaveBeenCalledWith({
			workspaceId: "skedai-web",
			taskId: "4fe16",
			step: "worktree",
			outcome: "failed",
			error: "Lock file is already being held",
		});
	});

	it("still logs the failure when the card cannot be marked", async () => {
		const appendLog = vi.fn(async () => {});
		const guard = createTaskStartGuard({
			markTaskStartFailed: vi.fn(async () => Promise.reject(new Error("project removed"))),
			appendLog,
		});

		await expect(
			guard.recordFailure({ workspaceId: "w", taskId: "t", step: "session", error: "spawn claude ENOENT" }),
		).resolves.toBeUndefined();
		expect(appendLog).toHaveBeenCalledTimes(1);
	});

	it("creates a worktree through the guard and records a worktree that failed (any starter, cross-project included)", async () => {
		const { guard, markTaskStartFailed, appendLog } = createGuard();
		let inFlightDuringEnsure = false;

		const failed = await ensureTaskWorktreeThroughGuard(
			guard,
			{ workspaceId: "skedai-web", taskId: "4fe16", cwd: "/repo", baseRef: "main" },
			async (input) => {
				inFlightDuringEnsure = guard.isInFlight("skedai-web", input.taskId);
				return {
					ok: false,
					path: null,
					baseRef: input.baseRef,
					baseCommit: null,
					error: "Lock file is already being held",
				};
			},
		);

		expect(failed.ok).toBe(false);
		expect(inFlightDuringEnsure).toBe(true);
		expect(markTaskStartFailed).toHaveBeenCalledWith(
			"skedai-web",
			"4fe16",
			"Failed to start (worktree): Lock file is already being held",
		);
		expect(appendLog).toHaveBeenCalledWith(expect.objectContaining({ step: "worktree", outcome: "failed" }));

		const ok = await ensureTaskWorktreeThroughGuard(
			guard,
			{ workspaceId: "skedai-web", taskId: "402a0", cwd: "/repo", baseRef: "main" },
			async (input) => ({ ok: true, path: "/wt", baseRef: input.baseRef, baseCommit: "abc" }),
		);
		expect(ok.ok).toBe(true);
		expect(appendLog).toHaveBeenCalledTimes(1);
	});
});
