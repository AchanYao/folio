import type Database from "better-sqlite3";
import type { StageKind, TimeoutEscalationMode } from "@shared/vocab.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import type { AdminAuditActor, AdminAuditStore } from "./audit.js";
import type { PromptTemplatesStore } from "./prompt-templates.js";
import { assertStageRoleIdsExistInTx } from "./roles.js";

export type TemplateAuditStage = {
  id: string;
  position: number;
  name: string;
  kind: string;
  prompt_template: string;
  auto_advance: number;
  isolate_workspace: number;
  model_candidates_json: string;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal: number;
  allow_agent_dispatch: number;
  timeout_seconds: number | null;
  timeout_escalation: string | null;
  host_weight: number | null;
  resource_claims_json: string;
  role_id: string | null;
  shared_prompt_id?: string | null;
  delay_seconds: number | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  connection_id: string | null;
  cwd: string | null;
};

export type TemplateAuditSide = {
  row: {
    name: string;
    description: string;
    catalog_connection_id: string | null;
    max_rejects: number;
    reject_limit_prompt: string;
    archive_agent_on_stage_deliver?: number;
    archive_workspace_on_workflow_complete?: number;
    reuse_stage_agent?: number;
  };
  stages: TemplateAuditStage[];
};

export type TemplateChangeAudit = {
  actor: AdminAuditActor;
  affected: (snapshot: { before: TemplateAuditSide | null; after: TemplateAuditSide }) => unknown;
};

type TemplateRef = { id: string; name: string };

type TemplateRuleRef = TemplateRef & { matchedRulesCount: number };

export type TemplateReferences = {
  projectDefaults: TemplateRef[];
  eventSourceDefaults: TemplateRef[];
  eventSourceRoutingRules: TemplateRuleRef[];
  unboundPreferenceTaskCount: number;
  boundTaskCount: number;
};

export type TemplateDeleteAudit = AdminAuditActor;

type TemplateDeleteAffected = {
  clearedProjects: TemplateRef[];
  clearedEventSourceDefaults: TemplateRef[];
  clearedEventSourceRoutingRules: Array<TemplateRef & { clearedRulesCount: number }>;
  unboundPreferenceTaskCount: number;
  boundTaskCount: number;
};

export type TemplateDeleteResult = {
  deleted: TemplateRef;
  affected: TemplateDeleteAffected;
  auditId: string;
};

export type TemplateDeleteRecord = TemplateDeleteResult & { createdAt: string };

export type TemplateReferencePreview = {
  template: TemplateRef;
  references: TemplateReferences;
};

export type WorkflowTemplateRow = {
  id: string;
  name: string;
  description: string;
  catalog_connection_id: string | null;
  max_rejects: number;
  reject_limit_prompt: string;
  archive_agent_on_stage_deliver: number;
  archive_workspace_on_workflow_complete: number;
  reuse_stage_agent: number;
  version: number;
  created_at: string;
  updated_at: string;
};

export type WorkflowStageSummaryRow = {
  id: string;
  position: number;
  name: string;
  kind: StageKind;
  isolate_workspace: number;
  auto_advance: number;
};

export type WorkflowStageRow = {
  id: string;
  template_id: string;
  position: number;
  name: string;
  kind: StageKind;
  prompt_template: string;
  connection_id: string | null;
  cwd: string | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  isolate_workspace: number;
  delay_seconds: number | null;
  timeout_seconds: number | null;
  timeout_escalation: TimeoutEscalationMode | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  auto_advance: number;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal: number;
  allow_agent_dispatch: number;
  host_weight: number | null;
  resource_claims_json: string;
  role_id: string | null;
  shared_prompt_id: string | null;
  shared_prompt_name?: string | null;
  shared_prompt_version?: number | null;
  created_at: string;
  updated_at: string;
};

export type WorkflowStageInput = {
  id?: string;
  position: number;
  name: string;
  kind: StageKind;
  prompt_template: string;
  connection_id: string | null;
  cwd: string | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  isolate_workspace: number;
  delay_seconds: number | null;
  timeout_seconds?: number | null;
  timeout_escalation?: TimeoutEscalationMode | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  auto_advance: number;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks?: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal?: number;
  allow_agent_dispatch?: number;
  host_weight?: number | null;
  resource_claims_json?: string;
  role_id?: string | null;
  shared_prompt_id?: string | null;
};

export const STAGE_CONFIG_COLUMNS = [
  "name", "kind", "prompt_template", "connection_id", "cwd", "provider", "mode_id", "thinking_option_id",
  "model_candidates_json", "isolate_workspace", "delay_seconds", "wait_until", "wait_until_time", "wait_timezone",
  "timeout_seconds", "timeout_escalation",
  "auto_advance", "default_reject_position", "allow_agent_edit_task", "allow_agent_spawn_tasks",
  "allow_agent_edit_future_stages", "allow_agent_submit_setup_proposal", "host_weight", "resource_claims_json",
  "allow_agent_dispatch", "role_id", "shared_prompt_id",
] as const satisfies readonly (keyof WorkflowStageInput & keyof WorkflowStageRow)[];

type WorkflowPolicyInput = Partial<Pick<WorkflowTemplateRow, "archive_agent_on_stage_deliver" | "archive_workspace_on_workflow_complete" | "reuse_stage_agent">>;
type WorkflowTemplateInsert = Omit<WorkflowTemplateRow, keyof WorkflowPolicyInput | "version"> & WorkflowPolicyInput & { version?: number };

const STANDARD_TEMPLATE_RESEED_FLOOR_KEY = "template.reseed_floor.tpl_standard_workflow";

/** Workflow templates and their stage definitions. */
export class TemplatesStore {
  constructor(
    private readonly db: Database.Database,
    private readonly audit: AdminAuditStore,
    private readonly prompts: PromptTemplatesStore,
  ) {}

  listWorkflowTemplates(): WorkflowTemplateRow[] {
    return this.db.prepare("SELECT * FROM workflow_templates ORDER BY created_at ASC").all() as WorkflowTemplateRow[];
  }

  getWorkflowTemplate(id: string): WorkflowTemplateRow | null {
    return (this.db.prepare("SELECT * FROM workflow_templates WHERE id = ?").get(id) as WorkflowTemplateRow | undefined) ?? null;
  }

  insertWorkflowTemplate(row: WorkflowTemplateInsert, stages?: WorkflowStageInput[], audit?: TemplateChangeAudit): void {
    const tx = this.db.transaction(() => {
      const version = row.version ?? 0;
      const archiveAgent = row.archive_agent_on_stage_deliver ?? 0;
      const archiveWorkspace = row.archive_workspace_on_workflow_complete ?? 0;
      const reuseStageAgent = row.reuse_stage_agent ?? 1;
      this.db
        .prepare(`INSERT INTO workflow_templates(id, name, description, catalog_connection_id, max_rejects, reject_limit_prompt, created_at, updated_at,
          archive_agent_on_stage_deliver, archive_workspace_on_workflow_complete, reuse_stage_agent, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.name, row.description, row.catalog_connection_id, row.max_rejects, row.reject_limit_prompt, row.created_at, row.updated_at,
          archiveAgent, archiveWorkspace, reuseStageAgent, version);
      if (stages) {
        assertStageRoleIdsExistInTx(this.db, stages.map((stage) => stage.role_id));
        this.insertWorkflowStageRows(row.id, stages, row.updated_at);
      }
      if (audit) {
        const storedRow = {
          ...row,
          archive_agent_on_stage_deliver: archiveAgent,
          archive_workspace_on_workflow_complete: archiveWorkspace,
          reuse_stage_agent: reuseStageAgent,
        };
        this.audit.insert("workflow_template.created", { id: row.id, name: row.name }, audit.actor, audit.affected({ before: null, after: { row: storedRow, stages: this.listWorkflowStages(row.id) } }), row.created_at);
      }
    });
    tx.immediate();
  }

  updateWorkflowTemplate(
    id: string,
    patch: {
      name?: string;
      description?: string;
      catalog_connection_id?: string | null;
      max_rejects?: number;
      reject_limit_prompt?: string;
      expected_version?: number;
      updated_at: string;
      stages?: WorkflowStageInput[] | null;
    } & WorkflowPolicyInput, audit?: TemplateChangeAudit): WorkflowTemplateRow | null {
    let saved: WorkflowTemplateRow | null = null;
    const tx = this.db.transaction(() => {
      const current = this.getWorkflowTemplate(id);
      if (!current) return;
      if (patch.expected_version !== undefined && current.version !== patch.expected_version) {
        throw httpError(409, "conflict", "template.version_conflict");
      }
      const beforeStages = audit ? this.listWorkflowStages(id) : null;
      // A second save, even with identical content within one millisecond, invalidates outstanding previews.
      const previous = Date.parse(current.updated_at);
      const timestamp = Date.parse(patch.updated_at) <= previous ? new Date(previous + 1).toISOString() : patch.updated_at;
      if (patch.stages != null) {
        assertStageRoleIdsExistInTx(this.db, patch.stages.map((stage) => stage.role_id));
        const retained = new Set<string>();
        const existing = this.listWorkflowStages(id);
        const existingIds = new Set(existing.map((stage) => stage.id));
        for (const stage of patch.stages) {
          if (stage.id === undefined) continue;
          if (!existingIds.has(stage.id) || retained.has(stage.id)) {
            throw httpError(400, "bad_stages", "store.stage_ids_invalid");
          }
          retained.add(stage.id);
        }
        // Keep tombstones so a deliberate remove/recreate is never mistaken for a legacy ID rotation.
        const remove = this.db.prepare("UPDATE workflow_stages SET archived_at = ? WHERE id = ?");
        for (const stage of existing) if (!retained.has(stage.id)) remove.run(timestamp, stage.id);
        this.insertWorkflowStageRows(id, patch.stages, timestamp, true);
      }
      this.db
        .prepare(`UPDATE workflow_templates SET name = ?, description = ?, catalog_connection_id = ?, max_rejects = ?, reject_limit_prompt = ?, updated_at = ?,
          archive_agent_on_stage_deliver = ?, archive_workspace_on_workflow_complete = ?, reuse_stage_agent = ?, version = version + 1 WHERE id = ?`)
        .run(
          patch.name === undefined ? current.name : patch.name,
          patch.description === undefined ? current.description : patch.description,
          patch.catalog_connection_id === undefined ? current.catalog_connection_id : patch.catalog_connection_id,
          patch.max_rejects ?? current.max_rejects,
          patch.reject_limit_prompt ?? current.reject_limit_prompt,
          timestamp,
          patch.archive_agent_on_stage_deliver ?? current.archive_agent_on_stage_deliver,
          patch.archive_workspace_on_workflow_complete ?? current.archive_workspace_on_workflow_complete,
          patch.reuse_stage_agent ?? current.reuse_stage_agent,
          id,
        );
      saved = this.getWorkflowTemplate(id);
      if (audit && beforeStages && saved) this.audit.insert("workflow_template.updated", { id, name: saved.name }, audit.actor, audit.affected({ before: { row: current, stages: beforeStages }, after: { row: saved, stages: this.listWorkflowStages(id) } }), timestamp);
    });
    tx.immediate();
    return saved;
  }

  previewWorkflowTemplateReferences(id: string): TemplateReferencePreview | null {
    const template = this.getWorkflowTemplate(id);
    if (!template) return null;
    return { template: { id: template.id, name: template.name }, references: this.templateReferences(id) };
  }

  // IMMEDIATE so two deletes serialize: the loser sees the row gone and writes no audit.
  deleteWorkflowTemplate(id: string, audit: TemplateDeleteAudit): TemplateDeleteRecord | null {
    const tx = this.db.transaction(() => {
      const current = this.getWorkflowTemplate(id);
      if (!current) return;
      const now = new Date().toISOString();
      const references = this.templateReferences(id);
      this.db.prepare("UPDATE projects SET default_template_id = NULL, version = version + 1, updated_at = ? WHERE default_template_id = ?").run(now, id);
      this.db.prepare("UPDATE event_sources SET default_template_id = NULL, updated_at = ? WHERE default_template_id = ?").run(now, id);
      const readRules = this.db.prepare("SELECT routing_rules_json FROM event_sources WHERE id = ?");
      const writeRules = this.db.prepare("UPDATE event_sources SET routing_rules_json = ?, updated_at = ? WHERE id = ?");
      for (const source of references.eventSourceRoutingRules) {
        const row = readRules.get(source.id) as { routing_rules_json: string } | undefined;
        if (!row) continue;
        const stripped = stripTemplateIdFromRules(row.routing_rules_json, id);
        if (!stripped) continue;
        writeRules.run(stripped.json, now, source.id);
      }
      if (id === STANDARD_TEMPLATE_ID) {
        const nextFloor = Math.max(this.readReseedFloor(STANDARD_TEMPLATE_RESEED_FLOOR_KEY), current.version + 1);
        this.db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(STANDARD_TEMPLATE_RESEED_FLOOR_KEY, String(nextFloor));
      }
      this.db.prepare("DELETE FROM workflow_templates WHERE id = ?").run(id);
      const affected = {
        clearedProjects: references.projectDefaults,
        clearedEventSourceDefaults: references.eventSourceDefaults,
        clearedEventSourceRoutingRules: references.eventSourceRoutingRules.map((source) => ({
          id: source.id,
          name: source.name,
          clearedRulesCount: source.matchedRulesCount,
        })),
        unboundPreferenceTaskCount: references.unboundPreferenceTaskCount,
        boundTaskCount: references.boundTaskCount,
      };
      const auditId = this.audit.insert("workflow_template.deleted", { id: current.id, name: current.name }, audit, affected, now);
      return { deleted: { id: current.id, name: current.name }, affected, auditId, createdAt: now };
    });
    return tx.immediate() ?? null;
  }

  private templateReferences(id: string): TemplateReferences {
    const projectDefaults = this.db.prepare(
      "SELECT id, name FROM projects WHERE default_template_id = ? ORDER BY id",
    ).all(id) as Array<{ id: string; name: string }>;
    const eventSourceDefaults = this.db.prepare(
      "SELECT id, name FROM event_sources WHERE default_template_id = ? ORDER BY id",
    ).all(id) as Array<{ id: string; name: string }>;
    const sources = this.db.prepare("SELECT id, name, routing_rules_json FROM event_sources ORDER BY id").all() as Array<{
      id: string;
      name: string;
      routing_rules_json: string;
    }>;
    const eventSourceRoutingRules = [];
    for (const source of sources) {
      const stripped = stripTemplateIdFromRules(source.routing_rules_json, id);
      if (!stripped) continue;
      eventSourceRoutingRules.push({ id: source.id, name: source.name, matchedRulesCount: stripped.cleared });
    }
    const unbound = this.db.prepare(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE template_id = ? AND status NOT IN ('done', 'closed')
         AND NOT EXISTS (SELECT 1 FROM task_stages WHERE task_id = tasks.id AND archived_at IS NULL)`,
    ).get(id) as { n: number };
    const bound = this.db.prepare(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE template_id = ?
         AND EXISTS (SELECT 1 FROM task_stages WHERE task_id = tasks.id AND archived_at IS NULL)`,
    ).get(id) as { n: number };
    return {
      projectDefaults,
      eventSourceDefaults,
      eventSourceRoutingRules,
      unboundPreferenceTaskCount: unbound.n,
      boundTaskCount: bound.n,
    };
  }

  listWorkflowStages(templateId: string): WorkflowStageRow[] {
    return this.db
      .prepare(`SELECT s.*, p.name AS shared_prompt_name, p.version AS shared_prompt_version FROM workflow_stages s
        LEFT JOIN prompt_templates p ON p.id = s.shared_prompt_id WHERE s.template_id = ? AND s.archived_at IS NULL ORDER BY s.position`)
      .all(templateId) as WorkflowStageRow[];
  }

  listAllActiveWorkflowStages(): Map<string, WorkflowStageRow[]> {
    const rows = this.db
      .prepare(`SELECT s.*, p.name AS shared_prompt_name, p.version AS shared_prompt_version FROM workflow_stages s
        LEFT JOIN prompt_templates p ON p.id = s.shared_prompt_id WHERE s.archived_at IS NULL ORDER BY s.template_id, s.position`)
      .all() as WorkflowStageRow[];
    const result = new Map<string, WorkflowStageRow[]>();
    for (const row of rows) {
      const list = result.get(row.template_id) ?? [];
      list.push(row);
      result.set(row.template_id, list);
    }
    return result;
  }

  listWorkflowStageSummaries(templateId: string): WorkflowStageSummaryRow[] {
    return this.db
      .prepare(
        `SELECT id, position, name, kind, isolate_workspace, auto_advance
         FROM workflow_stages
         WHERE archived_at IS NULL AND template_id = ?
         ORDER BY position ASC`,
      )
      .all(templateId) as WorkflowStageSummaryRow[];
  }

  listProjectDefaultTemplateStageSummaries(): Map<string, WorkflowStageSummaryRow[]> {
    const rows = this.db
      .prepare(
        `SELECT ws.id, ws.template_id, ws.position, ws.name, ws.kind, ws.isolate_workspace, ws.auto_advance
         FROM workflow_stages ws
         WHERE ws.archived_at IS NULL
           AND ws.template_id IN (
             SELECT DISTINCT default_template_id FROM projects WHERE default_template_id IS NOT NULL
           )
         ORDER BY ws.template_id ASC, ws.position ASC`,
      )
      .all() as Array<WorkflowStageSummaryRow & { template_id: string }>;
    const result = new Map<string, WorkflowStageSummaryRow[]>();
    for (const row of rows) {
      const list = result.get(row.template_id) ?? [];
      list.push({
        id: row.id,
        position: row.position,
        name: row.name,
        kind: row.kind,
        isolate_workspace: row.isolate_workspace,
        auto_advance: row.auto_advance,
      });
      result.set(row.template_id, list);
    }
    return result;
  }

  listRemovedWorkflowStageIds(templateId: string): string[] {
    return (this.db.prepare("SELECT id FROM workflow_stages WHERE template_id = ? AND archived_at IS NOT NULL ORDER BY id")
      .all(templateId) as { id: string }[]).map(({ id }) => id);
  }

  insertWorkflowTemplateIfAbsent(row: WorkflowTemplateInsert, stages: WorkflowStageInput[]): boolean {
    let created = false;
    const tx = this.db.transaction(() => {
      const floor = row.id === STANDARD_TEMPLATE_ID ? this.readReseedFloor(STANDARD_TEMPLATE_RESEED_FLOOR_KEY) : 0;
      const version = Math.max(row.version ?? 0, floor);
      const info = this.db
        .prepare(`INSERT OR IGNORE INTO workflow_templates(id, name, description, catalog_connection_id, max_rejects, reject_limit_prompt,
          archive_agent_on_stage_deliver, archive_workspace_on_workflow_complete, reuse_stage_agent, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.name, row.description, row.catalog_connection_id, row.max_rejects, row.reject_limit_prompt,
          row.archive_agent_on_stage_deliver ?? 0, row.archive_workspace_on_workflow_complete ?? 0, row.reuse_stage_agent ?? 1, version, row.created_at, row.updated_at);
      if (info.changes !== 1) return;
      this.insertWorkflowStageRows(row.id, stages, row.updated_at);
      created = true;
    });
    tx.immediate();
    return created;
  }

  private readReseedFloor(key: string): number {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    if (!row || !/^\d+$/.test(row.value)) return 0;
    const parsed = Number(row.value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  private insertWorkflowStageRows(templateId: string, stages: WorkflowStageInput[], timestamp: string, preserveIds = false): void {
    const columns = ["position", ...STAGE_CONFIG_COLUMNS];
    const insert = this.db.prepare(
      `INSERT INTO workflow_stages(id, template_id, ${columns.join(", ")}, created_at, updated_at)
       VALUES (@id, @templateId, ${columns.map((column) => `@${column}`).join(", ")}, @timestamp, @timestamp)
       ON CONFLICT(id) DO UPDATE SET ${columns.map((column) => `${column} = excluded.${column}`).join(", ")}, updated_at = excluded.updated_at`,
    );
    for (const stage of stages) {
      this.prompts.snapshot(stage);
      insert.run({ ...stage, allow_agent_spawn_tasks: stage.allow_agent_spawn_tasks ?? 0, timeout_seconds: stage.timeout_seconds ?? null, timeout_escalation: stage.timeout_escalation ?? null,
        host_weight: stage.host_weight ?? null, resource_claims_json: stage.resource_claims_json ?? "[]",
        allow_agent_submit_setup_proposal: stage.allow_agent_submit_setup_proposal ?? 0,
        allow_agent_dispatch: stage.allow_agent_dispatch ?? 0,
        role_id: stage.role_id ?? null, shared_prompt_id: stage.shared_prompt_id ?? null,
        id: (preserveIds ? stage.id : undefined) ?? newId("stg"), templateId, timestamp });
    }
  }
}

// Malformed JSON is left untouched so one bad row cannot abort the delete.
function stripTemplateIdFromRules(raw: string, templateId: string): { json: string; cleared: number } | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  let cleared = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.templateId === templateId) {
      delete record.templateId;
      cleared += 1;
    }
  }
  if (cleared === 0) return null;
  return { json: JSON.stringify(value), cleared };
}

export const STANDARD_TEMPLATE_ID = "tpl_standard_workflow";
const STANDARD_TEMPLATE_NAME = "标准研发流程";

export function seedStandardWorkflowTemplate(templates: TemplatesStore): { id: string; created: boolean } {
  const now = new Date().toISOString();
  const review = modelPool(["omp/viate/gpt-6.2-sol", "omp/viate/grok-4.7"]);
  const build = modelPool(["omp/viate/grok-4.7", "omp/cursor/grok-4.7", "codex/gpt-6.1-sol"]);
  const created = templates.insertWorkflowTemplateIfAbsent(
    {
      id: STANDARD_TEMPLATE_ID,
      name: STANDARD_TEMPLATE_NAME,
      description: "需求澄清、方案设计、开发实现、独立审查、人工验收。",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      reuse_stage_agent: 1,
      created_at: now,
      updated_at: now,
    },
    [
      standardStage(0, "需求澄清", "agent", review, null, "先在 Paseo 里和人确认需求口径，达成一致后再交付。"),
      standardStage(1, "方案设计", "agent", build),
      standardStage(2, "开发实现", "agent", build),
      standardStage(3, "独立审查", "agent", review, 2),
      standardStage(4, "人工验收", "human_only", "[]"),
    ],
  );
  return { id: STANDARD_TEMPLATE_ID, created };
}

function modelPool(providers: string[]): string {
  return JSON.stringify(providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })));
}

function standardStage(
  position: number,
  name: string,
  kind: StageKind,
  modelCandidatesJson: string,
  defaultRejectPosition: number | null = null,
  promptTemplate = "",
): WorkflowStageInput {
  const parsed = JSON.parse(modelCandidatesJson) as Array<{ provider?: string }>;
  return {
    position,
    name,
    kind,
    prompt_template: promptTemplate,
    connection_id: null,
    cwd: null,
    provider: parsed[0]?.provider ?? null,
    mode_id: null,
    thinking_option_id: null,
    model_candidates_json: modelCandidatesJson,
    isolate_workspace: 0,
    delay_seconds: null,
    wait_until: null,
    wait_until_time: null,
    wait_timezone: null,
    auto_advance: 1,
    default_reject_position: defaultRejectPosition,
    allow_agent_edit_task: 0,
    allow_agent_spawn_tasks: 0,
    allow_agent_edit_future_stages: 0,
  };
}
