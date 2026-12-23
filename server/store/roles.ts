import type Database from "better-sqlite3";
import type { RoleActiveTaskStageReferenceDto, RoleReferencesDto, RoleSummaryDto, RoleTemplateStageReferenceDto } from "@shared/dto/role.js";
import type { TaskStatus } from "@shared/vocab.js";
import { httpError } from "../errors.js";

export type RoleRow = {
  id: string;
  name: string;
  name_key: string;
  description: string;
  system_prompt: string;
  version: number;
  template_stage_count?: number;
  active_task_stage_count?: number;
  created_at: string;
  updated_at: string;
};

const ROLE_WITH_COUNTS_SELECT = `
  SELECT r.*,
    COALESCE(ws.cnt, 0) AS template_stage_count,
    COALESCE(ts.cnt, 0) AS active_task_stage_count
  FROM roles r
  LEFT JOIN (
    SELECT role_id, COUNT(*) AS cnt
    FROM workflow_stages
    WHERE role_id IS NOT NULL AND archived_at IS NULL
    GROUP BY role_id
  ) ws ON ws.role_id = r.id
  LEFT JOIN (
    SELECT ts.role_id, COUNT(*) AS cnt
    FROM task_stages ts
    JOIN tasks t ON t.id = ts.task_id
    WHERE ts.role_id IS NOT NULL AND ts.archived_at IS NULL AND t.status NOT IN ('done', 'closed')
    GROUP BY ts.role_id
  ) ts ON ts.role_id = r.id
`;

export class RolesStore {
  constructor(private readonly db: Database.Database) {}

  listRoles(): RoleRow[] {
    return this.db
      .prepare(`${ROLE_WITH_COUNTS_SELECT} ORDER BY r.created_at ASC, r.id ASC`)
      .all() as RoleRow[];
  }

  getRole(id: string): RoleRow | null {
    return (
      (this.db
        .prepare(`${ROLE_WITH_COUNTS_SELECT} WHERE r.id = ?`)
        .get(id) as RoleRow | undefined) ?? null
    );
  }

  getRoleByNameKey(nameKey: string): RoleRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM roles WHERE name_key = ?")
        .get(nameKey) as RoleRow | undefined) ?? null
    );
  }

  listAllRoleSummaries(): RoleSummaryDto[] {
    return this.db
      .prepare("SELECT id, name, description FROM roles ORDER BY created_at ASC, id ASC")
      .all() as RoleSummaryDto[];
  }

  listRoleNamesByIds(ids: Iterable<string | null | undefined>): Map<string, string> {
    const unique = [...new Set([...ids].filter((id): id is string => typeof id === "string" && id.length > 0))];
    const map = new Map<string, string>();
    if (unique.length === 0) return map;
    const chunkSize = 500;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const batch = unique.slice(i, i + chunkSize);
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT id, name FROM roles WHERE id IN (${marks})`)
        .all(...batch) as Array<{ id: string; name: string }>;
      for (const row of rows) map.set(row.id, row.name);
    }
    return map;
  }

  countRoles(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM roles").get() as { n: number };
    return row.n;
  }

  getRoleReferences(id: string): RoleReferencesDto {
    const templateRows = this.db.prepare(`
      SELECT ws.template_id, wt.name AS template_name, ws.id AS stage_id, ws.name AS stage_name, ws.position
      FROM workflow_stages ws
      JOIN workflow_templates wt ON wt.id = ws.template_id
      WHERE ws.role_id = ? AND ws.archived_at IS NULL
      ORDER BY wt.created_at ASC, ws.position ASC, ws.id ASC
    `).all(id) as Array<{
      template_id: string;
      template_name: string;
      stage_id: string;
      stage_name: string;
      position: number;
    }>;
    const taskRows = this.db.prepare(`
      SELECT ts.task_id, t.title AS task_title, t.status AS task_status, ts.id AS stage_id, ts.name AS stage_name, ts.position
      FROM task_stages ts
      JOIN tasks t ON t.id = ts.task_id
      WHERE ts.role_id = ? AND ts.archived_at IS NULL AND t.status NOT IN ('done', 'closed')
      ORDER BY t.created_at DESC, ts.position ASC, ts.id ASC
    `).all(id) as Array<{
      task_id: string;
      task_title: string;
      task_status: TaskStatus;
      stage_id: string;
      stage_name: string;
      position: number;
    }>;
    const templateStages: RoleTemplateStageReferenceDto[] = templateRows.map((row) => ({
      templateId: row.template_id,
      templateName: row.template_name,
      stageId: row.stage_id,
      stageName: row.stage_name,
      position: row.position,
    }));
    const activeTaskStages: RoleActiveTaskStageReferenceDto[] = taskRows.map((row) => ({
      taskId: row.task_id,
      taskTitle: row.task_title,
      taskStatus: row.task_status,
      stageId: row.stage_id,
      stageName: row.stage_name,
      position: row.position,
    }));
    return { roleId: id, templateStages, activeTaskStages };
  }

  insertRole(row: Omit<RoleRow, "template_stage_count" | "active_task_stage_count">): void {
    this.db.prepare(`
      INSERT INTO roles(id, name, name_key, description, system_prompt, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.name, row.name_key, row.description, row.system_prompt, row.version, row.created_at, row.updated_at);
  }

  updateRole(
    id: string,
    patch: { name: string; name_key: string; description: string; system_prompt: string; updated_at: string },
  ): void {
    this.db.prepare(`
      UPDATE roles
      SET name = ?, name_key = ?, description = ?, system_prompt = ?, version = version + 1, updated_at = ?
      WHERE id = ?
    `).run(patch.name, patch.name_key, patch.description, patch.system_prompt, patch.updated_at, id);
  }

  deleteRole(id: string): void {
    this.db.prepare("DELETE FROM roles WHERE id = ?").run(id);
  }
}

/** Verifies inside an active write transaction that every referenced role still exists. */
export function assertStageRoleIdsExistInTx(
  db: Database.Database,
  roleIds: Iterable<string | null | undefined>,
): void {
  const unique = [...new Set([...roleIds].filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (unique.length === 0) return;
  const stmt = db.prepare("SELECT 1 FROM roles WHERE id = ?");
  for (const id of unique) {
    if (!stmt.get(id)) throw httpError(400, "bad_role", "role.not_found");
  }
}
