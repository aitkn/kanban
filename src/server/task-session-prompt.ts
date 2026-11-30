// sked fork: type a line into a task's live agent session and submit it, from the runtime. It goes
// through the runtime's own `sendTaskSessionInput`, the same path the web UI's send-to-agent uses.
import type { RuntimeTaskSessionInputRequest, RuntimeTaskSessionInputResponse } from "../core/api-contract";

/**
 * The pause between typing the text and pressing Enter in a terminal agent. The web UI waits as long
 * before its Enter (`use-git-actions.ts`), so the agent's TUI takes the Enter as a key press of its own
 * and not as part of the typed text.
 */
export const TASK_SESSION_SUBMIT_DELAY_MS = 200;

export type SendTaskSessionInput = (input: RuntimeTaskSessionInputRequest) => Promise<RuntimeTaskSessionInputResponse>;

function delay(ms: number): Promise<void> {
	return new Promise((resolveDelay) => {
		setTimeout(resolveDelay, ms);
	});
}

/**
 * Sends `text` to the task's session as a prompt. A native Cline session takes it as one whole message;
 * a terminal agent (Claude Code, Codex, ...) gets it typed, then Enter. An agent that is mid-turn handles
 * it as it handles anything typed then: Claude Code queues it.
 * Returns null when it was delivered, otherwise why not ("Task session is not running." when the card
 * has no live session). Never starts a session.
 */
export async function submitTaskSessionPrompt(
	send: SendTaskSessionInput,
	taskId: string,
	text: string,
	wait: (ms: number) => Promise<void> = delay,
): Promise<string | null> {
	const typed = await send({ taskId, text, appendNewline: false });
	if (!typed.ok) {
		return typed.error ?? "Could not send the message to the task session.";
	}
	if (typed.summary?.agentId === "cline") {
		return null;
	}
	await wait(TASK_SESSION_SUBMIT_DELAY_MS);
	const submitted = await send({ taskId, text: "\r", appendNewline: false });
	return submitted.ok ? null : (submitted.error ?? "Could not submit the message to the task session.");
}
