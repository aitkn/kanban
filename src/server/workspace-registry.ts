import { type RuntimeConfigState, toGlobalRuntimeConfigState } from "../config/runtime-config";
import type {
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeProjectDependentTask,
	RuntimeProjectReferencedTask,
	RuntimeProjectSummary,
	RuntimeProjectsOverviewResponse,
	RuntimeProjectTaskCounts,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { selectProjectSessions } from "../core/project-sessions";
import { resolveProjectShortNames } from "../core/project-short-name";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	loadWorkspaceState,
	pruneWorkspaceSessions,
	type RuntimeWorkspaceIndexEntry,
	removeWorkspaceIndexEntry,
	removeWorkspaceStateFiles,
} from "../state/workspace-state";
import type { PtyBackend } from "../terminal/pty-backend";
import { TerminalSessionManager } from "../terminal/session-manager";
import {
	collectDependentTasksByProjectId,
	collectReferencedTasksByProjectId,
	type ProjectBoardForTaskRefs,
} from "./cross-project-task-refs";
import {
	createLiveSessionStateWriter,
	getLiveSessionStatesPath,
	type LiveSessionStateWriter,
	overlayLiveSessionStates,
	readLiveSessionStates,
	writeLiveSessionStates,
} from "./live-session-states";
import { buildProjectsOverview } from "./projects-overview";

export interface WorkspaceRegistryScope {
	workspaceId: string;
	workspacePath: string;
}

export interface CreateWorkspaceRegistryDependencies {
	cwd: string;
	loadGlobalRuntimeConfig: () => Promise<RuntimeConfigState>;
	loadRuntimeConfig: (cwd: string) => Promise<RuntimeConfigState>;
	hasGitRepository: (path: string) => boolean;
	pathIsDirectory: (path: string) => Promise<boolean>;
	onTerminalManagerReady?: (workspaceId: string, manager: TerminalSessionManager) => void;
	// sked fork: where task and shell PTYs run. Defaults to inside this process.
	ptyBackend?: PtyBackend;
}

/** sked fork: a project's board as last read, with its live sessions; see `loadProjectBoards`. */
export interface ProjectBoardSnapshot extends ProjectBoardForTaskRefs {
	repoPath: string;
	sessionsByTaskId: Map<string, RuntimeTaskSessionSummary>;
}

export interface DisposeWorkspaceRegistryOptions {
	stopTerminalSessions?: boolean;
}

export interface ResolvedWorkspaceStreamTarget {
	workspaceId: string | null;
	workspacePath: string | null;
	removedRequestedWorkspacePath: string | null;
	didPruneProjects: boolean;
}

export interface RemovedWorkspaceNotice {
	workspaceId: string;
	repoPath: string;
	message: string;
}

/** sked fork: what `pruneSavedSessions` did to one project's sessions.json. */
export interface PrunedSavedSessions {
	workspaceId: string;
	removedCount: number;
	error: string | null;
}

export interface WorkspaceRegistry {
	getActiveWorkspaceId: () => string | null;
	getActiveWorkspacePath: () => string | null;
	getWorkspacePathById: (workspaceId: string) => string | null;
	rememberWorkspace: (workspaceId: string, repoPath: string) => void;
	getActiveRuntimeConfig: () => RuntimeConfigState;
	setActiveRuntimeConfig: (config: RuntimeConfigState) => void;
	loadScopedRuntimeConfig: (scope: WorkspaceRegistryScope) => Promise<RuntimeConfigState>;
	getTerminalManagerForWorkspace: (workspaceId: string) => TerminalSessionManager | null;
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
	/** sked fork: writes every project's pending live session states now (see live-session-states). */
	flushLiveSessionStates: () => Promise<void>;
	/** sked fork: removes other projects' and deleted cards' sessions from every project's sessions.json. */
	pruneSavedSessions: () => Promise<PrunedSavedSessions[]>;
	setActiveWorkspace: (workspaceId: string, repoPath: string) => Promise<void>;
	clearActiveWorkspace: () => void;
	disposeWorkspace: (
		workspaceId: string,
		options?: DisposeWorkspaceRegistryOptions,
	) => {
		terminalManager: TerminalSessionManager | null;
		workspacePath: string | null;
	};
	summarizeProjectTaskCounts: (workspaceId: string, repoPath: string) => Promise<RuntimeProjectTaskCounts>;
	createProjectSummary: (input: {
		workspaceId: string;
		repoPath: string;
		taskCounts: RuntimeProjectTaskCounts;
	}) => RuntimeProjectSummary;
	buildWorkspaceStateSnapshot: (workspaceId: string, workspacePath: string) => Promise<RuntimeWorkspaceStateResponse>;
	buildProjectsPayload: (preferredCurrentProjectId: string | null) => Promise<{
		currentProjectId: string | null;
		projects: RuntimeProjectSummary[];
	}>;
	/** sked fork: every project's board and live sessions, read the way `buildProjectsPayload` reads them. */
	loadProjectBoards: () => Promise<ProjectBoardSnapshot[]>;
	/**
	 * sked fork: the read-only "All projects" board, from the boards the last `buildProjectsPayload`
	 * (or `loadProjectBoards`) read and the sessions in memory now. It reads no board itself unless
	 * neither has run yet.
	 */
	buildProjectsOverview: () => Promise<RuntimeProjectsOverviewResponse>;
	resolveWorkspaceForStream: (
		requestedWorkspaceId: string | null,
		options?: {
			onRemovedWorkspace?: (workspace: RemovedWorkspaceNotice) => void;
		},
	) => Promise<ResolvedWorkspaceStreamTarget>;
	listManagedWorkspaces: () => Array<{
		workspaceId: string;
		workspacePath: string | null;
		terminalManager: TerminalSessionManager;
	}>;
}

function createEmptyProjectTaskCounts(): RuntimeProjectTaskCounts {
	return {
		backlog: 0,
		in_progress: 0,
		review: 0,
		trash: 0,
	};
}

function countTasksByColumn(board: RuntimeBoardData): RuntimeProjectTaskCounts {
	const counts = createEmptyProjectTaskCounts();
	for (const column of board.columns) {
		const count = column.cards.length;
		switch (column.id) {
			case "backlog":
				counts.backlog += count;
				break;
			case "in_progress":
				counts.in_progress += count;
				break;
			case "review":
				counts.review += count;
				break;
			case "trash":
				counts.trash += count;
				break;
		}
	}
	return counts;
}

export function collectProjectWorktreeTaskIdsForRemoval(board: RuntimeBoardData): Set<string> {
	const taskIds = new Set<string>();
	for (const column of board.columns) {
		if (column.id === "backlog" || column.id === "trash") {
			continue;
		}
		for (const card of column.cards) {
			taskIds.add(card.id);
		}
	}
	return taskIds;
}

function applyLiveSessionStateToProjectTaskCounts(
	counts: RuntimeProjectTaskCounts,
	board: RuntimeBoardData,
	sessionSummaries: RuntimeWorkspaceStateResponse["sessions"],
): RuntimeProjectTaskCounts {
	const taskColumnById = new Map<string, RuntimeBoardColumnId>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			taskColumnById.set(card.id, column.id);
		}
	}
	const next = {
		...counts,
	};
	for (const summary of Object.values(sessionSummaries)) {
		const columnId = taskColumnById.get(summary.taskId);
		if (!columnId) {
			continue;
		}
		if (summary.state === "awaiting_review" && columnId === "in_progress") {
			next.in_progress = Math.max(0, next.in_progress - 1);
			next.review += 1;
			continue;
		}
		if (summary.state === "interrupted" && columnId !== "trash") {
			next[columnId] = Math.max(0, next[columnId] - 1);
			next.trash += 1;
		}
	}
	return next;
}

function toProjectSummary(project: {
	workspaceId: string;
	repoPath: string;
	taskCounts: RuntimeProjectTaskCounts;
	// sked fork: set by `buildProjectsPayload`; a lone summary (a project just added) has neither.
	shortName?: string;
	referencedTasks?: RuntimeProjectReferencedTask[];
	dependentTasks?: RuntimeProjectDependentTask[];
}): RuntimeProjectSummary {
	const normalized = project.repoPath.replaceAll("\\", "/").replace(/\/+$/g, "");
	const segments = normalized.split("/").filter((segment) => segment.length > 0);
	const name = segments[segments.length - 1] ?? normalized;
	return {
		id: project.workspaceId,
		path: project.repoPath,
		name,
		taskCounts: project.taskCounts,
		...(project.shortName !== undefined ? { shortName: project.shortName } : {}),
		...(project.referencedTasks !== undefined ? { referencedTasks: project.referencedTasks } : {}),
		...(project.dependentTasks !== undefined ? { dependentTasks: project.dependentTasks } : {}),
	};
}

export async function createWorkspaceRegistry(deps: CreateWorkspaceRegistryDependencies): Promise<WorkspaceRegistry> {
	const launchedFromGitRepo = deps.hasGitRepository(deps.cwd);
	const initialWorkspace = launchedFromGitRepo ? await loadWorkspaceContext(deps.cwd) : null;
	let indexedWorkspace: RuntimeWorkspaceIndexEntry | null = null;
	if (!initialWorkspace) {
		const indexedWorkspaces = await listWorkspaceIndexEntries();
		indexedWorkspace = indexedWorkspaces[0] ?? null;
	}

	let activeWorkspaceId: string | null = initialWorkspace?.workspaceId ?? indexedWorkspace?.workspaceId ?? null;
	let activeWorkspacePath: string | null = initialWorkspace?.repoPath ?? indexedWorkspace?.repoPath ?? null;
	let globalRuntimeConfig = await deps.loadGlobalRuntimeConfig();
	let activeRuntimeConfig = activeWorkspacePath
		? await deps.loadRuntimeConfig(activeWorkspacePath)
		: globalRuntimeConfig;
	const workspacePathsById = new Map<string, string>(
		activeWorkspaceId && activeWorkspacePath ? [[activeWorkspaceId, activeWorkspacePath]] : [],
	);
	const projectTaskCountsByWorkspaceId = new Map<string, RuntimeProjectTaskCounts>();
	// sked fork: the last board read for each project, so one failed read does not show every
	// cross-project chip into it as deleted (the task counts fall back to their cache the same way).
	const lastReadBoardByWorkspaceId = new Map<string, RuntimeBoardData>();
	const terminalManagersByWorkspaceId = new Map<string, TerminalSessionManager>();
	const liveSessionStateWritersByWorkspaceId = new Map<string, LiveSessionStateWriter>();
	const terminalManagerLoadPromises = new Map<string, Promise<TerminalSessionManager>>();

	const rememberWorkspace = (workspaceId: string, repoPath: string): void => {
		workspacePathsById.set(workspaceId, repoPath);
	};

	const notifyTerminalManagerReady = (workspaceId: string, manager: TerminalSessionManager): void => {
		deps.onTerminalManagerReady?.(workspaceId, manager);
	};

	const getTerminalManagerForWorkspace = (workspaceId: string): TerminalSessionManager | null => {
		return terminalManagersByWorkspaceId.get(workspaceId) ?? null;
	};

	// sked fork: the project's tasks the PTY host still runs an agent or shell for and this runtime has not
	// attached yet. Null when the host could not be asked, so nobody takes silence for "none".
	const listDetachedTaskIds = async (workspaceId: string): Promise<string[] | null> => {
		try {
			const detached = (await deps.ptyBackend?.listDetachedSessions(workspaceId)) ?? [];
			return detached.map((session) => session.taskId);
		} catch {
			return null;
		}
	};

	const ensureTerminalManagerForWorkspace = async (
		workspaceId: string,
		repoPath: string,
	): Promise<TerminalSessionManager> => {
		rememberWorkspace(workspaceId, repoPath);
		const existing = terminalManagersByWorkspaceId.get(workspaceId);
		if (existing) {
			notifyTerminalManagerReady(workspaceId, existing);
			return existing;
		}
		const pending = terminalManagerLoadPromises.get(workspaceId);
		if (pending) {
			const loaded = await pending;
			notifyTerminalManagerReady(workspaceId, loaded);
			return loaded;
		}
		const loading = (async () => {
			const manager = new TerminalSessionManager({ ptyBackend: deps.ptyBackend, namespace: workspaceId });
			// sked fork: sessions.json is what a browser last saved; the runtime's own record of its live
			// sessions is newer whenever a turn ended after that save, and reattach keeps the state it finds.
			const liveSessionStatesPath = getLiveSessionStatesPath(workspaceId);
			const liveSessionStates = await readLiveSessionStates(liveSessionStatesPath);
			const detachedTaskIds = await listDetachedTaskIds(workspaceId);
			try {
				const existingWorkspace = await loadWorkspaceState(repoPath);
				const savedSessions = overlayLiveSessionStates(existingWorkspace.sessions, liveSessionStates);
				// A session about to be reattached keeps its state even when its card is gone.
				manager.hydrateFromRecord(
					detachedTaskIds === null
						? savedSessions
						: selectProjectSessions(savedSessions, {
								workspaceId,
								repoPath,
								board: existingWorkspace.board,
								liveTaskIds: [...detachedTaskIds, ...Object.keys(liveSessionStates)],
							}),
				);
			} catch {
				// Workspace state will be created on demand.
				manager.hydrateFromRecord(liveSessionStates);
			}
			await manager.reattachDetachedSessions();
			const liveTaskIds = new Set(manager.listLiveSummaries().map((summary) => summary.taskId));
			manager.protectSessions(
				detachedTaskIds === null
					? manager.listSummaries().map((summary) => summary.taskId)
					: detachedTaskIds.filter((taskId) => !liveTaskIds.has(taskId)),
			);
			const liveSessionStateWriter = createLiveSessionStateWriter({
				listLiveSummaries: () => manager.listLiveSummaries(),
				write: (summaries) => writeLiveSessionStates(liveSessionStatesPath, summaries),
			});
			manager.onSummary(() => liveSessionStateWriter.schedule());
			liveSessionStateWriter.schedule();
			liveSessionStateWritersByWorkspaceId.set(workspaceId, liveSessionStateWriter);
			terminalManagersByWorkspaceId.set(workspaceId, manager);
			return manager;
		})().finally(() => {
			terminalManagerLoadPromises.delete(workspaceId);
		});
		terminalManagerLoadPromises.set(workspaceId, loading);
		const loaded = await loading;
		notifyTerminalManagerReady(workspaceId, loaded);
		return loaded;
	};

	const pruneSavedSessionsOf = async (workspaceId: string, repoPath: string): Promise<number> => {
		// Asked before looking for a manager: one that loads meanwhile attaches only sessions listed here.
		const detachedTaskIds = await listDetachedTaskIds(workspaceId);
		if (detachedTaskIds === null) {
			return 0;
		}
		const liveSessionStates = await readLiveSessionStates(getLiveSessionStatesPath(workspaceId));
		await terminalManagerLoadPromises.get(workspaceId)?.catch(() => null);
		const manager = getTerminalManagerForWorkspace(workspaceId);
		return await pruneWorkspaceSessions({
			workspaceId,
			repoPath,
			liveTaskIds: [
				...detachedTaskIds,
				...Object.keys(liveSessionStates),
				...(manager?.listProtectedTaskIds() ?? []),
			],
		});
	};

	const pruneSavedSessions = async (): Promise<PrunedSavedSessions[]> => {
		const results: PrunedSavedSessions[] = [];
		for (const { workspaceId, repoPath } of await listWorkspaceIndexEntries()) {
			try {
				const removedCount = await pruneSavedSessionsOf(workspaceId, repoPath);
				results.push({ workspaceId, removedCount, error: null });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				results.push({ workspaceId, removedCount: 0, error: message });
			}
		}
		return results;
	};

	const setActiveWorkspace = async (workspaceId: string, repoPath: string): Promise<void> => {
		activeWorkspaceId = workspaceId;
		activeWorkspacePath = repoPath;
		rememberWorkspace(workspaceId, repoPath);
		await ensureTerminalManagerForWorkspace(workspaceId, repoPath);
		activeRuntimeConfig = await deps.loadRuntimeConfig(repoPath);
		globalRuntimeConfig = toGlobalRuntimeConfigState(activeRuntimeConfig);
	};

	const clearActiveWorkspace = (): void => {
		activeWorkspaceId = null;
		activeWorkspacePath = null;
		activeRuntimeConfig = globalRuntimeConfig;
	};

	const disposeWorkspace = (
		workspaceId: string,
		options?: DisposeWorkspaceRegistryOptions,
	): { terminalManager: TerminalSessionManager | null; workspacePath: string | null } => {
		const terminalManager = getTerminalManagerForWorkspace(workspaceId);
		if (terminalManager) {
			if (options?.stopTerminalSessions !== false) {
				terminalManager.markInterruptedAndStopAll();
			}
			terminalManagersByWorkspaceId.delete(workspaceId);
			terminalManagerLoadPromises.delete(workspaceId);
		}
		liveSessionStateWritersByWorkspaceId.get(workspaceId)?.dispose();
		liveSessionStateWritersByWorkspaceId.delete(workspaceId);
		projectTaskCountsByWorkspaceId.delete(workspaceId);
		lastReadBoardByWorkspaceId.delete(workspaceId);
		const workspacePath = workspacePathsById.get(workspaceId) ?? null;
		workspacePathsById.delete(workspaceId);
		return {
			terminalManager,
			workspacePath,
		};
	};

	// sked fork: also returns the board and live sessions it read, so `buildProjectsPayload` can
	// resolve cross-project references without reading every board a second time.
	const summarizeProject = async (
		workspaceId: string,
	): Promise<{
		taskCounts: RuntimeProjectTaskCounts;
		board: RuntimeBoardData | null;
		sessionsByTaskId: Map<string, RuntimeTaskSessionSummary>;
	}> => {
		const sessionsByTaskId = new Map<string, RuntimeTaskSessionSummary>();
		try {
			const board = await loadWorkspaceBoardById(workspaceId);
			lastReadBoardByWorkspaceId.set(workspaceId, board);
			const persistedCounts = countTasksByColumn(board);
			const terminalManager = getTerminalManagerForWorkspace(workspaceId);
			if (!terminalManager) {
				projectTaskCountsByWorkspaceId.set(workspaceId, persistedCounts);
				return { taskCounts: persistedCounts, board, sessionsByTaskId };
			}
			const liveSessionsByTaskId: RuntimeWorkspaceStateResponse["sessions"] = {};
			for (const summary of terminalManager.listSummaries()) {
				liveSessionsByTaskId[summary.taskId] = summary;
				sessionsByTaskId.set(summary.taskId, summary);
			}
			const nextCounts = applyLiveSessionStateToProjectTaskCounts(persistedCounts, board, liveSessionsByTaskId);
			projectTaskCountsByWorkspaceId.set(workspaceId, nextCounts);
			return { taskCounts: nextCounts, board, sessionsByTaskId };
		} catch {
			return {
				taskCounts: projectTaskCountsByWorkspaceId.get(workspaceId) ?? createEmptyProjectTaskCounts(),
				board: lastReadBoardByWorkspaceId.get(workspaceId) ?? null,
				sessionsByTaskId,
			};
		}
	};

	const summarizeProjectTaskCounts = async (
		workspaceId: string,
		_repoPath: string,
	): Promise<RuntimeProjectTaskCounts> => (await summarizeProject(workspaceId)).taskCounts;

	const buildWorkspaceStateSnapshot = async (
		workspaceId: string,
		workspacePath: string,
	): Promise<RuntimeWorkspaceStateResponse> => {
		const response = await loadWorkspaceState(workspacePath);
		const terminalManager = await ensureTerminalManagerForWorkspace(workspaceId, workspacePath);
		for (const summary of terminalManager.listSummaries()) {
			response.sessions[summary.taskId] = summary;
		}
		// sked fork: the file may not be pruned yet, and the manager still knows cards deleted since it loaded.
		response.sessions = selectProjectSessions(response.sessions, {
			workspaceId,
			repoPath: workspacePath,
			board: response.board,
			liveTaskIds: terminalManager.listProtectedTaskIds(),
		});
		return response;
	};

	// sked fork: the newest full read of every project's board, which the "All projects" board is
	// built from. Reads overlap (every projects_updated starts one), so an older read that finishes
	// later must not replace a newer one.
	let summarizeProjectsSequence = 0;
	let latestSummarizedProjects: {
		sequence: number;
		projects: Array<{ project: RuntimeWorkspaceIndexEntry; board: RuntimeBoardData | null }>;
	} | null = null;

	const summarizeProjects = async (projects: readonly RuntimeWorkspaceIndexEntry[]) => {
		summarizeProjectsSequence += 1;
		const sequence = summarizeProjectsSequence;
		const summarized = await Promise.all(
			projects.map(async (project) => ({ project, ...(await summarizeProject(project.workspaceId)) })),
		);
		if (!latestSummarizedProjects || latestSummarizedProjects.sequence < sequence) {
			latestSummarizedProjects = {
				sequence,
				projects: summarized.map(({ project, board }) => ({ project, board })),
			};
		}
		return summarized;
	};

	const buildProjectsOverviewFromLastRead = async (): Promise<RuntimeProjectsOverviewResponse> => {
		const projects =
			latestSummarizedProjects?.projects ?? (await summarizeProjects(await listWorkspaceIndexEntries()));
		return buildProjectsOverview(
			projects.map(({ project, board }) => {
				// Only a project whose terminal manager is loaded has live sessions; the others show
				// their saved column, as cross-project chips do.
				const sessionsByTaskId = new Map<string, RuntimeTaskSessionSummary>();
				for (const summary of getTerminalManagerForWorkspace(project.workspaceId)?.listSummaries() ?? []) {
					sessionsByTaskId.set(summary.taskId, summary);
				}
				return { workspaceId: project.workspaceId, repoPath: project.repoPath, board, sessionsByTaskId };
			}),
		);
	};

	const loadProjectBoards = async (): Promise<ProjectBoardSnapshot[]> =>
		(await summarizeProjects(await listWorkspaceIndexEntries())).map(({ project, board, sessionsByTaskId }) => ({
			workspaceId: project.workspaceId,
			repoPath: project.repoPath,
			board,
			sessionsByTaskId,
		}));

	const buildProjectsPayload = async (preferredCurrentProjectId: string | null) => {
		const projects = await listWorkspaceIndexEntries();
		const fallbackProjectId =
			projects.find((project) => project.workspaceId === activeWorkspaceId)?.workspaceId ??
			projects[0]?.workspaceId ??
			null;
		const resolvedCurrentProjectId =
			(preferredCurrentProjectId &&
				projects.some((project) => project.workspaceId === preferredCurrentProjectId) &&
				preferredCurrentProjectId) ||
			fallbackProjectId;
		const summarized = await summarizeProjects(projects);
		// sked fork: short names and cross-project chip targets ride on the project summaries.
		const shortNames = resolveProjectShortNames(projects);
		const boardsForTaskRefs = summarized.map(({ project, board, sessionsByTaskId }) => ({
			workspaceId: project.workspaceId,
			board,
			sessionsByTaskId,
		}));
		const referencedTasksByProjectId = collectReferencedTasksByProjectId(boardsForTaskRefs);
		const dependentTasksByProjectId = collectDependentTasksByProjectId(boardsForTaskRefs);
		const projectSummaries = summarized.map(({ project, taskCounts }) =>
			toProjectSummary({
				workspaceId: project.workspaceId,
				repoPath: project.repoPath,
				taskCounts,
				shortName: shortNames.get(project.workspaceId) ?? project.workspaceId,
				referencedTasks: referencedTasksByProjectId.get(project.workspaceId) ?? [],
				dependentTasks: dependentTasksByProjectId.get(project.workspaceId) ?? [],
			}),
		);
		return {
			currentProjectId: resolvedCurrentProjectId,
			projects: projectSummaries,
		};
	};

	const resolveWorkspaceForStream = async (
		requestedWorkspaceId: string | null,
		options?: {
			onRemovedWorkspace?: (workspace: RemovedWorkspaceNotice) => void;
		},
	): Promise<ResolvedWorkspaceStreamTarget> => {
		const allProjects = await listWorkspaceIndexEntries();
		const existingProjects: RuntimeWorkspaceIndexEntry[] = [];
		const removedProjects: RuntimeWorkspaceIndexEntry[] = [];

		for (const project of allProjects) {
			let removalMessage: string | null = null;
			if (!(await deps.pathIsDirectory(project.repoPath))) {
				removalMessage = `Project no longer exists on disk and was removed: ${project.repoPath}`;
			} else if (!deps.hasGitRepository(project.repoPath)) {
				removalMessage = `Project is not a git repository and was removed: ${project.repoPath}`;
			}

			if (!removalMessage) {
				existingProjects.push(project);
				continue;
			}

			removedProjects.push(project);
			await removeWorkspaceIndexEntry(project.workspaceId);
			await removeWorkspaceStateFiles(project.workspaceId);
			disposeWorkspace(project.workspaceId);
			options?.onRemovedWorkspace?.({
				workspaceId: project.workspaceId,
				repoPath: project.repoPath,
				message: removalMessage,
			});
		}

		const removedRequestedWorkspacePath = requestedWorkspaceId
			? (removedProjects.find((project) => project.workspaceId === requestedWorkspaceId)?.repoPath ?? null)
			: null;

		const activeWorkspaceMissing = !existingProjects.some((project) => project.workspaceId === activeWorkspaceId);
		if (activeWorkspaceMissing) {
			if (existingProjects[0]) {
				await setActiveWorkspace(existingProjects[0].workspaceId, existingProjects[0].repoPath);
			} else {
				clearActiveWorkspace();
			}
		}

		if (requestedWorkspaceId) {
			const requestedWorkspace = existingProjects.find((project) => project.workspaceId === requestedWorkspaceId);
			if (requestedWorkspace) {
				if (
					activeWorkspaceId !== requestedWorkspace.workspaceId ||
					activeWorkspacePath !== requestedWorkspace.repoPath
				) {
					await setActiveWorkspace(requestedWorkspace.workspaceId, requestedWorkspace.repoPath);
				}
				return {
					workspaceId: requestedWorkspace.workspaceId,
					workspacePath: requestedWorkspace.repoPath,
					removedRequestedWorkspacePath,
					didPruneProjects: removedProjects.length > 0,
				};
			}
		}

		const fallbackWorkspace =
			existingProjects.find((project) => project.workspaceId === activeWorkspaceId) ?? existingProjects[0] ?? null;
		if (!fallbackWorkspace) {
			return {
				workspaceId: null,
				workspacePath: null,
				removedRequestedWorkspacePath,
				didPruneProjects: removedProjects.length > 0,
			};
		}
		return {
			workspaceId: fallbackWorkspace.workspaceId,
			workspacePath: fallbackWorkspace.repoPath,
			removedRequestedWorkspacePath,
			didPruneProjects: removedProjects.length > 0,
		};
	};

	if (initialWorkspace) {
		await ensureTerminalManagerForWorkspace(initialWorkspace.workspaceId, initialWorkspace.repoPath);
	}
	// sked fork: load every project that still has PTYs running in the host, so their agents are
	// tracked from startup rather than from the first time someone opens the project.
	if (deps.ptyBackend) {
		const detachedSessions = await deps.ptyBackend.listDetachedSessions(null).catch(() => []);
		const detachedWorkspaceIds = new Set(detachedSessions.map((session) => session.namespace));
		if (detachedWorkspaceIds.size > 0) {
			for (const workspace of await listWorkspaceIndexEntries()) {
				if (detachedWorkspaceIds.has(workspace.workspaceId)) {
					await ensureTerminalManagerForWorkspace(workspace.workspaceId, workspace.repoPath);
				}
			}
		}
	}

	return {
		getActiveWorkspaceId: () => activeWorkspaceId,
		getActiveWorkspacePath: () => activeWorkspacePath,
		getWorkspacePathById: (workspaceId: string) => workspacePathsById.get(workspaceId) ?? null,
		rememberWorkspace,
		getActiveRuntimeConfig: () => activeRuntimeConfig,
		setActiveRuntimeConfig: (config: RuntimeConfigState) => {
			globalRuntimeConfig = toGlobalRuntimeConfigState(config);
			activeRuntimeConfig = activeWorkspaceId ? config : globalRuntimeConfig;
		},
		loadScopedRuntimeConfig: async (scope: WorkspaceRegistryScope) => {
			if (scope.workspaceId === activeWorkspaceId) {
				return activeRuntimeConfig;
			}
			return await deps.loadRuntimeConfig(scope.workspacePath);
		},
		getTerminalManagerForWorkspace,
		ensureTerminalManagerForWorkspace,
		flushLiveSessionStates: async () => {
			await Promise.all(Array.from(liveSessionStateWritersByWorkspaceId.values(), (writer) => writer.flush()));
		},
		pruneSavedSessions,
		setActiveWorkspace,
		clearActiveWorkspace,
		disposeWorkspace,
		summarizeProjectTaskCounts,
		createProjectSummary: toProjectSummary,
		buildWorkspaceStateSnapshot,
		buildProjectsPayload,
		buildProjectsOverview: buildProjectsOverviewFromLastRead,
		loadProjectBoards,
		resolveWorkspaceForStream,
		listManagedWorkspaces: () => {
			return Array.from(terminalManagersByWorkspaceId.entries()).map(([workspaceId, terminalManager]) => ({
				workspaceId,
				workspacePath: workspacePathsById.get(workspaceId) ?? null,
				terminalManager,
			}));
		},
	};
}
