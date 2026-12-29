import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import { isAgentWaitingOnWork } from "@shared/liveness.js";
import { selectPendingStage } from "@shared/pending-stage.js";
import { newId } from "../crypto.js";
import { assertProjectActive } from "../default-project.js";
import { HttpError, httpError } from "../errors.js";
import { assertAttachSessionPermissions } from "../token-auth.js";
import type { StartWorktree } from "../project-fields.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { TaskStageRow } from "../store/workflow.js";
import {
  aliasEndpointsForAttach,
  assertAdoptConcurrencyCapacity,
  assertCanAttach,
  assertConnectionMatchesServerId,
  assertEnterable,
  assertNoUnmetBlocks,
  assertStageBindable,
  assertWorktreeMutable,
  attachAgentLockKey,
  decideAttachWorkspace,
  freezeWorktree,
  humanHeld,
  inspectAndVerifyWorkspace,
  requireOpenTask,
  resolveAttachConnection,
  resolveExistingTarget,
  resolveTemplateTarget,
  stageSignatureOf,
  worktreeEnabledFor,
  type KnownSource,
  type TargetPlan,
} from "./attach-session-workspace.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";
import type { AdmissionEligibility } from "./resource-pools/admission.js";
import { reuseUsageBaseline, updateUsageHistory } from "./task-cost.js";
import { insertPreparedTaskInTx, prepareTaskCreate, type PreparedTaskCreate } from "./tasks/service.js";
import type { DeliverySettlement } from "./workflow/delivery-commit.js";
import { assertNoBlockingReviewBrief, type WorkflowActor } from "./workflow/rules.js";

const LABEL_SYNC_TIMEOUT_MS = 5_000;

export type AttachMode = "adopt" | "deliver";

export type AttachLabelSyncResult =
  | { synced: true }
  | { synced: false; error: string };

export type AttachSessionInput = {
  connectionId?: string;
  serverId?: string;
  workspaceId?: string;
  agentId: string;
  stageId?: string;
  templateId?: string | null;
  templateStageId?: string;
  mode?: AttachMode;
  summary?: string;
  nextAction?: string;
  sendPrompt: boolean;
  worktree?: StartWorktree;
};

export type AttachSessionResult = {
  task: TaskRow;
  run: StageRunRow;
  skippedStageIds: string[];
  labelSync: AttachLabelSyncResult;
};

type LiveAnswer<T> = { ok: true; value: T } | { ok: false; reason: string; unreachable: boolean };

export type AttachContext = {
  store: FolioStore;
  ready(connectionId: string): boolean;
  inspect(connectionId: string, agentId: string): Promise<LiveAnswer<NormalizedAgent | null>>;
  cachedAgent?(connectionId: string, agentId: string): NormalizedAgent | null;
  stamp(): string;
  liveServerId?(connectionId: string): string | null;
  exclusive?<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T>;
  primeAndFollowRunning?(connectionId: string, agent: NormalizedAgent, runId: string, follow?: boolean): void;
  onBind?(connectionId: string, agentId: string, endpointGeneration: number): void;
  advanceAfterDeliveryInTx?(
    task: TaskRow,
    run: StageRunRow,
    stage: TaskStageRow,
    actor: WorkflowActor,
    summary: string,
    nextAction: string,
    now: string,
  ): DeliverySettlement;
  settleDelivery?(settlement: DeliverySettlement): void;
  eligibility?(): AdmissionEligibility;
  scheduleSlotDrain?(): void;
  updateAgentLabels?(connectionId: string, agentId: string, labels: Record<string, string>, expectedEndpointGeneration: number): Promise<void>;
  knownSecrets?(): string[];
  labelSyncTimeoutMs?: number;
};

export async function performAttachExternalSession(
  ctx: AttachContext,
  taskId: string,
  actor: WorkflowActor,
  input: AttachSessionInput,
): Promise<AttachSessionResult> {
  assertCanAttach(actor);
  const mode = validateAttachInput(input);
  const task = requireOpenTask(ctx.store, taskId);
  const project = ctx.store.tasks.getProject(task.project_id);
  if (!project) throw httpError(404, "not_found", "project.not_found");
  assertNoUnmetBlocks(ctx.store, task);
  assertEnterable(task, ctx.store.runs.listStageRuns(task.id));
  assertNoBlockingReviewBrief(ctx.store, task.id, undefined, { blockRevisionRequested: false });
  assertWorktreeMutable(task, input.worktree, ctx.store.workflow.taskHasStages(task.id));
  const plan = resolveExistingTarget(ctx.store, task, project, input);
  const initialConn = resolveAttachConnection({
    store: ctx.store,
    liveServerId: ctx.liveServerId,
    connectionId: input.connectionId,
    serverId: input.serverId,
    expectedConnectionId: plan.expectedConnectionId,
  });
  const lockKeys = [
    attachAgentLockKey(ctx.store, ctx.liveServerId, initialConn.connection.id, input.agentId, initialConn.serverId),
    `attach-task:${taskId}`,
  ].sort();
  return runExclusive(ctx, lockKeys, () => executeAttachExisting(ctx, taskId, actor, input, mode));
}

export async function performCreateAndAttachExternalSession(
  ctx: AttachContext,
  actor: WorkflowActor,
  createBody: Record<string, unknown>,
  input: AttachSessionInput,
  options?: {
    allowCreationWatchIntent?: boolean;
    beforeInsertInTx?: () => void;
    beforeAttachInTx?: (info: { taskId: string; connectionId: string; endpointGeneration: number; serverId: string; agentId: string }) => void;
  },
): Promise<AttachSessionResult> {
  assertCanAttach(actor);
  const mode = validateAttachInput(input);
  if (input.stageId) {
    throw httpError(400, "bad_field", "session.attach_create_stage_id_forbidden");
  }
  if (input.templateId !== undefined && input.templateId !== null) {
    throw httpError(400, "bad_field", "session.attach_create_template_id_forbidden");
  }
  const createActor = { kind: actor.kind === "human" ? "human" as const : "agent" as const, name: actor.name };
  const prepared = prepareTaskCreate(ctx.store, createActor, createBody, ctx.stamp(), { allowCreationWatchIntent: options?.allowCreationWatchIntent });
  const project = ctx.store.tasks.getProject(prepared.projectId);
  if (!project) throw httpError(404, "not_found", "project.not_found");
  assertProjectActive(project);
  const templateId = prepared.templateId || project.default_template_id;
  if (!templateId) throw httpError(400, "no_template", "template.none_available");
  const plan = resolveTemplateTarget(ctx.store, project, templateId, input.templateStageId);
  const initialConn = resolveAttachConnection({
    store: ctx.store,
    liveServerId: ctx.liveServerId,
    connectionId: input.connectionId,
    serverId: input.serverId,
    expectedConnectionId: plan.expectedConnectionId,
  });
  const lockKeys = [
    attachAgentLockKey(ctx.store, ctx.liveServerId, initialConn.connection.id, input.agentId, initialConn.serverId),
  ];
  return runExclusive(ctx, lockKeys, () => executeCreateAndAttach(ctx, actor, createActor, prepared, input, mode, options?.beforeAttachInTx, options?.beforeInsertInTx));
}

async function executeAttachExisting(
  ctx: AttachContext,
  taskId: string,
  actor: WorkflowActor,
  input: AttachSessionInput,
  mode: AttachMode,
): Promise<AttachSessionResult> {
  const task = requireOpenTask(ctx.store, taskId);
  const project = ctx.store.tasks.getProject(task.project_id);
  if (!project) throw httpError(404, "not_found", "project.not_found");
  assertNoUnmetBlocks(ctx.store, task);
  assertEnterable(task, ctx.store.runs.listStageRuns(task.id));
  assertNoBlockingReviewBrief(ctx.store, task.id, undefined, { blockRevisionRequested: false });
  assertWorktreeMutable(task, input.worktree, ctx.store.workflow.taskHasStages(task.id));
  const plan = resolveExistingTarget(ctx.store, task, project, input);
  const preStages = plan.kind === "template" ? plan.stages : listExistingStages(ctx.store, plan.stageId);
  const preToSkip = preStages.filter((item) => item.position < plan.targetPosition && (!("status" in item) || (item.status !== "delivered" && item.status !== "skipped")));
  assertAttachSessionPermissions(ctx.store, actor, task.id, task.status, plan.kind === "template", preToSkip);
  const connRef = resolveAttachConnection({
    store: ctx.store,
    liveServerId: ctx.liveServerId,
    connectionId: input.connectionId,
    serverId: input.serverId,
    expectedConnectionId: plan.expectedConnectionId,
  });
  assertSessionUnbound(ctx, task.id, connRef.connection.id, connRef.connection.endpoint_generation, connRef.serverId, input.agentId);
  const stages = plan.kind === "template" ? plan.stages : listExistingStages(ctx.store, plan.stageId);
  const target = plan.kind === "template"
    ? plan.stages.find((stage) => stage.id === plan.templateStageId)
    : stages.find((stage) => stage.id === plan.stageId);
  if (!target) throw goneStage();
  const worktreeEnabled = worktreeEnabledFor(task, project, input.worktree);
  const { agent, endpointGeneration, serverId, workspace } = await inspectAndVerifyWorkspace({
    ctx, project, stages, target, taskId: plan.kind === "template" ? null : task.id,
    connectionId: connRef.connection.id, endpointGeneration: connRef.connection.endpoint_generation,
    input, resolvedServerId: connRef.serverId, worktreeEnabled,
  });
  assertSessionUnbound(ctx, task.id, connRef.connection.id, endpointGeneration, serverId, agent.id);
  const usage = reuseUsageBaseline(ctx.store.runs.listStageRuns(task.id), {
    agentId: agent.id, connectionId: connRef.connection.id, endpointGeneration,
  }, agent);

  const committed = ctx.store.transaction(() => reserveExistingInTx({
    ctx,
    taskId,
    actor,
    input,
    mode,
    plan,
    connectionId: connRef.connection.id,
    endpointGeneration,
    serverId,
    agent,
    usage,
    knownSource: workspace.knownSource,
  }));
  return finalizeAttach(ctx, committed, connRef.connection.id, endpointGeneration, agent);
}

async function executeCreateAndAttach(
  ctx: AttachContext,
  actor: WorkflowActor,
  createActor: { kind: "human" | "agent"; name: string },
  prepared: PreparedTaskCreate,
  input: AttachSessionInput,
  mode: AttachMode,
  beforeAttachInTx?: (info: { taskId: string; connectionId: string; endpointGeneration: number; serverId: string; agentId: string }) => void,
  beforeInsertInTx?: () => void,
): Promise<AttachSessionResult> {
  const project = ctx.store.tasks.getProject(prepared.projectId);
  if (!project) throw httpError(404, "not_found", "project.not_found");
  assertProjectActive(project);
  const templateId = prepared.templateId || project.default_template_id;
  if (!templateId) throw httpError(400, "no_template", "template.none_available");
  const plan = resolveTemplateTarget(ctx.store, project, templateId, input.templateStageId);
  const preToSkip = plan.stages.filter((item) => item.position < plan.targetPosition);
  assertAttachSessionPermissions(ctx.store, actor, null, prepared.row.status, true, preToSkip);
  const connRef = resolveAttachConnection({
    store: ctx.store,
    liveServerId: ctx.liveServerId,
    connectionId: input.connectionId,
    serverId: input.serverId,
    expectedConnectionId: plan.expectedConnectionId,
  });
  assertSessionUnbound(ctx, null, connRef.connection.id, connRef.connection.endpoint_generation, connRef.serverId, input.agentId);
  const target = plan.stages.find((stage) => stage.id === plan.templateStageId);
  if (!target) throw goneStage();
  const syntheticTask = { worktree_enabled: prepared.worktreeColumns.worktree_enabled ?? null };
  const worktreeEnabled = worktreeEnabledFor(syntheticTask, project, input.worktree);
  const { agent, endpointGeneration, serverId } = await inspectAndVerifyWorkspace({
    ctx, project, stages: plan.stages, target, taskId: null,
    connectionId: connRef.connection.id, endpointGeneration: connRef.connection.endpoint_generation,
    input, resolvedServerId: connRef.serverId, worktreeEnabled,
  });
  assertSessionUnbound(ctx, null, connRef.connection.id, endpointGeneration, serverId, agent.id);
  const usage = reuseUsageBaseline([], {
    agentId: agent.id, connectionId: connRef.connection.id, endpointGeneration,
  }, agent);

  const committed = ctx.store.transaction(() => {
    beforeInsertInTx?.();
    const now = ctx.stamp();
    const freshProject = ctx.store.tasks.getProject(prepared.projectId);
    if (!freshProject) throw httpError(404, "not_found", "project.not_found");
    assertProjectActive(freshProject);
    const connection = ctx.store.connections.getConnection(connRef.connection.id);
    if (!connection || connection.endpoint_generation !== endpointGeneration) {
      throw httpError(409, "paseo_unreachable", "session.endpoint_changed");
    }
    if (input.serverId) assertConnectionMatchesServerId(connection, input.serverId, ctx.liveServerId, true);
    assertSessionUnbound(ctx, null, connection.id, endpointGeneration, serverId, agent.id);
    const resolvedTemplateId = prepared.templateId || freshProject.default_template_id;
    if (resolvedTemplateId !== plan.templateId) {
      throw httpError(409, "workflow_busy", "session.template_changed");
    }
    const freshStages = ctx.store.templates.listWorkflowStages(resolvedTemplateId);
    const freshTarget = freshStages.find((stage) => stage.id === plan.templateStageId);
    if (!freshTarget || freshTarget.kind !== "agent" || freshTarget.allow_agent_dispatch === 1 || freshTarget.position !== plan.targetPosition) {
      throw httpError(409, "workflow_busy", "session.template_stage_changed");
    }
    const effectiveWt = worktreeEnabledFor(syntheticTask, freshProject, input.worktree);
    const workspace = decideAttachWorkspace({
      store: ctx.store,
      project: freshProject,
      stages: freshStages,
      target: freshTarget,
      taskId: null,
      connectionId: connection.id,
      agent,
      known: null,
      worktreeEnabled: effectiveWt,
      expectedWorkspaceId: input.workspaceId,
    });
    const insertedTask = insertPreparedTaskInTx(ctx.store, createActor, prepared, now);
    beforeAttachInTx?.({ taskId: insertedTask.id, connectionId: connection.id, endpointGeneration, serverId: serverId ?? "", agentId: agent.id });
    freezeWorktree(ctx.store, insertedTask, freshProject, input.worktree, now);
    ctx.store.workflow.bindTaskTemplate(insertedTask.id, plan.templateId, now);
    const taskStages = ctx.store.workflow.listTaskStages(insertedTask.id);
    const stage = taskStages.find((item) => item.source_stage_id === plan.templateStageId);
    if (!stage || stage.kind !== "agent" || stage.allow_agent_dispatch === 1) {
      throw httpError(400, "bad_stage", "session.template_agent_stage_missing");
    }
    const effectiveNextAction = input.nextAction !== undefined ? input.nextAction : insertedTask.next_action;
    return writeAttachInTx({
      ctx,
      task: ctx.store.tasks.getTask(insertedTask.id) ?? insertedTask,
      wasUnstaged: false,
      stage,
      taskStages,
      placeholder: null,
      actor,
      input: { ...input, nextAction: effectiveNextAction },
      mode,
      connectionId: connection.id,
      endpointGeneration,
      agent,
      usage,
      carryOwnerPosition: workspace.carryOwnerPosition,
      now,
    });
  });
  return finalizeAttach(ctx, committed, connRef.connection.id, endpointGeneration, agent);
}

type CommittedAttach = {
  taskId: string;
  runId: string;
  skippedStageIds: string[];
  mode: AttachMode;
  adoptedRunning: boolean;
  followAdopted: boolean;
  wasWaitingSlot: boolean;
  settlement: DeliverySettlement | null;
};

function reserveExistingInTx(params: {
  ctx: AttachContext;
  taskId: string;
  actor: WorkflowActor;
  input: AttachSessionInput;
  mode: AttachMode;
  plan: TargetPlan;
  connectionId: string;
  endpointGeneration: number;
  serverId: string | null;
  agent: NormalizedAgent;
  usage: { baseline: AgentUsageDto | null; updatedAt: string };
  knownSource: KnownSource;
}): CommittedAttach {
  const { ctx, taskId, actor, input, mode, plan, connectionId, endpointGeneration, serverId, agent, usage, knownSource } = params;
  const store = ctx.store;
  const task = requireOpenTask(store, taskId);
  const project = store.tasks.getProject(task.project_id);
  if (!project) throw httpError(404, "not_found", "project.not_found");
  const connection = store.connections.getConnection(connectionId);
  if (!connection || connection.endpoint_generation !== endpointGeneration) {
    throw httpError(409, "paseo_unreachable", "session.endpoint_changed");
  }
  if (input.serverId) assertConnectionMatchesServerId(connection, input.serverId, ctx.liveServerId, true);
  assertNoUnmetBlocks(store, task);
  assertWorktreeMutable(task, input.worktree, store.workflow.taskHasStages(taskId));
  const worktreeEnabled = worktreeEnabledFor(task, project, input.worktree);
  let carryOwnerPosition: number | null;
  if (plan.kind === "template") {
    if (store.workflow.taskHasStages(taskId)) {
      throw httpError(409, "workflow_busy", "session.workflow_changed");
    }
    const resolvedId = input.templateId || task.template_id || project.default_template_id;
    if (resolvedId !== plan.templateId) {
      throw httpError(409, "workflow_busy", "session.template_changed");
    }
    const freshStages = store.templates.listWorkflowStages(resolvedId);
    const freshTarget = freshStages.find((item) => item.id === plan.templateStageId);
    if (!freshTarget || freshTarget.kind !== "agent" || freshTarget.allow_agent_dispatch === 1 || freshTarget.position !== plan.targetPosition) {
      throw httpError(409, "workflow_busy", "session.template_stage_changed");
    }
    const ws = decideAttachWorkspace({
      store,
      project,
      stages: freshStages,
      target: freshTarget,
      taskId: null,
      connectionId,
      agent,
      known: null,
      worktreeEnabled,
      expectedWorkspaceId: input.workspaceId,
    });
    carryOwnerPosition = ws.carryOwnerPosition;
  } else {
    const freshStages = store.workflow.listTaskStages(taskId);
    const current = selectPendingStage(task.current_stage_id, freshStages);
    const freshTarget = freshStages.find((item) => item.id === plan.stageId);
    const signature = stageSignatureOf(freshStages);
    if (!current || !freshTarget || current.position !== plan.currentPosition || freshTarget.position !== plan.targetPosition || signature !== plan.stageSignature) {
      throw httpError(409, "workflow_busy", "session.workflow_changed");
    }
    const ws = decideAttachWorkspace({
      store,
      project,
      stages: freshStages,
      target: freshTarget,
      taskId,
      connectionId,
      agent,
      known: knownSource,
      worktreeEnabled,
      expectedWorkspaceId: input.workspaceId,
    });
    carryOwnerPosition = ws.carryOwnerPosition;
  }
  const placeholder = assertEnterable(task, store.runs.listStageRuns(taskId));
  assertNoBlockingReviewBrief(store, taskId, undefined, { blockRevisionRequested: false });
  assertSessionUnbound(ctx, taskId, connectionId, endpointGeneration, serverId, agent.id);
  const now = ctx.stamp();
  if (plan.kind === "template" && task.workflow_state === "idle" && task.worktree_frozen === 0) {
    freezeWorktree(store, task, project, input.worktree, now);
  }

  let stage: TaskStageRow;
  let taskStages: TaskStageRow[];
  if (plan.kind === "template") {
    store.workflow.bindTaskTemplate(taskId, plan.templateId, now);
    taskStages = store.workflow.listTaskStages(taskId);
    const created = taskStages.find((item) => item.source_stage_id === plan.templateStageId);
    if (!created || created.kind !== "agent" || created.allow_agent_dispatch === 1) {
      throw httpError(400, "bad_stage", "session.template_agent_stage_missing");
    }
    stage = created;
  } else {
    taskStages = store.workflow.listTaskStages(taskId);
    const current = store.workflow.getActiveTaskStage(plan.stageId);
    if (!current || current.task_id !== taskId) {
      throw httpError(400, "bad_stage", "session.stage_missing");
    }
    assertStageBindable(current);
    stage = current;
  }
  return writeAttachInTx({
    ctx,
    task: store.tasks.getTask(taskId) ?? task,
    wasUnstaged: plan.kind === "template",
    stage,
    taskStages,
    placeholder,
    actor,
    input,
    mode,
    connectionId,
    endpointGeneration,
    agent,
    usage,
    carryOwnerPosition,
    now,
  });
}

function writeAttachInTx(params: {
  ctx: AttachContext;
  task: TaskRow;
  wasUnstaged: boolean;
  stage: TaskStageRow;
  taskStages: TaskStageRow[];
  placeholder: StageRunRow | null;
  actor: WorkflowActor;
  input: AttachSessionInput;
  mode: AttachMode;
  connectionId: string;
  endpointGeneration: number;
  agent: NormalizedAgent;
  usage: { baseline: AgentUsageDto | null; updatedAt: string };
  carryOwnerPosition: number | null;
  now: string;
}): CommittedAttach {
  const { ctx, task, wasUnstaged, stage, taskStages, placeholder, actor, input, mode, connectionId, endpointGeneration, agent, usage, carryOwnerPosition, now } = params;
  const store = ctx.store;
  const stagesToSkip = taskStages.filter((earlier) => earlier.position < stage.position && earlier.status !== "delivered" && earlier.status !== "skipped");
  assertAttachSessionPermissions(store, actor, task.id, task.status, wasUnstaged, stagesToSkip);
  const followAdopted = mode === "adopt" && agent.status === "running";
  const adoptedRunning = followAdopted || (mode === "adopt" && isAgentWaitingOnWork(agent));
  const wasWaitingSlot = task.workflow_state === "waiting_slot";
  if (mode === "adopt") assertAdoptConcurrencyCapacity(store, task, stage, connectionId, adoptedRunning, ctx.eligibility?.());
  const skippedStageIds: string[] = [];
  for (const earlier of stagesToSkip) {
    store.workflow.updateTaskStage(earlier.id, { status: "skipped", updated_at: now });
    skippedStageIds.push(earlier.id);
  }
  if (skippedStageIds.length > 0) {
    store.reviewBriefs.supersedeLiveBriefsForStages(task.id, skippedStageIds, now, actor.name);
  }
  if (placeholder) {
    store.runs.updateStageRun(placeholder.id, { status: "canceled", finished_at: now, updated_at: now });
  }
  const runId = newId("run");
  const summary = mode === "deliver" ? (input.summary ?? "").trim() : null;
  const runStatus = mode === "deliver" ? "delivered" : adoptedRunning ? "running" : "awaiting_delivery";
  const rejectionJson = task.current_stage_id === stage.id ? task.pending_stage_rejection_json ?? null : null;
  store.runs.insertStageRun({
    id: runId,
    task_id: task.id,
    task_stage_id: stage.id,
    attempt: store.workflow.maxStageAttempt(stage.id) + 1,
    kind: "agent",
    status: runStatus,
    connection_id: connectionId,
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
    delivery_summary: summary,
    delivered_by: mode === "deliver" ? actor.name : null,
    last_message: null,
    error: null,
    started_at: now,
    active_running_since: adoptedRunning ? now : null,
    finished_at: mode === "deliver" ? now : null,
    updated_at: now,
    auto_reject_parked: 0,
  });
  store.runs.markExternalSession(runId);
  const inserted = store.runs.getStageRun(runId)!;
  const history = updateUsageHistory(
    { ...inserted, paseo_agent_id: agent.id, connection_id: connectionId, paseo_endpoint_generation: endpointGeneration },
    null,
    { baseline: usage.baseline, updatedAt: usage.updatedAt },
  );
  store.runs.updateStageRun(runId, {
    paseo_runtime_collected: agent.status === "closed" && !adoptedRunning ? 1 : 0,
    ...(history ? { usage_json: history } : {}),
    updated_at: now,
  });
  if (carryOwnerPosition !== null) {
    const owner = taskStages.find((item) => item.position === carryOwnerPosition);
    if (owner) store.workflow.setCarriedWorkspaceRunId(owner.id, runId, now);
  }
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: task.id,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind: "session_attached",
    body: `已将游离会话「${agent.title?.trim() || "未命名会话"}」关联到阶段「${stage.name}」。`,
    created_at: now,
  });

  const held = humanHeld(store, task);
  if (mode === "adopt") {
    store.workflow.updateTaskStage(stage.id, { status: "active", updated_at: now });
    store.tasks.updateTask(task.id, {
      current_stage_id: stage.id,
      current_run_id: runId,
      workflow_state: adoptedRunning ? "running" : "awaiting_delivery",
      status: held ? "blocked" : "in_progress",
      slot_wait_seq: null,
      slot_continuation: 0,
      pending_stage_rejection_json: null,
      ...(input.nextAction !== undefined ? { next_action: input.nextAction } : {}),
      updated_at: now,
    });
    reconcileInboxNotificationTasks(store, [task.id], { now });
    return { taskId: task.id, runId, skippedStageIds, mode, adoptedRunning, followAdopted, wasWaitingSlot, settlement: null };
  }

  store.workflow.updateTaskStage(stage.id, { status: "delivered", updated_at: now });
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: task.id,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind: "stage_delivered",
    body: `${stage.name} 已交付。${summary ? ` ${summary}` : ""}`.trim(),
    created_at: now,
  });
  store.workflow.appendTaskEvent({
    type: "stage.delivered",
    taskId: task.id,
    projectId: task.project_id,
    stageId: stage.id,
    stageRunId: runId,
    at: now,
    payload: { stageName: stage.name, summary: summary ?? "" },
  });
  store.tasks.updateTask(task.id, {
    current_stage_id: stage.id,
    current_run_id: runId,
    workflow_state: "running",
    status: held ? "blocked" : "in_progress",
    slot_wait_seq: null,
    slot_continuation: 0,
    pending_stage_rejection_json: null,
    updated_at: now,
  });
  const freshTask = store.tasks.getTask(task.id)!;
  const freshRun = store.runs.getStageRun(runId)!;
  if (!ctx.advanceAfterDeliveryInTx) {
    throw new Error("attach deliver requires advanceAfterDeliveryInTx");
  }
  const settlement = ctx.advanceAfterDeliveryInTx(
    freshTask,
    freshRun,
    stage,
    actor,
    summary ?? "",
    input.nextAction ?? "",
    now,
  );
  return { taskId: task.id, runId, skippedStageIds, mode, adoptedRunning: false, followAdopted: false, wasWaitingSlot, settlement };
}

async function finalizeAttach(
  ctx: AttachContext,
  committed: CommittedAttach,
  connectionId: string,
  endpointGeneration: number,
  agent: NormalizedAgent,
): Promise<AttachSessionResult> {
  ctx.onBind?.(connectionId, agent.id, endpointGeneration);
  if (committed.adoptedRunning) {
    ctx.primeAndFollowRunning?.(connectionId, agent, committed.runId, committed.followAdopted);
  }
  if (committed.settlement) {
    ctx.settleDelivery?.(committed.settlement);
  } else if (committed.wasWaitingSlot) {
    ctx.scheduleSlotDrain?.();
  }
  const labelSync = await syncAttachedSessionLabel(ctx, committed.taskId, connectionId, endpointGeneration, agent.id);
  const task = ctx.store.tasks.getTask(committed.taskId);
  const run = ctx.store.runs.getStageRun(committed.runId);
  if (!task || !run) throw httpError(404, "not_found", "task.not_found");
  return { task, run, skippedStageIds: committed.skippedStageIds, labelSync };
}

async function syncAttachedSessionLabel(
  ctx: AttachContext,
  taskId: string,
  connectionId: string,
  endpointGeneration: number,
  agentId: string,
): Promise<AttachLabelSyncResult> {
  if (!ctx.updateAgentLabels) return { synced: true };
  const current = ctx.store.connections.getConnection(connectionId);
  if (!current || current.endpoint_generation !== endpointGeneration) {
    return recordLabelSyncFailure(ctx, taskId, "Host endpoint changed before session label sync.");
  }
  const timeoutMs = Math.max(10, ctx.labelSyncTimeoutMs ?? LABEL_SYNC_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = ctx.updateAgentLabels(connectionId, agentId, { "folio.task_id": taskId }, endpointGeneration);
  void work.catch(() => undefined);
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Session label sync timed out.")), timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([work, deadline]);
    return { synced: true };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
    const raw = code === "not_live"
      ? "Paseo connection is not ready to update session labels."
      : error instanceof Error ? error.message : "Session label sync failed.";
    return recordLabelSyncFailure(ctx, taskId, raw);
  } finally {
    clearTimeout(timer);
  }
}

function recordLabelSyncFailure(ctx: AttachContext, taskId: string, rawError: string): AttachLabelSyncResult {
  const safe = redactSensitiveText(rawError, ctx.knownSecrets?.() ?? [])
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240) || "Session label sync failed.";
  try {
    if (ctx.store.isOpen() && ctx.store.tasks.getTask(taskId)) {
      ctx.store.collaboration.insertActivity({
        id: newId("act"),
        task_id: taskId,
        actor_type: "system",
        actor_name: "Folio",
        kind: "session_label_sync_failed",
        body: `未能为已关联会话补打 folio.task_id 标签（不影响核心关联）：${safe}`,
        created_at: ctx.stamp(),
      });
    }
  } catch {
    // Label sync is strictly best-effort and must never fail the core attach.
  }
  return { synced: false, error: safe };
}

function assertSessionUnbound(
  ctx: AttachContext,
  taskId: string | null,
  connectionId: string,
  endpointGeneration: number,
  serverId: string | null,
  agentId: string,
): void {
  const connection = ctx.store.connections.getConnection(connectionId);
  const endpoints = connection
    ? aliasEndpointsForAttach(ctx.store, connection, serverId, ctx.liveServerId)
    : [{ connectionId, endpointGeneration, verifiedHost: false }];
  for (const endpoint of endpoints) {
    if (ctx.store.runs.openStageBindings(endpoint.connectionId, endpoint.endpointGeneration).some((binding) => binding.agentId === agentId)) {
      throw bound();
    }
  }
  if (ctx.store.runs.agentBoundToOtherTask({
    taskId,
    agentId,
    endpoints: endpoints.map((endpoint) => ({
      connectionId: endpoint.connectionId,
      endpointGeneration: endpoint.verifiedHost ? null : endpoint.endpointGeneration,
    })),
  })) {
    throw bound();
  }
}

function validateAttachInput(input: AttachSessionInput): AttachMode {
  if (input.sendPrompt) {
    throw httpError(400, "send_prompt_unsupported", "task.send_prompt_unsupported");
  }
  const mode = input.mode ?? "adopt";
  if (mode !== "adopt" && mode !== "deliver") {
    throw httpError(400, "bad_field", "session.mode_invalid");
  }
  if (mode === "adopt" && input.summary !== undefined && input.summary !== "") {
    throw httpError(400, "bad_field", "session.summary_deliver_only");
  }
  return mode;
}

function listExistingStages(store: FolioStore, stageId: string): TaskStageRow[] {
  const stage = store.workflow.getActiveTaskStage(stageId);
  if (!stage) throw goneStage();
  return store.workflow.listTaskStages(stage.task_id);
}

function runExclusive<T>(ctx: AttachContext, keys: readonly string[], fn: () => Promise<T>): Promise<T> {
  return ctx.exclusive ? ctx.exclusive(keys, fn) : fn();
}

function goneStage(): HttpError {
  return httpError(409, "workflow_busy", "session.stage_gone");
}

function bound(): HttpError {
  return httpError(409, "session_already_bound", "session.already_bound");
}
