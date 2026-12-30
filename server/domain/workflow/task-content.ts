import { newId } from "../../crypto.js";
import { httpError } from "../../errors.js";
import { publishComment } from "../../events/bus.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { OPEN_RUN_STATUS } from "./rules.js";
import { rejectRetiredResourceFields } from "../resource-pools/settings.js";
import { redactWebhookRunWrite } from "../webhook-run-write.js";

// A stage token editing the task body. The permission gate, the diff, the audit
// comment and the activity row are all one transaction; the comment is published
// after it commits. Nothing here decides whether a run is pointed at the task —
// that stays with the token row and the task's current_run_id.

export type TaskContentHost = { stamp(): string };

export type TaskContentDeps = { store: FolioStore; host: TaskContentHost };

export class TaskContent {
  constructor(private readonly deps: TaskContentDeps) {}

  async updateTaskContentByRun(
    actor: { taskId: string; stageRunId: string; tokenId: string; name: string },
    body: Record<string, unknown>,
  ): Promise<{ task: TaskRow; changedFields: string[]; revisionCommentId: string }> {
    rejectRetiredResourceFields(body);
    const store = this.deps.store;
    if (Object.hasOwn(body, "templateId")) {
      throw httpError(403, "forbidden", "workflow.content_template_forbidden");
    }
    if (Object.hasOwn(body, "taskTypeId")) {
      throw httpError(403, "forbidden_field", "workflow.content_forbidden_fields", { fields: "taskTypeId" });
    }
    const access = this.assertRunCanEditContent(actor);
    const parsed = parseRunContentEdit(redactTaskContentInput(store, access.run, body));
    const current = access.task;
    if (changedContent(current, parsed).length === 0) {
      throw httpError(400, "no_change", "workflow.content_no_change");
    }
    const saved = store.transaction(() => {
      const fresh = this.assertRunCanEditContent(actor);
      const changed = changedContent(fresh.task, parsed);
      if (changed.length === 0) throw httpError(400, "no_change", "workflow.content_no_change");
      const now = this.deps.host.stamp();
      const webhookRun = fresh.run.driver_type === "webhook" ? fresh.run : null;
      const trailChanges = webhookRun
        ? changed.map((item) => ({ ...item, before: redactWebhookRunWrite(store, webhookRun, item.before) }))
        : changed;
      const patch: { title?: string; description?: string; acceptance_criteria?: string; updated_at: string } = { updated_at: now };
      for (const item of changed) patch[item.column] = item.after;
      store.tasks.updateTask(fresh.task.id, patch);
      const comment = {
        id: newId("cmt"),
        task_id: fresh.task.id,
        stage_run_id: fresh.run.id,
        actor_type: "agent" as const,
        actor_name: actor.name,
        body: contentTrail(parsed.reason, actor.name, fresh.stage.name, fresh.run.attempt, now, trailChanges),
        created_at: now,
      };
      store.collaboration.insertComment(comment);
      store.collaboration.insertActivity({
        id: newId("act"),
        task_id: fresh.task.id,
        actor_type: "agent",
        actor_name: actor.name,
        kind: "task_content_updated",
        body: `修改了需求正文（${changed.map((item) => item.label).join("、")}）：${parsed.reason}`,
        created_at: now,
      });
      const task = store.tasks.getTask(fresh.task.id);
      if (!task) throw httpError(404, "not_found", "task.not_found");
      return { task, comment, changedFields: changed.map((item) => item.key) };
    });
    publishComment(saved.comment);
    return { task: saved.task, changedFields: saved.changedFields, revisionCommentId: saved.comment.id };
  }

  private assertRunCanEditContent(actor: { taskId: string; stageRunId: string; tokenId: string }): { task: TaskRow; run: StageRunRow; stage: TaskStageRow } {
    const store = this.deps.store;
    const token = store.auth.getRunToken(actor.tokenId);
    const task = store.tasks.getTask(actor.taskId);
    const run = store.runs.getStageRun(actor.stageRunId);
    const open = run != null && OPEN_RUN_STATUS[run.status] === true;
    if (
      !token
      || token.revoked_at !== null
      || token.task_id !== actor.taskId
      || token.stage_run_id !== actor.stageRunId
      || !task
      || !run
      || run.task_id !== actor.taskId
      || task.current_run_id !== run.id
    ) {
      throw httpError(401, "agent_auth", "agent.token_invalid");
    }
    if (!open) throw httpError(409, "not_active", "workflow.run_ended");
    if (task.status === "done" || task.workflow_state === "completed") {
      throw httpError(409, "already_done", "workflow.content_task_done");
    }
    const stage = store.workflow.getTaskStage(run.task_stage_id);
    if (!stage || stage.task_id !== task.id) throw httpError(401, "agent_auth", "agent.token_invalid");
    if (stage.allow_agent_edit_task !== 1) {
      throw httpError(403, "agent_edit_task_disabled", "workflow.content_edit_disabled");
    }
    return { task, run, stage };
  }
}

function redactTaskContentInput(store: FolioStore, run: StageRunRow, body: Record<string, unknown>): Record<string, unknown> {
  if (run.driver_type !== "webhook") return body;
  const selected: Record<string, unknown> = {};
  for (const key of ["title", "description", "acceptanceCriteria", "reason"]) {
    if (typeof body[key] === "string") selected[key] = body[key];
  }
  if (Object.keys(selected).length === 0) return body;
  return { ...body, ...redactWebhookRunWrite(store, run, selected) };
}

const CONTENT_FIELDS = [
  { key: "title", column: "title", label: "标题", min: 1, max: 160 },
  { key: "description", column: "description", label: "说明", min: 0, max: 20000 },
  { key: "acceptanceCriteria", column: "acceptance_criteria", label: "验收标准", min: 0, max: 4000 },
] as const;

const CONTENT_KEYS: Record<string, true> = {
  title: true,
  description: true,
  acceptanceCriteria: true,
  reason: true,
};

type ContentColumn = (typeof CONTENT_FIELDS)[number]["column"];

type ParsedContentEdit = {
  reason: string;
  values: Partial<Record<ContentColumn, string>>;
  provided: Array<(typeof CONTENT_FIELDS)[number]>;
};

type ContentChange = {
  key: (typeof CONTENT_FIELDS)[number]["key"];
  column: ContentColumn;
  label: string;
  before: string;
  after: string;
};

function parseRunContentEdit(body: Record<string, unknown>): ParsedContentEdit {
  const illegal = Object.keys(body).filter((key) => CONTENT_KEYS[key] !== true);
  if (illegal.length > 0) throw httpError(403, "forbidden_field", "workflow.content_forbidden_fields", { fields: illegal.join("、") });
  if (!Object.hasOwn(body, "reason") || typeof body.reason !== "string" || body.reason.trim().length === 0) {
    throw httpError(400, "bad_field", "workflow.change_reason_required");
  }
  const reason = body.reason.trim();
  if (reason.length > 2000) throw httpError(400, "bad_field", "workflow.change_reason_too_long");
  const provided = CONTENT_FIELDS.filter((field) => Object.hasOwn(body, field.key) && body[field.key] !== undefined);
  if (provided.length === 0) {
    throw httpError(400, "bad_field", "workflow.change_field_required");
  }
  const values: ParsedContentEdit["values"] = {};
  for (const field of provided) {
    const value = body[field.key];
    if (typeof value !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label: field.label });
    const trimmed = value.trim();
    if (trimmed.length < field.min) throw httpError(400, "bad_field", "field.required", { label: field.label });
    if (trimmed.length > field.max) throw httpError(400, "bad_field", "field.too_long", { label: field.label });
    values[field.column] = trimmed;
  }
  return { reason, values, provided };
}

function changedContent(task: TaskRow, parsed: ParsedContentEdit): ContentChange[] {
  return parsed.provided.flatMap((field) => {
    const after = parsed.values[field.column] ?? "";
    const before = task[field.column];
    if (before === after) return [];
    return [{ key: field.key, column: field.column, label: field.label, before, after }];
  });
}

function contentTrail(reason: string, actorName: string, stageName: string, attempt: number, now: string, changed: ContentChange[]): string {
  const sections = changed.map((item) => `【${item.label}】\n改前：\n${item.before.length === 0 ? "（空）" : item.before}\n改后：\n${item.after.length === 0 ? "（空）" : item.after}`);
  return [
    `[需求正文变更] 原因：${reason}`,
    `操作者：${actorName}（阶段：${stageName} #${attempt}） · 时间：${now}`,
    "",
    sections.join("\n\n"),
  ].join("\n");
}