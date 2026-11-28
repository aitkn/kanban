import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { appendTaskStartLog, TASK_START_LOG_MAX_BYTES } from "../../../src/server/task-start-log";
import { createTempDir } from "../../utilities/temp-dir";

describe("appendTaskStartLog", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) {
			cleanup();
		}
	});

	function tempLogPath(): string {
		const { path, cleanup } = createTempDir("kanban-task-start-log-");
		cleanups.push(cleanup);
		return join(path, "kanban", "task-start.log");
	}

	it("appends one JSON line naming the project, task, step and error", async () => {
		const path = tempLogPath();

		await appendTaskStartLog(
			{
				workspaceId: "skedai-web",
				taskId: "4fe16",
				step: "worktree",
				outcome: "failed",
				error: "Lock file is already being held",
			},
			{ path, now: () => Date.UTC(2026, 10, 27, 5, 40, 14) },
		);
		await appendTaskStartLog(
			{ workspaceId: "skedai-web", taskId: "4fe16", step: "self-check", outcome: "abandoned", error: null },
			{ path, now: () => Date.UTC(2026, 10, 27, 5, 42, 0) },
		);

		const lines = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines).toEqual([
			{
				at: "2026-11-27T05:40:14.000Z",
				workspaceId: "skedai-web",
				taskId: "4fe16",
				step: "worktree",
				outcome: "failed",
				error: "Lock file is already being held",
			},
			{
				at: "2026-11-27T05:42:00.000Z",
				workspaceId: "skedai-web",
				taskId: "4fe16",
				step: "self-check",
				outcome: "abandoned",
				error: null,
			},
		]);
	});

	it("moves a full log aside to .1 before appending", async () => {
		const path = tempLogPath();
		await appendTaskStartLog(
			{ workspaceId: "w", taskId: "a", step: "session", outcome: "failed", error: "x" },
			{ path },
		);
		writeFileSync(path, "x".repeat(TASK_START_LOG_MAX_BYTES + 1));

		await appendTaskStartLog(
			{ workspaceId: "w", taskId: "b", step: "session", outcome: "failed", error: "y" },
			{ path },
		);

		expect(existsSync(`${path}.1`)).toBe(true);
		expect(JSON.parse(readFileSync(path, "utf8").trim()).taskId).toBe("b");
	});

	it("never throws when the log cannot be written", async () => {
		const path = tempLogPath();
		writeFileSync(join(path, "..", "..", "blocker"), "file, not a directory");
		await expect(
			appendTaskStartLog(
				{ workspaceId: "w", taskId: "a", step: "session", outcome: "failed", error: "x" },
				{ path: join(path, "..", "..", "blocker", "task-start.log") },
			),
		).resolves.toBeUndefined();
	});
});
