import { newId } from "../crypto.js";
import type { DeskStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { TaskRow } from "../store/tasks.js";
import { HttpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import { buildTaskRow } from "./tasks/factory.js";

const MAX_CHILDREN = 20;

type ChildTaskSpec = {
  title: string;
  description: string;
  templateId: string | null;
  waitForCompletion: boolean;
};

export function parseChildTaskBody(body: Record<string, unknown>, parentProjectId: string): { autoStart: boolean; tasks: ChildTaskSpec[] } {
  if (body.projectId !== undefined && body.projectId !== parentProjectId) {
    throw new HttpError(403, "cross_project", "子任务必须属于当前项目。", undefined, "Child tasks must stay in the current project.");
  }
  const raw = body.tasks;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CHILDREN) {
    throw new HttpError(400, "bad_field", "一次最多创建 20 个子任务。", undefined, "Create at most 20 child tasks at a time.");
  }
  const autoStart = body.autoStart === undefined ? true : body.autoStart;
  if (typeof autoStart !== "boolean") {
    throw new HttpError(400, "bad_field", "autoStart 必须是布尔值。", undefined, "autoStart must be a boolean.");
  }
  return { autoStart, tasks: raw.map((item) => parseChild(item, parentProjectId)) };
}

export function insertSpawnedChildren(
  store: DeskStore,
  parent: TaskRow,
  stage: TaskStageRow,
  stageRunId: string,
  actorName: string,
  tasks: ChildTaskSpec[],
  secrets: readonly string[],
  at: string,
): { ids: string[]; commentId: string } {
  const project = store.tasks.getProject(parent.project_id);
  if (!project) throw new HttpError(404, "not_found", "项目不存在。");
  const ids: string[] = [];
  for (const spec of tasks) {
    const templateId = spec.templateId ?? project.default_template_id;
    if (!templateId) {
      throw new HttpError(400, "no_template", "子任务没有可用流程模板。", undefined, "A child task needs a workflow template.");
    }
    store.workflow.requireTaskTemplate(templateId);
    const id = newId("tsk");
    store.tasks.insertTask(buildTaskRow({
      id,
      project_id: parent.project_id,
      title: spec.title,
      description: redactSensitiveText(spec.description, secrets),
      owner_type: parent.owner_type,
      owner_name: parent.owner_name,
      owner_agent_key: parent.owner_agent_key,
      reviewer_name: parent.reviewer_name,
      template_id: templateId,
      created_at: at,
      updated_at: at,
    }));
    store.workflow.bindTaskTemplate(id, templateId, at);
    store.tasks.insertTaskLink({
      id: newId("lnk"),
      source_task_id: parent.id,
      target_task_id: id,
      relation: "parent_of",
      unlock_stage_id: null,
      created_by: actorName,
      created_at: at,
    });
    if (spec.waitForCompletion) {
      store.tasks.insertTaskLink({
        id: newId("lnk"),
        source_task_id: id,
        target_task_id: parent.id,
        relation: "blocks",
        unlock_stage_id: null,
        created_by: actorName,
        created_at: at,
      });
    }
    store.runs.insertRunChild(stageRunId, id, at);
    ids.push(id);
  }
  const body = redactSensitiveText(`阶段「${stage.name}」创建了子任务：${ids.join("、")}。`, secrets);
  const commentId = newId("cmt");
  store.collaboration.insertComment({
    id: commentId,
    task_id: parent.id,
    stage_run_id: stageRunId,
    actor_type: "agent",
    actor_name: actorName,
    body,
    created_at: at,
  });
  return { ids, commentId };
}

function parseChild(value: unknown, parentProjectId: string): ChildTaskSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "bad_field", "子任务格式不对。", undefined, "A child task is malformed.");
  }
  const record = value as Record<string, unknown>;
  if (record.projectId !== undefined && record.projectId !== parentProjectId) {
    throw new HttpError(403, "cross_project", "子任务必须属于当前项目。", undefined, "Child tasks must stay in the current project.");
  }
  const title = record.title;
  if (typeof title !== "string" || !title.trim() || title.trim().length > 160) {
    throw new HttpError(400, "bad_field", "子任务标题需要 1 到 160 个字符。", undefined, "A child task title must be 1 to 160 characters.");
  }
  const description = record.description === undefined ? "" : record.description;
  if (typeof description !== "string" || description.length > 20000) {
    throw new HttpError(400, "bad_field", "子任务说明太长。", undefined, "The child task description is too long.");
  }
  const templateId = record.templateId == null || record.templateId === "" ? null : record.templateId;
  if (templateId !== null && (typeof templateId !== "string" || templateId.length > 80)) {
    throw new HttpError(400, "bad_field", "子任务模板不正确。", undefined, "The child task template is invalid.");
  }
  const waitForCompletion = record.waitForCompletion === undefined ? true : record.waitForCompletion;
  if (typeof waitForCompletion !== "boolean") {
    throw new HttpError(400, "bad_field", "waitForCompletion 必须是布尔值。", undefined, "waitForCompletion must be a boolean.");
  }
  return { title: title.trim(), description, templateId, waitForCompletion };
}
