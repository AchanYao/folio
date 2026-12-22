import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import { selectPendingStage } from "@shared/pending-stage.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { WorkflowStageRow } from "../store/templates.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import { HttpError, httpError } from "../errors.js";
import { sameEndpoint } from "./ports/paseo-helpers.js";
import { effectiveWorktreeEnabled, type StartWorktree } from "../project-fields.js";
import { isTaskClosed } from "./task-closure.js";
import { reuseUsageBaseline, updateUsageHistory } from "./task-cost.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";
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
  store: FolioStore;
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
    throw httpError(400, "send_prompt_unsupported", "task.send_prompt_unsupported");
  }
  const task = requireOpenTask(ctx.store, taskId);
  const project = ctx.store.tasks.getProject(task.project_id);
  if (!project) throw httpError(404, "not_found", "project.not_found");
  assertNoUnmetBlocks(ctx.store, task);
  assertEnterable(task, ctx.store.runs.listStageRuns(task.id));
  assertWorktreeMutable(task, input.worktree);
  const plan = resolveTarget(ctx.store, task, project, input);
  const connection = ctx.store.connections.getConnection(input.connectionId);
  if (!connection) throw httpError(404, "not_found", "connection.not_found");
  if (!ctx.ready(input.connectionId)) throw httpError(409, "paseo_unreachable", "session.host_offline");
  const inspected = await ctx.inspect(input.connectionId, input.agentId);
  if (!inspected.ok) {
    throw new HttpError(409, "paseo_unreachable", inspected.reason, undefined, "Paseo could not be reached to verify the session.");
  }
  const agent = inspected.value;
  if (!agent || agent.id !== input.agentId) {
    throw httpError(404, "agent_missing", "session.agent_missing");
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
  if (!project) throw httpError(404, "not_found", "project.not_found");
  const connection = store.connections.getConnection(input.connectionId);
  if (!connection || connection.endpoint_generation !== endpointGeneration) {
    throw httpError(409, "paseo_unreachable", "session.endpoint_changed");
  }
  assertNoUnmetBlocks(store, task);
  assertWorktreeMutable(task, input.worktree);
  const worktreeEnabled = worktreeEnabledFor(task, project, input.worktree);
  if (plan.kind === "template") {
    if (store.workflow.taskHasStages(taskId)) {
      throw httpError(409, "workflow_busy", "session.workflow_changed");
    }
    const resolvedId = input.templateId || task.template_id || project.default_template_id;
    if (resolvedId !== plan.templateId) {
      throw httpError(409, "workflow_busy", "session.template_changed");
    }
    const first = store.templates.listWorkflowStages(resolvedId)[0];
    if (!first || first.id !== plan.templateStageId || first.kind !== "agent") {
      throw httpError(409, "workflow_busy", "session.template_stage_changed");
    }
  } else if (currentStage(store, task)?.id !== plan.stageId) {
    throw httpError(409, "workflow_busy", "session.workflow_changed");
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
      throw httpError(400, "bad_stage", "session.template_agent_stage_missing");
    }
    stage = created;
  } else {
    const current = store.workflow.getActiveTaskStage(plan.stageId);
    if (!current || current.task_id !== taskId) {
      throw httpError(400, "bad_stage", "session.stage_missing");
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
  reconcileInboxNotificationTasks(store, [taskId], { now });
  return { runId };
}

function response(ctx: AttachContext, taskId: string, runId: string): AttachSessionResult {
  const task = ctx.store.tasks.getTask(taskId);
  const run = ctx.store.runs.getStageRun(runId);
  if (!task || !run) throw httpError(404, "not_found", "task.not_found");
  return { task, run };
}

type TargetPlan =
  | { kind: "existing"; stageId: string; stageIds: string }
  | { kind: "template"; templateId: string; templateStageId: string; stages: WorkflowStageRow[] };

function resolveTarget(store: FolioStore, task: TaskRow, project: ProjectRow, input: AttachSessionInput): TargetPlan {
  if (store.workflow.taskHasStages(task.id)) {
    if (input.templateStageId) throw httpError(400, "bad_field", "session.template_stage_not_allowed");
    if (input.templateId && input.templateId !== task.template_id) {
      throw httpError(409, "already_bound", "session.template_locked");
    }
    const stage = currentStage(store, task);
    if (!stage) throw httpError(400, "bad_stage", "session.no_stage_to_enter");
    if (stage.kind !== "agent") {
      throw httpError(400, "invalid_stage_kind", "session.next_stage_not_agent");
    }
    if (input.stageId && input.stageId !== stage.id) {
      const named = store.workflow.getActiveTaskStage(input.stageId);
      if (!named || named.task_id !== task.id) throw httpError(400, "bad_stage", "session.stage_missing");
      if (named.kind !== "agent") throw httpError(400, "invalid_stage_kind", "session.agent_stage_only");
      if (named.status === "delivered" || named.status === "skipped") throw httpError(400, "bad_stage", "session.stage_finished");
      throw httpError(409, "not_current_stage", "session.not_next_stage");
    }
    return { kind: "existing", stageId: stage.id, stageIds: store.workflow.listTaskStages(task.id).map((item) => `${item.id}:${item.status}`).join("\0") };
  }
  if (task.workflow_state !== "idle") {
    throw httpError(409, "workflow_busy", "session.not_idle");
  }
  if (input.stageId) throw httpError(400, "bad_field", "session.unstarted_stage_given");
  const templateId = input.templateId || task.template_id || project.default_template_id;
  if (!templateId) {
    throw httpError(400, "no_template", "template.none_available");
  }
  const { stages } = store.workflow.requireTaskTemplate(templateId);
  const first = stages[0];
  if (!first) throw httpError(400, "bad_stage", "session.template_empty");
  if (first.kind !== "agent") {
    throw httpError(400, "invalid_stage_kind", "session.template_first_not_agent");
  }
  if (input.templateStageId && input.templateStageId !== first.id) {
    const named = stages.find((stage) => stage.id === input.templateStageId);
    if (!named) throw httpError(400, "bad_stage", "session.template_stage_missing");
    if (named.kind !== "agent") throw httpError(400, "invalid_stage_kind", "session.agent_stage_only");
    throw httpError(409, "not_current_stage", "session.template_first_only");
  }
  return { kind: "template", templateId, templateStageId: first.id, stages };
}

function currentStage(store: FolioStore, task: TaskRow): TaskStageRow | null {
  return selectPendingStage(task.current_stage_id, store.workflow.listTaskStages(task.id));
}

function assertStageBindable(stage: TaskStageRow): void {
  if (stage.kind !== "agent") {
    throw httpError(400, "invalid_stage_kind", "session.agent_stage_only");
  }
  if (stage.status === "delivered" || stage.status === "skipped") {
    throw httpError(400, "bad_stage", "session.stage_finished");
  }
}

function requireOpenTask(store: FolioStore, taskId: string): TaskRow {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  if (isTaskClosed(task)) {
    throw httpError(409, "task_closed", "session.task_closed");
  }
  if (task.status === "done" || task.workflow_state === "completed") {
    throw httpError(409, "already_done", "session.task_done");
  }
  return task;
}

function assertNoUnmetBlocks(store: FolioStore, task: TaskRow): void {
  const unmet = store.tasks.listBlockLinks().filter((link) => link.target_task_id === task.id && !isBlockSatisfied(store, link));
  if (unmet.length > 0) {
    throw httpError(409, "waiting_dependencies", "session.blocked");
  }
}

function assertEnterable(task: TaskRow, runs: StageRunRow[]): StageRunRow | null {
  const open = runs.filter((run) => OPEN_STATUS[run.status] === true);
  if (task.workflow_state === "waiting_dependencies") {
    throw httpError(409, "waiting_dependencies", "session.blocked");
  }
  if (task.workflow_state === "waiting_human") {
    throw open.length
      ? httpError(409, "stage_run_open", "session.run_open")
      : httpError(409, "waiting_human", "session.waiting_human");
  }
  if (task.workflow_state !== "idle" && task.workflow_state !== "waiting_slot" && task.workflow_state !== "failed") {
    throw open.length
      ? httpError(409, "stage_run_open", "session.run_open")
      : httpError(409, "workflow_busy", "session.workflow_busy");
  }
  if (open.length === 0) return null;
  const only = open.length === 1 ? open[0] : null;
  const placeholder = only && task.workflow_state === "waiting_slot" && only.status === "starting"
    && !only.paseo_agent_id && !only.spawn_nonce && !only.reuse_dispatch_json && !only.unreconciled_nonce
    ? only : null;
  if (!placeholder) {
    throw httpError(409, "stage_run_open", "session.run_open");
  }
  return placeholder;
}

function assertSessionEligible(agent: NormalizedAgent): void {
  if (agent.archivedAt !== null) {
    throw httpError(409, "session_not_eligible", "session.archived");
  }
  const resumableClosed = agent.status === "closed" && agent.resumable !== false;
  if (agent.status !== "idle" && !resumableClosed) {
    throw httpError(409, "session_not_eligible", "session.not_eligible");
  }
  if (agent.pendingPermissions.length > 0) {
    throw httpError(409, "session_has_permissions", "session.pending_permissions");
  }
  if (agent.labels?.["folio.task_id"]?.trim()) {
    throw httpError(409, "session_owned_by_folio", "session.owned_by_folio");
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
      if (!ctx.ready(source.connection_id)) throw httpError(409, "paseo_unreachable", "session.earlier_workspace_offline");
      const answer = await ctx.inspect(source.connection_id, source.paseo_agent_id);
      if (!answer.ok) {
        throw new HttpError(409, "paseo_unreachable", answer.reason, undefined, "Paseo could not be reached to verify the earlier workspace.");
      }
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

function workspaceSource(store: FolioStore, taskId: string, owner: TaskStageRow): StageRunRow | null {
  const rows = store.runs.listStageRuns(taskId)
    .filter((run) => run.task_stage_id === owner.id && (run.paseo_agent_id || run.paseo_workspace_id))
    .sort((left, right) => right.started_at.localeCompare(left.started_at) || right.id.localeCompare(left.id));
  if (rows[0]) return rows[0];
  const carried = owner.carried_workspace_run_id ? store.runs.getStageRun(owner.carried_workspace_run_id) : null;
  return carried?.task_id === taskId && carried.paseo_workspace_id ? carried : null;
}

function assertWorkspaceCurrent(
  store: FolioStore,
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
      throw httpError(400, "bad_stage", "session.template_agent_stage_missing");
    }
    workspaceDecision(store, project, stages, target, null, connectionId, agent, null, worktreeEnabled);
    return;
  }
  const stages = store.workflow.listTaskStages(task.id);
  const target = stages.find((stage) => stage.id === plan.stageId);
  if (!target) throw httpError(400, "bad_stage", "session.stage_missing");
  workspaceDecision(store, project, stages, target, task.id, connectionId, agent, known, worktreeEnabled);
}

function unresolvedOwnerSource(
  store: FolioStore,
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
  store: FolioStore,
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

function humanHeld(store: FolioStore, task: TaskRow): boolean {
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
  throw httpError(409, "already_bound", "session.worktree_locked");
}

function freezeWorktree(store: FolioStore, task: TaskRow, project: ProjectRow, worktree: StartWorktree | undefined, now: string): void {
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
  return httpError(409, "workspace_mismatch", "session.workspace_mismatch");
}

function goneStage(): HttpError {
  return httpError(409, "workflow_busy", "session.stage_gone");
}

function listExistingStages(store: FolioStore, stageId: string): TaskStageRow[] {
  const stage = store.workflow.getActiveTaskStage(stageId);
  if (!stage) throw goneStage();
  return store.workflow.listTaskStages(stage.task_id);
}

function bound(): HttpError {
  return httpError(409, "session_already_bound", "session.already_bound");
}
