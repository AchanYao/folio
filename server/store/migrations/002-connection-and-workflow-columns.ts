import type Database from "better-sqlite3";
import * as vocab from "@shared/vocab.js";
import { ensureColumn, sqlInList } from "./helpers.js";

export function ensureConnectionColumns(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("transport")) {
    db.exec("ALTER TABLE connections ADD COLUMN transport TEXT NOT NULL DEFAULT 'direct'");
  }
  if (!names.has("relay_security")) {
    db.exec("ALTER TABLE connections ADD COLUMN relay_security TEXT");
  }
  if (!names.has("inject_folio_mcp")) {
    db.exec("ALTER TABLE connections ADD COLUMN inject_folio_mcp INTEGER NOT NULL DEFAULT 1");
  }
  ensureColumn(db, "connections", "server_id", "server_id TEXT");
  ensureColumn(db, "connections", "endpoint_generation", "endpoint_generation INTEGER NOT NULL DEFAULT 0");
}
export function ensureWorkflowColumns(db: Database.Database): void {
  ensureColumn(db, "projects", "default_template_id", "default_template_id TEXT");
  ensureColumn(db, "projects", "default_connection_id", "default_connection_id TEXT");
  ensureColumn(db, "projects", "default_cwd", "default_cwd TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "projects", "max_concurrency", "max_concurrency INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "projects", "worktree_base", "worktree_base TEXT");
  ensureColumn(db, "projects", "worktree_enabled", "worktree_enabled INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "tasks", "template_id", "template_id TEXT");
  ensureColumn(db, "tasks", "current_stage_id", "current_stage_id TEXT");
  ensureColumn(db, "tasks", "workflow_state", "workflow_state TEXT NOT NULL DEFAULT 'idle'");
  ensureColumn(db, "tasks", "closed_at", "closed_at TEXT");
  ensureColumn(db, "tasks", "closed_by", "closed_by TEXT");
  ensureColumn(db, "tasks", "close_reason", "close_reason TEXT");
  ensureColumn(db, "tasks", "external_ref", "external_ref TEXT");
  ensureColumn(db, "tasks", "external_url", "external_url TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "tasks", "external_source_id", "external_source_id TEXT");
  ensureColumn(db, "tasks", "current_run_id", "current_run_id TEXT");
  ensureColumn(db, "tasks", "pending_stage_rejection_json", "pending_stage_rejection_json TEXT");
  ensureColumn(db, "tasks", "external_namespace", "external_namespace TEXT");
  ensureColumn(db, "external_events", "source_namespace", "source_namespace TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "external_events", "start_status", "start_status TEXT");
  db.exec(`
      UPDATE external_events
      SET source_namespace = CASE
        WHEN source_id IS NOT NULL AND length(source_id) > 0 THEN 'src:' || source_id
        ELSE 'legacy:' || source_type || ':' || id
      END
      WHERE source_namespace IS NULL OR source_namespace = ''
    `);
  const taskIdentityReady = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_unique_external'").get();
  if (!taskIdentityReady) {
    db.exec(`
      UPDATE tasks
      SET external_namespace = 'src:' || external_source_id
      WHERE external_namespace IS NULL
        AND external_source_id IS NOT NULL
        AND length(external_source_id) > 0
      `);
    db.exec(`
      UPDATE tasks
      SET external_namespace = 'direct:' || substr(external_ref, 1, instr(external_ref, ':') - 1)
      WHERE external_namespace IS NULL
        AND external_ref IS NOT NULL
        AND instr(external_ref, ':') > 1
        AND (external_source_id IS NULL OR length(external_source_id) = 0)
      `);
  }
  releaseDuplicateExternalTasks(db);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_external_events_ns_delivery ON external_events(source_namespace, delivery_id) WHERE delivery_id IS NOT NULL");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_unique_external ON tasks(project_id, external_namespace, external_ref) WHERE external_namespace IS NOT NULL AND external_ref IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_project_ext ON tasks(project_id, external_namespace, external_ref)");
  ensureColumn(db, "workflow_stages", "model_candidates_json", "model_candidates_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "task_stages", "model_candidates_json", "model_candidates_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "workflow_stages", "isolate_workspace", "isolate_workspace INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task_stages", "isolate_workspace", "isolate_workspace INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "candidate_index", "candidate_index INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "fallback_history_json", "fallback_history_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "stage_runs", "spawn_nonce", "spawn_nonce TEXT");
  ensureColumn(db, "stage_runs", "unreconciled_nonce", "unreconciled_nonce TEXT");
  ensureColumn(db, "stage_runs", "create_retry_count", "create_retry_count INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "paseo_unreachable_at", "paseo_unreachable_at TEXT");
  ensureColumn(db, "stage_runs", "paseo_unreachable_reason", "paseo_unreachable_reason TEXT");
  ensureColumn(db, "stage_runs", "pending_switch_json", "pending_switch_json TEXT");
  ensureColumn(db, "stage_runs", "rejection_json", "rejection_json TEXT");
  ensureColumn(db, "stage_runs", "handoff_json", "handoff_json TEXT");
  ensureColumn(db, "workflow_stages", "delay_seconds", "delay_seconds INTEGER");
  ensureColumn(db, "workflow_stages", "wait_until", "wait_until TEXT");
  ensureColumn(db, "workflow_stages", "wait_until_time", "wait_until_time TEXT");
  ensureColumn(db, "workflow_stages", "wait_timezone", "wait_timezone TEXT");
  ensureColumn(db, "task_stages", "delay_seconds", "delay_seconds INTEGER");
  ensureColumn(db, "task_stages", "wait_until", "wait_until TEXT");
  ensureColumn(db, "task_stages", "wait_until_time", "wait_until_time TEXT");
  ensureColumn(db, "task_stages", "wait_timezone", "wait_timezone TEXT");
  ensureColumn(db, "stage_runs", "wake_at", "wake_at TEXT");
  ensureColumn(db, "workflow_stages", "default_reject_position", "default_reject_position INTEGER");
  ensureColumn(db, "task_stages", "default_reject_position", "default_reject_position INTEGER");
  ensureColumn(db, "workflow_stages", "allow_agent_edit_task", "allow_agent_edit_task INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task_stages", "allow_agent_edit_task", "allow_agent_edit_task INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "workflow_stages", "allow_agent_spawn_tasks", "allow_agent_spawn_tasks INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task_stages", "allow_agent_spawn_tasks", "allow_agent_spawn_tasks INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "workflow_stages", "max_concurrency", "max_concurrency INTEGER");
  ensureColumn(db, "task_stages", "max_concurrency", "max_concurrency INTEGER");
  ensureColumn(db, "workflow_stages", "concurrency_key", "concurrency_key TEXT");
  ensureColumn(db, "task_stages", "concurrency_key", "concurrency_key TEXT");
  db.exec(`
      CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        stage_id TEXT,
        stage_run_id TEXT,
        at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_events_task_seq ON task_events(task_id, seq);
      CREATE TABLE IF NOT EXISTS stage_waits (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        task_stage_id TEXT NOT NULL,
        stage_run_id TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN (${sqlInList(vocab.STAGE_WAIT_STATUSES)})),
        created_after_seq INTEGER NOT NULL,
        resumed_run_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        satisfied_at TEXT,
        canceled_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_stage_waits_task_status ON stage_waits(task_id, status);
      CREATE TABLE IF NOT EXISTS stage_wait_conditions (
        id TEXT PRIMARY KEY,
        wait_id TEXT NOT NULL REFERENCES stage_waits(id) ON DELETE CASCADE,
        target_task_id TEXT NOT NULL,
        target_title TEXT NOT NULL DEFAULT '',
        target_stage_id TEXT,
        event_type TEXT NOT NULL,
        satisfied_at TEXT,
        event_seq INTEGER,
        event_at TEXT,
        summary_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_stage_wait_conditions_target ON stage_wait_conditions(target_task_id, satisfied_at);
      CREATE TABLE IF NOT EXISTS stage_run_children (
        stage_run_id TEXT NOT NULL,
        child_task_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (stage_run_id, child_task_id)
      );
    `);
  ensureColumn(db, "stage_wait_conditions", "target_title", "target_title TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "workflow_stages", "allow_agent_edit_future_stages", "allow_agent_edit_future_stages INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task_stages", "allow_agent_edit_future_stages", "allow_agent_edit_future_stages INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "workflow_stages", "allow_agent_submit_setup_proposal", "allow_agent_submit_setup_proposal INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task_stages", "allow_agent_submit_setup_proposal", "allow_agent_submit_setup_proposal INTEGER NOT NULL DEFAULT 0");
  db.exec(`
      CREATE TABLE IF NOT EXISTS task_setup_proposals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK(status IN (${sqlInList(vocab.SETUP_PROPOSAL_STATUSES)})),
        summary TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        selection_json TEXT,
        results_json TEXT,
        submitted_by_type TEXT NOT NULL,
        submitted_by_name TEXT NOT NULL,
        applied_by_name TEXT,
        applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(task_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_task_setup_proposals_task ON task_setup_proposals(task_id, revision DESC);
    `);
  reconcileInterruptedSetupProposals(db);
  ensureColumn(db, "workflow_stages", "archived_at", "archived_at TEXT");
  ensureColumn(db, "task_stages", "archived_at", "archived_at TEXT");
  ensureColumn(db, "task_stages", "carried_workspace_run_id", "carried_workspace_run_id TEXT");
  ensureColumn(db, "task_stages", "previous_agent_stage_id", "previous_agent_stage_id TEXT");
  ensureColumn(db, "tasks", "auto_reject_count", "auto_reject_count INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "tasks", "auto_reject_source_stage_id", "auto_reject_source_stage_id TEXT");
  ensureColumn(db, "tasks", "priority", "priority TEXT NOT NULL DEFAULT 'none'");
  ensureColumn(db, "stage_runs", "auto_reject_parked", "auto_reject_parked INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "paseo_workspace_id", "paseo_workspace_id TEXT");
  ensureColumn(db, "stage_runs", "paseo_endpoint_generation", "paseo_endpoint_generation INTEGER");
  ensureColumn(db, "stage_runs", "workspace_created_by_folio", "workspace_created_by_folio INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "workspace_creation_nonce", "workspace_creation_nonce TEXT");
  ensureColumn(db, "stage_runs", "workspace_restore_suggested", "workspace_restore_suggested INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "workspace_creation_cwd", "workspace_creation_cwd TEXT");
  ensureColumn(db, "stage_runs", "paseo_session_failure", "paseo_session_failure TEXT");
  ensureColumn(db, "stage_runs", "paseo_runtime_collected", "paseo_runtime_collected INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "reuse_dispatch_json", "reuse_dispatch_json TEXT");
  ensureColumn(db, "stage_runs", "pending_stage_prompt", "pending_stage_prompt TEXT");
  ensureColumn(db, "stage_runs", "reuse_baseline_json", "reuse_baseline_json TEXT");
  db.exec(`
      CREATE TABLE IF NOT EXISTS stage_prompt_confirmations (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        task_stage_id TEXT NOT NULL,
        stage_run_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_stage_prompt_confirmations_lookup
        ON stage_prompt_confirmations(task_id, agent_id, id);
    `);
  const confirmationSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stage_prompt_confirmations'").get() as { sql: string } | undefined;
  if (confirmationSql && !/REFERENCES\s+tasks\s*\(/i.test(confirmationSql.sql)) {
    db.exec(`
        CREATE TABLE stage_prompt_confirmations_fk (
          id INTEGER PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          task_stage_id TEXT NOT NULL,
          stage_run_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          endpoint_generation INTEGER NOT NULL,
          agent_id TEXT NOT NULL,
          prompt TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO stage_prompt_confirmations_fk(
          id, task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at
        )
        SELECT id, task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at
        FROM stage_prompt_confirmations
        WHERE EXISTS (SELECT 1 FROM tasks WHERE tasks.id = stage_prompt_confirmations.task_id);
        DROP TABLE stage_prompt_confirmations;
        ALTER TABLE stage_prompt_confirmations_fk RENAME TO stage_prompt_confirmations;
        CREATE INDEX IF NOT EXISTS idx_stage_prompt_confirmations_lookup
          ON stage_prompt_confirmations(task_id, agent_id, id);
      `);
  }
  ensureColumn(db, "stage_runs", "agent_token_id", "agent_token_id TEXT");
  ensureColumn(db, "stage_runs", "usage_json", "usage_json TEXT");
  ensureColumn(db, "stage_runs", "timeout_escalated_at", "timeout_escalated_at TEXT");
  ensureColumn(db, "stage_runs", "timeout_snoozed_until", "timeout_snoozed_until TEXT");
  ensureColumn(db, "stage_runs", "timeout_escalation_count", "timeout_escalation_count INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "external_session", "external_session INTEGER NOT NULL DEFAULT 0");
  for (const table of ["workflow_stages", "task_stages"]) {
    ensureColumn(db, table, "timeout_seconds", "timeout_seconds INTEGER");
    ensureColumn(db, table, "timeout_escalation", "timeout_escalation TEXT");
  }
  ensureColumn(db, "task_links", "unlock_stage_id", "unlock_stage_id TEXT REFERENCES task_stages(id) ON DELETE SET NULL");
  ensureColumn(db, "workflow_templates", "catalog_connection_id", "catalog_connection_id TEXT");
  for (const table of ["workflow_templates", "tasks"]) {
    ensureColumn(db, table, "reject_limit_prompt", "reject_limit_prompt TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, table, "archive_agent_on_stage_deliver", "archive_agent_on_stage_deliver INTEGER NOT NULL DEFAULT 0");
    ensureColumn(db, table, "archive_workspace_on_workflow_complete", "archive_workspace_on_workflow_complete INTEGER NOT NULL DEFAULT 0");
    ensureColumn(db, table, "reuse_stage_agent", "reuse_stage_agent INTEGER NOT NULL DEFAULT 0");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_external_ref ON tasks(external_ref)");
  db.exec(`
      UPDATE tasks
      SET current_run_id = (
        SELECT id FROM stage_runs
        WHERE stage_runs.task_id = tasks.id
          AND status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
        ORDER BY started_at DESC, id DESC
        LIMIT 1
      )
      WHERE current_run_id IS NULL
        AND EXISTS (
          SELECT 1 FROM stage_runs
          WHERE stage_runs.task_id = tasks.id
            AND status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
        )
    `);
  ensureTaskWorktreeColumns(db);
}
function releaseDuplicateExternalTasks(db: Database.Database): void {
  const groups = db
    .prepare(
      `SELECT project_id, external_namespace, external_ref
         FROM tasks
         WHERE external_namespace IS NOT NULL AND external_ref IS NOT NULL
         GROUP BY project_id, external_namespace, external_ref
         HAVING COUNT(*) > 1`,
    )
    .all() as Array<{ project_id: string; external_namespace: string; external_ref: string }>;
  const list = db.prepare(
    `SELECT id FROM tasks
       WHERE project_id = ? AND external_namespace = ? AND external_ref = ?
       ORDER BY updated_at DESC, id DESC`,
  );
  const clear = db.prepare("UPDATE tasks SET external_namespace = NULL WHERE id = ?");
  for (const group of groups) {
    const rows = list.all(group.project_id, group.external_namespace, group.external_ref) as Array<{ id: string }>;
    for (const row of rows.slice(1)) clear.run(row.id);
  }
}
type SetupInterruptItem = {
  key: string;
  status: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  binding?: { status: string; errorCode?: string | null; errorMessage?: string | null };
};

type InterruptedSetupRow = {
  id: string;
  payload_json: string;
  selection_json: string | null;
  results_json: string | null;
};

function interruptedSetupResults(row: InterruptedSetupRow): { templates: SetupInterruptItem[]; projects: SetupInterruptItem[] } {
  const payload = JSON.parse(row.payload_json) as { templates?: Array<{ key: string }>; projects?: Array<{ key: string }> };
  const selection = row.selection_json
    ? JSON.parse(row.selection_json) as { templateKeys?: string[]; projectKeys?: string[] }
    : null;
  const current = row.results_json
    ? JSON.parse(row.results_json) as { templates?: SetupInterruptItem[]; projects?: SetupInterruptItem[] }
    : null;
  const selectedTemplates = selection?.templateKeys ?? payload.templates?.map((item) => item.key) ?? [];
  const selectedProjects = selection?.projectKeys ?? payload.projects?.map((item) => item.key) ?? [];
  const templates: SetupInterruptItem[] = current?.templates ?? (payload.templates ?? []).map((item) => ({
    key: item.key,
    status: selectedTemplates.includes(item.key) ? "pending" : "unselected",
  }));
  const projects: SetupInterruptItem[] = current?.projects ?? (payload.projects ?? []).map((item) => ({
    key: item.key,
    status: selectedProjects.includes(item.key) ? "pending" : "unselected",
  }));
  for (const item of [...templates, ...projects]) {
    if (item.status === "pending") {
      item.status = "failed";
      item.errorCode = "interrupted";
      item.errorMessage = "服务重启中断了创建过程，可点击重试继续";
    }
    if (item.binding?.status === "pending") {
      item.binding = {
        status: "failed",
        errorCode: "interrupted",
        errorMessage: "服务重启中断了创建过程，可点击重试继续",
      };
    }
  }
  return { templates, projects };
}

function reconcileInterruptedSetupProposals(db: Database.Database): void {
  const stuck = db.prepare("SELECT * FROM task_setup_proposals WHERE status = 'applying'").all() as InterruptedSetupRow[];
  if (stuck.length === 0) return;
  const now = new Date().toISOString();
  const update = db.prepare("UPDATE task_setup_proposals SET status = 'partial_failed', results_json = ?, updated_at = ? WHERE id = ? AND status = 'applying'");
  for (const row of stuck) update.run(JSON.stringify(interruptedSetupResults(row)), now, row.id);
}

function ensureTaskWorktreeColumns(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  const hadEnabled = columns.some((column) => column.name === "worktree_enabled");
  ensureColumn(db, "tasks", "worktree_enabled", "worktree_enabled INTEGER");
  ensureColumn(db, "tasks", "worktree_base", "worktree_base TEXT");
  if (hadEnabled) return;
  db.exec(`
      UPDATE tasks SET worktree_enabled = 1
      WHERE workflow_state != 'idle'
         OR EXISTS (
           SELECT 1 FROM task_stages
           WHERE task_stages.task_id = tasks.id AND task_stages.archived_at IS NULL
         )
    `);
}
