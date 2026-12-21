import { isTaskStatus } from "@shared/vocab.js";
import { renderError } from "@shared/errors.js";
import type { DeskAgentActor, FolioActor } from "../../actors.js";
import { newId } from "../../crypto.js";
import { type FolioStore } from "../../store/index.js";
import { seedStandardWorkflowTemplate } from "../../store/templates.js";
import type { TaskRow } from "../../store/tasks.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { blocksWouldCycle } from "../../domain/workflow/rules.js";
import { optionalTaskTemplateId } from "../../domain/templates/preference.js";
import { maxRejectsOf, parseCatalogConnectionId, parseStages, parseWorkflowFlag, rejectLimitPromptOf } from "../../domain/templates/stages.js";
import { isTaskLinkDuplicate, relationOf, unlockOf } from "../../domain/task-links.js";
import { createTask, startTask } from "../../domain/tasks/service.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { ExternalHttpError, HttpError, httpError } from "../../errors.js";
import { AGENT_LANGUAGE, errorBody } from "../../i18n.js";
import { optionalNextAction, requiredRunId, text } from "../../http/validate.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { redactSensitiveText } from "../../redact.js";
import { schedulePendingAttachmentDeleteDrain, type AttachmentStorage } from "../../storage/attachments.js";
import { bindPortableStages } from "../../template-stage-bind.js";
import { parseExpectedMaxConcurrency, parseProjectModelCandidates, parseProjectPromptTemplate, parseProjectWorktreeEnabled, parseWorktreeBase, rejectRetiredSchedulingPolicy } from "../../project-fields.js";
import { deletedTemplateOrThrow, type TemplateDeleteAudit, type TemplateDeleteResult } from "../../template-deletion.js";
import type { TemplateChangeAudit } from "../../admin-audit.js";
import { parsePriorityFilter } from "../../priority.js";
import { parseStartCustomization, parseWorkflowPatchBody } from "../../workflow-patch-parse.js";
import { patchTaskWorkflow } from "../../domain/task-workflow.js";
import { assertProjectDeletable, resolveTaskProject } from "../../default-project.js";

export { agentTemplateAudit, auditOriginOf } from "../../template-change.js";

export type AdminOptions = {
  store: FolioStore;
  bridge: PaseoBridge;
  storage: AttachmentStorage;
  engine: WorkflowEngine;
};

export function createProject(store: FolioStore, body: Record<string, unknown>) {
  rejectRetiredSchedulingPolicy(body);
  const now = new Date().toISOString();
  const row = {
    id: newId("prj"),
    name: text(body.name, "项目名", 1, 80),
    summary: text(body.summary ?? "", "简介", 0, 500),
    default_template_id: projectRef(store, body.defaultTemplateId, "template"),
    default_connection_id: projectRef(store, body.defaultConnectionId, "connection"),
    default_cwd: body.defaultCwd === undefined ? "" : text(body.defaultCwd, "默认目录", 0, 2000),
    max_concurrency: concurrencyOf(body.maxConcurrency),
    worktree_base: parseWorktreeBase(body.worktreeBase) ?? null,
    worktree_enabled: parseProjectWorktreeEnabled(body.worktreeEnabled) ?? 1,
    default_model_candidates_json: JSON.stringify(parseProjectModelCandidates(body.defaultModelCandidates) ?? []),
    default_prompt_template: parseProjectPromptTemplate(body.defaultPromptTemplate) ?? "",
    created_at: now,
    updated_at: now,
  };
  store.tasks.insertProject(row);
  return store.tasks.getProject(row.id) ?? row;
}

export async function updateProject(opts: AdminOptions, id: string, body: Record<string, unknown>) {
  rejectRetiredSchedulingPolicy(body);
  const store = opts.store;
  const name = body.name === undefined ? undefined : text(body.name, "项目名", 1, 80);
  const summary = body.summary === undefined ? undefined : text(body.summary, "简介", 0, 500);
  const defaultTemplateId = body.defaultTemplateId === undefined ? undefined : projectRef(store, body.defaultTemplateId, "template");
  const defaultConnectionId = body.defaultConnectionId === undefined ? undefined : projectRef(store, body.defaultConnectionId, "connection");
  const defaultCwd = body.defaultCwd === undefined ? undefined : text(body.defaultCwd, "默认目录", 0, 2000);
  const worktreeBase = parseWorktreeBase(body.worktreeBase);
  const worktreeEnabled = parseProjectWorktreeEnabled(body.worktreeEnabled);
  const defaultModelCandidates = parseProjectModelCandidates(body.defaultModelCandidates);
  const defaultPromptTemplate = parseProjectPromptTemplate(body.defaultPromptTemplate);
  const expectedMaxConcurrency = parseExpectedMaxConcurrency(body.expectedMaxConcurrency);
  const requestedMaxConcurrency = body.maxConcurrency === undefined ? undefined : concurrencyOf(body.maxConcurrency);
  const current = store.tasks.getProject(id);
  if (!current) throw httpError(404, "not_found", "project.not_found");
  const now = new Date().toISOString();
  const saved = store.transaction(() => {
    const fresh = store.tasks.getProject(current.id);
    if (!fresh) throw httpError(404, "not_found", "project.not_found");
    if (expectedMaxConcurrency !== undefined && fresh.max_concurrency !== expectedMaxConcurrency) {
      throw httpError(409, "conflict", "project.concurrency_conflict");
    }
    store.tasks.updateProject(fresh.id, {
      name: name === undefined ? fresh.name : name,
      summary: summary === undefined ? fresh.summary : summary,
      default_template_id: defaultTemplateId === undefined ? fresh.default_template_id : defaultTemplateId,
      default_connection_id: defaultConnectionId === undefined ? fresh.default_connection_id : defaultConnectionId,
      default_cwd: defaultCwd === undefined ? fresh.default_cwd : defaultCwd,
      max_concurrency: requestedMaxConcurrency === undefined ? fresh.max_concurrency : requestedMaxConcurrency,
      worktree_base: worktreeBase,
      worktree_enabled: worktreeEnabled,
      default_model_candidates_json: defaultModelCandidates === undefined ? fresh.default_model_candidates_json : JSON.stringify(defaultModelCandidates),
      default_prompt_template: defaultPromptTemplate === undefined ? fresh.default_prompt_template : defaultPromptTemplate,
      updated_at: now,
    });
    const row = store.tasks.getProject(fresh.id);
    if (!row) throw httpError(404, "not_found", "project.not_found");
    return { before: fresh.max_concurrency, row };
  });
  await opts.engine.noteConcurrency(saved.row.id, saved.before, saved.row.max_concurrency);
  return saved.row;
}

export async function deleteProject(opts: AdminOptions, id: string): Promise<void> {
  const current = opts.store.tasks.getProject(id);
  if (!current) throw httpError(404, "not_found", "project.not_found");
  assertProjectDeletable(current.id);
  const dependents = opts.store.tasks.listTasks({ projectId: current.id }).flatMap((task) => opts.engine.dependentTaskIds(task.id));
  opts.store.tasks.deleteProject(current.id);
  schedulePendingAttachmentDeleteDrain(opts.store.collaboration, opts.storage);
  await opts.engine.wakeTasks([...new Set(dependents)]);
}

export function createTemplate(store: FolioStore, body: Record<string, unknown>, audit?: TemplateChangeAudit) {
  const now = new Date().toISOString();
  const id = newId("tpl");
  const stages = parseStages(body.stages);
  store.templates.insertWorkflowTemplate({
    id,
    name: text(body.name, "模板名", 1, 80),
    description: body.description === undefined ? "" : text(body.description, "模板说明", 0, 2000),
    catalog_connection_id: body.catalogConnectionId === undefined ? null : parseCatalogConnectionId(store, body.catalogConnectionId),
    max_rejects: maxRejectsOf(body.maxRejects),
    reject_limit_prompt: rejectLimitPromptOf(body.rejectLimitPrompt),
    archive_agent_on_stage_deliver: parseWorkflowFlag(body, "archiveAgentOnStageDeliver"),
    archive_workspace_on_workflow_complete: parseWorkflowFlag(body, "archiveWorkspaceOnWorkflowComplete"),
    reuse_stage_agent: parseWorkflowFlag(body, "reuseStageAgent"),
    created_at: now,
    updated_at: now,
  }, stages, audit);
  const row = store.templates.getWorkflowTemplate(id);
  if (!row) throw httpError(500, "internal", "template.row_missing");
  return row;
}

export function updateTemplate(store: FolioStore, id: string, body: Record<string, unknown>, audit?: TemplateChangeAudit) {
  if (!store.templates.getWorkflowTemplate(id)) throw httpError(404, "not_found", "template.not_found");
  const stages = body.stages === undefined ? undefined : parseStages(bindPortableStages(store.templates.listWorkflowStages(id), body.stages), { preserveIds: true });
  const updated = store.templates.updateWorkflowTemplate(id, {
    name: body.name === undefined ? undefined : text(body.name, "模板名", 1, 80),
    description: body.description === undefined ? undefined : text(body.description, "模板说明", 0, 2000),
    catalog_connection_id: body.catalogConnectionId === undefined ? undefined : parseCatalogConnectionId(store, body.catalogConnectionId),
    max_rejects: body.maxRejects === undefined ? undefined : maxRejectsOf(body.maxRejects),
    reject_limit_prompt: body.rejectLimitPrompt === undefined ? undefined : rejectLimitPromptOf(body.rejectLimitPrompt),
    archive_agent_on_stage_deliver: parseWorkflowFlag(body, "archiveAgentOnStageDeliver"),
    archive_workspace_on_workflow_complete: parseWorkflowFlag(body, "archiveWorkspaceOnWorkflowComplete"),
    reuse_stage_agent: parseWorkflowFlag(body, "reuseStageAgent"),
    updated_at: new Date().toISOString(),
    stages,
  }, audit);
  if (!updated) throw httpError(404, "not_found", "template.not_found");
  return updated;
}

export function deleteTemplate(store: FolioStore, id: string, audit: TemplateDeleteAudit): TemplateDeleteResult {
  return deletedTemplateOrThrow(store.templates.deleteWorkflowTemplate(id, audit));
}

export function seedTemplates(store: FolioStore) {
  const seeded = seedStandardWorkflowTemplate(store.templates);
  const row = store.templates.getWorkflowTemplate(seeded.id);
  if (!row) throw httpError(500, "internal", "template.preset_missing");
  return { row, created: seeded.created };
}

export async function createTaskAndMaybeStart(opts: AdminOptions, actor: DeskAgentActor, body: Record<string, unknown>): Promise<{ task: TaskRow; started: boolean; startError?: string }> {
  if (body.autoStart !== undefined && typeof body.autoStart !== "boolean") {
    throw httpError(400, "bad_field", "project.auto_start_boolean");
  }
  const custom = parseStartCustomization(body);
  if (custom && body.autoStart !== true) {
    throw httpError(400, "bad_field", "project.custom_workflow_start_only");
  }
  if (custom?.mode === "patches" && !optionalTaskTemplateId(body.templateId)) {
    const project = resolveTaskProject(opts.store, body.projectId);
    if (!project?.default_template_id) {
      throw httpError(400, "no_template", "template.none_available");
    }
    opts.store.workflow.requireTaskTemplate(project.default_template_id);
  }
  const task = createTask(opts.store, actor, body);
  if (body.autoStart !== true) return { task, started: false };
  try {
    await startTask(opts, { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, task.id, body, { allowCustom: true });
  } catch (error) {
    if (custom && error instanceof HttpError && (error.status === 400 || error.status === 409)) {
      opts.store.tasks.deleteTask(task.id);
      throw error;
    }
    const latest = opts.store.tasks.getTask(task.id) ?? task;
    if (error instanceof HttpError && error.code === "no_template") return { task: latest, started: false };
    return { task: latest, started: false, startError: startFailureText(opts, error) };
  }
  const latest = opts.store.tasks.getTask(task.id) ?? task;
  if (latest.workflow_state === "failed") {
    return { task: latest, started: false, startError: failedStartReason(opts, latest.id) };
  }
  return { task: latest, started: true };
}

export function patchTaskForActor(store: FolioStore, actor: FolioActor, taskId: string, body: Record<string, unknown>) {
  if (actor.kind === "run" && actor.taskId !== taskId) {
    throw httpError(403, "forbidden", "agent.stage_token_modify_own_task");
  }
  return patchTaskWorkflow(store, taskId, parseWorkflowPatchBody(body), actor.kind === "run"
    ? { kind: "run", name: actor.name, taskId: actor.taskId, stageRunId: actor.stageRunId, tokenId: actor.tokenId }
    : { kind: "admin", name: actor.name });
}

export async function approveTaskStage(opts: AdminOptions, actor: DeskAgentActor, taskId: string, stageId: string, body: Record<string, unknown>): Promise<TaskRow> {
  const task = requireTask(opts.store, taskId);
  assertTaskNotClosed(task);
  const summary = body.summary === undefined ? "" : text(body.summary, "交付摘要", 0, 20000);
  const nextAction = optionalNextAction(body.nextAction);
  const expectedRunId = requiredRunId(body.expectedRunId);
  await opts.engine.approveStage(task.id, stageId, {
    kind: "agent",
    name: actor.name,
    allowWorkflowAdmin: true,
    allowHumanStage: actor.canApproveHumanStages,
  }, { summary, nextAction, expectedRunId });
  return opts.store.tasks.getTask(task.id) ?? task;
}

export async function rejectTaskStage(opts: AdminOptions, actor: DeskAgentActor, taskId: string, stageId: string, body: Record<string, unknown>): Promise<TaskRow> {
  const task = requireTask(opts.store, taskId);
  assertTaskNotClosed(task);
  const expectedRunId = requiredRunId(body.expectedRunId);
  if (task.current_stage_id !== stageId) throw httpError(409, "not_current", "stage.send_back_current_only");
  const targetStageId = body.targetStageId === undefined || body.targetStageId === null || body.targetStageId === ""
    ? stageId
    : text(body.targetStageId, "打回阶段", 1, 80);
  const reason = text(body.reason, "打回原因", 1, 4000);
  const nextAction = optionalNextAction(body.nextAction);
  await opts.engine.rejectStage(task.id, targetStageId, { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, { reason, nextAction, expectedRunId });
  return opts.store.tasks.getTask(task.id) ?? task;
}

export async function createLink(opts: AdminOptions, actor: DeskAgentActor, taskId: string, body: Record<string, unknown>) {
  const task = requireTask(opts.store, taskId);
  const targetId = text(body.targetTaskId, "关联任务", 1, 80);
  if (targetId === task.id) throw httpError(400, "self_link", "link.self");
  if (!opts.store.tasks.getTask(targetId)) throw httpError(404, "not_found", "link.target_missing");
  const relation = relationOf(text(body.relation, "关联类型", 1, 40));
  const unlockStageId = unlockOf(opts.store, relation, task.id, body.unlockStageId);
  if (relation === "blocks" && blocksWouldCycle(opts.store, task.id, targetId)) {
    throw httpError(400, "link_cycle", "link.cycle");
  }
  const row = {
    id: newId("lnk"),
    source_task_id: task.id,
    target_task_id: targetId,
    relation,
    unlock_stage_id: unlockStageId,
    created_by: actor.name,
    created_at: new Date().toISOString(),
  };
  try {
    opts.store.tasks.insertTaskLink(row);
  } catch (error) {
    if (isTaskLinkDuplicate(error)) throw httpError(409, "duplicate_link", "link.duplicate");
    throw error;
  }
  return row;
}

export async function updateLink(opts: AdminOptions, taskId: string, linkId: string, body: Record<string, unknown>) {
  const relation = relationOf(text(body.relation, "关联类型", 1, 40));
  const task = requireTask(opts.store, taskId);
  const current = opts.store.tasks.getTaskLink(linkId);
  if (!current || (current.source_task_id !== task.id && current.target_task_id !== task.id)) {
    throw httpError(404, "not_found", "link.not_found");
  }
  const unlockStageId = unlockOf(
    opts.store,
    relation,
    current.source_task_id,
    body.unlockStageId === undefined ? current.unlock_stage_id : body.unlockStageId,
  );
  if (relation === "blocks" && blocksWouldCycle(opts.store, current.source_task_id, current.target_task_id, current.id)) {
    throw httpError(400, "link_cycle", "link.cycle");
  }
  try {
    const updated = opts.store.tasks.updateOwnedTaskLink(task.id, linkId, relation, unlockStageId);
    if (!updated) throw httpError(404, "not_found", "link.not_found");
    if (current.relation === "blocks" || updated.relation === "blocks") await opts.engine.wakeTasks([updated.target_task_id]);
    return updated;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isTaskLinkDuplicate(error)) throw httpError(409, "duplicate_link", "link.duplicate");
    throw error;
  }
}

export async function deleteLink(opts: AdminOptions, taskId: string, linkId: string): Promise<void> {
  const task = requireTask(opts.store, taskId);
  const link = opts.store.tasks.getTaskLink(linkId);
  if (!link || (link.source_task_id !== task.id && link.target_task_id !== task.id)) {
    throw httpError(404, "not_found", "link.not_found");
  }
  const downstream = link.relation === "blocks" ? link.target_task_id : null;
  opts.store.tasks.deleteTaskLink(link.id);
  if (downstream) await opts.engine.wakeTasks([downstream]);
}

export function filteredTasks(store: FolioStore, query: { projectId?: string; status?: string; q?: string; priority?: string }): TaskRow[] {
  if (query.status && !isTaskStatus(query.status)) throw httpError(400, "bad_status", "task.unknown_status");
  return store.tasks.listTasks({
    projectId: query.projectId,
    status: query.status,
    q: query.q,
    priority: parsePriorityFilter(query.priority),
  });
}

function requireTask(store: FolioStore, id: string): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}

function projectRef(store: FolioStore, value: unknown, kind: "template" | "connection"): string | null {
  if (value == null || value === "") return null;
  const id = text(value, kind === "template" ? "默认模板" : "默认连接", 1, 80);
  if (kind === "template") {
    if (!store.templates.getWorkflowTemplate(id)) throw httpError(400, "bad_template", "template.not_found");
    if (store.templates.listWorkflowStages(id).length === 0) throw httpError(400, "empty_template", "template.no_stages_default");
  }
  if (kind === "connection" && !store.connections.getConnection(id)) throw httpError(400, "bad_connection", "connection.not_found");
  return id;
}

function concurrencyOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw httpError(400, "bad_concurrency", "project.max_concurrency");
  }
  return value;
}

function startFailureText(opts: AdminOptions, error: unknown): string {
  let raw = error instanceof Error ? error.message : renderError("workflow.start_failed", "en");
  if (error instanceof HttpError) {
    const body = errorBody(error, AGENT_LANGUAGE, error instanceof ExternalHttpError);
    raw = body.hint ? `${body.message} ${body.hint}` : body.message;
  }
  return redactSensitiveText(raw, opts.bridge.knownSecrets());
}

function failedStartReason(opts: AdminOptions, taskId: string): string {
  const reason = [...opts.store.runs.listStageRuns(taskId)].reverse().find((run) => run.error)?.error;
  return redactSensitiveText(reason || renderError("workflow.start_failed", "en"), opts.bridge.knownSecrets());
}
