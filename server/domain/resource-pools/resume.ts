import { isAgentWaitingOnWork } from "@shared/liveness.js";
import {
  parseResourceResumeJson,
  type ResourceResumeDto,
  type ResourceResumeKind,
  type ResourceResumeMeta,
  type ResourceResumeReconcileBlockReason,
  type ResourceResumeRecord,
} from "@shared/resource-pools.js";
import { newId } from "../../crypto.js";
import { httpError } from "../../errors.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import type { PaseoPort } from "../ports/paseo.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import { parsePendingSwitch } from "../workflow/model-switch-state.js";
import {
  evaluateUnifiedAdmission,
  isResumeCandidateEligible,
  type AdmissionEligibility,
} from "./admission.js";
import { buildEffectivePoolContext } from "./context.js";
import { deriveEntryHoldings } from "./demand.js";

export type RegisterResumeInput = {
  taskId: string;
  runId: string;
  kind: ResourceResumeKind;
  messageId: string;
  sourceRef: string | null;
  connectionId: string | null;
  endpointGeneration: number | null;
  agentId: string | null;
  now: string;
  meta?: ResourceResumeMeta;
  /** True for explicit human/admin requests (throws 409 resource_resume_conflict); false for auto paths (returns conflict without throwing). */
  throwOnConflict: boolean;
  /** True when resuming a stopped turn whose DB row is still `running`/`starting`: exclude run-release holdings and keep only stage-release locks. */
  releaseRunHoldings?: boolean;
  eligibility?: AdmissionEligibility;
};

export type RegisterResumeResult =
  | { outcome: "replayed"; record: ResourceResumeRecord }
  | { outcome: "conflict"; existing: ResourceResumeRecord }
  | { outcome: "send_now"; record: ResourceResumeRecord }
  | { outcome: "queued"; record: ResourceResumeRecord };

/**
 * Registers a same-run resource resume intent inside the caller's open SQLite transaction.
 * Enforces single-intent concurrency, idempotent same-source replay, and unified admission.
 */
export function registerResumeIntentInTx(
  store: FolioStore,
  input: RegisterResumeInput,
): RegisterResumeResult {
  const task = store.tasks.getTask(input.taskId);
  const run = store.runs.getStageRun(input.runId);
  const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
  if (!task || !run || !stage || task.current_run_id !== run.id) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }

  const existingParsed = parseResourceResumeJson(run.resource_resume_json);
  const existing = existingParsed.ok ? existingParsed.resume : null;
  if (existing) {
    if (existing.kind === input.kind && existing.messageId === input.messageId) {
      return { outcome: "replayed", record: existing };
    }
    if (input.throwOnConflict) {
      throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
    }
    return { outcome: "conflict", existing };
  }

  const snapshot = evaluateUnifiedAdmission(store, { eligibility: input.eligibility });
  const { ctx } = snapshot.snapshot;
  const entry = snapshot.snapshot.entries.find((e) => e.task_id === task.id);
  const existingHoldings = entry ? deriveEntryHoldings(ctx, entry) : null;
  const keptHeldItems = input.releaseRunHoldings
    ? (existingHoldings?.heldItems ?? []).filter((item) => item.pool.release === "stage")
    : (existingHoldings?.heldItems ?? []);
  const keptHeldByKey = new Map<string, number>();
  for (const item of keptHeldItems) keptHeldByKey.set(item.instanceKey, item.held);

  const prospectiveEval = evaluateUnifiedAdmission(store, {
    eligibility: input.eligibility,
    prospective: {
      taskId: task.id,
      projectId: task.project_id,
      resourceTemplateId: task.resource_template_id ?? null,
      createdAt: task.created_at,
      stage,
      connectionId: input.connectionId ?? run.connection_id ?? stage.connection_id ?? null,
      mode: "resume",
      heldByKey: keptHeldByKey,
      heldItems: keptHeldItems,
      slotWaitSeq: task.slot_wait_seq ?? Number.POSITIVE_INFINITY,
      slotContinuation: false,
      replaceOwnHoldings: false,
      replaceOwnRunHoldings: Boolean(input.releaseRunHoldings),
    },
  });

  const canSendNow = Boolean(prospectiveEval.prospective?.admissible);
  const record: ResourceResumeRecord = {
    kind: input.kind,
    messageId: input.messageId,
    sourceRef: input.sourceRef,
    connectionId: input.connectionId,
    endpointGeneration: input.endpointGeneration,
    agentId: input.agentId,
    phase: canSendNow ? "sending" : "queued",
    updatedAt: input.now,
    ...(input.meta ? { meta: input.meta } : {}),
  };

  store.runs.updateStageRun(run.id, {
    resource_resume_json: JSON.stringify(record),
    updated_at: input.now,
  });

  if (canSendNow) {
    if (task.slot_wait_seq != null || (task.slot_continuation ?? 0) !== 0) {
      store.tasks.updateTask(task.id, {
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: input.now,
      });
    }
    return { outcome: "send_now", record };
  }

  const waitSeq = task.slot_wait_seq ?? store.resources.nextSlotWaitSeq();
  store.tasks.updateTask(task.id, {
    slot_wait_seq: waitSeq,
    slot_continuation: 0,
    updated_at: input.now,
  });
  store.reconcileInbox([task.id]);
  return { outcome: "queued", record };
}

export type ClaimedQueuedResume = {
  record: ResourceResumeRecord;
  task: TaskRow;
  run: StageRunRow;
  stage: TaskStageRow;
};

/**
 * Atomically transitions one eligible queued resume from `queued` -> `sending`
 * after re-verifying eligibility and unified resource admission inside a write transaction.
 */
export function claimQueuedResumeInTx(
  store: FolioStore,
  taskId: string,
  runId: string,
  eligibility: AdmissionEligibility,
  now: string,
  retainWaitOrder?: (record: ResourceResumeRecord) => boolean,
): ClaimedQueuedResume | null {
  const task = store.tasks.getTask(taskId);
  const run = store.runs.getStageRun(runId);
  const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
  if (!task || !run || !stage || task.current_run_id !== run.id) return null;

  const parsed = parseResourceResumeJson(run.resource_resume_json);
  if (!parsed.ok || !parsed.resume || parsed.resume.phase !== "queued") return null;

  const evaluation = evaluateUnifiedAdmission(store, { eligibility });
  const evaluated = evaluation.byTaskId.get(taskId);
  if (!evaluated || !evaluated.admissible || evaluated.candidate.mode !== "resume" || evaluated.candidate.runId !== runId) {
    return null;
  }

  const entry = evaluated.candidate.entry;
  if (!entry || !isResumeCandidateEligible(store, evaluation.snapshot.ctx, entry, parsed.resume, eligibility)) {
    return null;
  }

  const nextRecord: ResourceResumeRecord = {
    ...parsed.resume,
    phase: "sending",
    updatedAt: now,
  };
  store.runs.updateStageRun(run.id, {
    resource_resume_json: JSON.stringify(nextRecord),
    updated_at: now,
  });
  if ((task.slot_wait_seq != null || (task.slot_continuation ?? 0) !== 0) && !retainWaitOrder?.(nextRecord)) {
    store.tasks.updateTask(task.id, {
      slot_wait_seq: null,
      slot_continuation: 0,
      updated_at: now,
    });
  }
  return {
    record: nextRecord,
    task: store.tasks.getTask(taskId) ?? task,
    run: store.runs.getStageRun(runId) ?? run,
    stage,
  };
}

/**
 * Transitions a `sending` resume intent to cleared (`accepted`/`not_sent`/`rejected`)
 * or `unknown` (keeps run reservation & triggers `needs_check` inbox alert).
 */
export function settleResumeSendResultInTx(
  store: FolioStore,
  taskId: string,
  runId: string,
  messageId: string,
  outcome: "accepted" | "not_sent" | "rejected" | "unknown",
  now: string,
  options?: { skipReconcile?: boolean; allowUnknownAccepted?: boolean; allowQueuedAccepted?: boolean },
): boolean {
  const task = store.tasks.getTask(taskId);
  const run = store.runs.getStageRun(runId);
  if (!task || !run || task.current_run_id !== run.id) return false;
  const parsed = parseResourceResumeJson(run.resource_resume_json);
  if (!parsed.ok || !parsed.resume || parsed.resume.messageId !== messageId) return false;
  const phaseOk = parsed.resume.phase === "sending"
    || (options?.allowQueuedAccepted === true && outcome === "accepted" && parsed.resume.phase === "queued")
    || (options?.allowUnknownAccepted === true && outcome === "accepted" && parsed.resume.phase === "unknown");
  if (!phaseOk) return false;

  if (outcome === "unknown") {
    const nextRecord: ResourceResumeRecord = {
      ...parsed.resume,
      phase: "unknown",
      unknownSince: parsed.resume.unknownSince ?? now,
      updatedAt: now,
    };
    store.runs.updateStageRun(run.id, {
      resource_resume_json: JSON.stringify(nextRecord),
      updated_at: now,
    });
    if (!options?.skipReconcile) store.reconcileInbox([task.id]);
    return true;
  }

  store.runs.updateStageRun(run.id, {
    resource_resume_json: null,
    updated_at: now,
  });
  if (task.slot_wait_seq != null || (task.slot_continuation ?? 0) !== 0) {
    store.tasks.updateTask(task.id, {
      slot_wait_seq: null,
      slot_continuation: 0,
      updated_at: now,
    });
  }
  if (!options?.skipReconcile) store.reconcileInbox([task.id]);
  return true;
}

/** Safe read-only projection of a run's active resource resume state for human Task Detail. */
export function presentResourceResumeForTask(
  store: FolioStore,
  bridge: Pick<PaseoPort, "isLive" | "cachedAgent"> | null,
  task: TaskRow,
  currentRun: StageRunRow | null,
): ResourceResumeDto | null {
  if (
    !currentRun
    || task.current_run_id !== currentRun.id
    || task.status === "done"
    || task.status === "closed"
    || (currentRun.status !== "starting" && currentRun.status !== "running" && currentRun.status !== "awaiting_delivery")
  ) {
    return null;
  }
  const parsed = parseResourceResumeJson(currentRun.resource_resume_json);
  if (!parsed.ok || !parsed.resume) return null;
  const resume = parsed.resume;
  const ctx = buildEffectivePoolContext(store);
  const connectionId = resume.connectionId ?? currentRun.connection_id;
  const conn = connectionId ? ctx.connectionsById.get(connectionId) ?? null : null;
  const hostName = conn?.name ?? null;

  let blockReason: ResourceResumeReconcileBlockReason | null = null;
  if (resume.phase === "unknown") {
    if (resume.kind === "create_retry") {
      blockReason = "create_retry";
    } else if (!currentRun.paseo_agent_id || !connectionId) {
      blockReason = "no_session";
    } else if (!conn || !sameEndpoint(currentRun, conn)
      || (resume.endpointGeneration !== null && resume.endpointGeneration !== conn.endpoint_generation)) {
      blockReason = "endpoint_changed";
    } else if (bridge && !bridge.isLive(connectionId)) {
      blockReason = "offline";
    } else if (bridge) {
      const cached = bridge.cachedAgent(connectionId, currentRun.paseo_agent_id);
      if (cached) {
        if (cached.archivedAt != null) blockReason = "archived";
        else if (cached.status === "closed" && cached.resumable === false) blockReason = "archived";
        else if (cached.status === "running" || cached.status === "initializing") blockReason = "running";
        else if (cached.status === "unknown") blockReason = "missing";
        else if (cached.pendingPermissions.length > 0) blockReason = "permissions";
        else if (isAgentWaitingOnWork(cached)) blockReason = "waiting_on";
        else if (
          cached.id !== currentRun.paseo_agent_id
          || (cached.labels?.["folio.task_id"]?.trim() && cached.labels["folio.task_id"].trim() !== task.id)
        ) {
          blockReason = "missing";
        }
      }
    }
  }

  return {
    kind: resume.kind,
    messageId: resume.messageId,
    phase: resume.phase,
    updatedAt: resume.updatedAt,
    unknownSince: resume.unknownSince ?? (resume.phase === "unknown" ? resume.updatedAt : null),
    hostName,
    canReconcile: resume.phase === "unknown" && blockReason === null,
    blockReason,
  };
}

export type ReconcileUnknownResumeInput = {
  expectedRunId: string;
  messageId: string;
  expectedUpdatedAt: string;
  outcome: "consumed" | "not_sent";
  reason: string;
};

/**
 * Human-only reconciliation for a `resource_resume_json.phase === "unknown"` delivery.
 * Performs authoritative live session inspection + evidence consistency check + atomic CAS.
 * Never auto-resends or revokes prior decisions; releases the run reservation while keeping stage locks.
 */
export async function reconcileUnknownResume(
  store: FolioStore,
  bridge: Pick<PaseoPort, "isLive" | "inspectLive" | "matchPromptTurn">,
  taskId: string,
  actorName: string,
  body: Record<string, unknown>,
  nowIso: () => string,
): Promise<{ task: TaskRow; outcome: "consumed" | "not_sent" }> {
  const expectedRunId = typeof body.expectedRunId === "string" ? body.expectedRunId.trim() : "";
  const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
  const expectedUpdatedAt = typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt.trim() : "";
  const outcome = body.outcome;
  if (outcome !== "consumed" && outcome !== "not_sent") {
    throw httpError(400, "bad_field", "resource.resume_reconcile_outcome");
  }
  if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 2000) {
    throw httpError(400, "bad_field", "resource.resume_reason_required");
  }
  if (!expectedRunId || !messageId || !expectedUpdatedAt) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }
  const safeReason = redactSensitiveText(body.reason.trim(), store.knownSecrets());

  const initialTask = store.tasks.getTask(taskId);
  if (!initialTask) throw httpError(404, "not_found", "task.not_found");
  if (initialTask.status === "done" || initialTask.status === "closed") {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }
  const initialRun = initialTask.current_run_id ? store.runs.getStageRun(initialTask.current_run_id) : null;
  const initialStatusOk = Boolean(initialRun) && (
    initialRun!.status === "awaiting_delivery"
    || initialRun!.status === "running"
    || (initialRun!.status === "starting" && Boolean(initialRun!.paseo_agent_id))
  );
  if (!initialRun || initialRun.id !== expectedRunId || !initialStatusOk) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }
  const initialParsed = parseResourceResumeJson(initialRun.resource_resume_json);
  if (
    !initialParsed.ok
    || !initialParsed.resume
    || initialParsed.resume.phase !== "unknown"
    || initialParsed.resume.kind === "create_retry"
    || initialParsed.resume.messageId !== messageId
    || initialParsed.resume.updatedAt !== expectedUpdatedAt
  ) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }

  const connectionId = initialParsed.resume.connectionId ?? initialRun.connection_id;
  const agentId = initialParsed.resume.agentId ?? initialRun.paseo_agent_id;
  if (!connectionId || !agentId) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }
  const expectedResumeGen = initialParsed.resume.endpointGeneration;
  const conn = store.connections.getConnection(connectionId);
  if (
    !conn
    || !sameEndpoint(initialRun, conn)
    || (expectedResumeGen !== null && expectedResumeGen !== conn.endpoint_generation)
    || !bridge.isLive(connectionId)
  ) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }

  // Authoritative live session check on the same endpoint generation.
  let liveAgent;
  try {
    liveAgent = await bridge.inspectLive(connectionId, agentId);
  } catch {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }
  if (!liveAgent) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }
  const connAfterInspect = store.connections.getConnection(connectionId);
  if (
    !connAfterInspect
    || !sameEndpoint(initialRun, connAfterInspect)
    || (expectedResumeGen !== null && expectedResumeGen !== connAfterInspect.endpoint_generation)
    || !bridge.isLive(connectionId)
  ) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }
  const labelTaskId = liveAgent.labels?.["folio.task_id"]?.trim() ?? "";
  if (
    liveAgent.id !== agentId
    || liveAgent.archivedAt != null
    || liveAgent.status === "unknown"
    || (liveAgent.status === "closed" && liveAgent.resumable === false)
    || liveAgent.status === "running"
    || liveAgent.status === "initializing"
    || liveAgent.pendingPermissions.length > 0
    || isAgentWaitingOnWork(liveAgent)
    || (labelTaskId !== "" && labelTaskId !== taskId)
  ) {
    throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
  }

  // Authoritative prompt evidence consistency check (skip only if daemon explicitly lacks timeline support).
  try {
    const matchedTurnId = await bridge.matchPromptTurn(
      connectionId,
      agentId,
      messageId,
      { kind: "observed", previousTurnId: null, snapshot: liveAgent },
      connAfterInspect.endpoint_generation,
    );
    if (matchedTurnId !== null && outcome === "not_sent") {
      throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "resource_resume_conflict") {
      throw error;
    }
    if (!isTimelineUnsupportedError(error)) {
      throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
    }
  }

  // Atomic CAS inside IMMEDIATE transaction.
  const timestamp = nowIso();
  const updatedTask = store.transaction(() => {
    const freshTask = store.tasks.getTask(taskId);
    const freshRun = freshTask?.current_run_id ? store.runs.getStageRun(freshTask.current_run_id) : null;
    const freshConn = store.connections.getConnection(connectionId);
    const freshStatusOk = Boolean(freshRun) && (
      freshRun!.status === "awaiting_delivery"
      || freshRun!.status === "running"
      || (freshRun!.status === "starting" && Boolean(freshRun!.paseo_agent_id))
    );
    if (
      !freshTask
      || freshTask.status === "done"
      || freshTask.status === "closed"
      || !freshRun
      || freshRun.id !== expectedRunId
      || !freshStatusOk
      || !freshConn
      || !sameEndpoint(freshRun, freshConn)
      || (expectedResumeGen !== null && expectedResumeGen !== freshConn.endpoint_generation)
      || !bridge.isLive(connectionId)
    ) {
      throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
    }
    const freshParsed = parseResourceResumeJson(freshRun.resource_resume_json);
    if (
      !freshParsed.ok
      || !freshParsed.resume
      || freshParsed.resume.phase !== "unknown"
      || freshParsed.resume.kind === "create_retry"
      || freshParsed.resume.messageId !== messageId
      || freshParsed.resume.updatedAt !== expectedUpdatedAt
    ) {
      throw httpError(409, "resource_resume_conflict", "resource.resume_conflict");
    }

    const wasActive = freshRun.status === "running" || freshRun.status === "starting";
    const pendingSwitch = freshParsed.resume.kind === "switch_model" ? parsePendingSwitch(freshRun.pending_switch_json) : null;
    const clearContinuePending = pendingSwitch?.transport === "continue"
      && (pendingSwitch.messageId ?? pendingSwitch.nonce) === messageId;
    store.runs.updateStageRun(freshRun.id, {
      ...(wasActive ? { status: "awaiting_delivery" as const } : {}),
      ...(clearContinuePending ? { pending_switch_json: null } : {}),
      resource_resume_json: null,
      updated_at: timestamp,
    });
    if (wasActive || freshTask.slot_wait_seq != null || (freshTask.slot_continuation ?? 0) !== 0) {
      const humanBlocked = store.collaboration.humanBlockMarked(freshTask.id)
        || (freshTask.status === "blocked" && freshTask.workflow_state !== "blocked" && freshTask.workflow_state !== "failed");
      store.tasks.updateTask(freshTask.id, {
        ...(wasActive ? {
          workflow_state: "awaiting_delivery" as const,
          ...(humanBlocked ? {} : { status: "in_progress" as const }),
        } : {}),
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: timestamp,
      });
    }
    const outcomeText = outcome === "consumed" ? "已确认指令已处理" : "已确认指令未发出";
    store.collaboration.insertActivity({
      id: newId("act"),
      task_id: freshTask.id,
      actor_type: "human",
      actor_name: actorName,
      kind: "resource_resume_reconciled",
      body: `已核查恢复指令（${outcomeText}，释放运行预占并保留交付名额，未自动重发）：${safeReason}`,
      created_at: timestamp,
    });
    store.reconcileInbox([freshTask.id]);
    return store.tasks.getTask(taskId)!;
  });

  return { task: updatedTask, outcome };
}

function isTimelineUnsupportedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "UnsupportedError" || error.name === "NotSupportedError") return true;
  return /\b(?:unsupported|not supported|method not found|unknown method)\b/i.test(error.message);
}
