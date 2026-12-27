import {
  canonicalizeResourceClaims,
  findRetiredResourceField,
  isClaimablePoolScope,
  isHostWeight,
  isResourcePoolRelease,
  isResourcePoolScope,
  isValidPoolCapacity,
  MAX_RESOURCE_POOLS,
  MAX_STAGE_RESOURCE_CLAIMS,
  parseResourceClaimsJson,
  POOL_NAME_MAX,
  POOL_NAME_MIN,
  poolCapacityForProject,
  poolMinEffectiveCapacity,
  poolNameHasControlChars,
  poolNameLooksLikeSecret,
  type HostWeight,
  type ResourceClaimDto,
  type ResourcePoolDto,
  type ResourcePoolPartitionCapacity,
  type SchedulingSettingsDto,
} from "@shared/resource-pools.js";
import { isSchedulingPolicy } from "@shared/vocab.js";
import { newId } from "../../crypto.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import { RETIRED_POOL_IDS_SETTING_KEY, SCHEDULING_SETTING_KEY } from "../../store/settings.js";
import {
  buildEffectivePoolContext,
  readStoredSchedulingConfig,
  type StoredSchedulingConfig,
} from "./context.js";
import { computeUsageSnapshot } from "./demand.js";

export function rejectRetiredResourceFields(record: Record<string, unknown>): void {
  const retired = findRetiredResourceField(record);
  if (retired) {
    throw httpError(400, "resource_field_retired", "resource.field_retired", { field: retired });
  }
}

export function readSchedulingSettings(store: Pick<FolioStore, "settings">): StoredSchedulingConfig {
  return readStoredSchedulingConfig(store);
}

export function readSchedulingPolicy(store: Pick<FolioStore, "settings">) {
  return readStoredSchedulingConfig(store).schedulingPolicy;
}

export function presentSchedulingSettings(store: FolioStore): SchedulingSettingsDto {
  const snapshot = computeUsageSnapshot(store);
  return {
    schedulingPolicy: snapshot.ctx.config.schedulingPolicy,
    resourcePools: snapshot.ctx.config.resourcePools,
    version: snapshot.ctx.config.version,
    updatedAt: snapshot.ctx.config.updatedAt,
    poolUsage: snapshot.poolUsage,
    ...(snapshot.ctx.mergedHostAliases.length > 0 ? { mergedHostAliases: snapshot.ctx.mergedHostAliases } : {}),
  };
}

export type PoolRefReadAccess = {
  canReadTemplates: boolean;
  canReadTasks: boolean;
};

export function saveSchedulingSettings(
  store: FolioStore,
  body: Record<string, unknown>,
  now: string,
  refAccess: PoolRefReadAccess = { canReadTemplates: true, canReadTasks: true },
): SchedulingSettingsDto {
  rejectRetiredResourceFields(body);
  if (!isSchedulingPolicy(body.schedulingPolicy)) {
    throw httpError(400, "bad_field", "service.scheduling_policy_invalid");
  }
  const version = parseNonNegativeVersion(body.version);
  const policy = body.schedulingPolicy;
  const hasPoolsInput = Object.hasOwn(body, "resourcePools") && body.resourcePools !== undefined;
  const confirmRemovalIds = parseConfirmRemovalIds(body.confirmRemovalIds);

  store.transaction(() => {
    const current = readStoredSchedulingConfig(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.scheduling_policy_conflict");
    }

    let nextPools = current.resourcePools;
    if (hasPoolsInput) {
      nextPools = validateAndResolvePoolsInTx(store, current, body.resourcePools, confirmRemovalIds, refAccess);
    }

    const next: StoredSchedulingConfig = {
      schedulingPolicy: policy,
      resourcePools: nextPools,
      version: version + 1,
      updatedAt: now,
    };
    store.settings.setSetting(SCHEDULING_SETTING_KEY, JSON.stringify(next));
  });

  return presentSchedulingSettings(store);
}

function validateAndResolvePoolsInTx(
  store: FolioStore,
  current: StoredSchedulingConfig,
  rawPools: unknown,
  confirmRemovalIds: ReadonlySet<string>,
  refAccess: PoolRefReadAccess,
): ResourcePoolDto[] {
  if (!Array.isArray(rawPools)) {
    throw httpError(400, "bad_field", "resource.pools_list");
  }
  if (rawPools.length > MAX_RESOURCE_POOLS) {
    throw httpError(400, "bad_field", "resource.pools_limit");
  }

  const snapshot = computeUsageSnapshot(store);
  const { ctx } = snapshot;
  const currentById = new Map(current.resourcePools.map((p) => [p.id, p]));
  const retiredIds = readRetiredPoolIds(store);
  const knownSecrets = store.knownSecrets().filter((s) => s.length >= 6);

  const seenIds = new Set<string>();
  const seenNamesByScopeTarget = new Set<string>();
  const seenHostKeys = new Set<string>();
  const nextPools: ResourcePoolDto[] = [];

  for (const item of rawPools) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, "bad_field", "resource.pool_invalid");
    }
    const record = item as Record<string, unknown>;
    rejectRetiredResourceFields(record);

    let id: string;
    if (record.id === undefined || record.id === null || record.id === "") {
      do {
        id = newId("rpl");
      } while (currentById.has(id) || retiredIds.has(id) || seenIds.has(id));
    } else if (typeof record.id === "string" && record.id.trim()) {
      id = record.id.trim();
      if (!currentById.has(id) || retiredIds.has(id)) {
        throw httpError(400, "bad_field", "resource.pool_id_invalid");
      }
      if (seenIds.has(id)) {
        throw httpError(400, "bad_field", "resource.pool_id_duplicate");
      }
    } else {
      throw httpError(400, "bad_field", "resource.pool_id_invalid");
    }
    seenIds.add(id);

    if (typeof record.name !== "string") {
      throw httpError(400, "bad_field", "resource.pool_name_invalid");
    }
    const name = record.name.trim();
    if (name.length < POOL_NAME_MIN || name.length > POOL_NAME_MAX || poolNameHasControlChars(name)) {
      throw httpError(400, "bad_field", "resource.pool_name_invalid");
    }
    if (poolNameLooksLikeSecret(name) || knownSecrets.some((secret) => name.includes(secret))) {
      throw httpError(400, "bad_field", "resource.pool_name_secret");
    }

    if (!isResourcePoolScope(record.scope)) {
      throw httpError(400, "bad_field", "resource.pool_scope_invalid");
    }
    const scope = record.scope;

    if (!isResourcePoolRelease(record.release)) {
      throw httpError(400, "bad_field", "resource.pool_release_invalid");
    }
    const release = record.release;
    if (scope === "host" && release !== "run") {
      throw httpError(400, "bad_field", "resource.pool_host_release");
    }

    if (!isValidPoolCapacity(record.capacity, scope)) {
      throw httpError(
        400,
        "bad_field",
        scope === "host" ? "resource.pool_host_capacity_invalid" : "resource.pool_capacity_invalid",
      );
    }
    const capacity = record.capacity;

    let targetId: string | null = null;
    if (scope === "global" || scope === "per_project") {
      if (record.targetId !== undefined && record.targetId !== null && record.targetId !== "") {
        throw httpError(400, "bad_field", "resource.pool_target_forbidden");
      }
    } else {
      if (typeof record.targetId !== "string" || !record.targetId.trim()) {
        throw httpError(400, "bad_field", "resource.pool_target_required");
      }
      targetId = record.targetId.trim();
      if (scope === "host" && !ctx.connectionsById.has(targetId)) {
        throw httpError(400, "bad_field", "resource.pool_target_not_found");
      }
      if (scope === "project" && !ctx.projectsById.has(targetId)) {
        throw httpError(400, "bad_field", "resource.pool_target_not_found");
      }
      if (scope === "workflow" && !ctx.templatesById.has(targetId)) {
        throw httpError(400, "bad_field", "resource.pool_target_not_found");
      }
    }

    if (scope === "host" && targetId) {
      const sid = ctx.serverIdByConnectionId.get(targetId);
      const hostKey = sid ? `srv:${sid}` : `con:${targetId}`;
      if (seenHostKeys.has(hostKey)) {
        throw httpError(400, "bad_field", "resource.pool_host_duplicate");
      }
      seenHostKeys.add(hostKey);
    }

    const nameKey = `${scope}\0${targetId ?? ""}\0${name}`;
    if (seenNamesByScopeTarget.has(nameKey)) {
      throw httpError(400, "bad_field", "resource.pool_name_duplicate");
    }
    seenNamesByScopeTarget.add(nameKey);

    let partitionCapacities: ResourcePoolPartitionCapacity[] | undefined;
    if (record.partitionCapacities !== undefined && record.partitionCapacities !== null) {
      if (scope !== "per_project") {
        throw httpError(400, "bad_field", "resource.pool_partition_forbidden");
      }
      if (!Array.isArray(record.partitionCapacities)) {
        throw httpError(400, "bad_field", "resource.pool_partition_invalid");
      }
      const seenProjects = new Set<string>();
      const parsedParts: ResourcePoolPartitionCapacity[] = [];
      for (const entry of record.partitionCapacities) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw httpError(400, "bad_field", "resource.pool_partition_invalid");
        }
        const part = entry as Record<string, unknown>;
        if (typeof part.projectId !== "string" || !part.projectId.trim()) {
          throw httpError(400, "bad_field", "resource.pool_partition_invalid");
        }
        const projectId = part.projectId.trim();
        if (!ctx.projectsById.has(projectId)) {
          throw httpError(400, "bad_field", "resource.pool_partition_project_missing");
        }
        if (seenProjects.has(projectId)) {
          throw httpError(400, "bad_field", "resource.pool_partition_duplicate");
        }
        if (!isValidPoolCapacity(part.capacity, "per_project")) {
          throw httpError(400, "bad_field", "resource.pool_partition_invalid");
        }
        seenProjects.add(projectId);
        parsedParts.push({ projectId, capacity: part.capacity });
      }
      if (parsedParts.length > 0) {
        parsedParts.sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));
        partitionCapacities = parsedParts;
      }
    }

    nextPools.push({
      id,
      name,
      scope,
      targetId,
      capacity,
      release,
      ...(partitionCapacities ? { partitionCapacities } : {}),
    });
  }

  // Gather active claim references and current active/pending holdings across the entire instance.
  const claimRefs = collectClaimRefIndex(store);
  const heldByPoolId = collectHeldPoolInfo(snapshot);
  const nextById = new Map(nextPools.map((p) => [p.id, p]));

  // Check deletions and mutations against protection invariants.
  const newlyRetired: string[] = [];
  for (const prev of current.resourcePools) {
    const next = nextById.get(prev.id);
    const refInfo = claimRefs.get(prev.id);
    const heldInfo = heldByPoolId.get(prev.id);
    const heldCount = heldInfo?.count ?? 0;

    if (!next) {
      if ((refInfo && refInfo.count > 0) || heldCount > 0) {
        throw httpError(409, "resource_pool_in_use", "resource.pool_in_use", {
          summary: formatPoolUseSummary(refInfo, heldInfo, refAccess),
        });
      }
      if ((prev.scope === "project" || prev.scope === "workflow") && prev.targetId) {
        const openMatching = store.resources.countOpenTasksMatchingAutoPool(prev.scope, prev.targetId);
        if (openMatching > 0 && !confirmRemovalIds.has(prev.id)) {
          throw httpError(409, "resource_pool_in_use", "resource.pool_confirm_removal", { count: openMatching });
        }
      }
      newlyRetired.push(prev.id);
      continue;
    }

    const identityChanged = prev.scope !== next.scope || prev.targetId !== next.targetId || prev.release !== next.release;
    if (identityChanged && ((refInfo && refInfo.count > 0) || heldCount > 0)) {
      throw httpError(409, "resource_pool_in_use", "resource.pool_in_use", {
        summary: formatPoolUseSummary(refInfo, heldInfo, refAccess),
      });
    }

    // Re-targeting or changing scope off an auto pool detaches matching open tasks just like deleting it.
    if (
      (prev.scope === "project" || prev.scope === "workflow")
      && prev.targetId
      && (next.scope !== prev.scope || next.targetId !== prev.targetId)
    ) {
      const openMatching = store.resources.countOpenTasksMatchingAutoPool(prev.scope, prev.targetId);
      if (openMatching > 0 && !confirmRemovalIds.has(prev.id)) {
        throw httpError(409, "resource_pool_in_use", "resource.pool_confirm_removal", { count: openMatching });
      }
    }

    if (refInfo) {
      if (refInfo.maxTemplateCost > 0) {
        const minEffective = poolMinEffectiveCapacity(next);
        if (minEffective < refInfo.maxTemplateCost) {
          throw httpError(409, "resource_pool_in_use", "resource.pool_capacity_below_claim", { min: refInfo.maxTemplateCost });
        }
      }
      for (const [projectId, maxCost] of refInfo.maxTaskCostByProject) {
        const projectCap = poolCapacityForProject(next, projectId);
        if (projectCap < maxCost) {
          throw httpError(409, "resource_pool_in_use", "resource.pool_capacity_below_claim", { min: maxCost });
        }
      }
    }
  }

  // Guard against adding (or converting into) an auto stage-release pool while matching stages are admitted/unresolved.
  for (const next of nextPools) {
    if ((next.scope !== "project" && next.scope !== "workflow") || next.release !== "stage" || !next.targetId) continue;
    const prev = currentById.get(next.id);
    const becameAutoStage = !prev || prev.scope !== next.scope || prev.targetId !== next.targetId || prev.release !== "stage";
    if (!becameAutoStage) continue;

    const hasAdmittedMatch = snapshot.entries.some((entry) => {
      if (entry.stage_kind !== "agent") return false;
      if (next.scope === "project" && entry.project_id !== next.targetId) return false;
      if (next.scope === "workflow" && (entry.resource_template_id !== next.targetId || (entry.stage_allow_agent_dispatch ?? 0) === 1)) {
        return false;
      }
      const derived = snapshot.holdingsByTaskId.get(entry.task_id);
      if (!derived) return false;
      return derived.holdRun || derived.holdStage;
    });
    if (hasAdmittedMatch) {
      throw httpError(409, "resource_claim_active", "resource.pool_stage_active");
    }
  }

  if (newlyRetired.length > 0) {
    for (const id of newlyRetired) retiredIds.add(id);
    store.settings.setSetting(RETIRED_POOL_IDS_SETTING_KEY, JSON.stringify([...retiredIds].sort()));
  }

  return nextPools;
}

/** Validates stage hostWeight + resourceClaims against current resource pools (or syntax-only when store is null). */
export function parseStageResourceFields(
  store: FolioStore | null,
  kind: string,
  stage: Record<string, unknown>,
  options: { projectId?: string | null; requireDefined?: boolean } = {},
): { hostWeight: HostWeight | null | undefined; resourceClaimsJson: string | undefined; resourceClaims: ResourceClaimDto[] | undefined } {
  rejectRetiredResourceFields(stage);
  const hasWeight = Object.hasOwn(stage, "hostWeight");
  const hasClaims = Object.hasOwn(stage, "resourceClaims");

  if (kind !== "agent") {
    if (hasWeight && stage.hostWeight !== undefined && stage.hostWeight !== null) {
      throw httpError(400, "bad_field", "resource.claim_non_agent");
    }
    if (hasClaims && stage.resourceClaims !== undefined && stage.resourceClaims !== null) {
      if (!Array.isArray(stage.resourceClaims) || stage.resourceClaims.length > 0) {
        throw httpError(400, "bad_field", "resource.claim_non_agent");
      }
    }
    return {
      hostWeight: options.requireDefined ? null : undefined,
      resourceClaimsJson: options.requireDefined ? "[]" : undefined,
      resourceClaims: options.requireDefined ? [] : undefined,
    };
  }

  let hostWeight: HostWeight | null | undefined = options.requireDefined ? null : undefined;
  if (hasWeight && stage.hostWeight !== undefined) {
    if (stage.hostWeight === null) {
      hostWeight = null;
    } else if (isHostWeight(stage.hostWeight)) {
      hostWeight = stage.hostWeight;
    } else {
      throw httpError(400, "bad_field", "resource.host_weight_invalid");
    }
  }

  let resourceClaims: ResourceClaimDto[] | undefined = options.requireDefined ? [] : undefined;
  if (hasClaims && stage.resourceClaims !== undefined) {
    if (stage.resourceClaims === null) {
      resourceClaims = [];
    } else {
      resourceClaims = validateResourceClaimsList(store, stage.resourceClaims, options.projectId ?? null);
    }
  }

  return {
    hostWeight,
    resourceClaims,
    resourceClaimsJson: resourceClaims !== undefined ? JSON.stringify(canonicalizeResourceClaims(resourceClaims)) : undefined,
  };
}

export function validateResourceClaimsList(
  store: FolioStore | null,
  rawClaims: unknown,
  projectId: string | null,
): ResourceClaimDto[] {
  if (!Array.isArray(rawClaims) || rawClaims.length > MAX_STAGE_RESOURCE_CLAIMS) {
    throw httpError(400, "bad_field", "resource.claims_invalid");
  }
  const config = store ? readStoredSchedulingConfig(store) : null;
  const poolById = config ? new Map(config.resourcePools.map((p) => [p.id, p])) : null;
  const seen = new Set<string>();
  const claims: ResourceClaimDto[] = [];

  for (const item of rawClaims) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, "bad_field", "resource.claims_invalid");
    }
    const record = item as Record<string, unknown>;
    rejectRetiredResourceFields(record);
    if (typeof record.poolId !== "string" || !record.poolId.trim()) {
      throw httpError(400, "bad_field", "resource.claims_invalid");
    }
    const poolId = record.poolId.trim();
    if (seen.has(poolId)) {
      throw httpError(400, "bad_field", "resource.claim_duplicate");
    }
    if (poolById) {
      const pool = poolById.get(poolId);
      if (!pool) {
        throw httpError(400, "bad_field", "resource.claim_pool_unknown");
      }
      if (!isClaimablePoolScope(pool.scope)) {
        throw httpError(400, "bad_field", "resource.claim_pool_not_claimable");
      }
      const maxCap = pool.scope === "per_project"
        ? (projectId ? poolCapacityForProject(pool, projectId) : poolMinEffectiveCapacity(pool))
        : pool.capacity;
      if (typeof record.cost !== "number" || !Number.isInteger(record.cost) || record.cost < 1 || record.cost > maxCap) {
        throw httpError(400, "bad_field", "resource.claim_cost_invalid", { max: maxCap });
      }
    } else if (typeof record.cost !== "number" || !Number.isInteger(record.cost) || record.cost < 1 || record.cost > 100) {
      throw httpError(400, "bad_field", "resource.claim_cost_invalid", { max: 100 });
    }
    seen.add(poolId);
    claims.push({ poolId, cost: record.cost });
  }
  return canonicalizeResourceClaims(claims);
}

/** Validates persisted/syntax-parsed stage resource claims against live store pools after authority checks. */
export function validateStagesResourceClaims(
  store: FolioStore,
  stages: ReadonlyArray<{ kind: string; resource_claims_json?: string | null }>,
  projectId: string | null,
): void {
  for (const stage of stages) {
    if (stage.kind !== "agent") continue;
    const parsed = parseResourceClaimsJson(stage.resource_claims_json ?? "[]");
    if (!parsed.ok) throw httpError(400, "bad_field", "resource.claims_invalid");
    validateResourceClaimsList(store, parsed.claims, projectId);
  }
}

/** Rejects deleting a project if any project-scoped pool targets it; strips partition overrides on delete. */
export function assertCanDeleteProjectInTx(store: FolioStore, projectId: string): void {
  const config = readStoredSchedulingConfig(store);
  if (config.resourcePools.some((p) => p.scope === "project" && p.targetId === projectId)) {
    throw httpError(409, "resource_pool_in_use", "resource.pool_target_referenced");
  }
}

export function onProjectDeletedInTx(store: FolioStore, projectId: string, now: string): void {
  const config = readStoredSchedulingConfig(store);
  let changed = false;
  const nextPools = config.resourcePools.map((pool) => {
    if (pool.scope !== "per_project" || !pool.partitionCapacities?.length) return pool;
    const filtered = pool.partitionCapacities.filter((entry) => entry.projectId !== projectId);
    if (filtered.length === pool.partitionCapacities.length) return pool;
    changed = true;
    const next: ResourcePoolDto = { ...pool };
    if (filtered.length > 0) next.partitionCapacities = filtered;
    else delete next.partitionCapacities;
    return next;
  });
  if (!changed) return;
  store.settings.setSetting(
    SCHEDULING_SETTING_KEY,
    JSON.stringify({
      ...config,
      resourcePools: nextPools,
      version: config.version + 1,
      updatedAt: now,
    }),
  );
}

/** Rejects deleting a workflow template if any workflow-scoped pool targets it. */
export function assertCanDeleteTemplateInTx(store: FolioStore, templateId: string): void {
  const config = readStoredSchedulingConfig(store);
  if (config.resourcePools.some((p) => p.scope === "workflow" && p.targetId === templateId)) {
    throw httpError(409, "resource_pool_in_use", "resource.pool_target_referenced");
  }
}

/**
 * Deletes/migrates host pools when an anchor connection is deleted:
 * - Blocks with 409 resource_pool_in_use if open runs are bound to this connection while a host pool targets it.
 * - Otherwise transfers/merges (taking min capacity) onto the smallest remaining connection sharing the same server_id,
 *   or removes the host pool if none remains, bumping settings version in the same transaction.
 */
export function handleConnectionDeletedInTx(store: FolioStore, connectionId: string, now: string): void {
  const config = readStoredSchedulingConfig(store);
  const targeted = config.resourcePools.filter((p) => p.scope === "host" && p.targetId === connectionId);
  if (targeted.length === 0) return;

  const openRuns = store.runs.listOpenCurrentRunsForConnection(connectionId);
  if (openRuns.length > 0) {
    throw httpError(409, "resource_pool_in_use", "resource.pool_host_busy");
  }

  const ctx = buildEffectivePoolContext(store, config);
  const sid = ctx.serverIdByConnectionId.get(connectionId);
  const siblingIds = sid
    ? [...ctx.connectionsById.values()]
        .filter((c) => c.id !== connectionId && ctx.serverIdByConnectionId.get(c.id) === sid)
        .map((c) => c.id)
        .sort()
    : [];
  const siblingSet = new Set(siblingIds);
  const existingSiblingPoolTargets = new Set(
    config.resourcePools
      .filter((p) => p.scope === "host" && p.targetId && siblingSet.has(p.targetId))
      .map((p) => p.targetId!),
  );
  // Prefer transferring/merging into an existing sibling host pool so we never create duplicate alias host pools.
  const nextAnchorId = siblingIds.find((id) => existingSiblingPoolTargets.has(id)) ?? siblingIds[0] ?? null;

  const retiredIds = readRetiredPoolIds(store);
  const minTargetedCap = targeted.reduce((min, p) => Math.min(min, p.capacity), targeted[0]!.capacity);
  const remaining: ResourcePoolDto[] = [];
  let siblingPoolFound = false;

  for (const pool of config.resourcePools) {
    if (pool.scope === "host" && pool.targetId === connectionId) {
      retiredIds.add(pool.id);
      continue;
    }
    if (nextAnchorId && pool.scope === "host" && pool.targetId === nextAnchorId) {
      siblingPoolFound = true;
      remaining.push({ ...pool, capacity: Math.min(pool.capacity, minTargetedCap) });
      continue;
    }
    remaining.push(pool);
  }

  if (nextAnchorId && !siblingPoolFound) {
    const templatePool = targeted.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]!;
    let nextId: string;
    do {
      nextId = newId("rpl");
    } while (retiredIds.has(nextId) || remaining.some((p) => p.id === nextId));
    const anchorName = ctx.connectionsById.get(nextAnchorId)?.name ?? templatePool.name;
    remaining.push({
      id: nextId,
      name: anchorName,
      scope: "host",
      targetId: nextAnchorId,
      capacity: minTargetedCap,
      release: "run",
    });
  }

  store.settings.setSetting(RETIRED_POOL_IDS_SETTING_KEY, JSON.stringify([...retiredIds].sort()));
  store.settings.setSetting(
    SCHEDULING_SETTING_KEY,
    JSON.stringify({
      ...config,
      resourcePools: remaining,
      version: config.version + 1,
      updatedAt: now,
    }),
  );
}

type PoolClaimRefInfo = {
  count: number;
  maxTemplateCost: number;
  maxTaskCostByProject: Map<string, number>;
  templateIds: Set<string>;
  taskIds: Set<string>;
};

type PoolHeldInfo = {
  count: number;
  taskIds: Set<string>;
};

function collectClaimRefIndex(store: FolioStore): Map<string, PoolClaimRefInfo> {
  const index = new Map<string, PoolClaimRefInfo>();
  for (const row of store.resources.listActiveClaimReferences()) {
    const parsed = parseResourceClaimsJson(row.resource_claims_json);
    if (!parsed.ok) {
      throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
    }
    for (const claim of parsed.claims) {
      let info = index.get(claim.poolId);
      if (!info) {
        info = {
          count: 0,
          maxTemplateCost: 0,
          maxTaskCostByProject: new Map(),
          templateIds: new Set(),
          taskIds: new Set(),
        };
        index.set(claim.poolId, info);
      }
      info.count += 1;
      if (row.owner_kind === "template") {
        info.maxTemplateCost = Math.max(info.maxTemplateCost, claim.cost);
        info.templateIds.add(row.owner_id);
      } else {
        info.taskIds.add(row.owner_id);
        if (row.project_id) {
          info.maxTaskCostByProject.set(
            row.project_id,
            Math.max(info.maxTaskCostByProject.get(row.project_id) ?? 0, claim.cost),
          );
        } else {
          info.maxTemplateCost = Math.max(info.maxTemplateCost, claim.cost);
        }
      }
    }
  }
  return index;
}

function collectHeldPoolInfo(snapshot: ReturnType<typeof computeUsageSnapshot>): Map<string, PoolHeldInfo> {
  const infoByPool = new Map<string, PoolHeldInfo>();
  const add = (poolId: string, taskId: string) => {
    let info = infoByPool.get(poolId);
    if (!info) {
      info = { count: 0, taskIds: new Set() };
      infoByPool.set(poolId, info);
    }
    info.count += 1;
    info.taskIds.add(taskId);
  };
  for (const [taskId, derived] of snapshot.holdingsByTaskId) {
    for (const held of derived.heldItems) {
      add(held.pool.id, taskId);
      // Also attribute merged host pool IDs so none of the aliases can be deleted while held.
      const effectiveHost = snapshot.ctx.canonicalHostPoolByPoolId.get(held.pool.id);
      if (effectiveHost) {
        for (const aliasPoolId of effectiveHost.mergedPoolIds) {
          if (aliasPoolId !== held.pool.id) {
            add(aliasPoolId, taskId);
          }
        }
      }
    }
  }
  return infoByPool;
}

function formatPoolUseSummary(
  refInfo: PoolClaimRefInfo | undefined,
  heldInfo: PoolHeldInfo | undefined,
  refAccess: PoolRefReadAccess,
): string {
  const parts: string[] = [];
  const refCount = refInfo?.count ?? 0;
  const heldCount = heldInfo?.count ?? 0;
  if (refCount > 0) {
    const visibleRefs: string[] = [];
    if (refAccess.canReadTemplates && refInfo) visibleRefs.push(...[...refInfo.templateIds].sort());
    if (refAccess.canReadTasks && refInfo) visibleRefs.push(...[...refInfo.taskIds].sort());
    const sample = visibleRefs.slice(0, 5);
    const suffix = sample.length > 0
      ? ` (${sample.join(", ")}${visibleRefs.length > sample.length ? ` +${visibleRefs.length - sample.length}` : ""})`
      : "";
    parts.push(`${refCount} ref${suffix}`);
  }
  if (heldCount > 0) {
    const visibleTasks = refAccess.canReadTasks && heldInfo ? [...heldInfo.taskIds].sort() : [];
    const sample = visibleTasks.slice(0, 5);
    const suffix = sample.length > 0
      ? ` (${sample.join(", ")}${visibleTasks.length > sample.length ? ` +${visibleTasks.length - sample.length}` : ""})`
      : "";
    parts.push(`${heldCount} active${suffix}`);
  }
  return parts.join(", ") || "in use";
}

function parseNonNegativeVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "service.version_non_negative");
  }
  return value;
}

function parseConfirmRemovalIds(value: unknown): Set<string> {
  if (value === undefined || value === null) return new Set();
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id.trim())) {
    throw httpError(400, "bad_field", "resource.confirm_removal_invalid");
  }
  return new Set(value.map((id) => (id as string).trim()));
}

function readRetiredPoolIds(store: Pick<FolioStore, "settings">): Set<string> {
  const raw = store.settings.getSetting(RETIRED_POOL_IDS_SETTING_KEY);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}
