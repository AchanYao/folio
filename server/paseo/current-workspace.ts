import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { ConnectionRow } from "../store/connections.js";
import type { CurrentWorkspaceDto, NormalizedAgent } from "@shared/dto/connection.js";
import { sameEndpoint } from "../domain/ports/paseo-helpers.js";
import { buildPaseoWorkspaceUrl } from "./web-url.js";

type WorkspaceCache = {
  cachedAgent(connectionId: string, agentId: string): NormalizedAgent | null;
};

export function resolveCurrentWorkspace(input: {
  task: TaskRow;
  store: FolioStore;
  bridge: WorkspaceCache;
  webBaseUrl: string;
}): CurrentWorkspaceDto | null {
  const task = input.task;
  if (task.status === "done" || task.workflow_state === "completed" || task.status === "closed" || task.workflow_state === "closed") return null;
  if (task.workflow_state === "waiting_slot" || task.workflow_state === "waiting_dependencies") return null;
  if (!task.current_run_id) return null;
  const run = input.store.runs.getStageRun(task.current_run_id);
  if (!run || run.task_id !== task.id) return null;
  if (run.kind === "human_only" || run.kind === "delay") return null;
  // No bound agent means there is nothing to open. A leftover workspace id is only
  // the worktree reuse anchor for a later retry, including a failed 429 replacement.
  if (!textId(run.paseo_agent_id)) return null;
  if (!run.connection_id) return null;
  const connection = input.store.connections.getConnection(run.connection_id);
  if (!sameEndpoint(run, connection)) return null;
  const workspaceId = resolveWorkspace(run, input.store, input.bridge);
  const serverId = resolveServerId(connection);
  const url = buildPaseoWorkspaceUrl({ webBaseUrl: input.webBaseUrl, serverId, workspaceId });
  if (!url || !workspaceId) return null;
  return {
    url,
    workspaceId,
    connectionId: connection.id,
    connectionName: connection.name,
    stageRunId: run.id,
  };
}

function resolveWorkspace(run: StageRunRow, store: FolioStore, bridge: WorkspaceCache): string | null {
  const stored = textId(run.paseo_workspace_id);
  if (stored) return stored;
  if (!run.connection_id || !run.paseo_agent_id) return null;
  const cached = textId(bridge.cachedAgent(run.connection_id, run.paseo_agent_id)?.workspaceId ?? null);
  if (cached) return cached;
  const row = store.connections.getObservation(run.connection_id, run.paseo_agent_id);
  if (!row) return null;
  try {
    const payload = JSON.parse(row.payload_json) as { workspaceId?: unknown };
    return typeof payload.workspaceId === "string" ? textId(payload.workspaceId) : null;
  } catch {
    return null;
  }
}

export function resolveServerId(connection: ConnectionRow): string | null {
  const stored = textId(connection.server_id);
  if (stored) return stored;
  if (connection.transport !== "relay") return null;
  try {
    return textId(new URL(connection.url).searchParams.get("serverId"));
  } catch {
    return null;
  }
}

function textId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed || null;
}
