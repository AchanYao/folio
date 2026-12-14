import { isTaskStatus, type TaskStatus } from "@shared/types.js";
import type { DeskAgentActor, FolioActor } from "./actors.js";
import { newId } from "./crypto.js";
import { seedStandardWorkflowTemplate, type DeskStore, type TaskRow } from "./db.js";
import { blocksWouldCycle, type WorkflowEngine } from "./domain/workflow.js";
import { assertTaskNotClosed } from "./domain/task-closure.js";
import { HttpError } from "./errors.js";
import type { PaseoBridge } from "./paseo/bridge.js";
import { redactSensitiveText } from "./redact.js";
import { schedulePendingAttachmentDeleteDrain, type AttachmentStorage } from "./storage/attachments.js";
import { isTaskLinkDuplicate, maxRejectsOf, optionalTaskTemplateId, parseCatalogConnectionId, parseStages, parseWorkflowFlag, rejectLimitPromptOf, relationOf, taskTemplatePreference, taskTemplatePreferencePatch, unlockOf } from "./workflow-api.js";
import { assertWorktreePreferenceEditable, parseExpectedMaxConcurrency, parseProjectWorktreeEnabled, parseWorktreeBase, rejectRetiredSchedulingPolicy, startWorktreeFromBody, taskWorktreeColumns } from "./project-fields.js";
import { deletedTemplateOrThrow, type TemplateDeleteAudit, type TemplateDeleteResult } from "./template-deletion.js";
import { parsePriorityFilter, priorityForCreate, priorityForPatch } from "./priority.js";
import { parseStartCustomization, parseWorkflowPatchBody } from "./workflow-patch-parse.js";
import { patchTaskWorkflow } from "./domain/task-workflow.js";
import { assertProjectDeletable, resolveTaskProject } from "./default-project.js";

export type AdminOptions = {
  store: DeskStore;
  bridge: PaseoBridge;
  storage: AttachmentStorage;
  engine: WorkflowEngine;
};

export function createProject(store: DeskStore, body: Record<string, unknown>) {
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
    created_at: now,
    updated_at: now,
  };
  store.insertProject(row);
  return store.getProject(row.id) ?? row;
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
  const expectedMaxConcurrency = parseExpectedMaxConcurrency(body.expectedMaxConcurrency);
  const requestedMaxConcurrency = body.maxConcurrency === undefined ? undefined : concurrencyOf(body.maxConcurrency);
  const current = store.getProject(id);
  if (!current) throw new HttpError(404, "not_found", "项目不存在。");
  const now = new Date().toISOString();
  const saved = store.transaction(() => {
    const fresh = store.getProject(current.id);
    if (!fresh) throw new HttpError(404, "not_found", "项目不存在。");
    if (expectedMaxConcurrency !== undefined && fresh.max_concurrency !== expectedMaxConcurrency) {
      throw new HttpError(409, "conflict", "该项目的并发上限已被其他地方修改，请刷新后重试。", undefined, "This project's concurrency limit was changed elsewhere. Refresh and try again.");
    }
    store.updateProject(fresh.id, {
      name: name === undefined ? fresh.name : name,
      summary: summary === undefined ? fresh.summary : summary,
      default_template_id: defaultTemplateId === undefined ? fresh.default_template_id : defaultTemplateId,
      default_connection_id: defaultConnectionId === undefined ? fresh.default_connection_id : defaultConnectionId,
      default_cwd: defaultCwd === undefined ? fresh.default_cwd : defaultCwd,
      max_concurrency: requestedMaxConcurrency === undefined ? fresh.max_concurrency : requestedMaxConcurrency,
      worktree_base: worktreeBase,
      worktree_enabled: worktreeEnabled,
      updated_at: now,
    });
    const row = store.getProject(fresh.id);
    if (!row) throw new HttpError(404, "not_found", "项目不存在。");
    return { before: fresh.max_concurrency, row };
  });
  await opts.engine.noteConcurrency(saved.row.id, saved.before, saved.row.max_concurrency);
  return saved.row;
}

export async function deleteProject(opts: AdminOptions, id: string): Promise<void> {
  const current = opts.store.getProject(id);
  if (!current) throw new HttpError(404, "not_found", "项目不存在。");
  assertProjectDeletable(current.id);
  const dependents = opts.store.listTasks({ projectId: current.id }).flatMap((task) => opts.engine.dependentTaskIds(task.id));
  opts.store.deleteProject(current.id);
  schedulePendingAttachmentDeleteDrain(opts.store, opts.storage);
  await opts.engine.wakeTasks([...new Set(dependents)]);
}

export function createTemplate(store: DeskStore, body: Record<string, unknown>) {
  const now = new Date().toISOString();
  const id = newId("tpl");
  const stages = parseStages(body.stages);
  store.insertWorkflowTemplate({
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
  }, stages);
  const row = store.getWorkflowTemplate(id);
  if (!row) throw new HttpError(500, "internal", "模板没有写上。");
  return row;
}

export function updateTemplate(store: DeskStore, id: string, body: Record<string, unknown>) {
  if (!store.getWorkflowTemplate(id)) throw new HttpError(404, "not_found", "流程模板不存在。");
  const stages = body.stages === undefined ? undefined : parseStages(body.stages, { preserveIds: true });
  const updated = store.updateWorkflowTemplate(id, {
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
  });
  if (!updated) throw new HttpError(404, "not_found", "流程模板不存在。");
  return updated;
}

export function deleteTemplate(store: DeskStore, id: string, audit: TemplateDeleteAudit): TemplateDeleteResult {
  return deletedTemplateOrThrow(store.deleteWorkflowTemplate(id, audit));
}

export function seedTemplates(store: DeskStore) {
  const seeded = seedStandardWorkflowTemplate(store);
  const row = store.getWorkflowTemplate(seeded.id);
  if (!row) throw new HttpError(500, "internal", "预设模板没有写上。");
  return { row, created: seeded.created };
}

export function createTask(store: DeskStore, actor: DeskAgentActor, body: Record<string, unknown>) {
  const project = resolveTaskProject(store, body.projectId);
  const status = body.status ? parseStatus(body.status) : "backlog";
  const now = new Date().toISOString();
  const row: TaskRow = {
    id: newId("tsk"),
    project_id: project.id,
    title: text(body.title, "标题", 1, 160),
    description: text(body.description ?? "", "说明", 0, 20000),
    status,
    owner_type: "human",
    owner_name: text(body.ownerName ?? actor.name, "负责人", 1, 40),
    owner_agent_key: null,
    reviewer_name: text(body.reviewerName ?? actor.name, "验收人", 1, 40),
    next_action: text(body.nextAction ?? "", "下一步", 0, 500),
    acceptance_criteria: text(body.acceptanceCriteria ?? "", "验收标准", 0, 4000),
    priority: priorityForCreate(body.priority),
    acceptance_checklist_revision: 0,
    template_id: null,
    archive_agent_on_stage_deliver: 0,
    archive_workspace_on_workflow_complete: 0,
    reuse_stage_agent: 0,
    current_stage_id: null,
    workflow_state: "idle",
    completed_at: null,
    closed_at: null,
    closed_by: null,
    close_reason: null,
    external_ref: null,
    external_url: "",
    external_source_id: null,
    external_namespace: null,
    current_run_id: null,
    auto_reject_count: 0,
    max_rejects: 3,
    reject_limit_prompt: "",
    auto_reject_source_stage_id: null,
    worktree_enabled: null,
    worktree_base: null,
    created_at: now,
    updated_at: now,
  };
  store.transaction(() => store.insertTask({ ...row, template_id: taskTemplatePreference(store, body.templateId), ...taskWorktreeColumns(body) }));
  record(store, row.id, actor, "created", "建立了任务。");
  store.updateProject(project.id, { name: project.name, summary: project.summary, updated_at: now });
  return store.getTask(row.id) ?? row;
}

export async function createTaskAndMaybeStart(opts: AdminOptions, actor: DeskAgentActor, body: Record<string, unknown>): Promise<{ task: TaskRow; started: boolean; startError?: string }> {
  if (body.autoStart !== undefined && typeof body.autoStart !== "boolean") {
    throw new HttpError(400, "bad_field", "自动启动需要是布尔值。");
  }
  const custom = parseStartCustomization(body);
  if (custom && body.autoStart !== true) {
    throw new HttpError(400, "bad_field", "自定义流程只能在启动时传入。", undefined, "Custom workflow fields can only be sent when starting.");
  }
  if (custom?.mode === "patches" && !optionalTaskTemplateId(body.templateId)) {
    const project = resolveTaskProject(opts.store, body.projectId);
    if (!project?.default_template_id) {
      throw new HttpError(400, "no_template", "没有可用流程模板，请先选择模板。", undefined, "No workflow template is configured. Choose a template first.");
    }
    opts.store.requireTaskTemplate(project.default_template_id);
  }
  const task = createTask(opts.store, actor, body);
  if (body.autoStart !== true) return { task, started: false };
  try {
    await startTask(opts, actor, task.id, body);
  } catch (error) {
    if (custom && error instanceof HttpError && (error.status === 400 || error.status === 409)) {
      opts.store.deleteTask(task.id);
      throw error;
    }
    const latest = opts.store.getTask(task.id) ?? task;
    if (error instanceof HttpError && error.code === "no_template") return { task: latest, started: false };
    return { task: latest, started: false, startError: startFailureText(opts, error) };
  }
  const latest = opts.store.getTask(task.id) ?? task;
  if (latest.workflow_state === "failed") {
    return { task: latest, started: false, startError: failedStartReason(opts, latest.id) };
  }
  return { task: latest, started: true };
}

export function updateTask(store: DeskStore, actor: DeskAgentActor, id: string, body: Record<string, unknown>) {
  if (body.projectId !== undefined && !store.getProject(text(body.projectId, "项目", 1, 80))) {
    throw new HttpError(400, "bad_project", "项目不存在。");
  }
  const now = new Date().toISOString();
  let previousProjectId = "";
  const saved = store.transaction(() => {
    const current = requireTask(store, id);
    const templatePatch = taskTemplatePreferencePatch(store, current, body);
    assertWorktreePreferenceEditable(current, store.taskHasStages(current.id), body);
    assertTaskNotClosed(current);
    if (body.status !== undefined) parseStatus(body.status);
    const priority = priorityForPatch(body.priority);
    previousProjectId = current.project_id;
    if ((body.status === "done" || body.status === "awaiting_review") && store.taskHasStages(current.id)) {
      throw new HttpError(409, "workflow_managed", "有流程的任务不能直接改成待验收或完成。");
    }
    if (
      body.status !== undefined &&
      store.taskHasStages(current.id) &&
      (current.status === "done" || current.workflow_state === "completed") &&
      body.status !== current.status
    ) {
      throw new HttpError(409, "workflow_managed", "已完成的流程任务不能从看板改状态，请打回阶段重开。");
    }
    store.updateTask(current.id, {
      ...templatePatch,
      ...taskWorktreeColumns(body),
      ...(priority === undefined ? {} : { priority }),
      ...(body.projectId === undefined ? {} : { project_id: text(body.projectId, "项目", 1, 80) }),
      ...(body.title === undefined ? {} : { title: text(body.title, "标题", 1, 160) }),
      ...(body.description === undefined ? {} : { description: text(body.description, "说明", 0, 20000) }),
      ...(body.status === undefined ? {} : { status: parseStatus(body.status) }),
      ...(body.ownerName === undefined ? {} : { owner_name: text(body.ownerName ?? actor.name, "负责人", 1, 40) }),
      ...(body.reviewerName === undefined ? {} : { reviewer_name: text(body.reviewerName, "验收人", 1, 40) }),
      ...(body.nextAction === undefined ? {} : { next_action: text(body.nextAction, "下一步", 0, 500) }),
      ...(body.acceptanceCriteria === undefined ? {} : { acceptance_criteria: text(body.acceptanceCriteria, "验收标准", 0, 4000) }),
      updated_at: now,
    });
    record(store, current.id, actor, "updated", "更新了任务。");
    return store.getTask(current.id) ?? current;
  });
  return Object.assign(saved, { previousProjectId });
}

export async function saveTaskUpdate(opts: AdminOptions, actor: DeskAgentActor, id: string, body: Record<string, unknown>): Promise<TaskRow> {
  const saved = updateTask(opts.store, actor, id, body);
  if (saved.previousProjectId !== saved.project_id) await opts.engine.noteProjectMove(saved.id, saved.previousProjectId, saved.project_id);
  return opts.store.getTask(saved.id) ?? saved;
}

export async function deleteTask(opts: AdminOptions, id: string): Promise<void> {
  const current = requireTask(opts.store, id);
  const dependents = opts.engine.dependentTaskIds(current.id);
  const projectId = current.project_id;
  opts.store.deleteTask(current.id);
  schedulePendingAttachmentDeleteDrain(opts.store, opts.storage);
  await opts.engine.wakeTasks(dependents);
  await opts.engine.drainWaitingSlots(projectId);
}

export async function startTask(opts: AdminOptions, actor: DeskAgentActor, taskId: string, body: Record<string, unknown> = {}): Promise<TaskRow> {
  const task = requireTask(opts.store, taskId);
  const custom = parseStartCustomization(body);
  await opts.engine.startWorkflow(task.id, { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, {
    templateId: optionalTaskTemplateId(body.templateId),
    worktree: startWorktreeFromBody(body),
    custom,
  });
  return opts.store.getTask(task.id) ?? task;
}

export function patchTaskForActor(store: DeskStore, actor: FolioActor, taskId: string, body: Record<string, unknown>) {
  if (actor.kind === "run" && actor.taskId !== taskId) {
    throw new HttpError(403, "forbidden", "阶段令牌只能修改自己的任务。");
  }
  return patchTaskWorkflow(store, taskId, parseWorkflowPatchBody(body), actor.kind === "run"
    ? { kind: "run", name: actor.name, taskId: actor.taskId, stageRunId: actor.stageRunId, tokenId: actor.tokenId }
    : { kind: "admin", name: actor.name });
}

export async function approveTaskStage(opts: AdminOptions, actor: DeskAgentActor, taskId: string, stageId: string, body: Record<string, unknown>): Promise<TaskRow> {
  const task = requireTask(opts.store, taskId);
  assertTaskNotClosed(task);
  const summary = body.summary === undefined ? "" : text(body.summary, "交付摘要", 0, 20000);
  const expectedRunId = requiredRunId(body.expectedRunId);
  await opts.engine.approveStage(task.id, stageId, {
    kind: "agent",
    name: actor.name,
    allowWorkflowAdmin: true,
    allowHumanStage: actor.canApproveHumanStages,
  }, { summary, expectedRunId });
  return opts.store.getTask(task.id) ?? task;
}

export async function rejectTaskStage(opts: AdminOptions, actor: DeskAgentActor, taskId: string, stageId: string, body: Record<string, unknown>): Promise<TaskRow> {
  const task = requireTask(opts.store, taskId);
  assertTaskNotClosed(task);
  const expectedRunId = requiredRunId(body.expectedRunId);
  if (task.current_stage_id !== stageId) throw new HttpError(409, "not_current", "只能打回当前阶段。");
  const targetStageId = body.targetStageId === undefined || body.targetStageId === null || body.targetStageId === ""
    ? stageId
    : text(body.targetStageId, "打回阶段", 1, 80);
  const reason = text(body.reason, "打回原因", 1, 4000);
  await opts.engine.rejectStage(task.id, targetStageId, { kind: "agent", name: actor.name, allowWorkflowAdmin: true }, { reason, expectedRunId });
  return opts.store.getTask(task.id) ?? task;
}

export async function createLink(opts: AdminOptions, actor: DeskAgentActor, taskId: string, body: Record<string, unknown>) {
  const task = requireTask(opts.store, taskId);
  const targetId = text(body.targetTaskId, "关联任务", 1, 80);
  if (targetId === task.id) throw new HttpError(400, "self_link", "任务不能关联自己。");
  if (!opts.store.getTask(targetId)) throw new HttpError(404, "not_found", "要关联的任务不存在。");
  const relation = relationOf(text(body.relation, "关联类型", 1, 40));
  const unlockStageId = unlockOf(opts.store, relation, task.id, body.unlockStageId);
  if (relation === "blocks" && blocksWouldCycle(opts.store, task.id, targetId)) {
    throw new HttpError(400, "link_cycle", "阻塞关联不能成环。");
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
    opts.store.insertTaskLink(row);
  } catch (error) {
    if (isTaskLinkDuplicate(error)) throw new HttpError(409, "duplicate_link", "这条关联已经存在。");
    throw error;
  }
  return row;
}

export async function updateLink(opts: AdminOptions, taskId: string, linkId: string, body: Record<string, unknown>) {
  const relation = relationOf(text(body.relation, "关联类型", 1, 40));
  const task = requireTask(opts.store, taskId);
  const current = opts.store.getTaskLink(linkId);
  if (!current || (current.source_task_id !== task.id && current.target_task_id !== task.id)) {
    throw new HttpError(404, "not_found", "关联不存在。");
  }
  const unlockStageId = unlockOf(
    opts.store,
    relation,
    current.source_task_id,
    body.unlockStageId === undefined ? current.unlock_stage_id : body.unlockStageId,
  );
  if (relation === "blocks" && blocksWouldCycle(opts.store, current.source_task_id, current.target_task_id, current.id)) {
    throw new HttpError(400, "link_cycle", "阻塞关联不能成环。");
  }
  try {
    const updated = opts.store.updateOwnedTaskLink(task.id, linkId, relation, unlockStageId);
    if (!updated) throw new HttpError(404, "not_found", "关联不存在。");
    if (current.relation === "blocks" || updated.relation === "blocks") await opts.engine.wakeTasks([updated.target_task_id]);
    return updated;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isTaskLinkDuplicate(error)) throw new HttpError(409, "duplicate_link", "这条关联已经存在。");
    throw error;
  }
}

export async function deleteLink(opts: AdminOptions, taskId: string, linkId: string): Promise<void> {
  const task = requireTask(opts.store, taskId);
  const link = opts.store.getTaskLink(linkId);
  if (!link || (link.source_task_id !== task.id && link.target_task_id !== task.id)) {
    throw new HttpError(404, "not_found", "关联不存在。");
  }
  const downstream = link.relation === "blocks" ? link.target_task_id : null;
  opts.store.deleteTaskLink(link.id);
  if (downstream) await opts.engine.wakeTasks([downstream]);
}

export function filteredTasks(store: DeskStore, query: { projectId?: string; status?: string; q?: string; priority?: string }): TaskRow[] {
  if (query.status && !isTaskStatus(query.status)) throw new HttpError(400, "bad_status", "不认识的状态。");
  return store.listTasks({
    projectId: query.projectId,
    status: query.status,
    q: query.q,
    priority: parsePriorityFilter(query.priority),
  });
}

function requireTask(store: DeskStore, id: string): TaskRow {
  const task = store.getTask(id);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  return task;
}

function record(store: DeskStore, taskId: string, actor: DeskAgentActor, kind: string, body: string): void {
  store.insertActivity({
    id: newId("act"),
    task_id: taskId,
    actor_type: "agent",
    actor_name: actor.name,
    kind,
    body,
    created_at: new Date().toISOString(),
  });
}

function parseStatus(value: unknown): TaskStatus {
  const status = text(value, "状态", 1, 40);
  if (!isTaskStatus(status)) throw new HttpError(400, "bad_status", "不认识的状态。");
  if (status === "closed") throw new HttpError(400, "bad_status", "请使用专用关闭操作。");
  if (status === "done") throw new HttpError(403, "human_accept_required", "完成只能由人在待验收时点验收通过。");
  return status;
}

function projectRef(store: DeskStore, value: unknown, kind: "template" | "connection"): string | null {
  if (value == null || value === "") return null;
  const id = text(value, kind === "template" ? "默认模板" : "默认连接", 1, 80);
  if (kind === "template") {
    if (!store.getWorkflowTemplate(id)) throw new HttpError(400, "bad_template", "流程模板不存在。");
    if (store.listWorkflowStages(id).length === 0) throw new HttpError(400, "empty_template", "流程模板没有阶段，不能设为默认。");
  }
  if (kind === "connection" && !store.getConnection(id)) throw new HttpError(400, "bad_connection", "连接不存在。");
  return id;
}

function concurrencyOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_concurrency", "最大并行数必须是 0 到 100 的整数。");
  }
  return value;
}

function startFailureText(opts: AdminOptions, error: unknown): string {
  const raw = error instanceof HttpError || error instanceof Error ? error.message : "流程启动失败。";
  return redactSensitiveText(raw, opts.bridge.knownSecrets());
}

function failedStartReason(opts: AdminOptions, taskId: string): string {
  const reason = [...opts.store.listStageRuns(taskId)].reverse().find((run) => run.error)?.error;
  return redactSensitiveText(reason || "流程启动失败。", opts.bridge.knownSecrets());
}

function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, "bad_field", `${label}不能为空。`);
  if (trimmed.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  return trimmed;
}

function requiredRunId(value: unknown): string | null {
  if (value === undefined) {
    throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
  }
  if (value === null || value === "" || value === "none") return null;
  return text(value, "运行", 1, 80);
}
