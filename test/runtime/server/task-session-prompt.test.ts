// sked fork: the runtime types a line into a task's live agent session and submits it.
import { describe, expect, it } from "vitest";

import type {
	RuntimeTaskSessionInputRequest,
	RuntimeTaskSessionInputResponse,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import { submitTaskSessionPrompt, TASK_SESSION_SUBMIT_DELAY_MS } from "../../../src/server/task-session-prompt";

function summary(agentId: RuntimeTaskSessionSummary["agentId"]): RuntimeTaskSessionSummary {
	return {
		taskId: "t1",
		state: "running",
		agentId,
		workspacePath: "/tmp/x",
		pid: 1,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

/** A fake of the runtime's `sendTaskSessionInput` that records every call between the waits. */
function createSession(response: RuntimeTaskSessionInputResponse) {
	const events: Array<RuntimeTaskSessionInputRequest | { waited: number }> = [];
	return {
		events,
		send: async (input: RuntimeTaskSessionInputRequest) => {
			events.push(input);
			return response;
		},
		wait: async (ms: number) => {
			events.push({ waited: ms });
		},
	};
}

describe("submitTaskSessionPrompt", () => {
	it("types the text into a terminal agent, waits, then presses Enter", async () => {
		const session = createSession({ ok: true, summary: summary("claude") });
		expect(await submitTaskSessionPrompt(session.send, "t1", "hello", session.wait)).toBeNull();
		expect(session.events).toEqual([
			{ taskId: "t1", text: "hello", appendNewline: false },
			{ waited: TASK_SESSION_SUBMIT_DELAY_MS },
			{ taskId: "t1", text: "\r", appendNewline: false },
		]);
	});

	it("sends a native Cline session the text alone, as one message", async () => {
		const session = createSession({ ok: true, summary: summary("cline") });
		expect(await submitTaskSessionPrompt(session.send, "t1", "hello", session.wait)).toBeNull();
		expect(session.events).toEqual([{ taskId: "t1", text: "hello", appendNewline: false }]);
	});

	it("returns why it could not deliver, and presses nothing, when the session is not running", async () => {
		const session = createSession({ ok: false, summary: null, error: "Task session is not running." });
		expect(await submitTaskSessionPrompt(session.send, "t1", "hello", session.wait)).toBe(
			"Task session is not running.",
		);
		expect(session.events).toHaveLength(1);
	});
});
