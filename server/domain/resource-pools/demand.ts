import {
  effectiveHostWeight,
  parseResourceClaimsJson,
  parseResourceResumeJson,
  poolCapacityForProject,
  type ResourcePoolDto,
  type ResourcePoolUsageDto,
  type ResourceResumeRecord,
  type StageResourceReadoutDto,
  type StageResourceReadoutItemDto,
} from "@shared/resource-pools.js";
import type { StageKind } from "@shared/vocab.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { ResourceActiveEntryRow } from "../../store/resource-queries.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import {
  buildEffectivePoolContext,
  poolInstanceKey,
  resolvePoolTargetName,
  type EffectivePoolContext,
} from "./context.js";

export type StageDemandItem = {
  instanceKey: string;
  pool: ResourcePoolDto;
  effectiveCapacity: number;
  partitionId: string | null;
  cost: number;
  source: "host" | "claim" | "auto";
};

export type StageDemandIssue = {
  poolId: string;
  reason: "missing" | "not_claimable" | "exceeds_capacity" | "corrupt";
};

export type StageDemandResult = {
  items: StageDemandItem[];
  issues: StageDemandIssue[];
};

export type DerivedHoldings = {
  holdRun: boolean;
  holdStage: boolean;
  demand: StageDemandItem[];
  issues: StageDemandIssue[];
  heldByKey: Map<string, number>;
  heldItems: Array<StageDemandItem & { held: number }>;
  resume: ResourceResumeRecord | null;
};

export type UsageSnapshot = {
  ctx: EffectivePoolContext;
  entries: ResourceActiveEntryRow[];
  holdingsByTaskId: Map<string, DerivedHoldings>;
  usedByKey: Map<string, number>;
  poolUsage: ResourcePoolUsageDto[];
};

export function computeStageDemand(
  ctx: EffectivePoolContext,
  input: {
    projectId: string;
    resourceTemplateId: string | null;
    stage: {
      kind: StageKind | string;
      host_weight?: number | null;
      resource_claims_json?: string | null;
      allow_agent_dispatch?: number | null;
    };
    connectionId: string | null;
  },
): StageDemandResult {
  if (input.stage.kind !== "agent") return { items: [], issues: [] };
  const parsed = parseResourceClaimsJson(input.stage.resource_claims_json ?? "[]");
  if (!parsed.ok) {
    return { items: [], issues: [{ poolId: "", reason: "corrupt" }] };
  }

  const byKey = new Map<string, StageDemandItem>();
  const issues: StageDemandIssue[] = [];

  // 1. Host pool via effective connection (with known server_id alias merging).
  const weight = effectiveHostWeight({ kind: input.stage.kind, host_weight: input.stage.host_weight ?? null });
  if (weight > 0 && input.connectionId) {
    const effectiveHost = ctx.hostPoolByConnectionId.get(input.connectionId);
    if (effectiveHost) {
      const instanceKey = poolInstanceKey(effectiveHost.pool.id, "host", null);
      byKey.set(instanceKey, {
        instanceKey,
        pool: effectiveHost.pool,
        effectiveCapacity: effectiveHost.effectiveCapacity,
        partitionId: null,
        cost: weight,
        source: "host",
      });
    }
  }

  // 2. Explicit stage claims (global and per_project only).
  for (const claim of parsed.claims) {
    const pool = ctx.poolById.get(claim.poolId);
    if (!pool) {
      issues.push({ poolId: claim.poolId, reason: "missing" });
      continue;
    }
    if (pool.scope !== "global" && pool.scope !== "per_project") {
      issues.push({ poolId: claim.poolId, reason: "not_claimable" });
      continue;
    }
    const effectiveCapacity = poolCapacityForProject(pool, input.projectId);
    if (claim.cost > effectiveCapacity) {
      issues.push({ poolId: claim.poolId, reason: "exceeds_capacity" });
    }
    const partitionId = pool.scope === "per_project" ? input.projectId : null;
    const instanceKey = poolInstanceKey(pool.id, pool.scope, partitionId);
    byKey.set(instanceKey, {
      instanceKey,
      pool,
      effectiveCapacity,
      partitionId,
      cost: claim.cost,
      source: "claim",
    });
  }

  // 3. Auto-matched project pools (cost 1; matches every agent stage in this project).
  for (const pool of ctx.autoProjectPools.get(input.projectId) ?? []) {
    const instanceKey = poolInstanceKey(pool.id, "project", null);
    if (!byKey.has(instanceKey)) {
      byKey.set(instanceKey, {
        instanceKey,
        pool,
        effectiveCapacity: pool.capacity,
        partitionId: null,
        cost: 1,
        source: "auto",
      });
    }
  }

  // 4. Auto-matched workflow pools (cost 1; never applies to built-in dispatch stages).
  if (input.resourceTemplateId && (input.stage.allow_agent_dispatch ?? 0) !== 1) {
    for (const pool of ctx.autoWorkflowPools.get(input.resourceTemplateId) ?? []) {
      const instanceKey = poolInstanceKey(pool.id, "workflow", null);
      if (!byKey.has(instanceKey)) {
        byKey.set(instanceKey, {
          instanceKey,
          pool,
          effectiveCapacity: pool.capacity,
          partitionId: null,
          cost: 1,
          source: "auto",
        });
      }
    }
  }

  const items = [...byKey.values()].sort((a, b) => {
    if (a.pool.id !== b.pool.id) return a.pool.id < b.pool.id ? -1 : 1;
    const pa = a.partitionId ?? "";
    const pb = b.partitionId ?? "";
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });

  return { items, issues };
}

export function assertNoDemandIssues(result: StageDemandResult): void {
  if (result.issues.length === 0) return;
  const corrupt = result.issues.find((i) => i.reason === "corrupt");
  if (corrupt) throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
  throw httpError(409, "resource_pool_missing", "resource.pool_missing");
}

export function isUnreconciledUnboundStart(run: {
  status: string | null;
  paseo_agent_id: string | null;
  spawn_nonce: string | null;
  unreconciled_nonce: string | null;
}): boolean {
  return run.status === "starting"
    && (run.paseo_agent_id == null || run.paseo_agent_id === "")
    && run.spawn_nonce != null
    && run.unreconciled_nonce != null
    && run.unreconciled_nonce === run.spawn_nonce;
}

/**
 * Exact holding state table:
 * - waiting_slot / unentered / human_only / delay / waiting_dependencies / waiting_human / waiting_timer / terminal / auto_reject_parked: neither
 * - admitted starting (not unreconciled) / running / permission / waitingOn>0 / disconnected in-flight: both run & stage
 * - confirmed awaiting_delivery (including queued resume) / unbound unreconciled starting (including queued create_retry): stage only
 * - resume in sending or unknown phase: both run & stage
 */
export function deriveHoldFlags(input: {
  taskStatus: string;
  workflowState: string;
  stageKind: string | null;
  runStatus: string | null;
  runAutoRejectParked: number | null;
  runPaseoAgentId: string | null;
  runSpawnNonce: string | null;
  runUnreconciledNonce: string | null;
  resume: ResourceResumeRecord | null;
}): { holdRun: boolean; holdStage: boolean } {
  if (input.taskStatus === "done" || input.taskStatus === "closed") return { holdRun: false, holdStage: false };
  if (input.stageKind !== "agent" || !input.runStatus) return { holdRun: false, holdStage: false };
  if ((input.runAutoRejectParked ?? 0) === 1) return { holdRun: false, holdStage: false };
  if (
    input.workflowState !== "running"
    && input.workflowState !== "blocked"
    && input.workflowState !== "awaiting_delivery"
  ) {
    return { holdRun: false, holdStage: false };
  }

  if (input.runStatus === "running") {
    return { holdRun: true, holdStage: true };
  }

  if (input.runStatus === "starting") {
    const unreconciled = isUnreconciledUnboundStart({
      status: input.runStatus,
      paseo_agent_id: input.runPaseoAgentId,
      spawn_nonce: input.runSpawnNonce,
      unreconciled_nonce: input.runUnreconciledNonce,
    });
    if (!unreconciled) return { holdRun: true, holdStage: true };
    if (input.resume && (input.resume.phase === "sending" || input.resume.phase === "unknown")) {
      return { holdRun: true, holdStage: true };
    }
    return { holdRun: false, holdStage: true };
  }

  if (input.runStatus === "awaiting_delivery") {
    if (input.resume && (input.resume.phase === "sending" || input.resume.phase === "unknown")) {
      return { holdRun: true, holdStage: true };
    }
    return { holdRun: false, holdStage: true };
  }

  return { holdRun: false, holdStage: false };
}

export function resolveEntryConnectionId(entry: Pick<
  ResourceActiveEntryRow,
  "run_connection_id" | "stage_connection_id" | "project_default_connection_id"
>, resume: ResourceResumeRecord | null): string | null {
  return resume?.connectionId ?? entry.run_connection_id ?? entry.stage_connection_id ?? entry.project_default_connection_id ?? null;
}

export function deriveEntryHoldings(ctx: EffectivePoolContext, entry: ResourceActiveEntryRow): DerivedHoldings {
  const parsedResume = parseResourceResumeJson(entry.run_resource_resume_json);
  const resume = parsedResume.ok ? parsedResume.resume : null;
  const flags = deriveHoldFlags({
    taskStatus: entry.task_status,
    workflowState: entry.workflow_state,
    stageKind: entry.stage_kind,
    runStatus: entry.run_status,
    runAutoRejectParked: entry.run_auto_reject_parked,
    runPaseoAgentId: entry.run_paseo_agent_id,
    runSpawnNonce: entry.run_spawn_nonce,
    runUnreconciledNonce: entry.run_unreconciled_nonce,
    resume,
  });

  const connectionId = resolveEntryConnectionId(entry, resume);
  const demandResult = entry.stage_kind
    ? computeStageDemand(ctx, {
        projectId: entry.project_id,
        resourceTemplateId: entry.resource_template_id,
        stage: {
          kind: entry.stage_kind,
          host_weight: entry.stage_host_weight,
          resource_claims_json: entry.stage_resource_claims_json,
          allow_agent_dispatch: entry.stage_allow_agent_dispatch,
        },
        connectionId,
      })
    : { items: [], issues: [] };

  const heldByKey = new Map<string, number>();
  const heldItems: Array<StageDemandItem & { held: number }> = [];
  for (const item of demandResult.items) {
    const active = item.pool.release === "run" ? flags.holdRun : flags.holdStage;
    if (!active) continue;
    heldByKey.set(item.instanceKey, item.cost);
    heldItems.push({ ...item, held: item.cost });
  }

  return {
    holdRun: flags.holdRun,
    holdStage: flags.holdStage,
    demand: demandResult.items,
    issues: demandResult.issues,
    heldByKey,
    heldItems,
    resume,
  };
}

export function computeUsageSnapshot(store: FolioStore, ctxOverride?: EffectivePoolContext): UsageSnapshot {
  const ctx = ctxOverride ?? buildEffectivePoolContext(store);
  const entries = store.resources.listOpenResourceEntries();
  const holdingsByTaskId = new Map<string, DerivedHoldings>();
  const usedByKey = new Map<string, number>();

  for (const entry of entries) {
    const derived = deriveEntryHoldings(ctx, entry);
    holdingsByTaskId.set(entry.task_id, derived);
    for (const [key, amount] of derived.heldByKey) {
      usedByKey.set(key, (usedByKey.get(key) ?? 0) + amount);
    }
  }

  const poolUsage = buildPoolUsageList(ctx, usedByKey);
  return { ctx, entries, holdingsByTaskId, usedByKey, poolUsage };
}

export function buildPoolUsageList(ctx: EffectivePoolContext, usedByKey: ReadonlyMap<string, number>): ResourcePoolUsageDto[] {
  const rows: ResourcePoolUsageDto[] = [];
  const emittedHostCanonicals = new Set<string>();
  const projectIds = [...ctx.projectsById.keys()].sort();

  for (const pool of ctx.pools) {
    if (pool.scope === "host") {
      const effective = ctx.canonicalHostPoolByPoolId.get(pool.id);
      const canonicalId = effective?.pool.id ?? pool.id;
      if (emittedHostCanonicals.has(canonicalId)) continue;
      emittedHostCanonicals.add(canonicalId);
      const capacity = effective?.effectiveCapacity ?? pool.capacity;
      const key = poolInstanceKey(canonicalId, "host", null);
      const used = usedByKey.get(key) ?? 0;
      rows.push({
        poolId: canonicalId,
        partitionId: null,
        capacity,
        used,
        remaining: Math.max(0, capacity - used),
      });
      continue;
    }

    if (pool.scope === "per_project") {
      for (const projectId of projectIds) {
        const capacity = poolCapacityForProject(pool, projectId);
        const key = poolInstanceKey(pool.id, "per_project", projectId);
        const used = usedByKey.get(key) ?? 0;
        rows.push({
          poolId: pool.id,
          partitionId: projectId,
          capacity,
          used,
          remaining: Math.max(0, capacity - used),
        });
      }
      continue;
    }

    const key = poolInstanceKey(pool.id, pool.scope, null);
    const used = usedByKey.get(key) ?? 0;
    rows.push({
      poolId: pool.id,
      partitionId: null,
      capacity: pool.capacity,
      used,
      remaining: Math.max(0, pool.capacity - used),
    });
  }

  return rows;
}

export function presentStageResources(
  store: FolioStore,
  task: TaskRow,
  stage: TaskStageRow,
  currentRun: StageRunRow | null,
  ctxOverride?: EffectivePoolContext,
): StageResourceReadoutDto | null {
  if (stage.kind !== "agent") return null;
  const ctx = ctxOverride ?? buildEffectivePoolContext(store);
  const project = ctx.projectsById.get(task.project_id) ?? store.tasks.getProject(task.project_id);
  const isCurrentStage = task.current_stage_id === stage.id;
  const runForStage = isCurrentStage ? currentRun : null;
  const parsedResume = runForStage ? parseResourceResumeJson(runForStage.resource_resume_json) : { ok: true as const, resume: null };
  const resume = parsedResume.ok ? parsedResume.resume : null;
  const connectionId = resume?.connectionId ?? runForStage?.connection_id ?? stage.connection_id ?? project?.default_connection_id ?? null;
  const hostName = connectionId ? (ctx.connectionsById.get(connectionId)?.name ?? null) : null;
  const hostPoolConfigured = Boolean(connectionId && ctx.hostPoolByConnectionId.has(connectionId));

  const demandResult = computeStageDemand(ctx, {
    projectId: task.project_id,
    resourceTemplateId: task.resource_template_id ?? null,
    stage,
    connectionId,
  });

  const flags = isCurrentStage && runForStage
    ? deriveHoldFlags({
        taskStatus: task.status,
        workflowState: task.workflow_state,
        stageKind: stage.kind,
        runStatus: runForStage.status,
        runAutoRejectParked: runForStage.auto_reject_parked,
        runPaseoAgentId: runForStage.paseo_agent_id,
        runSpawnNonce: runForStage.spawn_nonce,
        runUnreconciledNonce: runForStage.unreconciled_nonce,
        resume,
      })
    : { holdRun: false, holdStage: false };

  const items: StageResourceReadoutItemDto[] = demandResult.items.map((item) => {
    const held = (item.pool.release === "run" ? flags.holdRun : flags.holdStage) ? item.cost : 0;
    const targetName = item.pool.scope === "per_project"
      ? (ctx.projectsById.get(task.project_id)?.name ?? null)
      : resolvePoolTargetName(ctx, item.pool);
    return {
      poolId: item.pool.id,
      name: item.pool.name,
      scope: item.pool.scope,
      targetName,
      partitionId: item.partitionId,
      release: item.pool.release,
      required: item.cost,
      held,
      source: item.source,
    };
  });

  return {
    hostWeight: effectiveHostWeight(stage),
    hostName,
    hostPoolConfigured,
    items,
  };
}
