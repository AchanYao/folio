import {
  DEFAULT_HOST_WEIGHT,
  effectiveHostWeight,
  parseResourceClaimsJson,
  poolCapacityForProject,
  type ResourceClaimDto,
} from "@shared/resource-pools.js";
import type { TokenPermission } from "@shared/token-permissions.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { buildEffectivePoolContext, type EffectivePoolContext } from "./context.js";
import { assertNoDemandIssues, computeStageDemand, deriveEntryHoldings } from "./demand.js";

export type ResourceWriteActor = {
  kind: "human" | "agent" | "run" | "system";
  permissions?: ReadonlySet<TokenPermission>;
};

export type StageResourceComparable = {
  id?: string | null;
  kind: string;
  host_weight?: number | null;
  resource_claims_json?: string | null;
  allow_agent_dispatch?: number | null;
};

/**
 * Enforces `03 §2.2` write-authority rules on stage resource weights, explicit claims,
 * and automatic business-pool protections across task creation, workflow patching,
 * template migration, dispatch, child spawning, and project moves.
 */
export function assertStageResourceWriteAuthority(
  store: FolioStore,
  actor: ResourceWriteActor,
  before: {
    stages: readonly StageResourceComparable[];
    projectId: string | null;
    resourceTemplateId: string | null;
  },
  after: {
    stages: readonly StageResourceComparable[];
    projectId: string | null;
    resourceTemplateId: string | null;
  },
): void {
  if (actor.kind === "human" || actor.kind === "system") return;
  const ctx = buildEffectivePoolContext(store);

  const beforeById = new Map<string, StageResourceComparable>();
  for (const stage of before.stages) {
    if (stage.id) beforeById.set(stage.id, stage);
  }
  const afterById = new Map<string, StageResourceComparable>();
  for (const stage of after.stages) {
    if (stage.id) afterById.set(stage.id, stage);
  }

  let changed = false;

  // 1) Every previously protected stage must preserve its exact id, kind, weight, explicit claims,
  //    effective auto-pool set, and per_project partition.
  for (const beforeStage of before.stages) {
    const bInfo = stageProtectionInfo(ctx, beforeStage, before.projectId, before.resourceTemplateId);
    if (!bInfo.isProtected) continue;
    if (!beforeStage.id) {
      changed = true;
      break;
    }
    const afterStage = afterById.get(beforeStage.id);
    if (!afterStage) {
      changed = true;
      break;
    }
    const aInfo = stageProtectionInfo(ctx, afterStage, after.projectId, after.resourceTemplateId);
    if (aInfo.sig !== bInfo.sig) {
      changed = true;
      break;
    }
  }

  // 2) Newly inserted or previously unprotected stages may not gain non-default weight or non-empty claims,
  //    and existing stages may not alter their effective auto-pool protection without config:write.
  if (!changed) {
    for (const afterStage of after.stages) {
      const aInfo = stageProtectionInfo(ctx, afterStage, after.projectId, after.resourceTemplateId);
      const beforeStage = afterStage.id ? beforeById.get(afterStage.id) : undefined;
      if (!beforeStage) {
        if (afterStage.kind === "agent" && (aInfo.weight !== DEFAULT_HOST_WEIGHT || aInfo.claims.length > 0)) {
          changed = true;
          break;
        }
        continue;
      }
      const bInfo = stageProtectionInfo(ctx, beforeStage, before.projectId, before.resourceTemplateId);
      if (aInfo.isProtected && aInfo.sig !== bInfo.sig) {
        changed = true;
        break;
      }
    }
  }

  if (!changed) return;

  if (actor.kind === "run") {
    throw httpError(403, "forbidden", "resource.stage_token_forbidden");
  }
  if (!actor.permissions?.has("config:write")) {
    throw httpError(403, "insufficient_permission", "resource.permission_required");
  }
}

/** Checks whether a newly created custom stage list declares any non-default weight or claims. */
export function assertNewStagesResourceWriteAuthority(
  _store: FolioStore,
  actor: ResourceWriteActor,
  stages: readonly StageResourceComparable[],
): void {
  if (actor.kind === "human" || actor.kind === "system") return;
  const hasExplicitResourceConfig = stages.some((stage) => {
    if (stage.kind !== "agent") return false;
    const parsed = parseResourceClaimsJson(stage.resource_claims_json ?? "[]");
    if (!parsed.ok) throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
    const weight = effectiveHostWeight(stage);
    if (weight !== DEFAULT_HOST_WEIGHT) return true;
    return parsed.claims.length > 0;
  });
  if (!hasExplicitResourceConfig) return;
  if (actor.kind === "run") {
    throw httpError(403, "forbidden", "resource.stage_token_forbidden");
  }
  if (!actor.permissions?.has("config:write")) {
    throw httpError(403, "insufficient_permission", "resource.permission_required");
  }
}

/**
 * Authorizes custom-stages workflow start: checks explicit new-stage resource declarations
 * and, when the task was bound to a protected template, verifies dropping that template's
 * stage resources / auto-matched pools is permitted.
 */
export function assertCustomStartStagesResourceAuthority(
  store: FolioStore,
  actor: ResourceWriteActor,
  task: Pick<TaskRow, "project_id" | "template_id">,
  stages: readonly StageResourceComparable[],
): void {
  assertNewStagesResourceWriteAuthority(store, actor, stages);
  if (!task.template_id) return;
  const tplStages = store.templates.listWorkflowStages(task.template_id);
  assertStageResourceWriteAuthority(
    store,
    actor,
    { stages: tplStages, projectId: null, resourceTemplateId: task.template_id },
    { stages, projectId: null, resourceTemplateId: null },
  );
}

/**
 * Validates moving a task to `toProjectId`:
 * - If the task currently holds ANY run or stage resources, refuses with `409 resource_claim_active`
 *   whenever moving projects would change the bound pool instances or held costs.
 * - Checks write authority if moving projects alters auto-matched business pools on agent stages.
 */
export function assertProjectMoveAllowedInTx(
  store: FolioStore,
  task: TaskRow,
  toProjectId: string,
  actor: ResourceWriteActor,
): void {
  if (task.project_id === toProjectId) return;
  const ctx = buildEffectivePoolContext(store);
  const stages = store.workflow.listTaskStages(task.id);

  // Check active/parked held pool instance compatibility first.
  const entry = store.resources.listOpenResourceEntries().find((e) => e.task_id === task.id);
  if (entry) {
    const beforeHold = deriveEntryHoldings(ctx, entry);
    if (beforeHold.holdRun || beforeHold.holdStage) {
      const movedEntry = { ...entry, project_id: toProjectId };
      const afterHold = deriveEntryHoldings(ctx, movedEntry);
      if (!sameHoldMap(beforeHold.heldByKey, afterHold.heldByKey)) {
        throw httpError(409, "resource_claim_active", "resource.claim_active");
      }
    }
  }

  // Check that every agent stage's explicit claims remain satisfiable in the target project partition (open tasks only).
  if (task.status !== "done" && task.status !== "closed") {
    for (const stage of stages) {
      if (stage.kind !== "agent") continue;
      const parsed = parseResourceClaimsJson(stage.resource_claims_json ?? "[]");
      if (!parsed.ok) {
        throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
      }
      for (const claim of parsed.claims) {
        const pool = ctx.poolById.get(claim.poolId);
        if (!pool) {
          throw httpError(409, "resource_pool_missing", "resource.pool_missing");
        }
        const cap = pool.scope === "per_project" ? poolCapacityForProject(pool, toProjectId) : pool.capacity;
        if (claim.cost > cap) {
          throw httpError(409, "resource_pool_missing", "resource.pool_missing");
        }
      }
    }
  }

  // Check write authority against changing effective auto-matched project/per_project pool protections.
  assertStageResourceWriteAuthority(
    store,
    actor,
    { stages, projectId: task.project_id, resourceTemplateId: task.resource_template_id ?? null },
    { stages, projectId: toProjectId, resourceTemplateId: task.resource_template_id ?? null },
  );
}

/**
 * Checks whether a stage's resource claims reference only existing pools whose capacity
 * covers the stage's claimed costs. Throws `409 resource_pool_missing` on missing/corrupt/oversized claims.
 */
export function assertStagePoolsValidForTask(
  store: FolioStore,
  task: Pick<TaskRow, "project_id" | "resource_template_id">,
  stage: Pick<TaskStageRow, "kind" | "host_weight" | "resource_claims_json" | "allow_agent_dispatch" | "connection_id">,
  connectionId: string | null,
): void {
  if (stage.kind !== "agent") return;
  const ctx = buildEffectivePoolContext(store);
  const demand = computeStageDemand(ctx, {
    projectId: task.project_id,
    resourceTemplateId: task.resource_template_id ?? null,
    stage,
    connectionId,
  });
  assertNoDemandIssues(demand);
}

/**
 * Checks whether changing `host_weight` or `resource_claims_json` on a task's current stage
 * is forbidden because the stage already has an admitted/open/parked/unresolved run.
 * Only first-time undispatched `waiting_slot` may mutate its current stage resource declarations.
 */
export function isCurrentStageResourcesFrozen(
  store: FolioStore,
  task: TaskRow,
  stageId: string,
): boolean {
  if (task.current_stage_id !== stageId) return false;
  if (!task.current_run_id) return false;
  const run = store.runs.getStageRun(task.current_run_id);
  if (!run || run.task_stage_id !== stageId) return false;
  if (
    task.workflow_state === "waiting_slot"
    && run.status === "starting"
    && !run.paseo_agent_id
    && !run.spawn_nonce
    && !run.unreconciled_nonce
    && !run.resource_resume_json
  ) {
    return false;
  }
  return run.status === "starting"
    || run.status === "running"
    || run.status === "awaiting_delivery"
    || run.status === "waiting_human";
}

function stageProtectionInfo(
  ctx: EffectivePoolContext,
  stage: StageResourceComparable,
  projectId: string | null,
  resourceTemplateId: string | null,
): {
  weight: number;
  claims: ResourceClaimDto[];
  isProtected: boolean;
  sig: string;
} {
  if (stage.kind !== "agent") {
    return {
      weight: 0,
      claims: [],
      isProtected: false,
      sig: JSON.stringify({ k: stage.kind }),
    };
  }
  const parsed = parseResourceClaimsJson(stage.resource_claims_json ?? "[]");
  if (!parsed.ok) {
    throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
  }
  const projectAutoIds = projectId
    ? (ctx.autoProjectPools.get(projectId) ?? []).map((p) => p.id).sort()
    : [];
  const workflowAutoIds = resourceTemplateId
    ? (ctx.autoWorkflowPools.get(resourceTemplateId) ?? []).map((p) => p.id).sort()
    : [];
  const isDispatch = (stage.allow_agent_dispatch ?? 0) === 1;
  const weight = effectiveHostWeight(stage);
  const claims = parsed.claims;
  const autoIds = isDispatch ? projectAutoIds : [...projectAutoIds, ...workflowAutoIds].sort();
  const isProtected = weight !== DEFAULT_HOST_WEIGHT || claims.length > 0 || autoIds.length > 0;
  const perProjectPartition = projectId && claims.some((c) => ctx.poolById.get(c.poolId)?.scope === "per_project")
    ? projectId
    : null;
  const sig = JSON.stringify({
    k: stage.kind,
    w: weight,
    c: claims.map((c) => `${c.poolId}:${c.cost}`),
    a: autoIds,
    p: perProjectPartition,
  });
  return { weight, claims, isProtected, sig };
}

function sameHoldMap(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}
