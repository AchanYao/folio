import path from "node:path";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type {
  ConversationalPromptOutcomeDto,
  CreateWorkspaceResultDto,
  DirectorySuggestionsResponseDto,
  HostControlFeaturesDto,
  ManagedTaskSummaryDto,
  WorkspaceArchiveResponseDto,
  WorkspaceArchiveWarningDto,
  WorkspaceKindDto,
  WorkspaceRecoveryDto,
  WorkspaceSummaryDto,
} from "@shared/dto/workspace-controls.js";
import { HttpError, httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import type { PaseoBridge } from "./bridge.js";
import { EMPTY_HOST_CONTROL_FEATURES, getDaemonAccess, type DaemonControlAccess, type DaemonWorkspaceEntry } from "./daemon-registry.js";
import { resolveUploadReceipts } from "./agent-attachments.js";

const RECENT_HOST_TIMEOUT_MS = 2_500;
const ARCHIVE_INSPECT_TIMEOUT_MS = 10_000;
const ARCHIVE_RPC_TIMEOUT_MS = 30_000;

export type CapturedControlSession = {
  access: DaemonControlAccess;
  endpointGeneration: number;
  isValid: () => boolean;
  redact: (text: string) => string;
};

export function captureDaemonControl(
  bridge: PaseoBridge,
  connectionId: string,
  expectedEndpointGeneration: number,
): CapturedControlSession {
  const captured = bridge.captureChatSession(connectionId, expectedEndpointGeneration);
  if (!captured || !captured.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  const access = getDaemonAccess(captured.session);
  if (!access) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  const redact = (value: string) => redactSensitiveText(value, bridge.knownSecrets());
  return { access, endpointGeneration: expectedEndpointGeneration, isValid: captured.isValid, redact };
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  // B5: Prevent UnhandledPromiseRejection if `work` rejects after the timeout race settles.
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(label), { code: "TIMEOUT" })), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function normalizeWorkspaceKind(kind: unknown): WorkspaceKindDto {
  if (kind === "worktree" || kind === "checkout" || kind === "local_checkout") return kind;
  return "directory";
}

export function presentWorkspaceEntry(input: {
  entry: DaemonWorkspaceEntry;
  connectionId: string;
  connectionName: string;
  agents: readonly NormalizedAgent[];
  managedTasks: ManagedTaskSummaryDto[];
  redact: (value: string) => string;
}): WorkspaceSummaryDto {
  const { entry, connectionId, connectionName, agents, managedTasks, redact } = input;
  const wsAgents = agents.filter((agent) => agent.workspaceId === entry.id && agent.archivedAt === null);
  const runningCount = wsAgents.filter((agent) => agent.status === "running" || agent.status === "initializing").length;
  const projectName = entry.projectCustomName?.trim() || entry.projectDisplayName?.trim() || null;
  return {
    id: entry.id,
    connectionId,
    connectionName,
    projectId: entry.projectId ?? null,
    projectName: projectName ? redact(projectName) : null,
    projectRootPath: entry.projectRootPath ? redact(entry.projectRootPath) : null,
    workspaceDirectory: entry.workspaceDirectory ? redact(entry.workspaceDirectory) : null,
    workspaceKind: normalizeWorkspaceKind(entry.workspaceKind),
    name: redact(entry.name || entry.title || entry.id),
    title: entry.title ? redact(entry.title) : null,
    branch: entry.branch ?? null,
    baseBranch: entry.baseBranch ?? null,
    status: entry.status ?? "done",
    activityAt: entry.activityAt ?? null,
    updatedAt: entry.updatedAt ?? null,
    archivedAt: entry.archivingAt ?? null,
    agentCount: wsAgents.length,
    runningCount,
    managedTasks,
  };
}

export async function listHostWorkspaces(input: {
  bridge: PaseoBridge;
  connectionId: string;
  connectionName: string;
  endpointGeneration: number;
  query?: string;
  limit?: number;
  includeBackground?: boolean;
  managedTasksForWorkspace: (workspaceId: string, rootPath: string | null) => ManagedTaskSummaryDto[];
}): Promise<{ workspaces: WorkspaceSummaryDto[]; hostFeatures: HostControlFeaturesDto }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const limit = Math.min(100, Math.max(1, input.limit ?? 40));
  const payload = await session.access.fetchWorkspaces({
    filter: {
      ...(input.query?.trim() ? { query: input.query.trim() } : {}),
      ...(input.includeBackground ? { includeBackground: true } : {}),
    },
    page: { limit },
  });
  const cachedAgents = input.bridge.cachedAgents(input.connectionId);
  const workspaces = (payload.entries ?? []).map((entry) =>
    presentWorkspaceEntry({
      entry,
      connectionId: input.connectionId,
      connectionName: input.connectionName,
      agents: cachedAgents,
      managedTasks: input.managedTasksForWorkspace(entry.id, entry.workspaceDirectory ?? entry.projectRootPath ?? null),
      redact: session.redact,
    }),
  );
  return { workspaces, hostFeatures: redactHostControlFeatures(session.access.getServerInfoFeatures(), session.redact) };
}

export async function listRecentWorkspacesAcrossHosts(input: {
  bridge: PaseoBridge;
  connections: ReadonlyArray<{ id: string; name: string; endpointGeneration: number }>;
  limit: number;
  managedTasksForWorkspace: (
    connectionId: string,
    endpointGeneration: number,
    workspaceId: string,
    rootPath: string | null,
  ) => ManagedTaskSummaryDto[];
}): Promise<{ workspaces: WorkspaceSummaryDto[]; degradedConnections: string[] }> {
  const degradedConnections: string[] = [];
  const results = await Promise.allSettled(
    input.connections.map(async (conn) => {
      const captured = input.bridge.captureChatSession(conn.id, conn.endpointGeneration);
      if (!captured || !captured.isValid()) {
        degradedConnections.push(conn.id);
        return [] as WorkspaceSummaryDto[];
      }
      const access = getDaemonAccess(captured.session);
      if (!access) {
        degradedConnections.push(conn.id);
        return [] as WorkspaceSummaryDto[];
      }
      const redact = (value: string) => redactSensitiveText(value, input.bridge.knownSecrets());
      const payload = await withTimeout(
        access.fetchWorkspaces({ page: { limit: Math.max(input.limit * 2, 8) } }),
        RECENT_HOST_TIMEOUT_MS,
        "recent_workspaces_timeout",
      );
      const cachedAgents = input.bridge.cachedAgents(conn.id);
      return (payload.entries ?? []).map((entry) =>
        presentWorkspaceEntry({
          entry,
          connectionId: conn.id,
          connectionName: conn.name,
          agents: cachedAgents,
          managedTasks: input.managedTasksForWorkspace(
            conn.id,
            conn.endpointGeneration,
            entry.id,
            entry.workspaceDirectory ?? entry.projectRootPath ?? null,
          ),
          redact,
        }),
      );
    }),
  );
  const all: WorkspaceSummaryDto[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      all.push(...result.value);
    } else {
      const conn = input.connections[index];
      if (conn && !degradedConnections.includes(conn.id)) degradedConnections.push(conn.id);
    }
  });
  all.sort((a, b) => {
    const ta = Date.parse(a.activityAt ?? a.updatedAt ?? "") || 0;
    const tb = Date.parse(b.activityAt ?? b.updatedAt ?? "") || 0;
    return tb - ta;
  });
  return { workspaces: all.slice(0, input.limit), degradedConnections };
}

export async function createHostWorkspace(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  clientRequestId: string;
  source:
    | { kind: "directory"; path: string; projectId?: string }
    | { kind: "worktree"; cwd: string; baseBranch?: string; branchName?: string; action?: "branch-off" | "checkout"; refName?: string };
  title?: string;
  agent?: {
    provider?: string;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
    title?: string | null;
    initialPrompt?: string;
    systemPrompt?: string;
    uploadIds?: string[];
  };
  conversationalPrompt?: ConversationalPromptOutcomeDto;
}): Promise<{ status: 200 | 202; body: CreateWorkspaceResultDto }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const idempotencyKey = `folio-ws-create:${input.clientRequestId}`;
  const attachments = input.agent?.uploadIds?.length
    ? resolveUploadReceipts(input.connectionId, input.endpointGeneration, input.agent.uploadIds)
    : undefined;
  const parsedProvider = parseProviderAndModel(input.agent?.provider, input.agent?.model);
  const sourcePayload = input.source.kind === "worktree"
    ? {
        kind: "worktree" as const,
        cwd: input.source.cwd,
        ...(input.source.action ? { action: input.source.action } : { action: "branch-off" as const }),
        ...(input.source.baseBranch ? { baseBranch: input.source.baseBranch } : {}),
        ...(input.source.branchName ? { branchName: input.source.branchName } : {}),
        ...(input.source.refName ? { refName: input.source.refName } : {}),
      }
    : {
        kind: "directory" as const,
        path: input.source.path,
        ...(input.source.projectId ? { projectId: input.source.projectId } : {}),
      };
  const agentCwd = input.source.kind === "worktree" ? input.source.cwd : input.source.path;
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    const result = await session.access.createWorkspace({
      source: sourcePayload,
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      idempotencyKey,
      ...(input.agent
        ? {
            agent: {
              ...(parsedProvider.provider ? { provider: parsedProvider.provider as never } : {}),
              cwd: agentCwd,
              ...(parsedProvider.model ? { model: parsedProvider.model } : {}),
              ...(input.agent.modeId ? { modeId: input.agent.modeId } : {}),
              ...(input.agent.thinkingOptionId ? { thinkingOptionId: input.agent.thinkingOptionId } : {}),
              ...(input.agent.title ? { title: input.agent.title } : {}),
              ...(input.agent.initialPrompt?.trim() ? { initialPrompt: session.redact(input.agent.initialPrompt.trim()) } : {}),
              ...(input.agent.systemPrompt?.trim() ? { systemPrompt: input.agent.systemPrompt } : {}),
              ...(attachments?.length ? { attachments } : {}),
            },
          }
        : {}),
    });
    if (result.error) {
      throw httpError(409, "workspace_create_failed", "workspace.create_failed", undefined, {
        details: { reason: session.redact(result.error) },
      });
    }
    const workspaceId = result.workspace?.id ?? result.agent?.workspaceId ?? "";
    if (!workspaceId) {
      return { status: 202, body: { status: "unknown", reason: "unconfirmed", idempotencyKey } };
    }
    return {
      status: 200,
      body: {
        status: "created",
        workspaceId,
        agentId: result.agent?.id ?? null,
        cwd: result.workspace?.workspaceDirectory
          ? session.redact(result.workspace.workspaceDirectory)
          : result.agent?.cwd ? session.redact(result.agent.cwd) : null,
        title: result.workspace?.title
          ? session.redact(result.workspace.title)
          : result.workspace?.name ? session.redact(result.workspace.name) : null,
        ...(input.conversationalPrompt ? { conversationalPrompt: input.conversationalPrompt } : {}),
      },
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return { status: 202, body: { status: "unknown", reason: "unconfirmed", idempotencyKey } };
  }
}

export async function renameHostWorkspace(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
  title: string | null;
}): Promise<{ workspaceId: string; title: string | null }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  try {
    const res = await session.access.setWorkspaceTitle(input.workspaceId, input.title);
    return { workspaceId: input.workspaceId, title: res.title ? session.redact(res.title) : null };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw httpError(502, "workspace_rename_failed", "workspace.rename_failed");
  }
}

/**
 * A1 (P0 · INV-3): Fail-closed workspace archival with mandatory inspectWorkspaceArchive,
 * engine agent lock serialization, second SQLite binding recheck, and NEVER sending `force`.
 */
export async function archiveHostWorkspaceSafely(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
  findManagedOwner: (
    workspaceRootPath: string | null,
    liveWorkspaceAgents: ReadonlyArray<{ id: string; labels?: Record<string, string> | null }>,
  ) => ManagedTaskSummaryDto | null;
  checkEndpointStillCurrent: () => boolean;
  runUnderLocks: <T>(agentIds: readonly string[], fn: () => Promise<T>) => Promise<T>;
}): Promise<{ status: 200 | 202; body: WorkspaceArchiveResponseDto }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const workspace = await session.access.findWorkspace(input.workspaceId);
  if (!workspace) throw httpError(404, "not_found", "workspace.not_found");
  const rootPath = workspace.workspaceDirectory ?? workspace.projectRootPath ?? null;
  const workspaceLockKey = `workspace:${input.workspaceId}`;

  const runWithExpandedLocks = async (attempt: number): Promise<{ status: 200 | 202; body: WorkspaceArchiveResponseDto }> => {
    const cachedAgents = input.bridge.cachedAgents(input.connectionId).filter((agent) => agent.workspaceId === input.workspaceId);
    const initialLockIds = [workspaceLockKey, ...cachedAgents.map((agent) => agent.id)];
    const lockedSet = new Set(initialLockIds);

    return input.runUnderLocks(initialLockIds, async () => {
      const checkOwned = () => {
        const liveWorkspaceAgents = input.bridge
          .cachedAgents(input.connectionId)
          .filter((agent) => agent.workspaceId === input.workspaceId);
        const owner = input.findManagedOwner(rootPath, liveWorkspaceAgents);
        if (owner) {
          throw httpError(
            409,
            "workspace_owned_by_active_task",
            "workspace.owned_by_active_task",
            { taskTitle: owner.taskTitle },
            { details: { taskId: owner.taskId, taskTitle: owner.taskTitle, runId: owner.runId ?? null } },
          );
        }
        return liveWorkspaceAgents;
      };

      const agentsBeforeInspect = checkOwned();
      if (agentsBeforeInspect.some((agent) => !lockedSet.has(agent.id))) {
        if (attempt < 2) return null as never;
        throw httpError(409, "workspace_archive_blocked", "workspace.archive_blocked");
      }

      // A1.1: Fail-closed when host does not advertise workspaceArchiveWarnings
      const features = session.access.getServerInfoFeatures();
      if (!features.workspaceArchiveWarnings) {
        throw httpError(409, "workspace_archive_unsupported", "workspace.archive_unsupported");
      }
      if (!session.isValid() || !input.checkEndpointStillCurrent()) {
        throw httpError(409, "not_live", "workspace.host_offline");
      }

      let inspectPayload;
      try {
        inspectPayload = await withTimeout(
          session.access.inspectWorkspaceArchive([input.workspaceId]),
          ARCHIVE_INSPECT_TIMEOUT_MS,
          "workspace_archive_inspect_timeout",
        );
      } catch {
        throw httpError(503, "workspace_archive_inspect_failed", "workspace.archive_inspect_failed");
      }

      if (inspectPayload.error) {
        const status = /not found/i.test(inspectPayload.error) ? 404 : 409;
        throw httpError(status, "workspace_archive_inspect_failed", "workspace.archive_inspect_failed", undefined, {
          details: { reason: session.redact(inspectPayload.error) },
        });
      }
      const entry = (inspectPayload.results ?? []).find((item) => item.workspaceId === input.workspaceId);
      if (!entry) {
        throw httpError(503, "workspace_archive_inspect_failed", "workspace.archive_inspect_failed");
      }
      if (entry.error) {
        const status = /not found/i.test(entry.error) ? 404 : 409;
        throw httpError(status, status === 404 ? "not_found" : "workspace_archive_blocked", status === 404 ? "workspace.not_found" : "workspace.archive_blocked", undefined, {
          details: { reason: session.redact(entry.error) },
        });
      }
      const inspectWarnings: WorkspaceArchiveWarningDto[] = (entry.warnings ?? []).map((warning) => ({
        message: session.redact(warning.message),
        ...(warning.code ? { code: warning.code } : {}),
      }));
      if (inspectWarnings.length > 0) {
        throw httpError(409, "workspace_archive_blocked", "workspace.archive_blocked", undefined, {
          details: { warnings: inspectWarnings },
        });
      }

      // A1.4 + B5: Second recheck of endpoint, SQLite binding, AND any newly appeared unlocked agents right before archive RPC
      if (!session.isValid() || !input.checkEndpointStillCurrent()) {
        throw httpError(409, "not_live", "workspace.host_offline");
      }
      const agentsBeforeArchive = checkOwned();
      if (agentsBeforeArchive.some((agent) => !lockedSet.has(agent.id))) {
        if (attempt < 2) return null as never;
        throw httpError(409, "workspace_archive_blocked", "workspace.archive_blocked");
      }

      // A1.2: Call archiveWorkspace WITHOUT `force`, with server deadline; timeout/disconnect -> 202 unknown
      let archived;
      try {
        archived = await withTimeout(
          session.access.archiveWorkspace(input.workspaceId),
          ARCHIVE_RPC_TIMEOUT_MS,
          "workspace_archive_timeout",
        );
      } catch {
        return { status: 202, body: { status: "unknown", reason: "unconfirmed", workspaceId: input.workspaceId } };
      }

      if (archived.canceled === true) {
        throw httpError(409, "workspace_archive_canceled", "workspace.archive_canceled");
      }
      const postWarnings: WorkspaceArchiveWarningDto[] = (archived.warnings ?? []).map((warning) => ({
        message: session.redact(warning.message),
        ...(warning.code ? { code: warning.code } : {}),
      }));
      if (postWarnings.length > 0) {
        throw httpError(409, "workspace_archive_blocked", "workspace.archive_blocked", undefined, {
          details: { warnings: postWarnings },
        });
      }
      if (archived.error) {
        const status = /not found/i.test(archived.error) ? 404 : 409;
        throw httpError(status, status === 404 ? "not_found" : "workspace_archive_failed", status === 404 ? "workspace.not_found" : "workspace.archive_failed", undefined, {
          details: { reason: session.redact(archived.error) },
        });
      }
      if (!archived.archivedAt?.trim()) {
        throw httpError(409, "workspace_archive_failed", "workspace.archive_failed");
      }
      return { status: 200, body: { ok: true, workspaceId: input.workspaceId, archivedAt: archived.archivedAt } };
    });
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const outcome = await runWithExpandedLocks(attempt);
    if (outcome !== null) return outcome;
  }
  throw httpError(409, "workspace_archive_blocked", "workspace.archive_blocked");
}

export async function undoHostWorkspaceArchive(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
}): Promise<{ ok: true; workspaceId: string }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const features = session.access.getServerInfoFeatures();
  if (!features.workspaceArchiveUndo) {
    throw httpError(409, "undo_archive_unsupported", "workspace.undo_archive_unsupported");
  }
  if (!session.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  try {
    await session.access.undoWorkspaceArchive(input.workspaceId);
    return { ok: true, workspaceId: input.workspaceId };
  } catch {
    throw httpError(409, "undo_archive_failed", "workspace.undo_archive_failed");
  }
}

export async function inspectHostWorkspaceRecovery(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
}): Promise<WorkspaceRecoveryDto> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  const features = session.access.getServerInfoFeatures();
  if (!features.workspaceRecovery) {
    return {
      kind: "unavailable",
      workspaceId: input.workspaceId,
      reason: "unsupported",
      message: "workspace.recovery_unsupported",
    };
  }
  try {
    const state = await session.access.inspectWorkspaceRecovery(input.workspaceId);
    if (state.kind === "recoverable") {
      return {
        kind: "recoverable",
        workspaceId: state.workspaceId,
        workspaceName: session.redact(state.workspaceName),
        action: state.action,
        branch: state.branch ?? null,
      };
    }
    return {
      kind: "unavailable",
      workspaceId: state.workspaceId,
      reason: state.reason,
      message: session.redact(state.message),
    };
  } catch {
    return {
      kind: "unavailable",
      workspaceId: input.workspaceId,
      reason: "inspect_failed",
      message: "workspace.recovery_inspect_failed",
    };
  }
}

export async function restoreHostWorkspace(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
}): Promise<{ ok: true; workspaceId: string }> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  try {
    await session.access.restoreWorkspace(input.workspaceId);
    return { ok: true, workspaceId: input.workspaceId };
  } catch {
    throw httpError(409, "workspace_restore_failed", "workspace.restore_failed");
  }
}

/**
 * INV-8: Directory/file suggestions. When `workspaceId` is supplied, the server resolves `cwd`
 * authoritatively from the live workspace (ignoring client `cwd`) and strips any escaped relative path.
 */
export async function queryHostDirectories(input: {
  bridge: PaseoBridge;
  connectionId: string;
  endpointGeneration: number;
  query: string;
  cwd?: string;
  workspaceId?: string;
  includeFiles?: boolean;
  includeDirectories?: boolean;
  limit?: number;
}): Promise<DirectorySuggestionsResponseDto> {
  const session = captureDaemonControl(input.bridge, input.connectionId, input.endpointGeneration);
  let effectiveCwd = input.cwd?.trim() || undefined;
  let workspaceRoot: string | null = null;
  const trimmedWorkspaceId = input.workspaceId?.trim();
  const trimmedQuery = input.query.trim();
  const hasControlChar = (value: string): boolean => {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
  };
  const hasTraversalOrEscape = (value: string): boolean => {
    if (hasControlChar(value)) return true;
    if (/^~(?:$|[/\\])/.test(value)) return true;
    if (/^[A-Za-z]:/.test(value)) return true;
    if (/^[/\\]/.test(value)) return true;
    if (/(^|[/\\])\.\.([/\\]|$)/.test(value)) return true;
    return false;
  };
  if (trimmedWorkspaceId) {
    const ws = await session.access.findWorkspace(trimmedWorkspaceId);
    const fromAgents = input.bridge.cachedAgents(input.connectionId).find((a) => a.workspaceId === trimmedWorkspaceId)?.cwd;
    workspaceRoot = (ws?.workspaceDirectory ?? ws?.projectRootPath ?? fromAgents ?? "").trim() || null;
    if (!workspaceRoot) throw httpError(404, "not_found", "workspace.not_found");
    effectiveCwd = workspaceRoot;
    if (trimmedQuery && (hasTraversalOrEscape(trimmedQuery) || path.isAbsolute(trimmedQuery))) {
      throw httpError(400, "workspace_directory_outside", "workspace.directory_outside");
    }
  }
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const payload = await session.access.getDirectorySuggestions({
    query: trimmedWorkspaceId ? trimmedQuery : input.query,
    limit,
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(input.includeFiles !== undefined ? { includeFiles: input.includeFiles } : {}),
    ...(input.includeDirectories !== undefined ? { includeDirectories: input.includeDirectories } : {}),
  });
  const isSafeInsideRoot = (candidate: string): boolean => {
    if (!workspaceRoot) return true;
    const rawCandidate = candidate.trim();
    if (!rawCandidate || hasControlChar(rawCandidate)) return false;
    const normalizedRoot = path.posix.normalize(workspaceRoot.replace(/\\/g, "/")).replace(/\/+$/, "") || "/";
    const raw = rawCandidate.replace(/\\/g, "/");
    if (/^~(?:$|\/)/.test(raw)) return false;
    if (/(^|\/)\.\.(\/|$)/.test(raw)) return false;
    if (/^[A-Za-z]:/.test(raw)) {
      if (!/^[A-Za-z]:/.test(normalizedRoot)) return false;
      const lowerRoot = normalizedRoot.toLowerCase();
      const lowerRaw = path.posix.normalize(raw).replace(/\/+$/, "").toLowerCase();
      return lowerRaw === lowerRoot || lowerRaw.startsWith(`${lowerRoot}/`);
    }
    if (raw.startsWith("/")) {
      const normalized = path.posix.normalize(raw).replace(/\/+$/, "") || "/";
      if (normalizedRoot === "/") return normalized.startsWith("/");
      return normalized === normalizedRoot || normalized.startsWith(`${normalizedRoot}/`);
    }
    return true;
  };
  const directories = (payload.directories ?? []).filter(isSafeInsideRoot).map(session.redact);
  const entries = (payload.entries ?? [])
    .filter((entry) => isSafeInsideRoot(entry.path))
    .map((entry) => ({ path: session.redact(entry.path), kind: entry.kind }));
  return {
    directories,
    entries,
    error: payload.error ? session.redact(payload.error) : null,
  };
}

export function parseProviderAndModel(
  providerSpec: string | undefined,
  explicitModel?: string | null,
): { provider?: string; model?: string | null } {
  const raw = providerSpec?.trim();
  if (!raw) return explicitModel !== undefined ? { model: explicitModel } : {};
  if (explicitModel !== undefined) {
    const slash = raw.indexOf("/");
    return { provider: slash > 0 ? raw.slice(0, slash) : raw, model: explicitModel };
  }
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
  }
  return { provider: raw };
}

export function redactHostControlFeatures(
  features: HostControlFeaturesDto,
  redact: (value: string) => string,
): HostControlFeaturesDto {
  return {
    ...features,
    dictationReason: features.dictationReason ? redact(features.dictationReason) : null,
    realtimeVoiceReason: features.realtimeVoiceReason ? redact(features.realtimeVoiceReason) : null,
  };
}

export function readHostControlFeatures(
  bridge: PaseoBridge,
  connectionId: string,
  endpointGeneration: number,
): HostControlFeaturesDto {
  const captured = bridge.captureChatSession(connectionId, endpointGeneration);
  if (!captured || !captured.isValid()) return EMPTY_HOST_CONTROL_FEATURES;
  const access = getDaemonAccess(captured.session);
  if (!access) return EMPTY_HOST_CONTROL_FEATURES;
  const redact = (value: string) => redactSensitiveText(value, bridge.knownSecrets());
  return redactHostControlFeatures(access.getServerInfoFeatures(), redact);
}
