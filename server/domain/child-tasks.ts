import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { TaskRow } from "../store/tasks.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { assertProjectActive } from "../default-project.js";
import { httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import { stageEnvIssuesError } from "../stage-env.js";
import { buildTaskRow } from "./tasks/factory.js";
import { buildDirectRunStageInput, directRunStageEnvError, hasProjectDirectRunEnv, projectDefaultModelCandidates, projectUsesWebhook } from "./project-direct-run.js";
import { rejectRetiredResourceFields } from "./resource-pools/settings.js";
import { assertPendingStagesEnv, projectEnvStages } from "./stage-env-validation.js";

const MAX_CHILDREN = 20;

type ChildTaskSpec = {
  title: string;
  description: string;
  templateId: string | null;
  waitForCompletion: boolean;
};

export function parseChildTaskBody(body: Record<string, unknown>, parentProjectId: string): { autoStart: boolean; tasks: ChildTaskSpec[] } {
  rejectRetiredResourceFields(body);
  if (body.creationWatchIntent !== undefined) {
    throw httpError(400, "bad_field", "agent.session_watch_creation_intent_forbidden");
  }
  if (body.projectId !== undefined && body.projectId !== parentProjectId) {
    throw httpError(403, "cross_project", "task_event.child_cross_project");
  }
  const raw = body.tasks;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CHILDREN) {
    throw httpError(400, "bad_field", "task_event.child_limit");
  }
  const autoStart = body.autoStart === undefined ? true : body.autoStart;
  if (typeof autoStart !== "boolean") {
    throw httpError(400, "bad_field", "task_event.child_autostart_boolean");
  }
  return { autoStart, tasks: raw.map((item) => parseChild(item, parentProjectId)) };
}

export function insertSpawnedChildren(
  store: FolioStore,
  parent: TaskRow,
  stage: TaskStageRow,
  stageRunId: string,
  actorName: string,
  tasks: ChildTaskSpec[],
  secrets: readonly string[],
  at: string,
  autoModels: readonly ModelCandidate[] = [],
  options?: { autoStart?: boolean; descriptionRedacted?: boolean },
): { ids: string[]; commentId: string } {
  const project = store.tasks.getProject(parent.project_id);
  if (!project) throw httpError(404, "not_found", "project.not_found");
  assertProjectActive(project);
  const autoStart = options?.autoStart === true;
  const resolved = tasks.map((spec) => {
    const templateId = spec.templateId ?? project.default_template_id;
    const directRun = !templateId && hasProjectDirectRunEnv(store, project);
    if (!templateId && !directRun) {
      throw httpError(400, "no_template", "task_event.child_template_missing");
    }
    const directCandidates = directRun
      ? (projectDefaultModelCandidates(project).length > 0 ? projectDefaultModelCandidates(project) : autoModels)
      : [];
    if (directRun && directCandidates.length === 0 && !projectUsesWebhook(store, project)) {
      throw autoStart
        ? stageEnvIssuesError([{ position: 0, name: "执行", gaps: ["model"], childTitle: spec.title }])
        : directRunStageEnvError(["model"]);
    }
    const templateStages = templateId ? store.workflow.requireTaskTemplate(templateId).stages : null;
    if (autoStart && templateStages) {
      assertPendingStagesEnv(store, null, project, projectEnvStages(templateStages, 0), [], { childTitle: spec.title });
    }
    return { spec, templateId: templateId ?? null, directRun, directCandidates };
  });
  const ids: string[] = [];
  for (const { spec, templateId, directCandidates } of resolved) {
    const id = newId("tsk");
    store.tasks.insertTask(buildTaskRow({
      id,
      project_id: parent.project_id,
      title: spec.title,
      description: options?.descriptionRedacted ? spec.description : redactSensitiveText(spec.description, secrets),
      owner_type: parent.owner_type,
      owner_name: parent.owner_name,
      owner_agent_key: parent.owner_agent_key,
      reviewer_name: parent.reviewer_name,
      template_id: templateId,
      created_at: at,
      updated_at: at,
    }));
    if (templateId) {
      store.workflow.bindTaskTemplate(id, templateId, at);
    } else {
      store.workflow.insertCustomTaskStages(id, [buildDirectRunStageInput(store, project, project.worktree_enabled === 1, directCandidates)], at);
    }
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
    throw httpError(400, "bad_field", "task_event.child_malformed");
  }
  const record = value as Record<string, unknown>;
  rejectRetiredResourceFields(record);
  if (record.creationWatchIntent !== undefined) {
    throw httpError(400, "bad_field", "agent.session_watch_creation_intent_forbidden");
  }
  if (record.projectId !== undefined && record.projectId !== parentProjectId) {
    throw httpError(403, "cross_project", "task_event.child_cross_project");
  }
  const title = record.title;
  if (typeof title !== "string" || !title.trim() || title.trim().length > 160) {
    throw httpError(400, "bad_field", "task_event.child_title_range");
  }
  const description = record.description === undefined ? "" : record.description;
  if (typeof description !== "string" || description.length > 20000) {
    throw httpError(400, "bad_field", "task_event.child_description_long");
  }
  const templateId = record.templateId == null || record.templateId === "" ? null : record.templateId;
  if (templateId !== null && (typeof templateId !== "string" || templateId.length > 80)) {
    throw httpError(400, "bad_field", "task_event.child_template_invalid");
  }
  const waitForCompletion = record.waitForCompletion === undefined ? true : record.waitForCompletion;
  if (typeof waitForCompletion !== "boolean") {
    throw httpError(400, "bad_field", "task_event.child_wait_boolean");
  }
  return { title: title.trim(), description, templateId, waitForCompletion };
}
