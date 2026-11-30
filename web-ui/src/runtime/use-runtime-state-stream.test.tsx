import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { type UseRuntimeStateStreamResult, useRuntimeStateStream } from "@/runtime/use-runtime-state-stream";

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: (() => void) | null = null;
	constructor(readonly url: string) {
		FakeWebSocket.instances.push(this);
	}
	close(): void {}
}

function sessionSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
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

function Harness({ onResult }: { onResult: (result: UseRuntimeStateStreamResult) => void }): null {
	const result = useRuntimeStateStream("project-a");
	useEffect(() => {
		onResult(result);
	}, [onResult, result]);
	return null;
}

describe("useRuntimeStateStream", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latest: UseRuntimeStateStreamResult | null = null;
	const onResult = (result: UseRuntimeStateStreamResult) => {
		latest = result;
	};

	beforeEach(() => {
		FakeWebSocket.instances = [];
		vi.stubGlobal("WebSocket", FakeWebSocket);
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.unstubAllGlobals();
	});

	async function receiveSnapshot(currentProjectId: string, taskId: string): Promise<void> {
		await act(async () => {
			FakeWebSocket.instances.at(-1)?.onmessage?.({
				data: JSON.stringify({
					type: "snapshot",
					currentProjectId,
					projects: [],
					workspaceState: { revision: 1, sessions: { [taskId]: sessionSummary(taskId) } },
					workspaceMetadata: null,
					clineSessionContextVersion: 0,
				}),
			});
		});
	}

	const sessionIds = () => Object.keys(latest?.workspaceState?.sessions ?? {});

	// sked fork: the server answers a reconnect with another project when the requested one was removed.
	it("starts from the new project's sessions when a snapshot is for another project", async () => {
		await act(async () => {
			root.render(<Harness onResult={onResult} />);
		});
		await receiveSnapshot("project-a", "task-a");
		await receiveSnapshot("project-b", "task-b");
		expect(sessionIds()).toEqual(["task-b"]);
	});

	it("merges the sessions of a repeated snapshot of the same project", async () => {
		await act(async () => {
			root.render(<Harness onResult={onResult} />);
		});
		await receiveSnapshot("project-a", "task-a");
		await receiveSnapshot("project-a", "task-a2");
		expect(sessionIds()).toEqual(["task-a", "task-a2"]);
	});
});
