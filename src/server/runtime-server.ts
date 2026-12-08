import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";

import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { handleClineMcpOauthCallback } from "../cline-sdk/cline-mcp-runtime-service";
import {
	type ClineTaskSessionService,
	createInMemoryClineTaskSessionService,
} from "../cline-sdk/cline-task-session-service";
import { createClineWatcherRegistry } from "../cline-sdk/cline-watcher-registry";
import type {
	RuntimeCommandRunResponse,
	RuntimeRunUpdateResponse,
	RuntimeUpdateStatusResponse,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { resolveProjectShortNames } from "../core/project-short-name";
import {
	buildKanbanRuntimeUrl,
	getKanbanRuntimeHost,
	getKanbanRuntimeOrigin,
	getKanbanRuntimePort,
	getKanbanRuntimeTls,
	isKanbanRemoteHost,
} from "../core/runtime-endpoint";
import {
	checkRateLimit,
	clearRateLimit,
	extractBearerToken,
	extractSessionTokenFromCookie,
	isPasscodeEnabled,
	issueSession,
	recordFailedAttempt,
	validateInternalToken,
	validatePasscode,
	validateSession,
} from "../security/passcode-manager";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	loadWorkspaceContextById,
	mutateWorkspaceState,
} from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { createTerminalWebSocketBridge } from "../terminal/ws-server";
import { type RuntimeTrpcContext, type RuntimeTrpcWorkspaceScope, runtimeAppRouter } from "../trpc/app-router";
import { createHooksApi } from "../trpc/hooks-api";
import { createProjectsApi } from "../trpc/projects-api";
import { createRuntimeApi } from "../trpc/runtime-api";
import { createWorkspaceApi } from "../trpc/workspace-api";
import {
	deleteTaskWorktree,
	ensureTaskWorktreeIfDoesntExist,
	isTaskWorktreeUntouched,
} from "../workspace/task-worktree";
import { getWebUiDir, normalizeRequestPath, readAsset } from "./assets";
import { createCrossProjectAutoStarter, moveBacklogTaskToInProgressOnBoard } from "./cross-project-auto-start";
import { type CrossProjectUnlinkDependencies, unlinkCrossProjectDependent } from "./cross-project-unlink";
import { handleHttpRequest, handleSocketUpgrade } from "./middleware";
import { type ClearDoneDependencies, clearDoneOnAllProjects } from "./projects-clear-done";
import { createRunningDependentNotifier } from "./running-dependent-notifier";
import type { RuntimeStateHub } from "./runtime-state-hub";
import { submitTaskSessionPrompt } from "./task-session-prompt";
import { createTaskStartGuard, ensureTaskWorktreeThroughGuard } from "./task-start-guard";
import { appendTaskStartLog } from "./task-start-log";
import { createTaskStartSelfCheck } from "./task-start-self-check";
import type { WorkspaceRegistry } from "./workspace-registry";

interface DisposeTrackedWorkspaceResult {
	terminalManager: TerminalSessionManager | null;
	workspacePath: string | null;
}

export interface CreateRuntimeServerDependencies {
	workspaceRegistry: WorkspaceRegistry;
	runtimeStateHub: RuntimeStateHub;
	warn: (message: string) => void;
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	runCommand: (command: string, cwd: string) => Promise<RuntimeCommandRunResponse>;
	resolveProjectInputPath: (inputPath: string, basePath: string) => string;
	assertPathIsDirectory: (targetPath: string) => Promise<void>;
	hasGitRepository: (path: string) => boolean;
	disposeWorkspace: (
		workspaceId: string,
		options?: {
			stopTerminalSessions?: boolean;
		},
	) => DisposeTrackedWorkspaceResult;
	collectProjectWorktreeTaskIdsForRemoval: (board: RuntimeWorkspaceStateResponse["board"]) => Set<string>;
	pickDirectoryPathFromSystemDialog: () => string | null;
	getUpdateStatus: () => RuntimeUpdateStatusResponse;
	runUpdateNow: () => Promise<RuntimeRunUpdateResponse>;
}

export interface RuntimeServer {
	url: string;
	close: () => Promise<void>;
}

function readWorkspaceIdFromRequest(request: IncomingMessage, requestUrl: URL): string | null {
	const headerValue = request.headers["x-kanban-workspace-id"];
	const headerWorkspaceId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	if (typeof headerWorkspaceId === "string") {
		const normalized = headerWorkspaceId.trim();
		if (normalized) {
			return normalized;
		}
	}
	const queryWorkspaceId = requestUrl.searchParams.get("workspaceId");
	if (typeof queryWorkspaceId === "string") {
		const normalized = queryWorkspaceId.trim();
		if (normalized) {
			return normalized;
		}
	}
	return null;
}

export async function createRuntimeServer(deps: CreateRuntimeServerDependencies): Promise<RuntimeServer> {
	const webUiDir = getWebUiDir();

	try {
		await readFile(join(webUiDir, "index.html"));
	} catch {
		throw new Error("Could not find web UI assets. Run `npm run build` to generate and package the web UI.");
	}

	const resolveWorkspaceScopeFromRequest = async (
		request: IncomingMessage,
		requestUrl: URL,
	): Promise<{
		requestedWorkspaceId: string | null;
		workspaceScope: RuntimeTrpcWorkspaceScope | null;
	}> => {
		const requestedWorkspaceId = readWorkspaceIdFromRequest(request, requestUrl);
		if (!requestedWorkspaceId) {
			return {
				requestedWorkspaceId: null,
				workspaceScope: null,
			};
		}
		const requestedWorkspaceContext = await loadWorkspaceContextById(requestedWorkspaceId);
		if (!requestedWorkspaceContext) {
			return {
				requestedWorkspaceId,
				workspaceScope: null,
			};
		}
		return {
			requestedWorkspaceId,
			workspaceScope: {
				workspaceId: requestedWorkspaceContext.workspaceId,
				workspacePath: requestedWorkspaceContext.repoPath,
			},
		};
	};

	const getScopedTerminalManager = async (scope: RuntimeTrpcWorkspaceScope): Promise<TerminalSessionManager> =>
		await deps.ensureTerminalManagerForWorkspace(scope.workspaceId, scope.workspacePath);
	const clineTaskSessionServiceByWorkspaceId = new Map<string, ClineTaskSessionService>();
	const clineWatcherRegistry = createClineWatcherRegistry();
	const getScopedClineTaskSessionService = async (
		scope: RuntimeTrpcWorkspaceScope,
	): Promise<ClineTaskSessionService> => {
		let service = clineTaskSessionServiceByWorkspaceId.get(scope.workspaceId);
		if (!service) {
			service = createInMemoryClineTaskSessionService({
				watcherRegistry: clineWatcherRegistry,
			});
			clineTaskSessionServiceByWorkspaceId.set(scope.workspaceId, service);
			deps.runtimeStateHub.trackClineTaskSessionService(scope.workspaceId, scope.workspacePath, service);
		}
		return service;
	};
	const disposeClineTaskSessionServiceAsync = async (workspaceId: string): Promise<void> => {
		const service = clineTaskSessionServiceByWorkspaceId.get(workspaceId);
		if (!service) {
			return;
		}
		clineTaskSessionServiceByWorkspaceId.delete(workspaceId);
		await service.dispose();
	};
	const disposeClineTaskSessionService = (workspaceId: string): void => {
		void disposeClineTaskSessionServiceAsync(workspaceId);
	};
	const prepareForStateReset = async (): Promise<void> => {
		const workspaceIds = new Set<string>();
		for (const { workspaceId } of deps.workspaceRegistry.listManagedWorkspaces()) {
			workspaceIds.add(workspaceId);
		}
		for (const workspaceId of clineTaskSessionServiceByWorkspaceId.keys()) {
			workspaceIds.add(workspaceId);
		}
		const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
		if (activeWorkspaceId) {
			workspaceIds.add(activeWorkspaceId);
		}
		for (const workspaceId of workspaceIds) {
			await disposeClineTaskSessionServiceAsync(workspaceId);
			deps.disposeWorkspace(workspaceId, {
				stopTerminalSessions: true,
			});
		}
		deps.workspaceRegistry.clearActiveWorkspace();
	};

	// sked fork: built once, not per request. It keeps the background-work holds of every card,
	// and each hook is a separate request.
	const hooksApi = createHooksApi({
		getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
		ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
		getTerminalManagerForWorkspace: deps.workspaceRegistry.getTerminalManagerForWorkspace,
		broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
		broadcastTaskReadyForReview: deps.runtimeStateHub.broadcastTaskReadyForReview,
	});

	// sked fork: built once, not per request: one start of a task at a time across every request, and the
	// self-check below can see which starts are still running.
	const taskStartGuard = createTaskStartGuard({
		markTaskStartFailed: async (workspaceId, taskId, message) => {
			const context = await loadWorkspaceContextById(workspaceId);
			if (!context) {
				return;
			}
			const manager = await deps.ensureTerminalManagerForWorkspace(workspaceId, context.repoPath);
			manager.markTaskStartFailed(taskId, message);
		},
	});

	// sked fork: built once, not per request: it remembers which unblocking each running card was told about.
	const runningDependentNotifier = createRunningDependentNotifier({
		loadProjectShortNames: async () => resolveProjectShortNames(await listWorkspaceIndexEntries()),
		submitPrompt: async (scope, taskId, text) =>
			await submitTaskSessionPrompt(
				async (input) => await buildRuntimeApi().sendTaskSessionInput(scope, input),
				taskId,
				text,
			),
		reportNotice: (notice) => {
			const card = `"${notice.title}" (${notice.projectName}#${notice.taskId})`;
			deps.warn(
				notice.error === null
					? `Told ${card} that all its prerequisites are done.`
					: `Could not tell ${card} that all its prerequisites are done: ${notice.error}`,
			);
			deps.runtimeStateHub.broadcastPrerequisitesDoneNotice({
				projectId: notice.projectId,
				projectName: notice.projectName,
				taskId: notice.taskId,
				title: notice.title,
				delivered: notice.error === null,
				...(notice.error === null ? {} : { error: notice.error }),
			});
		},
	});

	// sked fork: built once, not per request, so concurrent Review -> Done moves start each card once.
	const crossProjectAutoStarter = createCrossProjectAutoStarter({
		loadProjectBoards: deps.workspaceRegistry.loadProjectBoards,
		ensureTaskWorktree: (input) =>
			ensureTaskWorktreeThroughGuard(taskStartGuard, input, ensureTaskWorktreeIfDoesntExist),
		moveBacklogTaskToInProgress: async (repoPath, taskId) => {
			const mutation = await mutateWorkspaceState(repoPath, (state) => {
				const board = moveBacklogTaskToInProgressOnBoard(state.board, taskId);
				return board ? { board, value: true } : { board: state.board, value: false, save: false };
			});
			return mutation.value;
		},
		notifyWorkspaceStateUpdated: (scope) => {
			void deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(scope.workspaceId, scope.workspacePath);
			void deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(scope.workspaceId);
		},
		notifyRunningDependents: runningDependentNotifier.notify,
	});
	const crossProjectUnlinkDependencies: CrossProjectUnlinkDependencies = {
		listProjects: listWorkspaceIndexEntries,
		mutateWorkspaceState,
		notifyWorkspaceStateUpdated: (scope) => {
			void deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(scope.workspaceId, scope.workspacePath);
			void deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(scope.workspaceId);
		},
	};

	// sked fork: "Clear Done" on the "All projects" board.
	const clearDoneDependencies: ClearDoneDependencies = {
		listProjects: listWorkspaceIndexEntries,
		getLiveSessions: (workspaceId) =>
			new Map(
				(deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId)?.listSummaries() ?? []).map(
					(summary) => [summary.taskId, summary],
				),
			),
		mutateWorkspaceState,
		notifyWorkspaceStateUpdated: (scope) => {
			void deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(scope.workspaceId, scope.workspacePath);
		},
		notifyProjectsUpdated: () => {
			void deps.runtimeStateHub.broadcastRuntimeProjectsUpdated(deps.workspaceRegistry.getActiveWorkspaceId());
		},
		deleteTaskWorktree,
		warn: deps.warn,
	};

	const buildRuntimeApi = () =>
		createRuntimeApi({
			getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
			getActiveRuntimeConfig: deps.workspaceRegistry.getActiveRuntimeConfig,
			loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
			setActiveRuntimeConfig: deps.workspaceRegistry.setActiveRuntimeConfig,
			getScopedTerminalManager,
			getScopedClineTaskSessionService,
			resolveInteractiveShellCommand: deps.resolveInteractiveShellCommand,
			runCommand: deps.runCommand,
			broadcastClineMcpAuthStatusesUpdated: deps.runtimeStateHub.broadcastClineMcpAuthStatusesUpdated,
			broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
			bumpClineSessionContextVersion: deps.runtimeStateHub.bumpClineSessionContextVersion,
			prepareForStateReset,
			getUpdateStatus: deps.getUpdateStatus,
			runUpdateNow: deps.runUpdateNow,
			taskStartGuard,
		});

	// sked fork: heals or flags In Progress cards whose start never ran to the end (see task-start-self-check).
	// KANBAN_TASK_START_SELF_CHECK=0 turns it off.
	const selfCheckRuntimeApi = buildRuntimeApi();
	const stopTaskStartSelfCheck =
		process.env.KANBAN_TASK_START_SELF_CHECK?.trim() === "0"
			? () => {}
			: createTaskStartSelfCheck({
					listProjects: listWorkspaceIndexEntries,
					loadBoard: loadWorkspaceBoardById,
					getSessionSummary: async (project, taskId) => {
						const clineSummary = clineTaskSessionServiceByWorkspaceId
							.get(project.workspaceId)
							?.getSummary(taskId);
						if (clineSummary) {
							return clineSummary;
						}
						const manager = await deps.ensureTerminalManagerForWorkspace(project.workspaceId, project.repoPath);
						return manager.getSummary(taskId);
					},
					isStartInFlight: taskStartGuard.isInFlight,
					isWorktreeUntouched: async (project, card) =>
						await isTaskWorktreeUntouched({ cwd: project.repoPath, taskId: card.id, baseRef: card.baseRef }),
					startTask: selfCheckRuntimeApi.startTaskSession,
					appendLog: (entry) => appendTaskStartLog(entry),
				}).schedule();

	const createTrpcContext = async (req: IncomingMessage): Promise<RuntimeTrpcContext> => {
		const requestUrl = new URL(req.url ?? "/", "http://localhost");
		const scope = await resolveWorkspaceScopeFromRequest(req, requestUrl);
		const runtimeApi = buildRuntimeApi();
		return {
			requestedWorkspaceId: scope.requestedWorkspaceId,
			workspaceScope: scope.workspaceScope,
			runtimeApi,
			workspaceApi: createWorkspaceApi({
				ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
				getScopedClineTaskSessionService,
				broadcastRuntimeWorkspaceStateUpdated: deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated,
				broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
				buildWorkspaceStateSnapshot: deps.workspaceRegistry.buildWorkspaceStateSnapshot,
				taskStartGuard,
			}),
			projectsApi: createProjectsApi({
				getActiveWorkspacePath: deps.workspaceRegistry.getActiveWorkspacePath,
				getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
				rememberWorkspace: deps.workspaceRegistry.rememberWorkspace,
				setActiveWorkspace: deps.workspaceRegistry.setActiveWorkspace,
				clearActiveWorkspace: deps.workspaceRegistry.clearActiveWorkspace,
				resolveProjectInputPath: deps.resolveProjectInputPath,
				assertPathIsDirectory: deps.assertPathIsDirectory,
				hasGitRepository: deps.hasGitRepository,
				summarizeProjectTaskCounts: deps.workspaceRegistry.summarizeProjectTaskCounts,
				createProjectSummary: deps.workspaceRegistry.createProjectSummary,
				broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
				getTerminalManagerForWorkspace: deps.workspaceRegistry.getTerminalManagerForWorkspace,
				disposeWorkspace: (workspaceId, options) => {
					disposeClineTaskSessionService(workspaceId);
					return deps.disposeWorkspace(workspaceId, options);
				},
				collectProjectWorktreeTaskIdsForRemoval: deps.collectProjectWorktreeTaskIdsForRemoval,
				warn: deps.warn,
				buildProjectsPayload: deps.workspaceRegistry.buildProjectsPayload,
				// sked fork: the read-only "All projects" board.
				buildProjectsOverview: deps.workspaceRegistry.buildProjectsOverview,
				clearDoneOnAllProjects: async () => (await clearDoneOnAllProjects(clearDoneDependencies)).response,
				startProjectTask: async (input) =>
					await crossProjectAutoStarter.startTask({
						...input,
						startTaskSession: runtimeApi.startTaskSession,
					}),
				pickDirectoryPathFromSystemDialog: deps.pickDirectoryPathFromSystemDialog,
				serverCwd: process.cwd(),
			}),
			hooksApi,
			crossProjectApi: {
				startDependents: async (workspaceScope, input) =>
					await crossProjectAutoStarter.startDependents({
						projectId: workspaceScope.workspaceId,
						taskId: input.taskId,
						startingTaskIds: input.startingTaskIds,
						startTaskSession: runtimeApi.startTaskSession,
					}),
				unlinkDependent: async (workspaceScope, input) =>
					await unlinkCrossProjectDependent(crossProjectUnlinkDependencies, workspaceScope.workspaceId, input),
			},
		};
	};

	const trpcHttpHandler = createHTTPHandler({
		basePath: "/api/trpc/",
		router: runtimeAppRouter,
		createContext: async ({ req }) => await createTrpcContext(req),
	});

	const isRemoteMode = isKanbanRemoteHost();

	const readRequestBody = (req: IncomingMessage, maxBytes = 4096): Promise<string> =>
		new Promise((resolve, reject) => {
			let body = "";
			let size = 0;
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > maxBytes) {
					reject(new Error("Request body too large"));
					return;
				}
				body += chunk.toString("utf8");
			});
			req.on("end", () => resolve(body));
			req.on("error", reject);
		});

	const getRemoteIp = (req: IncomingMessage): string => req.socket.remoteAddress ?? "unknown";

	const tlsConfig = getKanbanRuntimeTls();
	const requestHandler = async (req: IncomingMessage, res: import("node:http").ServerResponse) => {
		try {
			if (handleHttpRequest(req, res).end) {
				return;
			}

			const requestUrl = new URL(req.url ?? "/", "http://localhost");
			const pathname = normalizeRequestPath(requestUrl.pathname);

			// ── Passcode gate (remote mode only) ──────────────────────────────
			const passcodeActive = isRemoteMode && isPasscodeEnabled();
			if (pathname === "/api/passcode/status") {
				if (passcodeActive) {
					const token = extractSessionTokenFromCookie(req.headers.cookie);
					const authenticated = token !== null && validateSession(token);
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ required: true, authenticated }));
				} else {
					res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ required: false, authenticated: true }));
				}
				return;
			}
			if (passcodeActive && req.method === "POST" && pathname === "/api/passcode/verify") {
				const ip = getRemoteIp(req);
				const rateLimit = checkRateLimit(ip);
				if (!rateLimit.allowed) {
					const retryAfterSec = rateLimit.lockedUntilMs
						? Math.ceil((rateLimit.lockedUntilMs - Date.now()) / 1000)
						: 30;
					res.writeHead(429, {
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store",
						"Retry-After": String(retryAfterSec),
					});
					res.end(JSON.stringify({ error: "Too many attempts. Please wait before trying again." }));
					return;
				}
				let body: string;
				try {
					body = await readRequestBody(req);
				} catch {
					res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "Invalid request body." }));
					return;
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(body);
				} catch {
					res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "Invalid JSON." }));
					return;
				}
				const submitted =
					parsed !== null &&
					typeof parsed === "object" &&
					"passcode" in parsed &&
					typeof (parsed as Record<string, unknown>).passcode === "string"
						? ((parsed as Record<string, unknown>).passcode as string)
						: "";
				if (!validatePasscode(submitted)) {
					recordFailedAttempt(ip);
					res.writeHead(401, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
					res.end(JSON.stringify({ error: "Invalid passcode." }));
					return;
				}
				clearRateLimit(ip);
				const token = issueSession();
				const cookieFlags = [
					`kanban_session=${token}`,
					"HttpOnly",
					"SameSite=Strict",
					"Path=/",
					`Max-Age=${24 * 60 * 60}`,
					...(tlsConfig !== null ? ["Secure"] : []),
				].join("; ");
				res.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					"Set-Cookie": cookieFlags,
				});
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			if (passcodeActive) {
				// Check session cookie (browser flow) first, then internal bearer token (CLI flow).
				const sessionToken = extractSessionTokenFromCookie(req.headers.cookie);
				const sessionAuth = sessionToken !== null && validateSession(sessionToken);
				const bearerToken = extractBearerToken(req.headers.authorization);
				const internalAuth = bearerToken !== null && validateInternalToken(bearerToken);
				const authenticated = sessionAuth || internalAuth;
				if (!authenticated) {
					// Static assets (JS, CSS, images, fonts, icons, manifest) are served
					// freely even when unauthenticated. They contain no user data and are
					// required for the React app to boot and render the passcode gate.
					// Only API routes are hard-blocked; index.html is served normally so
					// PasscodeGateProvider in React can intercept before any API calls.
					if (pathname.startsWith("/api/")) {
						res.writeHead(401, {
							"Content-Type": "application/json; charset=utf-8",
							"Cache-Control": "no-store",
						});
						res.end(JSON.stringify({ error: "Authentication required." }));
						return;
					}
					// Fall through — let the normal asset/index.html serving below handle it.
					// PasscodeGateProvider in main.tsx will render the gate before any
					// authenticated API calls are made.
				}
			}
			// ── End passcode gate ──────────────────────────────────────────────

			const oauthCallbackResponse = await handleClineMcpOauthCallback(requestUrl);
			if (oauthCallbackResponse) {
				res.writeHead(oauthCallbackResponse.statusCode, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
				});
				res.end(oauthCallbackResponse.body);
				return;
			}
			if (pathname.startsWith("/api/trpc")) {
				await trpcHttpHandler(req, res);
				return;
			}
			if (pathname.startsWith("/api/")) {
				res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
				res.end('{"error":"Not found"}');
				return;
			}

			const asset = await readAsset(webUiDir, pathname);
			res.writeHead(200, {
				"Content-Type": asset.contentType,
				"Cache-Control": "no-store",
			});
			res.end(asset.content);
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
		}
	};
	const server = tlsConfig
		? createHttpsServer({ key: tlsConfig.key, cert: tlsConfig.cert }, requestHandler)
		: createServer(requestHandler);
	server.on("upgrade", (request, socket, head) => {
		if (handleSocketUpgrade(request, socket).end) {
			return;
		}

		let requestUrl: URL;
		try {
			requestUrl = new URL(request.url ?? "/", getKanbanRuntimeOrigin());
		} catch {
			socket.destroy();
			return;
		}
		if (normalizeRequestPath(requestUrl.pathname) !== "/api/runtime/ws") {
			return;
		}
		// ── Passcode gate for WebSocket upgrades (remote mode only) ──────────
		const passcodeActive = isRemoteMode && isPasscodeEnabled();
		if (passcodeActive) {
			const sessionToken = extractSessionTokenFromCookie(request.headers.cookie);
			const sessionAuth = sessionToken !== null && validateSession(sessionToken);
			const bearerToken = extractBearerToken(request.headers.authorization);
			const internalAuth = bearerToken !== null && validateInternalToken(bearerToken);
			if (!sessionAuth && !internalAuth) {
				socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
		}
		// ── End passcode gate ─────────────────────────────────────────────────
		(request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled = true;
		const requestedWorkspaceId = requestUrl.searchParams.get("workspaceId")?.trim() || null;
		deps.runtimeStateHub.handleUpgrade(request, socket, head, { requestedWorkspaceId });
	});
	const terminalWebSocketBridge = createTerminalWebSocketBridge({
		server,
		resolveTerminalManager: (workspaceId) => deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId),
		isTerminalIoWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/io",
		isTerminalControlWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/control",
		validateUpgradeSession:
			isRemoteMode && isPasscodeEnabled()
				? (cookieHeader) => {
						const token = extractSessionTokenFromCookie(cookieHeader);
						return token !== null && validateSession(token);
					}
				: undefined,
	});
	server.on("upgrade", (request, socket) => {
		const handled = (request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled;
		if (handled) {
			return;
		}
		socket.destroy();
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(getKanbanRuntimePort(), getKanbanRuntimeHost(), () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});

	// sked fork: cleans sessions.json files written before saves dropped other projects' and deleted cards'
	// sessions (sked_ai#7635). After listen, so browsers are not kept waiting while a large file is parsed.
	void deps.workspaceRegistry
		.pruneSavedSessions()
		.then((results) => {
			for (const { workspaceId, removedCount, error } of results) {
				if (error !== null) {
					deps.warn(`Could not clean the saved sessions of ${workspaceId}. ${error}`);
				} else if (removedCount > 0) {
					deps.warn(
						`Removed ${removedCount} saved sessions of other projects or deleted cards from ${workspaceId}.`,
					);
				}
			}
		})
		.catch((error: unknown) => {
			deps.warn(`Could not clean saved sessions. ${error instanceof Error ? error.message : String(error)}`);
		});

	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to start local server.");
	}
	const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
	const url = activeWorkspaceId
		? buildKanbanRuntimeUrl(`/${encodeURIComponent(activeWorkspaceId)}`)
		: getKanbanRuntimeOrigin();

	return {
		url,
		close: async () => {
			stopTaskStartSelfCheck();
			await Promise.all(
				Array.from(clineTaskSessionServiceByWorkspaceId.values()).map(async (service) => {
					await service.dispose();
				}),
			);
			clineTaskSessionServiceByWorkspaceId.clear();
			await clineWatcherRegistry.close();
			await deps.runtimeStateHub.close();
			await terminalWebSocketBridge.close();
			await new Promise<void>((resolveClose, rejectClose) => {
				server.close((error) => {
					if (error) {
						rejectClose(error);
						return;
					}
					resolveClose();
				});
			});
		},
	};
}
