import type Database from "better-sqlite3";

export type ActiveTaskBindingRow = {
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  runId: string;
  stageId: string;
  stageName: string;
  workspaceId: string | null;
  agentId: string | null;
  cwd: string | null;
};

/**
 * Read-only queries for A1.3 (workspace archive guard) and A2.1 (managed agent write fence).
 * Zero DDL; filters tasks by `t.status NOT IN ('done', 'closed')` or open stage run status.
 */
export function findActiveTaskForWorkspaceQuery(
  db: Database.Database,
  connectionId: string,
  endpointGeneration: number,
  workspaceId: string,
): ActiveTaskBindingRow | null {
  const row = db.prepare(`SELECT r.id AS runId, r.task_id AS taskId, t.title AS taskTitle, t.status AS taskStatus,
      r.task_stage_id AS stageId, s.name AS stageName, r.paseo_workspace_id AS workspaceId,
      r.paseo_agent_id AS agentId, r.cwd AS cwd
    FROM stage_runs r
    JOIN tasks t ON t.id = r.task_id
    JOIN task_stages s ON s.id = r.task_stage_id
    WHERE r.connection_id = ?
      AND COALESCE(r.paseo_endpoint_generation, 0) = ?
      AND r.paseo_workspace_id = ?
      AND r.status <> 'canceled'
      AND (
        r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
        OR t.status NOT IN ('done', 'closed')
      )
    ORDER BY CASE WHEN r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery') THEN 0 ELSE 1 END,
      r.started_at DESC, r.rowid DESC
    LIMIT 1`).get(connectionId, endpointGeneration, workspaceId) as ActiveTaskBindingRow | undefined;
  return row ?? null;
}

export function listOpenUnboundRunsWithCwdQuery(
  db: Database.Database,
  connectionId: string,
  endpointGeneration: number,
): ActiveTaskBindingRow[] {
  return db.prepare(`SELECT r.id AS runId, r.task_id AS taskId, t.title AS taskTitle, t.status AS taskStatus,
      r.task_stage_id AS stageId, s.name AS stageName, r.paseo_workspace_id AS workspaceId,
      r.paseo_agent_id AS agentId, r.cwd AS cwd
    FROM stage_runs r
    JOIN tasks t ON t.id = r.task_id
    JOIN task_stages s ON s.id = r.task_stage_id
    WHERE r.connection_id = ?
      AND COALESCE(r.paseo_endpoint_generation, 0) = ?
      AND r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
      AND (r.paseo_agent_id IS NULL OR r.paseo_agent_id = '')
      AND (r.paseo_workspace_id IS NULL OR r.paseo_workspace_id = '')
      AND r.cwd IS NOT NULL AND r.cwd <> ''
    ORDER BY r.started_at DESC, r.rowid DESC`).all(connectionId, endpointGeneration) as ActiveTaskBindingRow[];
}

export function findActiveTaskForAgentQuery(
  db: Database.Database,
  connectionId: string,
  endpointGeneration: number,
  agentId: string,
): ActiveTaskBindingRow | null {
  const row = db.prepare(`SELECT r.id AS runId, r.task_id AS taskId, t.title AS taskTitle, t.status AS taskStatus,
      r.task_stage_id AS stageId, s.name AS stageName, r.paseo_workspace_id AS workspaceId,
      r.paseo_agent_id AS agentId, r.cwd AS cwd
    FROM stage_runs r
    JOIN tasks t ON t.id = r.task_id
    JOIN task_stages s ON s.id = r.task_stage_id
    WHERE r.connection_id = ?
      AND COALESCE(r.paseo_endpoint_generation, 0) = ?
      AND r.paseo_agent_id = ?
      AND r.status <> 'canceled'
      AND (
        r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
        OR t.status NOT IN ('done', 'closed')
      )
    ORDER BY CASE WHEN r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery') THEN 0 ELSE 1 END,
      r.started_at DESC, r.rowid DESC
    LIMIT 1`).get(connectionId, endpointGeneration, agentId) as ActiveTaskBindingRow | undefined;
  return row ?? null;
}

export function listActiveTasksForConnectionWorkspacesQuery(
  db: Database.Database,
  connectionId: string,
  endpointGeneration: number,
): ActiveTaskBindingRow[] {
  return db.prepare(`SELECT r.id AS runId, r.task_id AS taskId, t.title AS taskTitle, t.status AS taskStatus,
      r.task_stage_id AS stageId, s.name AS stageName, r.paseo_workspace_id AS workspaceId,
      r.paseo_agent_id AS agentId, r.cwd AS cwd
    FROM stage_runs r
    JOIN tasks t ON t.id = r.task_id
    JOIN task_stages s ON s.id = r.task_stage_id
    WHERE r.connection_id = ?
      AND COALESCE(r.paseo_endpoint_generation, 0) = ?
      AND r.status <> 'canceled'
      AND (
        r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
        OR t.status NOT IN ('done', 'closed')
      )
    ORDER BY r.started_at DESC, r.rowid DESC`).all(connectionId, endpointGeneration) as ActiveTaskBindingRow[];
}

/**
 * Read-only query returning the latest non-canceled task bound to an agent,
 * including `done` and `closed` tasks (e.g. a parent closed by `split`).
 * Used strictly for UI navigation banners (`boundTask`), never for write fences.
 */
export function findLatestTaskForAgentQuery(
  db: Database.Database,
  connectionId: string,
  endpointGeneration: number,
  agentId: string,
): ActiveTaskBindingRow | null {
  const row = db.prepare(`SELECT r.id AS runId, r.task_id AS taskId, t.title AS taskTitle, t.status AS taskStatus,
      r.task_stage_id AS stageId, s.name AS stageName, r.paseo_workspace_id AS workspaceId,
      r.paseo_agent_id AS agentId, r.cwd AS cwd
    FROM stage_runs r
    JOIN tasks t ON t.id = r.task_id
    JOIN task_stages s ON s.id = r.task_stage_id
    WHERE r.connection_id = ?
      AND COALESCE(r.paseo_endpoint_generation, 0) = ?
      AND r.paseo_agent_id = ?
      AND r.status <> 'canceled'
    ORDER BY CASE WHEN r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery') THEN 0 ELSE 1 END,
      r.started_at DESC, r.rowid DESC
    LIMIT 1`).get(connectionId, endpointGeneration, agentId) as ActiveTaskBindingRow | undefined;
  return row ?? null;
}
