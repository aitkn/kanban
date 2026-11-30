// sked fork: the runtime's own record of the sessions it has live, in
// ~/.cline/kanban/workspaces/<project>/live-sessions.json.
//
// sessions.json is written only by a browser that has the project open (each board save sends the
// session map) and by a cleanup shutdown. A restart with --skip-shutdown-cleanup, or a crash, writes
// nothing, so a turn that ended after the last board save was reloaded as "running": the PTY host still
// had the agent, reattach kept the saved state, and the card sat In Progress looking busy while the agent
// waited at its prompt. A board nobody keeps open in a browser could go days without a save.
//
// This file holds only the sessions with a live process, so it is cheap to rewrite shortly after every
// state change. On startup it is laid over sessions.json before reattaching, and the newer record of each
// session wins. Cleaning sessions.json (see core/project-sessions) keeps every session listed here.
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

import { type RuntimeTaskSessionSummary, runtimeTaskSessionSummarySchema } from "../core/api-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getWorkspaceDirectoryPath } from "../state/workspace-state";

export const LIVE_SESSION_STATES_FILE_NAME = "live-sessions.json";
/** Long enough to fold a burst of hook events into one write, short enough that a crash loses little. */
export const LIVE_SESSION_STATES_WRITE_DELAY_MS = 1_000;

const liveSessionStatesSchema = z.record(z.string(), runtimeTaskSessionSummarySchema);

export function getLiveSessionStatesPath(workspaceId: string): string {
	return join(getWorkspaceDirectoryPath(workspaceId), LIVE_SESSION_STATES_FILE_NAME);
}

export async function writeLiveSessionStates(path: string, summaries: RuntimeTaskSessionSummary[]): Promise<void> {
	const record: Record<string, RuntimeTaskSessionSummary> = {};
	for (const summary of summaries) {
		record[summary.taskId] = summary;
	}
	await mkdir(dirname(path), { recursive: true });
	await lockedFileSystem.writeJsonFileAtomic(path, record, { lock: null });
}

/** A missing, unreadable or malformed file reads as empty: it only ever refines sessions.json. */
export async function readLiveSessionStates(path: string): Promise<Record<string, RuntimeTaskSessionSummary>> {
	try {
		const parsed = liveSessionStatesSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
		return parsed.success ? parsed.data : {};
	} catch {
		return {};
	}
}

/** sessions.json with each session replaced by the runtime's record of it when that record is newer. */
export function overlayLiveSessionStates(
	saved: Record<string, RuntimeTaskSessionSummary>,
	live: Record<string, RuntimeTaskSessionSummary>,
): Record<string, RuntimeTaskSessionSummary> {
	const merged = { ...saved };
	for (const [taskId, summary] of Object.entries(live)) {
		const previous = merged[taskId];
		if (!previous || summary.updatedAt >= previous.updatedAt) {
			merged[taskId] = summary;
		}
	}
	return merged;
}

export interface LiveSessionStateWriter {
	/** Writes the live sessions after the delay, folding the changes that arrive meanwhile. */
	schedule: () => void;
	/** Writes a pending change now. For shutdown. */
	flush: () => Promise<void>;
	dispose: () => void;
}

/** What a restart needs from a summary: everything except the timestamps that move with every output. */
function signatureOf(summaries: RuntimeTaskSessionSummary[]): string {
	return JSON.stringify(summaries.map(({ updatedAt: _updatedAt, lastOutputAt: _lastOutputAt, ...rest }) => rest));
}

export function createLiveSessionStateWriter(options: {
	listLiveSummaries: () => RuntimeTaskSessionSummary[];
	write: (summaries: RuntimeTaskSessionSummary[]) => Promise<void>;
	delayMs?: number;
}): LiveSessionStateWriter {
	let timer: NodeJS.Timeout | null = null;
	let lastWritten: string | null = null;
	let writing: Promise<void> = Promise.resolve();

	const writeNow = async (): Promise<void> => {
		timer = null;
		const summaries = options.listLiveSummaries();
		const signature = signatureOf(summaries);
		if (signature === lastWritten) {
			return;
		}
		try {
			await options.write(summaries);
			lastWritten = signature;
		} catch {
			// The next change tries again; a failed write only leaves the older record in place.
		}
	};

	return {
		schedule: () => {
			if (timer) {
				return;
			}
			timer = setTimeout(() => {
				writing = writing.then(writeNow);
			}, options.delayMs ?? LIVE_SESSION_STATES_WRITE_DELAY_MS);
			timer.unref?.();
		},
		flush: async () => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			writing = writing.then(writeNow);
			await writing;
		},
		dispose: () => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
		},
	};
}
