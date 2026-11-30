import { describe, expect, it } from "vitest";

import { shutdownRuntimeServer } from "../../../src/server/shutdown-coordinator";

describe("shutdownRuntimeServer with --skip-shutdown-cleanup", () => {
	// sked fork: the agents keep running in the PTY host, and the next runtime reattaches them in the state
	// it reads back. A turn that ended a moment before the restart must be on disk by then.
	it("writes the live session states before it closes the server", async () => {
		const order: string[] = [];

		await shutdownRuntimeServer({
			skipSessionCleanup: true,
			workspaceRegistry: {
				listManagedWorkspaces: () => [],
				flushLiveSessionStates: async () => {
					order.push("flush");
				},
			},
			warn: () => {},
			closeRuntimeServer: async () => {
				order.push("close");
			},
		});

		expect(order).toEqual(["flush", "close"]);
	});

	it("still closes the server when the write fails", async () => {
		let closed = false;
		const warnings: string[] = [];

		await shutdownRuntimeServer({
			skipSessionCleanup: true,
			workspaceRegistry: {
				listManagedWorkspaces: () => [],
				flushLiveSessionStates: async () => Promise.reject(new Error("disk full")),
			},
			warn: (message) => warnings.push(message),
			closeRuntimeServer: async () => {
				closed = true;
			},
		});

		expect(closed).toBe(true);
		expect(warnings.join("\n")).toContain("disk full");
	});
});
