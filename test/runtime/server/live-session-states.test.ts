import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	createLiveSessionStateWriter,
	overlayLiveSessionStates,
	readLiveSessionStates,
	writeLiveSessionStates,
} from "../../../src/server/live-session-states";
import { createTempDir } from "../../utilities/temp-dir";

function summary(taskId: string, overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "claude",
		workspacePath: `/worktrees/${taskId}`,
		pid: 100,
		startedAt: 1_000,
		updatedAt: 2_000,
		lastOutputAt: 2_000,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

describe("live session states file", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) {
			cleanup();
		}
	});
	function tempPath(): string {
		const { path, cleanup } = createTempDir("kanban-live-sessions-");
		cleanups.push(cleanup);
		return join(path, "workspaces", "skedai-web", "live-sessions.json");
	}

	it("round-trips the summaries it is given, keyed by task", async () => {
		const path = tempPath();
		await writeLiveSessionStates(path, [summary("ecf8d", { state: "awaiting_review", reviewReason: "hook" })]);

		expect(await readLiveSessionStates(path)).toEqual({
			ecf8d: summary("ecf8d", { state: "awaiting_review", reviewReason: "hook" }),
		});
	});

	it("reads a missing or unreadable file as empty, so startup never fails on it", async () => {
		const path = tempPath();
		expect(await readLiveSessionStates(path)).toEqual({});
		await writeLiveSessionStates(path, []);
		writeFileSync(path, "{ not json");
		expect(await readLiveSessionStates(path)).toEqual({});
	});
});

describe("overlayLiveSessionStates", () => {
	it("takes the runtime's own newer state over what a browser last saved", () => {
		// The agent's turn ended after the last board save: sessions.json still says running.
		const saved = { ecf8d: summary("ecf8d", { state: "running", updatedAt: 1_000 }), other: summary("other") };
		const live = { ecf8d: summary("ecf8d", { state: "awaiting_review", reviewReason: "hook", updatedAt: 5_000 }) };

		const merged = overlayLiveSessionStates(saved, live);

		expect(merged.ecf8d?.state).toBe("awaiting_review");
		expect(merged.ecf8d?.reviewReason).toBe("hook");
		expect(merged.other).toEqual(saved.other);
	});

	it("keeps a browser save that is newer than the runtime's record", () => {
		const saved = { t: summary("t", { state: "awaiting_review", updatedAt: 9_000 }) };
		const live = { t: summary("t", { state: "running", updatedAt: 5_000 }) };

		expect(overlayLiveSessionStates(saved, live).t?.state).toBe("awaiting_review");
	});

	it("adds a session the browser never saved", () => {
		expect(overlayLiveSessionStates({}, { t: summary("t") }).t).toEqual(summary("t"));
	});
});

describe("createLiveSessionStateWriter", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("writes once per burst of changes, after a short delay", async () => {
		vi.useFakeTimers();
		let live = [summary("t", { state: "running" })];
		const write = vi.fn(async (_summaries: RuntimeTaskSessionSummary[]) => {});
		const writer = createLiveSessionStateWriter({ listLiveSummaries: () => live, write, delayMs: 1_000 });

		writer.schedule();
		live = [summary("t", { state: "awaiting_review", reviewReason: "hook" })];
		writer.schedule();
		expect(write).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1_000);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write.mock.calls[0]?.[0].map((entry) => entry.state)).toEqual(["awaiting_review"]);
	});

	it("skips the write when only output timestamps moved", async () => {
		vi.useFakeTimers();
		let live = [summary("t", { lastOutputAt: 1, updatedAt: 1 })];
		const write = vi.fn(async (_summaries: RuntimeTaskSessionSummary[]) => {});
		const writer = createLiveSessionStateWriter({ listLiveSummaries: () => live, write, delayMs: 10 });

		writer.schedule();
		await vi.advanceTimersByTimeAsync(10);
		live = [summary("t", { lastOutputAt: 2, updatedAt: 2 })];
		writer.schedule();
		await vi.advanceTimersByTimeAsync(10);

		expect(write).toHaveBeenCalledTimes(1);
	});

	it("flushes a pending change at once, for shutdown", async () => {
		vi.useFakeTimers();
		const write = vi.fn(async (_summaries: RuntimeTaskSessionSummary[]) => {});
		const writer = createLiveSessionStateWriter({
			listLiveSummaries: () => [summary("t", { state: "awaiting_review" })],
			write,
			delayMs: 60_000,
		});

		writer.schedule();
		await writer.flush();

		expect(write).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("keeps writing after a failed write", async () => {
		vi.useFakeTimers();
		let state: RuntimeTaskSessionSummary["state"] = "running";
		const write = vi
			.fn(async (_summaries: RuntimeTaskSessionSummary[]) => {})
			.mockRejectedValueOnce(new Error("disk full"));
		const writer = createLiveSessionStateWriter({
			listLiveSummaries: () => [summary("t", { state })],
			write,
			delayMs: 10,
		});

		writer.schedule();
		await vi.advanceTimersByTimeAsync(10);
		state = "awaiting_review";
		writer.schedule();
		await vi.advanceTimersByTimeAsync(10);

		expect(write).toHaveBeenCalledTimes(2);
	});
});
