import type Database from "better-sqlite3";
import type { PromptTaskReference, PromptTemplateReferencesDto, PromptWorkflowReference } from "@shared/dto/prompt-template.js";
import { effectiveStagePromptLength, STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt.js";
import type { StageKind } from "@shared/vocab.js";
import { httpError } from "../errors.js";

export const SHARED_PROMPT_SNAPSHOT_COLUMNS = ["shared_prompt_name", "shared_prompt_version", "shared_prompt_content"] as const;
export type SharedPromptSnapshot = { shared_prompt_id: string | null; shared_prompt_name: string | null; shared_prompt_version: number | null; shared_prompt_content: string | null };
export type PromptTemplateRow = {
  id: string; name: string; name_key: string; description: string; content: string;
  version: number; created_at: string; updated_at: string;
};
type Counts = { workflowStageCount: number; openTaskStageCount: number; outdatedTaskStageCount: number };
type WorkflowReference = PromptWorkflowReference & { localPrompt: string; allow_agent_dispatch: number; allow_agent_submit_setup_proposal: number };
type StageBinding = { shared_prompt_id?: string | null; kind: StageKind; prompt_template: string };

const EMPTY_SNAPSHOT: SharedPromptSnapshot = { shared_prompt_id: null, shared_prompt_name: null, shared_prompt_version: null, shared_prompt_content: null };
const COUNTS_SELECT = `SELECT p.*, COALESCE(w.n, 0) AS workflowStageCount,
  COALESCE(a.n, 0) AS openTaskStageCount, COALESCE(a.outdated, 0) AS outdatedTaskStageCount
  FROM prompt_templates p
  LEFT JOIN (
    SELECT shared_prompt_id, COUNT(*) AS n FROM workflow_stages
    WHERE shared_prompt_id IS NOT NULL AND archived_at IS NULL GROUP BY shared_prompt_id
  ) w ON w.shared_prompt_id = p.id
  LEFT JOIN (
    SELECT s.shared_prompt_id, COUNT(*) AS n, SUM(s.shared_prompt_version < latest.version) AS outdated
    FROM task_stages s JOIN tasks t ON t.id = s.task_id JOIN prompt_templates latest ON latest.id = s.shared_prompt_id
    WHERE s.shared_prompt_id IS NOT NULL AND s.archived_at IS NULL AND t.status NOT IN ('done', 'closed')
    GROUP BY s.shared_prompt_id
  ) a ON a.shared_prompt_id = p.id`;

export class PromptTemplatesStore {
  constructor(private readonly db: Database.Database) {}

  list(): (PromptTemplateRow & Counts)[] {
    return this.db.prepare(`${COUNTS_SELECT} ORDER BY p.created_at, p.id`).all() as (PromptTemplateRow & Counts)[];
  }

  getWithCounts(id: string): (PromptTemplateRow & Counts) | undefined {
    return this.db.prepare(`${COUNTS_SELECT} WHERE p.id = ?`).get(id) as (PromptTemplateRow & Counts) | undefined;
  }

  get(id: string): PromptTemplateRow | undefined {
    return this.db.prepare("SELECT * FROM prompt_templates WHERE id = ?").get(id) as PromptTemplateRow | undefined;
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM prompt_templates").get() as { n: number }).n;
  }

  hasName(key: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM prompt_templates WHERE name_key = ?").get(key));
  }

  insert(row: PromptTemplateRow): void {
    this.db.prepare(`INSERT INTO prompt_templates (id, name, name_key, description, content, version, created_at, updated_at)
      VALUES (@id, @name, @name_key, @description, @content, @version, @created_at, @updated_at)`).run(row);
  }

  update(row: PromptTemplateRow): void {
    this.db.prepare(`UPDATE prompt_templates SET name = @name, name_key = @name_key, description = @description,
      content = @content, version = @version, updated_at = @updated_at WHERE id = @id`).run(row);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM prompt_templates WHERE id = ?").run(id);
  }

  workflowBindings(id: string, includeLocal: true): Iterable<WorkflowReference>;
  workflowBindings(id: string, includeLocal?: false): Iterable<PromptWorkflowReference>;
  workflowBindings(id: string, includeLocal = false): Iterable<PromptWorkflowReference> {
    return this.db.prepare(`SELECT w.template_id AS templateId, t.name AS templateName, w.id AS stageId,
      w.name AS stageName, w.position${includeLocal ? ", w.prompt_template AS localPrompt, w.allow_agent_dispatch, w.allow_agent_submit_setup_proposal" : ""}
      FROM workflow_stages w JOIN workflow_templates t ON t.id = w.template_id
      WHERE w.shared_prompt_id = ? AND w.archived_at IS NULL ORDER BY t.created_at, w.position, w.id`).iterate(id) as Iterable<PromptWorkflowReference>;
  }

  references(id: string, version: number): PromptTemplateReferencesDto {
    const rows = this.db.prepare(`SELECT s.task_id AS taskId, t.title AS taskTitle, t.status AS taskStatus,
      s.id AS stageId, s.name AS stageName, s.position, s.shared_prompt_version AS sharedPromptVersion
      FROM task_stages s JOIN tasks t ON t.id = s.task_id
      WHERE s.shared_prompt_id = ? AND s.archived_at IS NULL AND t.status NOT IN ('done', 'closed')
      ORDER BY t.created_at DESC, s.position, s.id`).all(id) as Omit<PromptTaskReference, "outdated">[];
    return {
      promptTemplateId: id,
      workflowStages: [...this.workflowBindings(id)],
      openTaskStages: rows.map((row) => ({ ...row, outdated: row.sharedPromptVersion < version })),
    };
  }

  snapshot(stage: StageBinding): SharedPromptSnapshot {
    if (!stage.shared_prompt_id) {
      assertLocalStagePromptLength(stage.prompt_template, false);
      return EMPTY_SNAPSHOT;
    }
    if (stage.kind !== "agent") throw httpError(400, "bad_field", "stage_config.shared_prompt_agent_only");
    const row = this.get(stage.shared_prompt_id);
    if (!row) throw httpError(400, "bad_prompt_template", "prompt_template.not_found");
    assertPromptLength(row.content, stage.prompt_template);
    return { shared_prompt_id: row.id, shared_prompt_name: row.name, shared_prompt_version: row.version, shared_prompt_content: row.content };
  }
}

export function assertPromptLength(shared: string | null, local: string): void {
  assertLocalStagePromptLength(local, shared !== null);
  if (shared !== null && effectiveStagePromptLength(shared, local) > STAGE_PROMPT_MAX_LENGTH) {
    throw httpError(400, "prompt_too_long", "prompt_template.combined_too_long");
  }
}

export function assertLocalStagePromptLength(local: string, bound: boolean | undefined): void {
  if (local.length <= STAGE_PROMPT_MAX_LENGTH) return;
  if (bound !== false && local.trim()) {
    // A patch with no explicit binding must classify this inside the write transaction.
    if (bound === undefined) return;
    throw httpError(400, "prompt_too_long", "prompt_template.combined_too_long");
  }
  throw httpError(400, "bad_field", "patch.text_length", { label: "阶段说明" });
}
