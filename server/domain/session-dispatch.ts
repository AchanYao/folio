import { createHash } from "node:crypto";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { normalizeSourceHeader } from "@shared/dto/common.js";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { DeskAgentActor } from "../actors.js";
import { newId } from "../crypto.js";
import { HttpError, httpError } from "../errors.js";
import { optionalNextAction, text } from "../http/validate.js";
import { priorityForCreate } from "../priority.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { SessionDispatchOpRow } from "../store/session-dispatch-ops.js";
import type { TaskRow } from "../store/tasks.js";
import { taskTypeForCreate } from "../task-types.js";
import { assertSessionUnbound, findBoundTaskIdForAgent, syncAttachedSessionLabel, type AttachLabelSyncResult } from "./attach-session-label.js";
import {
  assertConnectionMatchesServerId,
  attachAgentLockKey,
  inspectEligibleSession,
  resolveAttachConnection,
  type AttachLiveInspector,
} from "./attach-session-workspace.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";
import type { SessionWatchPaseoPort } from "./ports/paseo.js";
import { verifyAndResolveLiveTarget, type TargetSourceHeaders } from "./session-watch-target.js";
import { reuseUsageBaseline, updateUsageHistory } from "./task-cost.js";
import { parseDispatchRequest, type DispatchRequest } from "./task-dispatch-parse.js";
import { parentWouldCycle } from "./task-links.js";
import { buildTaskRow } from "./tasks/factory.js";
import type { WorkflowActor } from "./workflow/rules.js";
import type { DispatchOutcome, PreparedDispatch, TaskDispatchFlow } from "./workflow/task-dispatch.js";

const MAX_ID_LEN = 200;
const MAX_IDEMPOTENCY_KEY_LEN = 120;
const MAX_BLOCKED_BY_TASK_IDS = 20;
const MAX_BLOCKED_BY_SIBLINGS = 10;

export type SessionDispatchContext = AttachLiveInspector & {
  store: FolioStore;
  bridge: Pick<SessionWatchPaseoPort, "isLive" | "liveServerId" | "inspectLive" | "cachedAgent">;
  taskDispatch: TaskDispatchFlow;
  stamp(): string;
  knownSecrets(): string[];
  exclusive<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T>;
  onBind?(connectionId: string, agentId: string, endpointGeneration: number): void;
  updateAgentLabels?(connectionId: string, agentId: string, labels: Record<string, string>, expectedEndpointGeneration: number): Promise<void>;
  labelSyncTimeoutMs?: number;
};

export type SessionDispatchOutcome = DispatchOutcome & {
  stageRunId: string;
  labelSync: AttachLabelSyncResult;
  replayed: boolean;
};

type ChildDependencySpec = {
  blockedByTaskIds: string[];
  blockedBySiblings: number[];
};

type StoredDispatchSnapshot = {
  taskId: string;
  stageRunId: string;
  action: DispatchRequest["action"];
  commentId: string;
  result: Record<string, unknown>;
};

type ParsedSessionDispatchInput = {
  explicitAgentId: string | undefined;
  agentId: string;
  connectionId: string | undefined;
  serverId: string | undefined;
  workspaceId: string | undefined;
  idempotencyKey: string | undefined;
  title: string;
  description: string;
  acceptanceCriteria: string;
  priority: ReturnType<typeof priorityForCreate>;
  rawTaskTypeId: unknown;
  taskTypeId: string | null;
  nextAction: string;
  blockedByTaskIds: string[];
  childDeps: ChildDependencySpec[];
  request: Exclude<DispatchRequest, { action: "complete" }>;
};

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function optionalCleanId(value: unknown, label: string, maxLen = MAX_ID_LEN): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || hasControlChar(trimmed)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  return trimmed;
}

function parseTaskIdList(value: unknown, label: string, max: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw httpError(400, "bad_field", "field.wrong_type", { label });
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_ID_LEN || hasControlChar(trimmed)) {
      throw httpError(400, "bad_field", "field.wrong_type", { label });
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  if (out.length > max) {
    throw httpError(400, "bad_field", "field.too_long", { label });
  }
  return out;
}

function parseSiblingIndices(value: unknown, currentIndex: number): number[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "blockedBySiblings" });
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0 || item >= currentIndex) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "blockedBySiblings" });
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  if (out.length > MAX_BLOCKED_BY_SIBLINGS) {
    throw httpError(400, "bad_field", "field.too_long", { label: "blockedBySiblings" });
  }
  return out;
}

function parseSessionDispatchInput(
  store: FolioStore,
  body: Record<string, unknown>,
  knownSecrets: readonly string[],
  sourceHeaders?: TargetSourceHeaders,
): ParsedSessionDispatchInput {
  const action = body.action;
  if (action !== "route_project_template" && action !== "run_direct" && action !== "split") {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "action" });
  }

  // Intentional tightening over session-watch INV-3 (A8): explicit agentId/serverId conflicting
  // with x-folio-source-* headers returns 400 rather than silently overriding the header.
  const explicitAgentId = optionalCleanId(body.agentId, "agentId");
  const headerAgentId = normalizeSourceHeader(sourceHeaders?.agentId) ?? undefined;
  if (explicitAgentId && headerAgentId && explicitAgentId !== headerAgentId) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "agentId" });
  }
  const agentId = explicitAgentId ?? headerAgentId;
  if (!agentId) {
    throw httpError(400, "bad_field", "field.required", { label: "agentId" });
  }

  const connectionId = optionalCleanId(body.connectionId, "connectionId");
  const explicitServerId = optionalCleanId(body.serverId, "serverId");
  const headerServerId = normalizeSourceHeader(sourceHeaders?.serverId) ?? undefined;
  if (explicitServerId && headerServerId && explicitServerId !== headerServerId) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "serverId" });
  }
  const serverId = explicitServerId ?? (!connectionId ? headerServerId : undefined);
  const workspaceId = optionalCleanId(body.workspaceId, "workspaceId");
  const idempotencyKey = optionalCleanId(body.idempotencyKey, "idempotencyKey", MAX_IDEMPOTENCY_KEY_LEN);

  const title = text(body.title, "标题", 1, 160);
  const description = redactSensitiveText(text(body.description ?? "", "说明", 0, 20_000), knownSecrets);
  const acceptanceCriteria = text(body.acceptanceCriteria ?? "", "验收标准", 0, 4_000);
  const priority = priorityForCreate(body.priority);
  const taskTypeId = taskTypeForCreate(store, body.taskTypeId);
  const nextAction = optionalNextAction(body.nextAction) ?? "";
  const blockedByTaskIds = parseTaskIdList(body.blockedByTaskIds, "blockedByTaskIds", MAX_BLOCKED_BY_TASK_IDS);

  if (action === "split" && blockedByTaskIds.length > 0) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "blockedByTaskIds" });
  }

  const childDeps: ChildDependencySpec[] = [];
  let cleanedTasks: unknown = body.tasks;
  if (action === "split" && Array.isArray(body.tasks)) {
    cleanedTasks = body.tasks.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const record = { ...(item as Record<string, unknown>) };
      const childTaskIds = parseTaskIdList(record.blockedByTaskIds, "blockedByTaskIds", MAX_BLOCKED_BY_TASK_IDS);
      const siblingIndices = parseSiblingIndices(record.blockedBySiblings, index);
      delete record.blockedByTaskIds;
      delete record.blockedBySiblings;
      childDeps.push({ blockedByTaskIds: childTaskIds, blockedBySiblings: siblingIndices });
      return record;
    });
  }

  const dispatchBody: Record<string, unknown> = { ...body };
  for (const key of [
    "agentId",
    "connectionId",
    "serverId",
    "workspaceId",
    "idempotencyKey",
    "title",
    "description",
    "acceptanceCriteria",
    "priority",
    "taskTypeId",
    "blockedByTaskIds",
  ]) {
    delete dispatchBody[key];
  }
  if (action === "split") {
    dispatchBody.tasks = cleanedTasks;
  }

  const parsedRequest = parseDispatchRequest(dispatchBody, knownSecrets, false, store, DEFAULT_PROJECT_ID);
  if (parsedRequest.action === "complete") {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "action" });
  }

  return {
    explicitAgentId,
    agentId,
    connectionId,
    serverId,
    workspaceId,
    idempotencyKey,
    title,
    description,
    acceptanceCriteria,
    priority,
    rawTaskTypeId: body.taskTypeId,
    taskTypeId,
    nextAction,
    blockedByTaskIds,
    childDeps,
    request: parsedRequest,
  };
}

function computeRequestHash(connectionId: string, parsed: ParsedSessionDispatchInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        agentId: parsed.agentId,
        connectionId,
        workspaceId: parsed.workspaceId ?? null,
        title: parsed.title,
        description: parsed.description,
        acceptanceCriteria: parsed.acceptanceCriteria,
        priority: parsed.priority,
        taskTypeId: parsed.taskTypeId,
        nextAction: parsed.nextAction,
        blockedByTaskIds: parsed.blockedByTaskIds,
        childDeps: parsed.childDeps,
        request: parsed.request,
      }),
      "utf8",
    )
    .digest("hex");
}

function assertBlockedTargetsExist(store: FolioStore, parsed: ParsedSessionDispatchInput): void {
  const allDepIds = new Set<string>(parsed.blockedByTaskIds);
  for (const child of parsed.childDeps) {
    for (const id of child.blockedByTaskIds) allDepIds.add(id);
  }
  for (const depId of allDepIds) {
    if (!store.tasks.getTask(depId)) {
      throw httpError(404, "not_found", "task.not_found");
    }
  }
}

function findAnyBoundTaskAcrossHosts(store: FolioStore, agentId: string): string | null {
  const endpoints = store.connections.listPaseoConnections().map((conn) => ({
    connectionId: conn.id,
    endpointGeneration: null as number | null,
  }));
  return findBoundTaskIdForAgent(store, agentId, endpoints, null);
}

async function resolveSessionConnection(
  ctx: SessionDispatchContext,
  parsed: ParsedSessionDispatchInput,
  canReadTasks: boolean,
): Promise<{ connectionId: string; endpointGeneration: number; serverId: string | null }> {
  if (parsed.connectionId || parsed.serverId) {
    const resolved = resolveAttachConnection({
      store: ctx.store,
      liveServerId: ctx.liveServerId,
      connectionId: parsed.connectionId,
      serverId: parsed.serverId,
      expectedConnectionId: null,
    });
    return {
      connectionId: resolved.connection.id,
      endpointGeneration: resolved.connection.endpoint_generation,
      serverId: resolved.serverId,
    };
  }
  // A8: Reuse session-watch's verifyAndResolveLiveTarget when connectionId/serverId are both omitted.
  try {
    const target = await verifyAndResolveLiveTarget(
      ctx.store,
      ctx.bridge,
      { paseoAgentId: parsed.agentId, fromEnvHeaders: !parsed.explicitAgentId },
      ctx.stamp(),
    );
    return {
      connectionId: target.connectionId,
      endpointGeneration: target.endpointGeneration,
      serverId: target.serverId,
    };
  } catch (error) {
    const boundTaskId = findAnyBoundTaskAcrossHosts(ctx.store, parsed.agentId);
    if (boundTaskId) {
      throw httpError(
        409,
        "session_already_bound",
        "session.already_bound",
        undefined,
        canReadTasks ? { details: { taskId: boundTaskId } } : undefined,
      );
    }
    if (error instanceof HttpError) {
      if (error.code === "conflict") {
        throw httpError(409, "ambiguous_connection", "session.ambiguous_connection");
      }
      if (error.code === "paseo_unreachable") {
        throw httpError(409, "paseo_unreachable", "session.host_offline");
      }
      if (error.code === "endpoint_changed") {
        throw httpError(409, "paseo_unreachable", "session.endpoint_changed");
      }
    }
    throw error;
  }
}

async function buildReplayOutcome(
  ctx: SessionDispatchContext,
  op: SessionDispatchOpRow,
  connectionId: string,
  endpointGeneration: number,
  agentId: string,
): Promise<SessionDispatchOutcome> {
  const stored = JSON.parse(op.response_json) as StoredDispatchSnapshot;
  const task = ctx.store.tasks.getTask(op.task_id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  // A4 & A6: Never mutate session_dispatch_ops on replay; best-effort label sync only when not closed.
  const labelSync: AttachLabelSyncResult = task.status === "closed" || task.workflow_state === "closed"
    ? { synced: false, error: "parent_closed" }
    : await syncAttachedSessionLabel(ctx, task.id, connectionId, endpointGeneration, agentId);
  return {
    action: stored.action,
    task,
    stageRunId: stored.stageRunId,
    commentId: stored.commentId,
    ...stored.result,
    labelSync,
    replayed: true,
  };
}

function insertBlockLinkInTx(
  store: FolioStore,
  sourceTaskId: string,
  targetTaskId: string,
  actorName: string,
  now: string,
): void {
  if (sourceTaskId === targetTaskId) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "blockedByTaskIds" });
  }
  if (parentWouldCycle(store, sourceTaskId, targetTaskId)) {
    throw httpError(409, "link_cycle", "link.cycle");
  }
  store.tasks.insertTaskLink({
    id: newId("lnk"),
    source_task_id: sourceTaskId,
    target_task_id: targetTaskId,
    relation: "blocks",
    unlock_stage_id: null,
    created_by: actorName,
    created_at: now,
  });
}

export async function performSessionDispatch(
  ctx: SessionDispatchContext,
  actor: DeskAgentActor,
  dispatchActor: WorkflowActor,
  body: Record<string, unknown>,
  options?: {
    sourceHeaders?: TargetSourceHeaders;
    responseFinished?: Promise<boolean>;
    beforeCommitInTx?: () => void;
  },
): Promise<SessionDispatchOutcome> {
  const canReadTasks = actor.permissionSet.has("tasks:read");
  const parsed = parseSessionDispatchInput(ctx.store, body, ctx.knownSecrets(), options?.sourceHeaders);
  const initialConn = await resolveSessionConnection(ctx, parsed, canReadTasks);
  const lockKey = attachAgentLockKey(
    ctx.store,
    ctx.liveServerId,
    initialConn.connectionId,
    parsed.agentId,
    initialConn.serverId,
  );

  return ctx.exclusive([lockKey], async () => {
    const connRef = resolveAttachConnection({
      store: ctx.store,
      liveServerId: ctx.liveServerId,
      connectionId: initialConn.connectionId,
      serverId: parsed.serverId,
      expectedConnectionId: null,
    });
    const requestHash = computeRequestHash(connRef.connection.id, parsed);

    if (parsed.idempotencyKey) {
      const existing = ctx.store.sessionDispatchOps.getOp(actor.tokenId, parsed.idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw httpError(409, "idempotency_conflict", "review_brief.idempotency_conflict");
        }
        return buildReplayOutcome(ctx, existing, connRef.connection.id, connRef.connection.endpoint_generation, parsed.agentId);
      }
    }

    assertBlockedTargetsExist(ctx.store, parsed);
    assertSessionUnbound(
      ctx,
      null,
      connRef.connection.id,
      connRef.connection.endpoint_generation,
      connRef.serverId,
      parsed.agentId,
      { includeBoundTaskId: canReadTasks },
    );

    const inspected = await inspectEligibleSession(
      ctx,
      connRef.connection.id,
      connRef.connection.endpoint_generation,
      { agentId: parsed.agentId, serverId: parsed.serverId },
      connRef.serverId,
    );
    const agent: NormalizedAgent = inspected.agent;
    if (parsed.workspaceId && agent.workspaceId !== parsed.workspaceId) {
      throw httpError(409, "workspace_mismatch", "session.workspace_mismatch");
    }
    assertSessionUnbound(
      ctx,
      null,
      connRef.connection.id,
      inspected.endpointGeneration,
      inspected.serverId,
      agent.id,
      { includeBoundTaskId: canReadTasks },
    );

    const autoModels = await ctx.taskDispatch.resolveAutoModels(DEFAULT_PROJECT_ID, parsed.request);
    const usage = reuseUsageBaseline([], {
      agentId: agent.id,
      connectionId: connRef.connection.id,
      endpointGeneration: inspected.endpointGeneration,
    }, agent);

    type TxResult =
      | { kind: "replay"; op: SessionDispatchOpRow }
      | { kind: "committed"; taskId: string; run0Id: string; prepared: PreparedDispatch };

    const txResult = ctx.store.transaction((): TxResult => {
      if (parsed.idempotencyKey) {
        const existing = ctx.store.sessionDispatchOps.getOp(actor.tokenId, parsed.idempotencyKey);
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw httpError(409, "idempotency_conflict", "review_brief.idempotency_conflict");
          }
          return { kind: "replay", op: existing };
        }
      }
      const connection = ctx.store.connections.getConnection(connRef.connection.id);
      if (!connection || connection.endpoint_generation !== inspected.endpointGeneration) {
        throw httpError(409, "paseo_unreachable", "session.endpoint_changed");
      }
      if (parsed.serverId) {
        assertConnectionMatchesServerId(connection, parsed.serverId, ctx.liveServerId, true);
      }
      assertSessionUnbound(
        ctx,
        null,
        connection.id,
        inspected.endpointGeneration,
        inspected.serverId,
        agent.id,
        { includeBoundTaskId: canReadTasks },
      );
      assertBlockedTargetsExist(ctx.store, parsed);
      const taskTypeId = taskTypeForCreate(ctx.store, parsed.rawTaskTypeId);
      const now = ctx.stamp();
      const taskId = newId("tsk");
      const taskRow: TaskRow = buildTaskRow({
        id: taskId,
        project_id: DEFAULT_PROJECT_ID,
        title: parsed.title,
        description: parsed.description,
        acceptance_criteria: parsed.acceptanceCriteria,
        priority: parsed.priority,
        task_type_id: taskTypeId,
        owner_type: "agent",
        owner_name: actor.name,
        reviewer_name: actor.name,
        next_action: parsed.nextAction,
        status: "in_progress",
        workflow_state: "running",
        worktree_enabled: null,
        worktree_base: null,
        worktree_frozen: 0,
        created_at: now,
        updated_at: now,
      });
      ctx.store.tasks.insertTask(taskRow);
      ctx.store.collaboration.insertActivity({
        id: newId("act"),
        task_id: taskId,
        actor_type: "agent",
        actor_name: actor.name,
        kind: "created",
        body: `创建了任务「${taskRow.title}」。`,
        created_at: now,
      });

      // A2: Insert Stage 0 + temporary open running external run inside this single transaction,
      // then delegate directly to TaskDispatchFlow.prepareInTx (which finishes Stage 0 as delivered).
      ctx.store.workflow.insertCustomTaskStages(taskId, [{
        position: 0,
        name: "任务分发",
        kind: "agent",
        connection_id: connection.id,
        cwd: agent.cwd,
        provider: agent.provider,
        mode_id: agent.modeId ?? null,
        thinking_option_id: agent.thinkingOptionId ?? null,
        model_candidates_json: "[]",
        prompt_template: "",
        role_id: null,
        shared_prompt_id: null,
        isolate_workspace: 0,
        timeout_seconds: null,
        delay_seconds: null,
        wait_until: null,
        wait_until_time: null,
        wait_timezone: null,
        auto_advance: 1,
        default_reject_position: null,
        allow_agent_edit_task: 0,
        allow_agent_spawn_tasks: 0,
        allow_agent_edit_future_stages: 0,
        allow_agent_submit_setup_proposal: 0,
        allow_agent_dispatch: 1,
        host_weight: 0,
        resource_claims_json: "[]",
      }], now);
      const stage0 = ctx.store.workflow.listTaskStages(taskId).find((item) => item.position === 0)!;
      ctx.store.workflow.updateTaskStage(stage0.id, { status: "active", updated_at: now });

      const run0Id = newId("run");
      ctx.store.runs.insertStageRun({
        id: run0Id,
        task_id: taskId,
        task_stage_id: stage0.id,
        attempt: 1,
        kind: "agent",
        status: "running",
        connection_id: connection.id,
        paseo_agent_id: agent.id,
        paseo_agent_title: agent.title,
        paseo_workspace_id: agent.workspaceId,
        paseo_endpoint_generation: inspected.endpointGeneration,
        provider: agent.provider,
        candidate_index: 0,
        fallback_history_json: "[]",
        spawn_nonce: null,
        unreconciled_nonce: null,
        pending_switch_json: null,
        rejection_json: null,
        cwd: agent.cwd,
        wake_at: null,
        delivery_summary: null,
        delivered_by: null,
        last_message: null,
        error: null,
        started_at: now,
        active_running_since: now,
        finished_at: null,
        updated_at: now,
        auto_reject_parked: 0,
      });
      ctx.store.runs.markExternalSession(run0Id);
      const insertedRun = ctx.store.runs.getStageRun(run0Id)!;
      const history = updateUsageHistory(
        { ...insertedRun, paseo_agent_id: agent.id, connection_id: connection.id, paseo_endpoint_generation: inspected.endpointGeneration },
        null,
        { baseline: usage.baseline, updatedAt: usage.updatedAt },
      );
      ctx.store.runs.updateStageRun(run0Id, {
        paseo_runtime_collected: agent.status === "closed" ? 1 : 0,
        ...(history ? { usage_json: history } : {}),
        updated_at: now,
      });
      ctx.store.tasks.updateTask(taskId, {
        current_stage_id: stage0.id,
        current_run_id: run0Id,
        updated_at: now,
      });
      ctx.store.collaboration.insertActivity({
        id: newId("act"),
        task_id: taskId,
        actor_type: "agent",
        actor_name: actor.name,
        kind: "session_attached",
        body: `已将游离会话「${agent.title?.trim() || "未命名会话"}」关联到阶段「${stage0.name}」。`,
        created_at: now,
      });

      // Top-level blockedByTaskIds apply before prepareInTx so unmetBlocks puts Stage 1 into waiting_dependencies.
      for (const depId of parsed.blockedByTaskIds) {
        insertBlockLinkInTx(ctx.store, depId, taskId, actor.name, now);
      }

      const prepared = ctx.taskDispatch.prepareInTx(taskId, dispatchActor, parsed.request, run0Id, now, autoModels);

      const childTaskIds: string[] = Array.isArray(prepared.result.childTaskIds)
        ? (prepared.result.childTaskIds as string[])
        : [];
      if (parsed.request.action === "split" && childTaskIds.length > 0) {
        for (let i = 0; i < childTaskIds.length; i += 1) {
          const childId = childTaskIds[i]!;
          const deps = parsed.childDeps[i];
          if (!deps) continue;
          const insertedSources = new Set<string>();
          for (const depId of deps.blockedByTaskIds) {
            if (insertedSources.has(depId)) continue;
            insertedSources.add(depId);
            insertBlockLinkInTx(ctx.store, depId, childId, actor.name, now);
          }
          for (const siblingIndex of deps.blockedBySiblings) {
            const siblingTaskId = childTaskIds[siblingIndex];
            if (!siblingTaskId || insertedSources.has(siblingTaskId)) continue;
            insertedSources.add(siblingTaskId);
            insertBlockLinkInTx(ctx.store, siblingTaskId, childId, actor.name, now);
          }
        }
      }

      reconcileInboxNotificationTasks(ctx.store, [taskId, ...childTaskIds], {
        includeDependents: prepared.follow.closed,
        now,
      });

      // A4: Write session_dispatch_ops once inside the transaction; never mutate post-commit.
      if (parsed.idempotencyKey) {
        const snapshot: StoredDispatchSnapshot = {
          taskId,
          stageRunId: run0Id,
          action: prepared.action,
          commentId: prepared.follow.comment.id,
          result: prepared.result,
        };
        ctx.store.sessionDispatchOps.insertOp({
          actor_token_id: actor.tokenId,
          idempotency_key: parsed.idempotencyKey,
          request_hash: requestHash,
          task_id: taskId,
          response_json: JSON.stringify(snapshot),
          created_at: now,
        });
      }

      options?.beforeCommitInTx?.();
      return { kind: "committed", taskId, run0Id, prepared };
    });

    if (txResult.kind === "replay") {
      return buildReplayOutcome(ctx, txResult.op, connRef.connection.id, inspected.endpointGeneration, agent.id);
    }

    ctx.onBind?.(connRef.connection.id, agent.id, inspected.endpointGeneration);
    const outcome = await ctx.taskDispatch.settlePrepared(txResult.prepared, options?.responseFinished);

    // A6: Skip folio.task_id label sync when split already closed the parent task.
    const labelSync: AttachLabelSyncResult = txResult.prepared.follow.closed
      ? { synced: false, error: "parent_closed" }
      : await syncAttachedSessionLabel(ctx, txResult.taskId, connRef.connection.id, inspected.endpointGeneration, agent.id);

    return {
      ...outcome,
      stageRunId: txResult.run0Id,
      labelSync,
      replayed: false,
    };
  });
}
