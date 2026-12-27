import type Database from "better-sqlite3";
import type { TaskTypeBuiltinKey } from "@shared/vocab.js";

export type TaskTypeRow = {
  id: string;
  builtin_key: TaskTypeBuiltinKey | null;
  name: string;
  name_key: string;
  is_custom_name: number;
  sort_order: number;
  disabled_at: string | null;
  task_count?: number;
  created_at: string;
  updated_at: string;
};

export type TaskTypeJoinedFields = {
  task_type_id: string | null;
  task_type_builtin_key?: TaskTypeBuiltinKey | null;
  task_type_name?: string | null;
  task_type_is_custom_name?: number | null;
  task_type_disabled_at?: string | null;
};

/** Shared SELECT/FROM clause joining project name and lightweight task type projection. */
export const TASK_ROW_SELECT = `
  SELECT t.*, p.name AS project_name,
    tt.builtin_key AS task_type_builtin_key,
    tt.name AS task_type_name,
    tt.is_custom_name AS task_type_is_custom_name,
    tt.disabled_at AS task_type_disabled_at
  FROM tasks t
  JOIN projects p ON p.id = t.project_id
  LEFT JOIN task_types tt ON tt.id = t.task_type_id
`;

/** Lightweight list projection omitting large text columns (description, acceptance_criteria, reject_limit_prompt). */
export const TASK_SUMMARY_ROW_SELECT = `
  SELECT
    t.id, t.project_id, t.title, t.status, t.priority,
    t.owner_type, t.owner_name, t.owner_agent_key, t.reviewer_name,
    t.next_action, t.acceptance_checklist_revision, t.template_id, t.resource_template_id, t.slot_wait_seq, t.slot_continuation,
    t.archive_agent_on_stage_deliver, t.archive_workspace_on_workflow_complete, t.reuse_stage_agent,
    t.current_stage_id, t.workflow_state, t.completed_at, t.closed_at, t.closed_by, t.close_reason,
    t.external_ref, t.external_url, t.external_source_id, t.external_namespace, t.next_comment_seq,
    t.created_at, t.updated_at, t.current_run_id, t.max_rejects,
    t.auto_reject_count, t.auto_reject_source_stage_id,
    t.worktree_enabled, t.worktree_base, t.worktree_frozen, t.pending_stage_rejection_json,
    t.task_type_id,
    p.name AS project_name,
    tt.builtin_key AS task_type_builtin_key,
    tt.name AS task_type_name,
    tt.is_custom_name AS task_type_is_custom_name,
    tt.disabled_at AS task_type_disabled_at
  FROM tasks t
  JOIN projects p ON p.id = t.project_id
  LEFT JOIN task_types tt ON tt.id = t.task_type_id
`;

const TASK_TYPE_WITH_COUNT_SELECT = `
  SELECT tt.*, COUNT(t.id) AS task_count
  FROM task_types tt
  LEFT JOIN tasks t ON t.task_type_id = tt.id
`;

export class TaskTypesStore {
  constructor(private readonly db: Database.Database) {}

  list(): TaskTypeRow[] {
    return this.db
      .prepare(`${TASK_TYPE_WITH_COUNT_SELECT} GROUP BY tt.id ORDER BY tt.sort_order ASC, tt.created_at ASC, tt.id ASC`)
      .all() as TaskTypeRow[];
  }

  listAllRaw(): TaskTypeRow[] {
    return this.db
      .prepare("SELECT * FROM task_types ORDER BY sort_order ASC, created_at ASC, id ASC")
      .all() as TaskTypeRow[];
  }

  get(id: string): TaskTypeRow | null {
    return (
      (this.db
        .prepare(`${TASK_TYPE_WITH_COUNT_SELECT} WHERE tt.id = ? GROUP BY tt.id`)
        .get(id) as TaskTypeRow | undefined) ?? null
    );
  }

  getByNameKey(nameKey: string): TaskTypeRow | null {
    return (this.db.prepare("SELECT * FROM task_types WHERE name_key = ?").get(nameKey) as TaskTypeRow | undefined) ?? null;
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM task_types").get() as { n: number };
    return row.n;
  }

  maxSortOrder(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM task_types").get() as { m: number };
    return row.m;
  }

  insert(row: Omit<TaskTypeRow, "task_count">): void {
    this.db
      .prepare(
        `INSERT INTO task_types(
          id, builtin_key, name, name_key, is_custom_name, sort_order, disabled_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.builtin_key,
        row.name,
        row.name_key,
        row.is_custom_name,
        row.sort_order,
        row.disabled_at,
        row.created_at,
        row.updated_at,
      );
  }

  update(
    id: string,
    patch: Partial<Pick<TaskTypeRow, "name" | "name_key" | "is_custom_name" | "disabled_at">> & { updated_at: string },
  ): void {
    const current = this.db.prepare("SELECT * FROM task_types WHERE id = ?").get(id) as TaskTypeRow | undefined;
    if (!current) return;
    this.db
      .prepare(
        `UPDATE task_types
         SET name = ?, name_key = ?, is_custom_name = ?, disabled_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? current.name,
        patch.name_key ?? current.name_key,
        patch.is_custom_name ?? current.is_custom_name,
        patch.disabled_at === undefined ? current.disabled_at : patch.disabled_at,
        patch.updated_at,
        id,
      );
  }
}
