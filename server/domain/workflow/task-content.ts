import { newId } from "../../crypto.js";
import { HttpError } from "../../errors.js";
import { publishComment } from "../../events/bus.js";
import type { DeskStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { OPEN_RUN_STATUS } from "./rules.js";

// A stage token editing the task body. The permission gate, the diff, the audit
// comment and the activity row are all one transaction; the comment is published
// after it commits. Nothing here decides whether a run is pointed at the task —
// that stays with the token row and the task's current_run_id.

export type TaskContentHost = { stamp(): string };

export type TaskContentDeps = { store: DeskStore; host: TaskContentHost };

export class TaskContent {
  constructor(private readonly deps: TaskContentDeps) {}

  async updateTaskContentByRun(
    actor: { taskId: string; stageRunId: string; tokenId: string; name: string },
    body: Record<string, unknown>,
  ): Promise<{ task: TaskRow; changedFields: string[]; revisionCommentId: string }> {
    const store = this.deps.store;
    if (Object.hasOwn(body, "templateId")) {
      throw new HttpError(403, "forbidden", "阶段令牌不能修改流程模板。", undefined, "Stage tokens cannot change the workflow template.");
    }
    this.assertRunCanEditContent(actor);
    const parsed = parseRunContentEdit(body);
    const current = store.tasks.getTask(actor.taskId);
    if (!current) throw new HttpError(404, "not_found", "任务不存在。");
    if (changedContent(current, parsed).length === 0) {
      throw new HttpError(400, "no_change", "提交的内容与当前任务正文一致，未产生变更。");
    }
    const saved = store.transaction(() => {
      const fresh = this.assertRunCanEditContent(actor);
      const changed = changedContent(fresh.task, parsed);
      if (changed.length === 0) throw new HttpError(400, "no_change", "提交的内容与当前任务正文一致，未产生变更。");
      const now = this.deps.host.stamp();
      const patch: { title?: string; description?: string; acceptance_criteria?: string; updated_at: string } = { updated_at: now };
      for (const item of changed) patch[item.column] = item.after;
      store.tasks.updateTask(fresh.task.id, patch);
      const comment = {
        id: newId("cmt"),
        task_id: fresh.task.id,
        stage_run_id: fresh.run.id,
        actor_type: "agent" as const,
        actor_name: actor.name,
        body: contentTrail(parsed.reason, actor.name, fresh.stage.name, fresh.run.attempt, now, changed),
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
      if (!task) throw new HttpError(404, "not_found", "任务不存在。");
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
      throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
    }
    if (!open) throw new HttpError(409, "not_active", "这次运行已经结束。");
    if (task.status === "done" || task.workflow_state === "completed") {
      throw new HttpError(409, "already_done", "任务已完成，不能再改需求正文。");
    }
    const stage = store.workflow.getTaskStage(run.task_stage_id);
    if (!stage || stage.task_id !== task.id) throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
    if (stage.allow_agent_edit_task !== 1) {
      throw new HttpError(403, "agent_edit_task_disabled", "当前阶段未开启允许 Agent 编辑任务需求正文的权限。");
    }
    return { task, run, stage };
  }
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
  if (illegal.length > 0) throw new HttpError(403, "forbidden_field", `不能修改字段：${illegal.join("、")}。`);
  if (!Object.hasOwn(body, "reason") || typeof body.reason !== "string" || body.reason.trim().length === 0) {
    throw new HttpError(400, "bad_field", "变更原因不能为空。");
  }
  const reason = body.reason.trim();
  if (reason.length > 2000) throw new HttpError(400, "bad_field", "变更原因太长。");
  const provided = CONTENT_FIELDS.filter((field) => Object.hasOwn(body, field.key) && body[field.key] !== undefined);
  if (provided.length === 0) {
    throw new HttpError(400, "bad_field", "至少需要提供一个要修改的字段（title、description 或 acceptanceCriteria）。");
  }
  const values: ParsedContentEdit["values"] = {};
  for (const field of provided) {
    const value = body[field.key];
    if (typeof value !== "string") throw new HttpError(400, "bad_field", `${field.label}需要是文字。`);
    const trimmed = value.trim();
    if (trimmed.length < field.min) throw new HttpError(400, "bad_field", `${field.label}不能为空。`);
    if (trimmed.length > field.max) throw new HttpError(400, "bad_field", `${field.label}太长。`);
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