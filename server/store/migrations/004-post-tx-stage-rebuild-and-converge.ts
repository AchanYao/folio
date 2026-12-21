import type Database from "better-sqlite3";
import { STAGE_COLUMNS, STAGE_INDEXES } from "./001-base-schema.js";

export function rebuildLegacyStageChecks(db: Database.Database): void {
  const names = ["workflow_stages", "task_stages", "stage_runs"] as const;
  const stale = names.filter((name) => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string } | undefined;
    return row != null && (!row.sql.includes("'delay'") || row.sql.includes("'agent_auto'"));
  });
  if (stale.length === 0) return;
  db.pragma("foreign_keys = OFF");
  try {
    const run = db.transaction(() => {
      for (const name of stale) rebuildStageTable(db, name);
      const violations = db.pragma("foreign_key_check") as unknown[];
      if (violations.length > 0) {
        throw new Error(`foreign_key_check failed after stage rebuild: ${JSON.stringify(violations)}`);
      }
    });
    run();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
function rebuildStageTable(db: Database.Database, name: "workflow_stages" | "task_stages" | "stage_runs"): void {
  const temp = `${name}_delay_rebuild`;
  db.exec(`DROP TABLE IF EXISTS "${temp}"`);
  db.exec(`CREATE TABLE "${temp}" (${STAGE_COLUMNS[name]})`);
  const oldCols = new Set(
    (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).map((column) => column.name),
  );
  const newCols = (db.prepare(`PRAGMA table_info("${temp}")`).all() as Array<{ name: string }>).map((column) => column.name);
  const shared = newCols.filter((column) => oldCols.has(column));
  const quoted = (column: string) => `"${column.replaceAll('"', '""')}"`;
  const list = shared.map(quoted).join(", ");
  const selectList = shared.map((column) => {
    const quotedColumn = quoted(column);
    if (column !== "kind") return quotedColumn;
    return `CASE ${quotedColumn} WHEN 'agent_auto' THEN 'agent' WHEN 'agent_human' THEN 'agent' ELSE ${quotedColumn} END`;
  }).join(", ");
  db.exec(`INSERT INTO "${temp}" (${list}) SELECT ${selectList} FROM "${name}"`);
  db.exec(`DROP TABLE "${name}"`);
  db.exec(`ALTER TABLE "${temp}" RENAME TO "${name}"`);
  for (const sql of STAGE_INDEXES[name]) db.exec(sql);
}
export function ensurePostRebuildStageRunIndexes(db: Database.Database): void {
  db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_timer ON stage_runs(status, wake_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_workspace ON stage_runs(connection_id, paseo_workspace_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_open_agent ON stage_runs(connection_id, paseo_endpoint_generation, paseo_agent_id)");
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stage_runs_delivered_backfill
       ON stage_runs(connection_id, spawn_nonce)
       WHERE status = 'delivered'
         AND spawn_nonce IS NOT NULL AND spawn_nonce <> ''
         AND (paseo_agent_id IS NULL OR paseo_agent_id = '' OR paseo_workspace_id IS NULL OR paseo_workspace_id = '')`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stage_runs_open_connection
       ON stage_runs(connection_id, status)
       WHERE status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')`,
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status)");
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_task_stages_active_summary
       ON task_stages(task_id, position, id, name, kind, archived_at)
       WHERE archived_at IS NULL`,
  );
}

export function convergeOpenStageRuns(db: Database.Database): void {
  const open = db
    .prepare(
      `SELECT id, task_id FROM stage_runs
         WHERE status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
         ORDER BY task_id ASC, started_at DESC, id DESC`,
    )
    .all() as Array<{ id: string; task_id: string }>;
  const seen = new Set<string>();
  const now = new Date().toISOString();
  const keep = db.prepare("UPDATE tasks SET current_run_id = ? WHERE id = ?");
  const cancel = db.prepare(
    "UPDATE stage_runs SET status = 'canceled', timeout_escalated_at = NULL, timeout_snoozed_until = NULL, finished_at = COALESCE(finished_at, ?), updated_at = ? WHERE id = ?",
  );
  const revoke = db.prepare("UPDATE run_tokens SET revoked_at = ? WHERE stage_run_id = ? AND revoked_at IS NULL");
  for (const run of open) {
    if (!seen.has(run.task_id)) {
      seen.add(run.task_id);
      keep.run(run.id, run.task_id);
      continue;
    }
    cancel.run(now, now, run.id);
    revoke.run(now, run.id);
  }
}
