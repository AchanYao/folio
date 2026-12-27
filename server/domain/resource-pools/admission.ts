import {
  parseResourceResumeJson,
  type ResourceResumeRecord,
  type SlotWaitDto,
  type SlotWaitMissingItemDto,
  type SlotWaitUsageItemDto,
} from "@shared/resource-pools.js";
import type { FolioStore } from "../../store/index.js";
import type { ResourceActiveEntryRow } from "../../store/resource-queries.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { resolvePoolTargetName, type EffectivePoolContext } from "./context.js";
import {
  computeStageDemand,
  computeUsageSnapshot,
  deriveEntryHoldings,
  type StageDemandIssue,
  type StageDemandItem,
  type UsageSnapshot,
} from "./demand.js";

export type AdmissionEligibility = {
  isConnectionReady?: (connectionId: string) => boolean;
  isHumanBlocked?: (taskId: string) => boolean;
  hasUnmetBlocks?: (taskId: string) => boolean;
  hasPendingBrief?: (taskId: string, stageId: string | null) => boolean;
  hasPendingPermissions?: (connectionId: string, agentId: string) => boolean;
  maxCreateRetries?: number;
};

export type ProspectiveCandidate = {
  taskId: string;
  projectId: string;
  resourceTemplateId: string | null;
  createdAt: string;
  stage: Pick<TaskStageRow, "id" | "kind" | "connection_id" | "host_weight" | "resource_claims_json" | "allow_agent_dispatch">;
  connectionId: string | null;
  mode: "start" | "resume";
  /** For resume or adopt-parked, explicit release kinds to check ("both" | "stage_only"). Default "both". */
  checkReleases?: "both" | "stage_only";
  /** Existing holdings carried by this same run (empty for fresh start). */
  heldByKey?: ReadonlyMap<string, number>;
  heldItems?: ReadonlyArray<StageDemandItem & { held: number }>;
  slotWaitSeq?: number | null;
  slotContinuation?: boolean;
  /** Exclude this task's currently stored holdings from usedByKey when replacing its own stage. */
  replaceOwnHoldings?: boolean;
  /** Exclude only this task's release=run holdings (keeping release=stage locks counted) when resuming from a still-running DB row. */
  replaceOwnRunHoldings?: boolean;
  /** Exclude specific pool instance amounts from usedByKey (e.g. old host A during A->B host rebind). */
  subtractKeys?: ReadonlyMap<string, number>;
  /** Skip checking connection readiness for prospective start (first start keeps offline unreachable behavior). */
  bypassOfflineEligibility?: boolean;
};

export type AdmissionCandidate = {
  taskId: string;
  runId: string | null;
  projectId: string;
  mode: "start" | "resume";
  resume: ResourceResumeRecord | null;
  entry: ResourceActiveEntryRow | null;
  connectionId: string | null;
  demand: StageDemandItem[];
  issues: StageDemandIssue[];
  heldByKey: Map<string, number>;
  heldItems: Array<StageDemandItem & { held: number }>;
  hasStageHold: boolean;
  slotWaitSeq: number;
  slotContinuation: boolean;
  createdAt: string;
  checkReleases: "both" | "stage_only";
};

export type EvaluatedCandidate = {
  candidate: AdmissionCandidate;
  admissible: boolean;
  missing: Array<{
    item: StageDemandItem;
    required: number;
    cause: "capacity" | "order";
  }>;
};

export type AdmissionEvaluation = {
  snapshot: UsageSnapshot;
  usedByKey: Map<string, number>;
  ordered: EvaluatedCandidate[];
  byTaskId: Map<string, EvaluatedCandidate>;
  prospective: EvaluatedCandidate | null;
};

const DEFAULT_MAX_CREATE_RETRIES = 2;

export function evaluateUnifiedAdmission(
  store: FolioStore,
  options: {
    prospective?: ProspectiveCandidate;
    excludeTaskIds?: ReadonlySet<string>;
    eligibility?: AdmissionEligibility;
    /** Include a specific task in the evaluation even if temporarily ineligible (for read-only detail display). */
    forceIncludeTaskId?: string;
  } = {},
): AdmissionEvaluation {
  const snapshot = computeUsageSnapshot(store);
  const { ctx } = snapshot;
  const usedByKey = new Map(snapshot.usedByKey);

  // Subtract holdings ONLY when a prospective request is replacing its own stage / run holdings.
  // `excludeTaskIds` only excludes tasks from candidate selection below and must never erase active DB holdings.
  if (options.prospective?.replaceOwnHoldings) {
    const existing = snapshot.holdingsByTaskId.get(options.prospective.taskId);
    if (existing) {
      for (const [key, amount] of existing.heldByKey) {
        usedByKey.set(key, Math.max(0, (usedByKey.get(key) ?? 0) - amount));
      }
    }
  }
  if (options.prospective?.replaceOwnRunHoldings && !options.prospective.replaceOwnHoldings) {
    const existing = snapshot.holdingsByTaskId.get(options.prospective.taskId);
    if (existing) {
      for (const item of existing.heldItems) {
        if (item.pool.release !== "run") continue;
        usedByKey.set(item.instanceKey, Math.max(0, (usedByKey.get(item.instanceKey) ?? 0) - item.held));
      }
    }
  }
  if (options.prospective?.subtractKeys) {
    for (const [key, amount] of options.prospective.subtractKeys) {
      usedByKey.set(key, Math.max(0, (usedByKey.get(key) ?? 0) - amount));
    }
  }

  const candidates: AdmissionCandidate[] = [];
  const seenTaskIds = new Set<string>();

  if (options.prospective) {
    const p = options.prospective;
    const demandResult = computeStageDemand(ctx, {
      projectId: p.projectId,
      resourceTemplateId: p.resourceTemplateId,
      stage: p.stage,
      connectionId: p.connectionId,
    });
    const heldByKey = new Map(p.heldByKey ?? []);
    const heldItems = [...(p.heldItems ?? [])];
    const hasStageHold = p.mode === "resume" && heldItems.some((item) => item.pool.release === "stage" && item.held > 0);
    candidates.push({
      taskId: p.taskId,
      runId: null,
      projectId: p.projectId,
      mode: p.mode,
      resume: null,
      entry: null,
      connectionId: p.connectionId,
      demand: demandResult.items,
      issues: demandResult.issues,
      heldByKey,
      heldItems,
      hasStageHold,
      slotWaitSeq: p.slotWaitSeq ?? Number.POSITIVE_INFINITY,
      slotContinuation: Boolean(p.slotContinuation),
      createdAt: p.createdAt,
      checkReleases: p.checkReleases ?? "both",
    });
    seenTaskIds.add(p.taskId);
  }

  for (const entry of snapshot.entries) {
    if (seenTaskIds.has(entry.task_id)) continue;
    if (options.excludeTaskIds?.has(entry.task_id)) continue;

    const candidate = buildWaitingCandidate(store, ctx, entry, snapshot, options.eligibility, options.forceIncludeTaskId);
    if (candidate) {
      candidates.push(candidate);
      seenTaskIds.add(entry.task_id);
    }
  }

  const policy = ctx.config.schedulingPolicy;
  candidates.sort((a, b) => compareCandidates(a, b, policy));

  const realRemaining = (item: StageDemandItem): number => {
    const used = usedByKey.get(item.instanceKey) ?? 0;
    return Math.max(0, item.effectiveCapacity - used);
  };

  const simRemaining = new Map<string, number>();
  const getSim = (item: StageDemandItem): number => {
    const existing = simRemaining.get(item.instanceKey);
    if (existing !== undefined) return existing;
    const rem = realRemaining(item);
    simRemaining.set(item.instanceKey, rem);
    return rem;
  };

  const guarded = new Set<string>();
  const ordered: EvaluatedCandidate[] = [];
  const byTaskId = new Map<string, EvaluatedCandidate>();

  for (const candidate of candidates) {
    if (candidate.issues.length > 0) {
      // Missing or corrupted pool blocks admission without guarding other pools.
      const evaluated: EvaluatedCandidate = { candidate, admissible: false, missing: [] };
      ordered.push(evaluated);
      byTaskId.set(candidate.taskId, evaluated);
      continue;
    }

    const deltas: Array<{ item: StageDemandItem; need: number }> = [];
    for (const item of candidate.demand) {
      if (candidate.checkReleases === "stage_only" && item.pool.release !== "stage") continue;
      const held = candidate.heldByKey.get(item.instanceKey) ?? 0;
      const need = item.cost - held;
      if (need > 0) deltas.push({ item, need });
    }

    if (deltas.length === 0) {
      // Zero positive delta: never blocked by over-budget or earlier waiters, never double-deducted.
      const evaluated: EvaluatedCandidate = { candidate, admissible: true, missing: [] };
      ordered.push(evaluated);
      byTaskId.set(candidate.taskId, evaluated);
      continue;
    }

    const missing: EvaluatedCandidate["missing"] = [];
    let hitGuard = false;
    for (const { item, need } of deltas) {
      const realRem = realRemaining(item);
      const simRem = getSim(item);
      const isGuarded = guarded.has(item.instanceKey);
      if (isGuarded) hitGuard = true;
      if (realRem < need) {
        missing.push({ item, required: need, cause: "capacity" });
      } else if (simRem < need || isGuarded) {
        missing.push({ item, required: need, cause: "order" });
      }
    }

    if (missing.length === 0) {
      for (const { item, need } of deltas) {
        simRemaining.set(item.instanceKey, Math.max(0, getSim(item) - need));
      }
      const evaluated: EvaluatedCandidate = { candidate, admissible: true, missing: [] };
      ordered.push(evaluated);
      byTaskId.set(candidate.taskId, evaluated);
      continue;
    }

    const evaluated: EvaluatedCandidate = { candidate, admissible: false, missing };
    ordered.push(evaluated);
    byTaskId.set(candidate.taskId, evaluated);

    // Order-blocked candidates (blocked by an already-guarded pool) never propagate guards to other pools.
    // Stage-pool-short candidates guard only their missing stage pools (never run pools).
    if (!hitGuard) {
      const stageMisses = missing.filter((m) => m.item.pool.release === "stage");
      const toGuard = stageMisses.length > 0 ? stageMisses : missing;
      for (const m of toGuard) guarded.add(m.item.instanceKey);
    }
  }

  return {
    snapshot,
    usedByKey,
    ordered,
    byTaskId,
    prospective: options.prospective ? (byTaskId.get(options.prospective.taskId) ?? null) : null,
  };
}

function buildWaitingCandidate(
  store: FolioStore,
  ctx: EffectivePoolContext,
  entry: ResourceActiveEntryRow,
  snapshot: UsageSnapshot,
  eligibility?: AdmissionEligibility,
  forceIncludeTaskId?: string,
): AdmissionCandidate | null {
  const parsedResume = parseResourceResumeJson(entry.run_resource_resume_json);
  const resume = parsedResume.ok ? parsedResume.resume : null;
  const forced = forceIncludeTaskId === entry.task_id;

  // Case 1: Queued same-run resume (awaiting_delivery or unreconciled create_retry).
  if (resume && resume.phase === "queued") {
    const validStatus = resume.kind === "create_retry"
      ? entry.run_status === "starting" && (entry.run_paseo_agent_id == null || entry.run_paseo_agent_id === "")
      : entry.run_status === "awaiting_delivery";
    if (!validStatus || !entry.run_id) return null;
    if (!forced && !isResumeCandidateEligible(store, ctx, entry, resume, eligibility)) return null;

    const derived = snapshot.holdingsByTaskId.get(entry.task_id) ?? deriveEntryHoldings(ctx, entry);
    const hasStageHold = derived.heldItems.some((item) => item.pool.release === "stage" && item.held > 0);
    const connectionId = resume.connectionId ?? entry.run_connection_id ?? entry.stage_connection_id ?? entry.project_default_connection_id ?? null;
    return {
      taskId: entry.task_id,
      runId: entry.run_id,
      projectId: entry.project_id,
      mode: "resume",
      resume,
      entry,
      connectionId,
      demand: derived.demand,
      issues: derived.issues,
      heldByKey: derived.heldByKey,
      heldItems: derived.heldItems,
      hasStageHold,
      slotWaitSeq: entry.slot_wait_seq ?? 0,
      slotContinuation: false, // Resumes without stage locks never act as direct continuations.
      createdAt: entry.created_at,
      checkReleases: "both",
    };
  }

  // Case 2: Ordinary waiting_slot start.
  if (entry.workflow_state !== "waiting_slot") return null;
  if (entry.stage_kind !== "agent") return null;
  if (!forced && !isStartCandidateEligible(entry, eligibility)) return null;

  const connectionId = entry.run_connection_id ?? entry.stage_connection_id ?? entry.project_default_connection_id ?? null;
  const demandResult = computeStageDemand(ctx, {
    projectId: entry.project_id,
    resourceTemplateId: entry.resource_template_id,
    stage: {
      kind: entry.stage_kind,
      host_weight: entry.stage_host_weight,
      resource_claims_json: entry.stage_resource_claims_json,
      allow_agent_dispatch: entry.stage_allow_agent_dispatch,
    },
    connectionId,
  });

  return {
    taskId: entry.task_id,
    runId: entry.run_id,
    projectId: entry.project_id,
    mode: "start",
    resume: null,
    entry,
    connectionId,
    demand: demandResult.items,
    issues: demandResult.issues,
    heldByKey: new Map(),
    heldItems: [],
    hasStageHold: false,
    slotWaitSeq: entry.slot_wait_seq ?? 0,
    slotContinuation: entry.slot_continuation === 1,
    createdAt: entry.created_at,
    checkReleases: "both",
  };
}

function isStartCandidateEligible(entry: ResourceActiveEntryRow, eligibility?: AdmissionEligibility): boolean {
  if (!eligibility) return true;
  if (eligibility.hasUnmetBlocks?.(entry.task_id)) return false;
  const connectionId = entry.run_connection_id ?? entry.stage_connection_id ?? entry.project_default_connection_id ?? null;
  if (connectionId && eligibility.isConnectionReady && !eligibility.isConnectionReady(connectionId)) {
    return false;
  }
  return true;
}

export function isResumeCandidateEligible(
  store: FolioStore,
  ctx: EffectivePoolContext,
  entry: ResourceActiveEntryRow,
  resume: ResourceResumeRecord,
  eligibility?: AdmissionEligibility,
): boolean {
  if ((entry.run_auto_reject_parked ?? 0) === 1) return false;
  if (entry.run_paseo_unreachable_at != null) return false;
  if (entry.task_status === "done" || entry.task_status === "closed") return false;
  if (entry.workflow_state === "blocked") return false;
  if (eligibility?.isHumanBlocked?.(entry.task_id) || store.collaboration.humanBlockMarked(entry.task_id)) return false;
  if (eligibility?.hasPendingBrief?.(entry.task_id, entry.current_stage_id)) return false;
  if (resume.kind === "interrupted" && (entry.run_external_session ?? 0) === 1) return false;

  const connectionId = resume.connectionId ?? entry.run_connection_id ?? entry.stage_connection_id ?? entry.project_default_connection_id ?? null;
  if (!connectionId) return false;
  const conn = ctx.connectionsById.get(connectionId);
  if (!conn) return false;
  const expectedGen = resume.endpointGeneration ?? entry.run_endpoint_generation ?? 0;
  if (conn.endpoint_generation !== expectedGen) return false;
  if (eligibility?.isConnectionReady && !eligibility.isConnectionReady(connectionId)) return false;

  if (resume.kind === "create_retry") {
    const maxRetries = eligibility?.maxCreateRetries ?? DEFAULT_MAX_CREATE_RETRIES;
    if ((entry.run_create_retry_count ?? 0) >= maxRetries) return false;
    if (!entry.run_spawn_nonce || entry.run_unreconciled_nonce !== entry.run_spawn_nonce) return false;
    if (resume.sourceRef && resume.sourceRef !== entry.run_spawn_nonce) return false;
    return true;
  }

  const agentId = resume.agentId ?? entry.run_paseo_agent_id;
  if (!agentId) return false;
  if (eligibility?.hasPendingPermissions?.(connectionId, agentId)) return false;
  return true;
}

function compareCandidates(a: AdmissionCandidate, b: AdmissionCandidate, policy: "continue_current" | "earlier_first"): number {
  // Tier 0: same-run resume already holding stage pool(s) comes first.
  if (a.hasStageHold !== b.hasStageHold) return a.hasStageHold ? -1 : 1;
  // Wait batch order (existing batches before later/prospective arrivals).
  if (a.slotWaitSeq !== b.slotWaitSeq) return a.slotWaitSeq < b.slotWaitSeq ? -1 : 1;
  // Within the same batch: continue_current prioritizes direct stage continuations.
  if (policy === "continue_current" && a.slotContinuation !== b.slotContinuation) {
    return a.slotContinuation ? -1 : 1;
  }
  // Tie-break by task creation timestamp, then task ID.
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
}

export function presentSlotWaitForTask(
  store: FolioStore,
  task: TaskRow,
  eligibility?: AdmissionEligibility,
): SlotWaitDto | null {
  if (task.status === "done" || task.status === "closed") return null;
  const currentRun = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  const parsedResume = currentRun ? parseResourceResumeJson(currentRun.resource_resume_json) : { ok: true as const, resume: null };
  const resume = parsedResume.ok ? parsedResume.resume : null;

  const isQueuedResume = Boolean(resume && resume.phase === "queued");
  const isWaitingStart = task.workflow_state === "waiting_slot";
  if (!isQueuedResume && !isWaitingStart) return null;

  const evaluation = evaluateUnifiedAdmission(store, {
    eligibility,
    forceIncludeTaskId: task.id,
  });
  const result = evaluation.byTaskId.get(task.id);
  if (!result) return null;

  const { ctx } = evaluation.snapshot;
  const toUsageItem = (item: StageDemandItem, heldAmount?: number): SlotWaitUsageItemDto => {
    const used = evaluation.usedByKey.get(item.instanceKey) ?? 0;
    const remaining = Math.max(0, item.effectiveCapacity - used);
    const targetName = item.pool.scope === "per_project"
      ? (ctx.projectsById.get(task.project_id)?.name ?? null)
      : resolvePoolTargetName(ctx, item.pool);
    return {
      poolId: item.pool.id,
      partitionId: item.partitionId,
      capacity: item.effectiveCapacity,
      used,
      remaining,
      name: item.pool.name,
      scope: item.pool.scope,
      targetName,
      release: item.pool.release,
      ...(heldAmount !== undefined ? { held: heldAmount } : {}),
    };
  };

  const held: SlotWaitUsageItemDto[] = result.candidate.heldItems
    .map((item) => toUsageItem(item, item.held))
    .sort(sortUsageItems);

  const missing: SlotWaitMissingItemDto[] = result.missing
    .map((m) => ({
      ...toUsageItem(m.item),
      required: m.required,
      cause: m.cause,
    }))
    .sort(sortUsageItems);

  return {
    mode: result.candidate.mode,
    held,
    missing,
  };
}

function sortUsageItems(a: SlotWaitUsageItemDto, b: SlotWaitUsageItemDto): number {
  if (a.poolId !== b.poolId) return a.poolId < b.poolId ? -1 : 1;
  const pa = a.partitionId ?? "";
  const pb = b.partitionId ?? "";
  return pa < pb ? -1 : pa > pb ? 1 : 0;
}

/**
 * Evaluates rebinding an already-admitted run from its current host A to host B inside
 * the caller's transaction. Verifies endpoint generation on B, keeps all already-held
 * shared/auto/same-host-alias pools untouched (preventing self-eviction), and subtracts
 * only the released old host A amount before checking admission on B.
 */
export function evaluateHostRebindInTx(
  store: FolioStore,
  input: {
    task: TaskRow;
    stage: TaskStageRow;
    nextConnectionId: string;
    nextEndpointGeneration: number;
    mode: "start" | "resume";
    eligibility?: AdmissionEligibility;
  },
): { ok: true; admissible: boolean } | { ok: false } {
  const conn = store.connections.getConnection(input.nextConnectionId);
  if (!conn || conn.endpoint_generation !== input.nextEndpointGeneration) {
    return { ok: false };
  }
  const snapshot = computeUsageSnapshot(store);
  const { ctx } = snapshot;
  const existing = snapshot.holdingsByTaskId.get(input.task.id);
  const nextDemand = computeStageDemand(ctx, {
    projectId: input.task.project_id,
    resourceTemplateId: input.task.resource_template_id ?? null,
    stage: input.stage,
    connectionId: input.nextConnectionId,
  });
  if (nextDemand.issues.length > 0) {
    return { ok: true, admissible: false };
  }
  const nextCostByKey = new Map(nextDemand.items.map((item) => [item.instanceKey, item.cost]));
  const keptHeldByKey = new Map<string, number>();
  const keptHeldItems: Array<StageDemandItem & { held: number }> = [];
  const releasedKeys = new Map<string, number>();
  if (existing) {
    for (const item of existing.heldItems) {
      const nextCost = nextCostByKey.get(item.instanceKey);
      if (nextCost !== undefined) {
        const kept = Math.min(item.held, nextCost);
        if (kept > 0) {
          keptHeldByKey.set(item.instanceKey, kept);
          keptHeldItems.push({ ...item, held: kept });
        }
        const excess = item.held - kept;
        if (excess > 0) releasedKeys.set(item.instanceKey, (releasedKeys.get(item.instanceKey) ?? 0) + excess);
      } else {
        releasedKeys.set(item.instanceKey, (releasedKeys.get(item.instanceKey) ?? 0) + item.held);
      }
    }
  }
  const evaluation = evaluateUnifiedAdmission(store, {
    eligibility: input.eligibility,
    prospective: {
      taskId: input.task.id,
      projectId: input.task.project_id,
      resourceTemplateId: input.task.resource_template_id ?? null,
      createdAt: input.task.created_at,
      stage: input.stage,
      connectionId: input.nextConnectionId,
      mode: input.mode,
      heldByKey: keptHeldByKey,
      heldItems: keptHeldItems,
      subtractKeys: releasedKeys,
      replaceOwnHoldings: false,
      slotWaitSeq: input.task.slot_wait_seq ?? Number.POSITIVE_INFINITY,
      slotContinuation: (input.task.slot_continuation ?? 0) === 1,
      bypassOfflineEligibility: true,
    },
  });
  return { ok: true, admissible: Boolean(evaluation.prospective?.admissible) };
}
