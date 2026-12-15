import type { AgentUsageDto, NormalizedAgent } from "@shared/types.js";
import { selectPendingStage } from "@shared/pending-stage.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { newId } from "../crypto.js";
import type { DeskStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { WorkflowStageRow } from "../store/templates.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import { HttpError } from "../errors.js";
import { sameEndpoint } from "./ports/paseo-helpers.js";
import { effectiveWorktreeEnabled, type StartWorktree } from "../project-fields.js";
import { isTaskClosed } from "./task-closure.js";
import { reuseUsageBaseline, updateUsageHistory } from "./task-cost.js";
import { isBlockSatisfied, type WorkflowActor } from "./workflow/rules.js";

const OPEN_STATUS: Record<string, true> = {
  starting: true, running: true, waiting_human: true, waiting_timer: true, awaiting_delivery: true,
};

export type AttachSessionInput = {
  connectionId: string;
  agentId: string;
  stageId?: string;
  templateId?: string | null;
  templateStageId?: string;
  sendPrompt: boolean;
  worktree?: StartWorktree;
};

export type AttachSessionResult = {
  task: TaskRow;
  run: StageRunRow;
};

type LiveAnswer<T> = { ok: true; value: T } | { ok: false; reason: string; unreachable: boolean };

export type AttachContext = {
  store: DeskStore;
  ready(connectionId: string): boolean;
  inspect(connectionId: string, agentId: string): Promise<LiveAnswer<NormalizedAgent | null>>;
  stamp(): string;
};

type KnownSource = { sourceRunId: string; workspaceId: string } | null;

export async function performAttachExternalSession(
  ctx: AttachContext,
  taskId: string,
  actor: WorkflowActor,
  input: AttachSessionInput,
): Promise<AttachSessionResult> {
  if (input.sendPrompt) {
    throw new HttpError(400, "send_prompt_unsupported", "关联游离会话只绑定观察，不能发送阶段提示词。", undefined,
      "Linking an unmanaged session only observes it and cannot send the stage prompt.");
  }
  const task = requireOpenTask(ctx.store, taskId);
  const project = ctx.store.tasks.getProject(task.project_id);
  if (!project) throw new HttpError(404, "not_found", "项目不存在。", undefined, "Project not found.");
  assertNoUnmetBlocks(ctx.store, task);
  assertEnterable(task, ctx.store.runs.listStageRuns(task.id));
  assertWorktreeMutable(task, input.worktree);
  const plan = resolveTarget(ctx.store, task, project, input);
  const connection = ctx.store.connections.getConnection(input.connectionId);
  if (!connection) throw new HttpError(404, "not_found", "连接不存在。", undefined, "Connection not found.");
  if (!ctx.ready(input.connectionId)) throw unreachable("宿主机不在线，不能关联会话。", "The host is offline, so the session cannot be linked.");
  const inspected = await ctx.inspect(input.connectionId, input.agentId);
  if (!inspected.ok) throw unreachable(inspected.reason, "Paseo could not be reached to verify the session.");
  const agent = inspected.value;
  if (!agent || agent.id !== input.agentId) {
    throw new HttpError(404, "agent_missing", "远端没有这个会话。", undefined, "That session does not exist on the host.");
  }
  assertSessionEligible(agent);
  const endpointGeneration = connection.endpoint_generation;
  const knownSource = await assertWorkspace(ctx, project, plan, input.connectionId, agent, worktreeEnabledFor(task, project, input.worktree));
  if (ctx.store.runs.openStageBindings(input.connectionId, endpointGeneration).some((binding) => binding.agentId === input.agentId)) {
    throw bound();
  }

  const usage = reuseUsageBaseline(ctx.store.runs.listStageRuns(task.id), {
    agentId: agent.id, connectionId: input.connectionId, endpointGeneration,
  }, agent);
  const reserved = ctx.store.transaction(() => reserve(ctx, taskId, actor, input, plan, agent, endpointGeneration, usage, knownSource));
  return response(ctx, taskId, reserved.runId);
}

function reserve(
  ctx: AttachContext,
  taskId: string,
  actor: WorkflowActor,
  input: AttachSessionInput,
  plan: TargetPlan,
  agent: NormalizedAgent,
  endpointGeneration: number,
  usage: { baseline: AgentUsageDto | null; updatedAt: string },
  knownSource: KnownSource,
): { runId: string } {
  const store = ctx.store;
  const task = requireOpenTask(store, taskId);
  const project = store.tasks.getProject(task.project_id);
  if (!project) throw new HttpError(404, "not_found", "项目不存在。", undefined, "Project not found.");
  const connection = store.connections.getConnection(input.connectionId);
  if (!connection || connection.endpoint_generation !== endpointGeneration) {
    throw unreachable("查证期间宿主机端点已变化。", "The host endpoint changed while the session was being verified.");
  }
  assertNoUnmetBlocks(store, task);
  assertWorktreeMutable(task, input.worktree);
  const worktreeEnabled = worktreeEnabledFor(task, project, input.worktree);
  if (plan.kind === "template") {
    if (store.workflow.taskHasStages(taskId)) {
      throw new HttpError(409, "workflow_busy", "任务流程已经变化，请重新选择阶段。", undefined, "The task workflow changed. Choose the stage again.");
    }
    const resolvedId = input.templateId || task.template_id || project.default_template_id;
    if (resolvedId !== plan.templateId) {
      throw new HttpError(409, "workflow_busy", "模板偏好已经变化，请重新选择。", undefined, "The template preference changed. Choose again.");
    }
    const first = store.templates.listWorkflowStages(resolvedId)[0];
    if (!first || first.id !== plan.templateStageId || first.kind !== "agent") {
      throw new HttpError(409, "workflow_busy", "模板的当前阶段已经变化，请重新选择。", undefined, "The template's current stage changed. Choose again.");
    }
  } else if (currentStage(store, task)?.id !== plan.stageId) {
    throw new HttpError(409, "workflow_busy", "任务流程已经变化，请重新选择阶段。", undefined, "The task workflow changed. Choose the stage again.");
  }
  const placeholder = assertEnterable(task, store.runs.listStageRuns(taskId));
  if (store.runs.openStageBindings(input.connectionId, endpointGeneration).some((binding) => binding.agentId === agent.id)) throw bound();
  const now = ctx.stamp();
  if (task.workflow_state === "idle") freezeWorktree(store, task, project, input.worktree, now);
  assertWorkspaceCurrent(store, task, project, plan, input.connectionId, agent, knownSource, worktreeEnabled);

  let stage: TaskStageRow;
  if (plan.kind === "template") {
    store.workflow.bindTaskTemplate(taskId, plan.templateId, now);
    const created = store.workflow.listTaskStages(taskId).find((item) => item.source_stage_id === plan.templateStageId);
    if (!created || created.kind !== "agent") {
      throw new HttpError(400, "bad_stage", "模板里没有这个 Agent 阶段。", undefined, "That Agent stage is not in the template.");
    }
    stage = created;
  } else {
    const current = store.workflow.getActiveTaskStage(plan.stageId);
    if (!current || current.task_id !== taskId) {
      throw new HttpError(400, "bad_stage", "目标阶段不存在。", undefined, "The target stage does not exist.");
    }
    assertStageBindable(current);
    stage = current;
  }
  store.workflow.updateTaskStage(stage.id, { status: "active", updated_at: now });
  if (placeholder) {
    store.runs.updateStageRun(placeholder.id, { status: "canceled", finished_at: now, updated_at: now });
  }
  const runId = newId("run");
  const rejectionJson = task.current_stage_id === stage.id ? task.pending_stage_rejection_json ?? null : null;
  store.runs.insertStageRun({
    id: runId,
    task_id: taskId,
    task_stage_id: stage.id,
    attempt: store.workflow.maxStageAttempt(stage.id) + 1,
    kind: "agent",
    status: "awaiting_delivery",
    connection_id: input.connectionId,
    paseo_agent_id: agent.id,
    paseo_agent_title: agent.title,
    paseo_workspace_id: agent.workspaceId,
    paseo_endpoint_generation: endpointGeneration,
    provider: agent.provider,
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    rejection_json: rejectionJson,
    cwd: agent.cwd,
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    finished_at: null,
    updated_at: now,
    auto_reject_parked: 0,
  });
  store.runs.markExternalSession(runId);
  const held = humanHeld(store, task);
  store.tasks.updateTask(taskId, {
    current_stage_id: stage.id,
    current_run_id: runId,
    workflow_state: "awaiting_delivery",
    status: held ? "blocked" : "in_progress",
    pending_stage_rejection_json: null,
    updated_at: now,
  });
  const inserted = store.runs.getStageRun(runId);
  const history = inserted ? updateUsageHistory(
    { ...inserted, paseo_agent_id: agent.id, connection_id: input.connectionId, paseo_endpoint_generation: endpointGeneration },
    null,
    { baseline: usage.baseline, updatedAt: usage.updatedAt },
  ) : null;
  store.runs.updateStageRun(runId, {
    paseo_runtime_collected: agent.status === "closed" ? 1 : 0,
    ...(history ? { usage_json: history } : {}),
    updated_at: now,
  });
  ctx.store.collaboration.insertActivity({
    id: newId("act"), task_id: taskId, actor_type: actor.kind, actor_name: actor.name, kind: "session_attached",
    body: `已将游离会话「${agent.title?.trim() || "未命名会话"}」关联到阶段「${stage.name}」。`,
    created_at: now,
  });
  return { runId };
}

function response(ctx: AttachContext, taskId: string, runId: string): AttachSessionResult {
  const task = ctx.store.tasks.getTask(taskId);
  const run = ctx.store.runs.getStageRun(runId);
  if (!task || !run) throw new HttpError(404, "not_found", "任务不存在。", undefined, "Task not found.");
  return { task, run };
}

type TargetPlan =
  | { kind: "existing"; stageId: string; stageIds: string }
  | { kind: "template"; templateId: string; templateStageId: string; stages: WorkflowStageRow[] };

function resolveTarget(store: DeskStore, task: TaskRow, project: ProjectRow, input: AttachSessionInput): TargetPlan {
  if (store.workflow.taskHasStages(task.id)) {
    if (input.templateStageId) throw new HttpError(400, "bad_field", "已有流程不能再传模板阶段。", undefined, "A task that already has stages cannot take a template stage.");
    if (input.templateId && input.templateId !== task.template_id) {
      throw new HttpError(409, "already_bound", "任务已经绑定了流程，不能改用另一张模板。", undefined, "This task already has a workflow and cannot switch templates.");
    }
    const stage = currentStage(store, task);
    if (!stage) throw new HttpError(400, "bad_stage", "没有可进入的阶段。", undefined, "There is no stage ready to enter.");
    if (stage.kind !== "agent") {
      throw new HttpError(400, "invalid_stage_kind", "当前应进入的阶段不是 Agent 阶段。", undefined, "The stage that should be entered next is not an Agent stage.");
    }
    if (input.stageId && input.stageId !== stage.id) {
      const named = store.workflow.getActiveTaskStage(input.stageId);
      if (!named || named.task_id !== task.id) throw new HttpError(400, "bad_stage", "目标阶段不存在。", undefined, "The target stage does not exist.");
      if (named.kind !== "agent") throw new HttpError(400, "invalid_stage_kind", "只能关联到 Agent 阶段。", undefined, "Only an Agent stage can be linked.");
      if (named.status === "delivered" || named.status === "skipped") throw new HttpError(400, "bad_stage", "这个阶段已经结束，不能再关联会话。", undefined, "That stage is already finished and cannot be linked.");
      throw new HttpError(409, "not_current_stage", "只能关联到当前应进入的阶段。", undefined, "Only the stage that should be entered next can be linked.");
    }
    return { kind: "existing", stageId: stage.id, stageIds: store.workflow.listTaskStages(task.id).map((item) => `${item.id}:${item.status}`).join("\0") };
  }
  if (task.workflow_state !== "idle") {
    throw new HttpError(409, "workflow_busy", "任务不是未开始状态，不能按模板关联。", undefined, "Only an idle task without stages can be linked from a template.");
  }
  if (input.stageId) throw new HttpError(400, "bad_field", "未启动的任务不能指定已有阶段。", undefined, "An unstarted task cannot take an existing stage id.");
  const templateId = input.templateId || task.template_id || project.default_template_id;
  if (!templateId) {
    throw new HttpError(400, "no_template", "没有可用流程模板，请先选择模板。", undefined, "No workflow template is configured. Choose a template first.");
  }
  const { stages } = store.workflow.requireTaskTemplate(templateId);
  const first = stages[0];
  if (!first) throw new HttpError(400, "bad_stage", "模板里没有阶段。", undefined, "The template has no stages.");
  if (first.kind !== "agent") {
    throw new HttpError(400, "invalid_stage_kind", "模板第一个阶段不是 Agent 阶段，不能越过门禁绑定。", undefined, "The template's first stage is not an Agent stage, so it cannot be linked past that gate.");
  }
  if (input.templateStageId && input.templateStageId !== first.id) {
    const named = stages.find((stage) => stage.id === input.templateStageId);
    if (!named) throw new HttpError(400, "bad_stage", "模板里没有这个阶段。", undefined, "That stage is not in the template.");
    if (named.kind !== "agent") throw new HttpError(400, "invalid_stage_kind", "只能关联到 Agent 阶段。", undefined, "Only an Agent stage can be linked.");
    throw new HttpError(409, "not_current_stage", "只能关联到模板当前应进入的第一个阶段。", undefined, "Only the template's first stage can be linked.");
  }
  return { kind: "template", templateId, templateStageId: first.id, stages };
}

function currentStage(store: DeskStore, task: TaskRow): TaskStageRow | null {
  return selectPendingStage(task.current_stage_id, store.workflow.listTaskStages(task.id));
}

function assertStageBindable(stage: TaskStageRow): void {
  if (stage.kind !== "agent") {
    throw new HttpError(400, "invalid_stage_kind", "只能关联到 Agent 阶段。", undefined, "Only an Agent stage can be linked.");
  }
  if (stage.status === "delivered" || stage.status === "skipped") {
    throw new HttpError(400, "bad_stage", "这个阶段已经结束，不能再关联会话。", undefined, "That stage is already finished and cannot be linked.");
  }
}

function requireOpenTask(store: DeskStore, taskId: string): TaskRow {
  const task = store.tasks.getTask(taskId);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。", undefined, "Task not found.");
  if (isTaskClosed(task)) {
    throw new HttpError(409, "task_closed", "任务已关闭，不能关联会话。", undefined, "This task is closed and cannot be linked.");
  }
  if (task.status === "done" || task.workflow_state === "completed") {
    throw new HttpError(409, "already_done", "任务已经完成，不能关联会话。", undefined, "This task is already complete and cannot be linked.");
  }
  return task;
}

function assertNoUnmetBlocks(store: DeskStore, task: TaskRow): void {
  const unmet = store.tasks.listBlockLinks().filter((link) => link.target_task_id === task.id && !isBlockSatisfied(store, link));
  if (unmet.length > 0) {
    throw new HttpError(409, "waiting_dependencies", "上游阻塞还没完成，不能关联会话。", undefined, "Upstream blockers are still open, so this session cannot be linked.");
  }
}

function assertEnterable(task: TaskRow, runs: StageRunRow[]): StageRunRow | null {
  const open = runs.filter((run) => OPEN_STATUS[run.status] === true);
  if (task.workflow_state === "waiting_dependencies") {
    throw new HttpError(409, "waiting_dependencies", "上游阻塞还没完成，不能关联会话。", undefined, "Upstream blockers are still open, so this session cannot be linked.");
  }
  if (task.workflow_state === "waiting_human") {
    throw new HttpError(409, open.length ? "stage_run_open" : "waiting_human",
      open.length ? "任务已有进行中的阶段运行，不能覆盖。" : "任务还在等人工处理，不能越过这个门禁。", undefined,
      open.length ? "This task already has an open stage run and cannot be replaced." : "This task is waiting for a person and cannot skip that gate.");
  }
  if (task.workflow_state !== "idle" && task.workflow_state !== "waiting_slot" && task.workflow_state !== "failed") {
    throw new HttpError(409, open.length ? "stage_run_open" : "workflow_busy",
      open.length ? "任务已有进行中的阶段运行，不能覆盖。" : "任务当前不能进入下一阶段。", undefined,
      open.length ? "This task already has an open stage run and cannot be replaced." : "This task cannot enter another stage right now.");
  }
  if (open.length === 0) return null;
  const only = open.length === 1 ? open[0] : null;
  const placeholder = only && task.workflow_state === "waiting_slot" && only.status === "starting"
    && !only.paseo_agent_id && !only.spawn_nonce && !only.reuse_dispatch_json && !only.unreconciled_nonce
    ? only : null;
  if (!placeholder) {
    throw new HttpError(409, "stage_run_open", "任务已有进行中的阶段运行，不能覆盖。", undefined, "This task already has an open stage run and cannot be replaced.");
  }
  return placeholder;
}

function assertSessionEligible(agent: NormalizedAgent): void {
  if (agent.archivedAt !== null) {
    throw new HttpError(409, "session_not_eligible", "这个会话已归档，不能关联。", undefined, "This session is archived and cannot be linked.");
  }
  const resumableClosed = agent.status === "closed" && agent.resumable !== false;
  if (agent.status !== "idle" && !resumableClosed) {
    throw new HttpError(409, "session_not_eligible", "只能关联空闲或可恢复的已关闭会话。", undefined, "Only an idle session or a resumable closed session can be linked.");
  }
  if (agent.pendingPermissions.length > 0) {
    throw new HttpError(409, "session_has_permissions", "这个会话有待批权限，不能关联，也不会代为批准。", undefined,
      "This session has pending permissions. It cannot be linked, and Folio will not approve them.");
  }
  if (agent.labels?.["folio.task_id"]?.trim()) {
    throw new HttpError(409, "session_owned_by_folio", "这个会话已属于 Folio 任务，不能当作游离会话关联。", undefined,
      "This session already belongs to a Folio task and cannot be linked as an unmanaged session.");
  }
}

async function assertWorkspace(
  ctx: AttachContext,
  project: ProjectRow,
  plan: TargetPlan,
  connectionId: string,
  agent: NormalizedAgent,
  worktreeEnabled: boolean,
): Promise<KnownSource> {
  const stages = plan.kind === "template"
    ? plan.stages
    : listExistingStages(ctx.store, plan.stageId);
  const target = plan.kind === "template"
    ? plan.stages.find((stage) => stage.id === plan.templateStageId)
    : stages.find((stage) => stage.id === plan.stageId);
  if (!target) throw goneStage();
  if (!worktreeEnabled) {
    assertLocalWorkspace(target, project, connectionId, agent);
    return null;
  }
  const taskId = plan.kind === "template" ? null : (target as TaskStageRow).task_id;
  let known: KnownSource = null;
  if (taskId) {
    const source = unresolvedOwnerSource(ctx.store, project, stages, target, taskId);
    if (source && !source.paseo_workspace_id && source.paseo_agent_id && source.connection_id) {
      if (!ctx.ready(source.connection_id)) throw unreachable("找不到前序工作区：宿主机不在线。", "The earlier workspace could not be checked because the host is offline.");
      const answer = await ctx.inspect(source.connection_id, source.paseo_agent_id);
      if (!answer.ok) throw unreachable(answer.reason, "Paseo could not be reached to verify the earlier workspace.");
      if (!answer.value?.workspaceId) throw mismatch();
      known = { sourceRunId: source.id, workspaceId: answer.value.workspaceId };
    }
  }
  return workspaceDecision(ctx.store, project, stages, target, taskId, connectionId, agent, known, worktreeEnabled);
}

function assertLocalWorkspace(
  target: TaskStageRow | WorkflowStageRow,
  project: ProjectRow,
  connectionId: string,
  agent: NormalizedAgent,
): void {
  const expectedConnectionId = target.connection_id ?? project.default_connection_id;
  const expectedCwd = normalizeDir(target.cwd || project.default_cwd || "");
  if (expectedConnectionId && connectionId !== expectedConnectionId) throw mismatch();
  if (expectedCwd && normalizeDir(agent.cwd) !== expectedCwd) throw mismatch();
}

function assertFirstOwner(
  target: TaskStageRow | WorkflowStageRow,
  project: ProjectRow,
  connectionId: string,
  agent: NormalizedAgent,
): void {
  const expectedConnectionId = target.connection_id ?? project.default_connection_id;
  const expectedCwd = normalizeDir(target.cwd || project.default_cwd || "");
  if (expectedConnectionId && connectionId !== expectedConnectionId) throw mismatch();
  if (!agent.workspaceId?.trim()) throw mismatch();
  if (expectedCwd && normalizeDir(agent.cwd) === expectedCwd) throw mismatch();
}

function workspaceSource(store: DeskStore, taskId: string, owner: TaskStageRow): StageRunRow | null {
  const rows = store.runs.listStageRuns(taskId)
    .filter((run) => run.task_stage_id === owner.id && (run.paseo_agent_id || run.paseo_workspace_id))
    .sort((left, right) => right.started_at.localeCompare(left.started_at) || right.id.localeCompare(left.id));
  if (rows[0]) return rows[0];
  const carried = owner.carried_workspace_run_id ? store.runs.getStageRun(owner.carried_workspace_run_id) : null;
  return carried?.task_id === taskId && carried.paseo_workspace_id ? carried : null;
}

function assertWorkspaceCurrent(
  store: DeskStore,
  task: TaskRow,
  project: ProjectRow,
  plan: TargetPlan,
  connectionId: string,
  agent: NormalizedAgent,
  known: KnownSource,
  worktreeEnabled: boolean,
): void {
  if (plan.kind === "template") {
    const stages = store.templates.listWorkflowStages(plan.templateId);
    const target = stages.find((stage) => stage.id === plan.templateStageId);
    if (!target || target.kind !== "agent") {
      throw new HttpError(400, "bad_stage", "模板里没有这个 Agent 阶段。", undefined, "That Agent stage is not in the template.");
    }
    workspaceDecision(store, project, stages, target, null, connectionId, agent, null, worktreeEnabled);
    return;
  }
  const stages = store.workflow.listTaskStages(task.id);
  const target = stages.find((stage) => stage.id === plan.stageId);
  if (!target) throw new HttpError(400, "bad_stage", "目标阶段不存在。", undefined, "The target stage does not exist.");
  workspaceDecision(store, project, stages, target, task.id, connectionId, agent, known, worktreeEnabled);
}

function unresolvedOwnerSource(
  store: DeskStore,
  project: ProjectRow,
  stages: Array<TaskStageRow | WorkflowStageRow>,
  target: TaskStageRow | WorkflowStageRow,
  taskId: string,
): StageRunRow | null {
  const role = isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolate_workspace === 1,
    groupKey: isolationGroupKey(stage.connection_id ?? project.default_connection_id, stage.cwd || project.default_cwd || null),
  }))).get(target.position);
  if (!role) return null;
  const owner = stages.find((stage) => stage.position === role.ownerPosition);
  return owner ? workspaceSource(store, taskId, owner as TaskStageRow) : null;
}

function workspaceDecision(
  store: DeskStore,
  project: ProjectRow,
  stages: Array<TaskStageRow | WorkflowStageRow>,
  target: TaskStageRow | WorkflowStageRow,
  taskId: string | null,
  connectionId: string,
  agent: NormalizedAgent,
  known: KnownSource,
  worktreeEnabled: boolean,
): KnownSource {
  if (!worktreeEnabled) {
    assertLocalWorkspace(target, project, connectionId, agent);
    return null;
  }
  const roles = isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolate_workspace === 1,
    groupKey: isolationGroupKey(stage.connection_id ?? project.default_connection_id, stage.cwd || project.default_cwd || null),
  })));
  const role = roles.get(target.position);
  if (!role) {
    assertLocalWorkspace(target, project, connectionId, agent);
    return null;
  }
  const owner = stages.find((stage) => stage.position === role.ownerPosition);
  if (!owner) throw mismatch();
  if (!taskId) {
    if (role.role === "follower") throw mismatch();
    assertFirstOwner(target, project, connectionId, agent);
    return null;
  }
  const source = workspaceSource(store, taskId, owner as TaskStageRow);
  if (!source) {
    if (role.role === "follower") throw mismatch();
    assertFirstOwner(target, project, connectionId, agent);
    return null;
  }
  const connection = source.connection_id ? store.connections.getConnection(source.connection_id) : null;
  if (!sameEndpoint(source, connection)) throw mismatch();
  const workspaceId = source.paseo_workspace_id || (known?.sourceRunId === source.id ? known.workspaceId : null);
  if (!workspaceId || connectionId !== source.connection_id || agent.workspaceId !== workspaceId) throw mismatch();
  return { sourceRunId: source.id, workspaceId };
}

function humanHeld(store: DeskStore, task: TaskRow): boolean {
  if (task.status !== "blocked") return false;
  if (task.workflow_state !== "blocked" && task.workflow_state !== "failed") return true;
  return store.collaboration.humanBlockMarked(task.id);
}

function worktreeEnabledFor(task: { worktree_enabled: number | null }, project: ProjectRow, worktree: StartWorktree | undefined): boolean {
  const specified = worktree !== undefined && Object.hasOwn(worktree, "enabled");
  if (!specified) return effectiveWorktreeEnabled(task, project);
  if (worktree.enabled == null) return (project.worktree_enabled ?? 1) === 1;
  return worktree.enabled === 1;
}

function assertWorktreeMutable(task: TaskRow, worktree: StartWorktree | undefined): void {
  if (!worktree || (!Object.hasOwn(worktree, "enabled") && !Object.hasOwn(worktree, "base"))) return;
  if (task.workflow_state === "idle") return;
  throw new HttpError(409, "already_bound", "流程已经启动，不能再改 worktree 设置。", undefined,
    "The workflow has already started, so worktree settings are locked.");
}

function freezeWorktree(store: DeskStore, task: TaskRow, project: ProjectRow, worktree: StartWorktree | undefined, now: string): void {
  const specified = worktree !== undefined && Object.hasOwn(worktree, "enabled");
  const enabled = !specified
    ? (task.worktree_enabled !== null ? task.worktree_enabled : (project.worktree_enabled ?? 1))
    : worktree.enabled == null ? (project.worktree_enabled ?? 1) : worktree.enabled;
  const base = worktree !== undefined && Object.hasOwn(worktree, "base") ? worktree.base ?? null : task.worktree_base;
  store.tasks.updateTask(task.id, { worktree_enabled: enabled, worktree_base: base, updated_at: now });
}

function normalizeDir(value: string): string {
  const trimmed = value.trim();
  return trimmed === "/" ? "/" : trimmed.replace(/\/+$/, "");
}

function mismatch(): HttpError {
  return new HttpError(409, "workspace_mismatch", "会话的工作区或目录和这个阶段不一致，没有改动任务。", undefined,
    "The session workspace or directory does not match this stage. The task was not changed.");
}

function goneStage(): HttpError {
  return new HttpError(409, "workflow_busy", "目标阶段已经不在，请重新选择。", undefined, "That stage is gone. Choose the stage again.");
}

function listExistingStages(store: DeskStore, stageId: string): TaskStageRow[] {
  const stage = store.workflow.getActiveTaskStage(stageId);
  if (!stage) throw goneStage();
  return store.workflow.listTaskStages(stage.task_id);
}

function bound(): HttpError {
  return new HttpError(409, "session_already_bound", "这个会话已经绑在一个未结束的阶段上。", undefined, "This session is already bound to an open stage.");
}

function unreachable(message: string, english: string): HttpError {
  return new HttpError(409, "paseo_unreachable", message, undefined, english);
}
