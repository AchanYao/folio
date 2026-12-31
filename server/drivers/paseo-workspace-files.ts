import type {
  DriverWorkspaceFilesAdapter,
  DriverWorkspaceTarget,
} from "../domain/ports/execution-driver.js";
import { commandFailureKind } from "../domain/ports/paseo-helpers.js";
import { HttpError, httpError } from "../errors.js";
import type { PaseoBridge } from "../paseo/bridge.js";
import {
  readWorkspaceFile,
  readWorkspaceGitDiff,
  readWorkspaceGitStatus,
  readWorkspaceTree,
  withWorkspaceTimeout,
  writeWorkspaceFile,
} from "../paseo/workspace-files-session.js";
import { captureDaemonControl, type CapturedControlSession } from "../paseo/workspace-ops.js";
import type { FolioStore } from "../store/index.js";

const FIND_WORKSPACE_TIMEOUT_MS = 10_000;

export type PaseoWorkspaceFilesAdapterDeps = {
  bridge: PaseoBridge;
  store: FolioStore;
};

type ResolvedRoot = {
  session: CapturedControlSession;
  root: string;
  workspaceKind: string | null;
};

function readObservedCwd(store: FolioStore, connectionId: string, agentId: string): string | null {
  const row = store.connections.getObservation(connectionId, agentId);
  if (!row) return null;
  try {
    const payload = JSON.parse(row.payload_json) as { cwd?: unknown };
    return typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Authoritative root resolution (A1, fail-closed):
 * - With `workspaceId`: lookup live `findWorkspace(workspaceId)`.
 *   - `null` -> 404 `workspace_not_found` (never fall back to `run.cwd`).
 *   - `archivingAt` -> 409 `workspace_archived`.
 *   - Empty `workspaceDirectory` -> 409 `workspace_unavailable`.
 *   - Worktree whose `workspaceDirectory === projectRootPath` -> 409 `workspace_unavailable`.
 * - Without `workspaceId`: fail-closed for isolated stages/runs; otherwise fallback to observed/run cwd.
 */
async function resolveAuthoritativeRoot(
  deps: PaseoWorkspaceFilesAdapterDeps,
  target: DriverWorkspaceTarget,
): Promise<ResolvedRoot> {
  const session = captureDaemonControl(deps.bridge, target.connectionId, target.endpointGeneration);
  if (target.workspaceId) {
    let ws;
    try {
      ws = await withWorkspaceTimeout(
        session.access.findWorkspace(target.workspaceId),
        FIND_WORKSPACE_TIMEOUT_MS,
        "workspace_find_timeout",
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (!session.isValid() || commandFailureKind(error) === "not_sent") {
        throw httpError(409, "not_live", "workspace.host_offline");
      }
      throw httpError(409, "workspace_unavailable", "workspace_tools.unavailable");
    }
    if (!session.isValid()) {
      throw httpError(409, "not_live", "workspace.host_offline");
    }
    if (!ws) {
      throw httpError(404, "workspace_not_found", "workspace.not_found");
    }
    if (ws.archivingAt) {
      throw httpError(409, "workspace_archived", "workspace_tools.archived");
    }
    const root = (ws.workspaceDirectory ?? "").trim();
    if (!root) {
      throw httpError(409, "workspace_unavailable", "workspace_tools.unavailable");
    }
    const projectRoot = (ws.projectRootPath ?? "").trim();
    if (ws.workspaceKind === "worktree" && projectRoot && root === projectRoot) {
      throw httpError(409, "workspace_unavailable", "workspace_tools.unavailable");
    }
    return { session, root, workspaceKind: ws.workspaceKind ?? null };
  }

  const stage = deps.store.workflow.getTaskStage(target.taskStageId);
  if (!stage || stage.isolate_workspace === 1 || target.workspaceCreatedByFolio === 1) {
    throw httpError(409, "workspace_unavailable", "workspace_tools.unavailable");
  }
  const liveAgentCwd = deps.bridge.cachedAgent(target.connectionId, target.paseoAgentId)?.cwd?.trim() || null;
  const fallbackRoot = liveAgentCwd
    || readObservedCwd(deps.store, target.connectionId, target.paseoAgentId)
    || (target.runCwd?.trim() || null);
  if (!fallbackRoot) {
    throw httpError(409, "workspace_unavailable", "workspace_tools.unavailable");
  }
  return { session, root: fallbackRoot, workspaceKind: null };
}

export function paseoWorkspaceFilesAdapter(
  deps: PaseoWorkspaceFilesAdapterDeps,
): DriverWorkspaceFilesAdapter {
  return {
    async getStatus(target) {
      const { session, root, workspaceKind } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceGitStatus(session, root, {
        taskId: target.taskId,
        stageRunId: target.stageRunId,
        workspaceId: target.workspaceId,
        connectionName: target.connectionName,
        workspaceKind,
      });
    },

    async listTree(target, options) {
      const { session, root } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceTree(session, root, options.path, options.showIgnored, target.stageRunId);
    },

    async readFile(target, options) {
      const { session, root } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceFile(session, root, options.path, target.stageRunId, { demo: options.demo });
    },

    async writeFile(target, options) {
      const { session, root } = await resolveAuthoritativeRoot(deps, target);
      return writeWorkspaceFile(session, root, options, target.stageRunId);
    },

    async getGitDiff(target, options) {
      const { session, root, workspaceKind } = await resolveAuthoritativeRoot(deps, target);
      return readWorkspaceGitDiff(
        session,
        root,
        {
          taskId: target.taskId,
          stageRunId: target.stageRunId,
          workspaceId: target.workspaceId,
          connectionName: target.connectionName,
          workspaceKind,
        },
        options,
      );
    },
  };
}
