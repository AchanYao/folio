import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import {
  isClaimablePoolScope,
  isResourcePoolRelease,
  isResourcePoolScope,
  isValidPoolCapacity,
  MAX_RESOURCE_POOLS,
  parseResourceClaimsJson,
  POOL_NAME_MAX,
  POOL_NAME_MIN,
  poolCapacityForProject,
  poolMinEffectiveCapacity,
  poolNameHasControlChars,
  poolNameLooksLikeSecret,
  type ResourcePoolDto,
  type ResourcePoolPartitionCapacity,
} from "@shared/resource-pools.js";
import { httpError, type HttpError } from "../errors.js";
import { resolveServerId } from "../paseo/current-workspace.js";
import { scanLegacyDatabase, type LegacyScanSnapshot } from "./inspect.js";
import type {
  MigrationConflictItem,
  ResourceMigrationManifest,
  ResourceMigrationPoolSpec,
  ResourceMigrationPreviewReport,
} from "./types.js";

function trimExactKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function computePlanToken(
  scan: Pick<LegacyScanSnapshot, "baselineHash" | "conflicts">,
  manifest?: Partial<ResourceMigrationManifest> | null,
): string {
  const normalizedConflicts = [...scan.conflicts]
    .map((c) => ({ code: c.code, source: c.source }))
    .sort((a, b) => (a.source !== b.source ? (a.source < b.source ? -1 : 1) : (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)));
  const strKey = (item: unknown, field: string): string =>
    item && typeof item === "object" && typeof (item as Record<string, unknown>)[field] === "string"
      ? String((item as Record<string, unknown>)[field])
      : "";
  const normalizedManifest = manifest && typeof manifest === "object" && !Array.isArray(manifest)
    ? {
        sourceVersion: manifest.sourceVersion ?? 0,
        confirmOverBudget: manifest.confirmOverBudget === true,
        decisions: (Array.isArray(manifest.decisions) ? [...manifest.decisions] : []).sort((a, b) => {
          const sa = strKey(a, "source"); const sb = strKey(b, "source");
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        }),
        pools: (Array.isArray(manifest.pools) ? [...manifest.pools] : []).sort((a, b) => {
          const sa = strKey(a, "poolRef"); const sb = strKey(b, "poolRef");
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        }),
        hosts: (Array.isArray(manifest.hosts) ? [...manifest.hosts] : []).sort((a, b) => {
          const sa = strKey(a, "connectionId"); const sb = strKey(b, "connectionId");
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        }),
      }
    : null;
  const digest = createHash("sha256")
    .update(JSON.stringify({ baselineHash: scan.baselineHash, conflicts: normalizedConflicts, manifest: normalizedManifest }))
    .digest("hex");
  return `rmp1_${digest}`;
}

export type ManifestEvaluationResult = {
  poolByRef: Map<string, ResourceMigrationPoolSpec>;
  validSourceDecisions: Set<string>;
  validHostConnections: Set<string>;
  removedProjectCaps: Set<string>;
  invalidConflicts: MigrationConflictItem[];
  overBudgetConflicts: MigrationConflictItem[];
  firstApplyError: HttpError | null;
};

export function evaluateManifestAgainstScan(
  scan: LegacyScanSnapshot,
  manifest: Partial<ResourceMigrationManifest>,
): ManifestEvaluationResult {
  const invalidConflicts: MigrationConflictItem[] = [];
  let firstApplyError: HttpError | null = null;
  const recordInvalid = (source: string, message: string, error: HttpError) => {
    invalidConflicts.push({ code: "invalid_manifest", source, message });
    if (!firstApplyError) firstApplyError = error;
  };

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    recordInvalid("manifest", "Manifest must be a JSON object.", httpError(400, "bad_field", "resource.migration_required"));
    return {
      poolByRef: new Map(),
      validSourceDecisions: new Set(),
      validHostConnections: new Set(),
      removedProjectCaps: new Set(),
      invalidConflicts,
      overBudgetConflicts: [],
      firstApplyError,
    };
  }

  const projectIds = new Set(scan.projects.map((p) => p.id));
  const templateIds = new Set(scan.templates.map((t) => t.id));
  const connById = new Map(scan.connections.map((c) => [c.id, c]));
  const hostKeyForConn = (connectionId: string): string => {
    const conn = connById.get(connectionId);
    const sid = conn ? resolveServerId(conn) : null;
    const hostInfo = scan.hosts.find((h) => h.aliasConnectionIds.includes(connectionId));
    const resolvedSid = sid ?? hostInfo?.serverId ?? null;
    return resolvedSid ? `srv:${resolvedSid}` : `con:${connectionId}`;
  };

  const existingPoolIds = new Set(scan.existingPools.map((p) => p.id));
  const seenNames = new Set<string>();
  const seenHostKeys = new Set<string>();
  for (const existing of scan.existingPools) {
    seenNames.add(`${existing.scope}\0${existing.targetId ?? ""}\0${existing.name.trim()}`);
    if (existing.scope === "host" && existing.targetId) {
      seenHostKeys.add(hostKeyForConn(existing.targetId));
    }
  }

  if (manifest.pools !== undefined && !Array.isArray(manifest.pools)) {
    recordInvalid("manifest:pools", "Manifest field “pools” must be an array when provided.", httpError(400, "bad_field", "resource.migration_required"));
  }
  const rawPools = Array.isArray(manifest.pools) ? manifest.pools : [];
  if (scan.existingPools.length + rawPools.length > MAX_RESOURCE_POOLS) {
    recordInvalid(
      "manifest:pools",
      `Total resource pools (${scan.existingPools.length + rawPools.length}) exceed maximum (${MAX_RESOURCE_POOLS}).`,
      httpError(400, "bad_field", "resource.pools_limit"),
    );
  }

  const poolByRef = new Map<string, ResourceMigrationPoolSpec>();
  for (const spec of rawPools) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      recordInvalid("manifest:pools", "Pool entry must be an object.", httpError(400, "bad_field", "resource.pool_id_invalid"));
      continue;
    }
    const rawId = (spec as Record<string, unknown>).id;
    const rawPoolRef = typeof spec.poolRef === "string" ? spec.poolRef : "";
    const trimmedPoolRef = rawPoolRef.trim();
    const refLabel = trimmedPoolRef ? `pool:${trimmedPoolRef}` : "manifest:pools";
    if (!trimmedPoolRef || trimmedPoolRef !== rawPoolRef || poolByRef.has(trimmedPoolRef)) {
      recordInvalid(refLabel, `Duplicate or missing poolRef “${String(spec.poolRef ?? "")}”.`, httpError(400, "bad_field", "resource.pool_id_duplicate"));
      continue;
    }
    if (
      scan.retiredPoolIds.has(spec.poolRef)
      || existingPoolIds.has(spec.poolRef)
      || (typeof rawId === "string" && (scan.retiredPoolIds.has(rawId) || existingPoolIds.has(rawId)))
    ) {
      recordInvalid(refLabel, `Pool reference “${spec.poolRef}” conflicts with an existing or retired pool ID.`, httpError(400, "bad_field", "resource.pool_id_invalid"));
      continue;
    }
    const name = typeof spec.name === "string" ? spec.name.trim() : "";
    if (name.length < POOL_NAME_MIN || name.length > POOL_NAME_MAX || poolNameHasControlChars(name)) {
      recordInvalid(refLabel, `Pool “${spec.poolRef}” has an invalid name.`, httpError(400, "bad_field", "resource.pool_name_invalid"));
      continue;
    }
    if (poolNameLooksLikeSecret(name)) {
      recordInvalid(refLabel, `Pool “${spec.poolRef}” name looks like a secret.`, httpError(400, "bad_field", "resource.pool_name_secret"));
      continue;
    }
    if (!isResourcePoolScope(spec.scope)) {
      recordInvalid(refLabel, `Pool “${spec.poolRef}” has an invalid scope.`, httpError(400, "bad_field", "resource.pool_scope_invalid"));
      continue;
    }
    if (!isResourcePoolRelease(spec.release)) {
      recordInvalid(refLabel, `Pool “${spec.poolRef}” has an invalid release timing.`, httpError(400, "bad_field", "resource.pool_release_invalid"));
      continue;
    }
    if (spec.scope === "host" && spec.release !== "run") {
      recordInvalid(refLabel, `Host pool “${spec.poolRef}” must use release="run".`, httpError(400, "bad_field", "resource.pool_host_release"));
      continue;
    }
    if (!isValidPoolCapacity(spec.capacity, spec.scope)) {
      recordInvalid(
        refLabel,
        `Pool “${spec.poolRef}” has an invalid capacity (${String(spec.capacity)}).`,
        httpError(400, "bad_field", spec.scope === "host" ? "resource.pool_host_capacity_invalid" : "resource.pool_capacity_invalid"),
      );
      continue;
    }
    const targetId = spec.targetId ?? null;
    if (spec.scope === "global" || spec.scope === "per_project") {
      if (targetId !== null && targetId !== "") {
        recordInvalid(refLabel, `Pool “${spec.poolRef}” must not specify targetId.`, httpError(400, "bad_field", "resource.pool_target_forbidden"));
        continue;
      }
    } else {
      if (!targetId) {
        recordInvalid(refLabel, `Pool “${spec.poolRef}” requires targetId.`, httpError(400, "bad_field", "resource.pool_target_required"));
        continue;
      }
      if (spec.scope === "host" && !connById.has(targetId)) {
        recordInvalid(refLabel, `Host pool “${spec.poolRef}” targets unknown connection “${targetId}”.`, httpError(400, "bad_field", "resource.pool_target_not_found"));
        continue;
      }
      if (spec.scope === "project" && !projectIds.has(targetId)) {
        recordInvalid(refLabel, `Project pool “${spec.poolRef}” targets unknown project “${targetId}”.`, httpError(400, "bad_field", "resource.pool_target_not_found"));
        continue;
      }
      if (spec.scope === "workflow" && !templateIds.has(targetId)) {
        recordInvalid(refLabel, `Workflow pool “${spec.poolRef}” targets unknown template “${targetId}”.`, httpError(400, "bad_field", "resource.pool_target_not_found"));
        continue;
      }
    }
    if (spec.scope === "host" && targetId) {
      const hostKey = hostKeyForConn(targetId);
      if (seenHostKeys.has(hostKey)) {
        recordInvalid(refLabel, `Host pool “${spec.poolRef}” conflicts with another host pool on the same machine.`, httpError(400, "bad_field", "resource.pool_host_duplicate"));
        continue;
      }
      seenHostKeys.add(hostKey);
    }
    const nameKey = `${spec.scope}\0${targetId ?? ""}\0${name}`;
    if (seenNames.has(nameKey)) {
      recordInvalid(refLabel, `Pool “${spec.poolRef}” duplicates name “${name}” within the same scope/target.`, httpError(400, "bad_field", "resource.pool_name_duplicate"));
      continue;
    }
    seenNames.add(nameKey);

    let partitionInvalid = false;
    if (spec.partitionCapacities !== undefined) {
      if (spec.scope !== "per_project") {
        recordInvalid(refLabel, `Pool “${spec.poolRef}” cannot set partitionCapacities for scope “${spec.scope}”.`, httpError(400, "bad_field", "resource.pool_partition_forbidden"));
        partitionInvalid = true;
      } else if (!Array.isArray(spec.partitionCapacities)) {
        recordInvalid(refLabel, `Pool “${spec.poolRef}” partitionCapacities must be an array.`, httpError(400, "bad_field", "resource.pool_partition_invalid"));
        partitionInvalid = true;
      } else {
        const seenPart = new Set<string>();
        for (const part of spec.partitionCapacities) {
          if (!part || typeof part !== "object" || typeof part.projectId !== "string" || !projectIds.has(part.projectId) || seenPart.has(part.projectId) || !isValidPoolCapacity(part.capacity, "per_project")) {
            recordInvalid(refLabel, `Pool “${spec.poolRef}” has an invalid partition entry.`, httpError(400, "bad_field", "resource.pool_partition_invalid"));
            partitionInvalid = true;
            break;
          }
          seenPart.add(part.projectId);
        }
      }
    }
    if (partitionInvalid) continue;
    poolByRef.set(spec.poolRef, spec);
  }

  const sourceByKey = new Map(scan.sources.map((s) => [s.source, s]));
  const seenDecisionSources = new Set<string>();
  const validSourceDecisions = new Set<string>();
  const validDecisionBySource = new Map<string, NonNullable<ResourceMigrationManifest["decisions"]>[number]>();
  const removedProjectCaps = new Set<string>();
  if (manifest.decisions !== undefined && !Array.isArray(manifest.decisions)) {
    recordInvalid("manifest:decisions", "Manifest field “decisions” must be an array when provided.", httpError(400, "bad_field", "resource.migration_required"));
  }
  const rawDecisions = Array.isArray(manifest.decisions) ? manifest.decisions : [];
  for (const decision of rawDecisions) {
    if (!decision || typeof decision.source !== "string" || !decision.source) {
      recordInvalid("manifest:decisions", "Decision is missing source.", httpError(400, "bad_field", "resource.migration_required"));
      continue;
    }
    if (seenDecisionSources.has(decision.source)) {
      recordInvalid(decision.source, `Duplicate decision for “${decision.source}”.`, httpError(400, "bad_field", "resource.migration_required"));
      continue;
    }
    seenDecisionSources.add(decision.source);
    const src = sourceByKey.get(decision.source);
    if (!src) {
      recordInvalid(decision.source, `Dangling decision for unknown legacy source “${decision.source}”.`, httpError(400, "bad_field", "resource.migration_required"));
      continue;
    }
    if (decision.action !== "remove" && decision.action !== "bind") {
      recordInvalid(src.source, `Invalid decision action “${String(decision.action)}” for “${src.source}”.`, httpError(400, "bad_field", "resource.migration_required"));
      continue;
    }
    if (decision.action === "remove") {
      validSourceDecisions.add(src.source);
      validDecisionBySource.set(src.source, decision);
      if (src.kind === "project_cap") removedProjectCaps.add(src.source);
      continue;
    }
    if (!decision.poolRef || !poolByRef.has(decision.poolRef)) {
      recordInvalid(
        src.source,
        `Decision for “${src.source}” binds unknown or invalid poolRef “${String(decision.poolRef ?? "")}”.`,
        httpError(409, "resource_migration_required", "resource.migration_required"),
      );
      continue;
    }
    const pool = poolByRef.get(decision.poolRef)!;
    if (src.kind === "project_cap") {
      if (pool.scope !== "project" || pool.targetId !== src.projectId) {
        recordInvalid(
          src.source,
          `Decision for “${src.source}” must bind a project pool targeting “${src.projectId}”.`,
          httpError(400, "bad_field", "resource.claim_pool_not_claimable"),
        );
        continue;
      }
    } else {
      if (!isClaimablePoolScope(pool.scope)) {
        recordInvalid(
          src.source,
          `Decision for “${src.source}” must bind a claimable (global or per_project) pool.`,
          httpError(400, "bad_field", "resource.claim_pool_not_claimable"),
        );
        continue;
      }
      const cap = pool.scope === "per_project" && src.projectId
        ? poolCapacityForProject(pool, src.projectId)
        : poolMinEffectiveCapacity(pool);
      if (cap < 1) {
        recordInvalid(
          src.source,
          `Pool “${pool.poolRef}” effective capacity (${cap}) cannot satisfy claim cost 1.`,
          httpError(400, "bad_field", "resource.claim_cost_invalid", { max: cap }),
        );
        continue;
      }
    }
    validSourceDecisions.add(src.source);
    validDecisionBySource.set(src.source, decision);
  }

  const seenHostDecisions = new Set<string>();
  const validHostConnections = new Set<string>();
  if (manifest.hosts !== undefined && !Array.isArray(manifest.hosts)) {
    recordInvalid("manifest:hosts", "Manifest field “hosts” must be an array when provided.", httpError(400, "bad_field", "resource.migration_required"));
  }
  const rawHosts = Array.isArray(manifest.hosts) ? manifest.hosts : [];
  for (const entry of rawHosts) {
    if (!entry || typeof entry.connectionId !== "string" || !entry.connectionId) {
      recordInvalid("manifest:hosts", "Host decision is missing connectionId.", httpError(400, "bad_field", "resource.migration_required"));
      continue;
    }
    if (seenHostDecisions.has(entry.connectionId)) {
      recordInvalid(`host:${entry.connectionId}`, `Duplicate host decision for “${entry.connectionId}”.`, httpError(400, "bad_field", "resource.migration_required"));
      continue;
    }
    seenHostDecisions.add(entry.connectionId);
    if (!connById.has(entry.connectionId)) {
      recordInvalid(`host:${entry.connectionId}`, `Host decision targets unknown connection “${entry.connectionId}”.`, httpError(400, "bad_field", "resource.pool_target_not_found"));
      continue;
    }
    const hasPool = Boolean(entry.poolRef);
    const isUnbounded = entry.unbounded === true;
    if (hasPool === isUnbounded) {
      recordInvalid(
        `host:${entry.connectionId}`,
        `Host decision for “${entry.connectionId}” must specify either poolRef or unbounded=true (not both or neither).`,
        httpError(400, "bad_field", "resource.migration_required"),
      );
      continue;
    }
    if (hasPool) {
      const pool = poolByRef.get(entry.poolRef!);
      const expectedHostKey = hostKeyForConn(entry.connectionId);
      const targetHostKey = pool?.targetId ? hostKeyForConn(pool.targetId) : null;
      if (!pool || pool.scope !== "host" || !pool.targetId || targetHostKey !== expectedHostKey) {
        recordInvalid(
          `host:${entry.connectionId}`,
          `Host decision for “${entry.connectionId}” binds invalid or non-matching host pool “${String(entry.poolRef)}”.`,
          httpError(400, "bad_field", "resource.pool_target_not_found"),
        );
        continue;
      }
    }
    validHostConnections.add(entry.connectionId);
  }

  const recordedCorruptSources = new Set<string>();
  const recordCorrupt = (source: string, message: string) => {
    if (recordedCorruptSources.has(source)) return;
    recordedCorruptSources.add(source);
    recordInvalid(source, message, httpError(409, "resource_pool_missing", "resource.claim_corrupt"));
  };
  for (const ws of scan.workflowStages) {
    if (!parseResourceClaimsJson(ws.resource_claims_json ?? "[]").ok) {
      recordCorrupt(`workflow_stage:${ws.id}`, `Workflow stage “${ws.id}” contains corrupt resource_claims_json.`);
    }
  }
  for (const ts of scan.taskStages) {
    if (!parseResourceClaimsJson(ts.resource_claims_json ?? "[]").ok) {
      recordCorrupt(`stage:${ts.id}`, `Task stage “${ts.id}” contains corrupt resource_claims_json.`);
    }
  }

  const overBudgetConflicts = computeProjectedOverBudgetConflicts(
    scan,
    poolByRef,
    validDecisionBySource,
    hostKeyForConn,
    (stageId) => recordCorrupt(`stage:${stageId}`, `Task stage “${stageId}” contains corrupt resource_claims_json.`),
  );

  return {
    poolByRef,
    validSourceDecisions,
    validHostConnections,
    removedProjectCaps,
    invalidConflicts,
    overBudgetConflicts,
    firstApplyError,
  };
}

function computeProjectedOverBudgetConflicts(
  scan: LegacyScanSnapshot,
  poolByRef: Map<string, ResourceMigrationPoolSpec>,
  validDecisionBySource: Map<string, NonNullable<ResourceMigrationManifest["decisions"]>[number]>,
  hostKeyForConn: (connectionId: string) => string,
  onCorruptClaims: (stageId: string) => void,
): MigrationConflictItem[] {
  const projectById = new Map(scan.projects.map((p) => [p.id, p]));
  const tsById = new Map(scan.taskStages.map((s) => [s.id, s]));

  type ProjectedPool = {
    key: string;
    ref: string;
    name: string;
    scope: ResourcePoolDto["scope"];
    targetId: string | null;
    hostKey: string | null;
    capacity: number;
    release: ResourcePoolDto["release"];
    partitionCapacities?: ResourcePoolPartitionCapacity[];
  };
  const allPools: ProjectedPool[] = [];
  const poolByKey = new Map<string, ProjectedPool>();

  for (const p of scan.existingPools) {
    const entry: ProjectedPool = {
      key: `id:${p.id}`,
      ref: p.id,
      name: p.name,
      scope: p.scope,
      targetId: p.targetId,
      hostKey: p.scope === "host" && p.targetId ? hostKeyForConn(p.targetId) : null,
      capacity: p.capacity,
      release: p.scope === "host" ? "run" : p.release,
      partitionCapacities: p.partitionCapacities,
    };
    allPools.push(entry);
    poolByKey.set(entry.key, entry);
  }
  for (const spec of poolByRef.values()) {
    const targetId = spec.scope === "global" || spec.scope === "per_project" ? null : (spec.targetId ?? null);
    const entry: ProjectedPool = {
      key: `ref:${spec.poolRef}`,
      ref: spec.poolRef,
      name: spec.name.trim(),
      scope: spec.scope,
      targetId,
      hostKey: spec.scope === "host" && targetId ? hostKeyForConn(targetId) : null,
      capacity: spec.capacity,
      release: spec.scope === "host" ? "run" : spec.release,
      partitionCapacities: spec.partitionCapacities,
    };
    allPools.push(entry);
    poolByKey.set(entry.key, entry);
  }

  const addedStageClaims = new Map<string, Map<string, number>>();
  const recordStageClaim = (stageId: string, poolKey: string, cost: number) => {
    const map = addedStageClaims.get(stageId) ?? new Map<string, number>();
    map.set(poolKey, Math.max(map.get(poolKey) ?? 0, cost));
    addedStageClaims.set(stageId, map);
  };
  for (const src of scan.sources) {
    const decision = validDecisionBySource.get(src.source);
    if (!decision || decision.action !== "bind" || !decision.poolRef || !poolByRef.has(decision.poolRef)) continue;
    const poolKey = `ref:${decision.poolRef}`;
    if (src.kind === "key_scope" && src.projectId && src.concurrencyKey) {
      for (const ts of scan.taskStages) {
        if (ts.project_id === src.projectId && trimExactKey(ts.concurrency_key) === src.concurrencyKey) {
          recordStageClaim(ts.id, poolKey, 1);
        }
      }
    } else if (src.kind === "stage_cap" && src.stageId) {
      for (const ts of scan.taskStages) {
        if (ts.source_stage_id === src.stageId && !trimExactKey(ts.concurrency_key) && ts.max_concurrency != null) {
          recordStageClaim(ts.id, poolKey, 1);
        }
      }
    } else if (src.kind === "stage_cap_orphan" && src.stageId) {
      recordStageClaim(src.stageId, poolKey, 1);
    }
  }

  const usageByBucket = new Map<string, { pool: ProjectedPool; partitionId: string | null; capacity: number; used: number }>();
  const addUsage = (pool: ProjectedPool, projectId: string, cost: number) => {
    if (cost <= 0) return;
    const partitionId = pool.scope === "per_project" ? projectId : null;
    const capacity = partitionId ? poolCapacityForProject(pool, partitionId) : pool.capacity;
    const bucketKey = `${pool.key}\0${partitionId ?? ""}`;
    const existing = usageByBucket.get(bucketKey);
    if (existing) existing.used += cost;
    else usageByBucket.set(bucketKey, { pool, partitionId, capacity, used: cost });
  };

  for (const run of scan.openRuns) {
    const stage = tsById.get(run.task_stage_id);
    if (!stage || stage.kind !== "agent") continue;
    if (run.auto_reject_parked === 1) continue;
    if (run.workflow_state !== "running" && run.workflow_state !== "blocked" && run.workflow_state !== "awaiting_delivery") {
      continue;
    }
    const isUnreconciledStarting = run.status === "starting"
      && !run.paseo_agent_id
      && Boolean(run.spawn_nonce)
      && run.unreconciled_nonce === run.spawn_nonce;
    const holdsRun = run.status === "running" || (run.status === "starting" && !isUnreconciledStarting);
    const holdsStage = holdsRun || run.status === "awaiting_delivery" || isUnreconciledStarting;
    if (!holdsRun && !holdsStage) continue;

    const releaseHeld = (release: ResourcePoolDto["release"]) => release === "stage" ? holdsStage : holdsRun;
    const project = projectById.get(run.project_id);
    const connId = run.connection_id ?? stage.connection_id ?? project?.default_connection_id ?? null;
    const runHostKey = connId ? hostKeyForConn(connId) : null;
    const hostWeight = stage.host_weight ?? 1;
    const effectiveTemplateId = run.resource_template_id ?? run.template_id;

    for (const pool of allPools) {
      if (!releaseHeld(pool.release)) continue;
      if (pool.scope === "host") {
        if (hostWeight > 0 && runHostKey && pool.hostKey === runHostKey) {
          addUsage(pool, run.project_id, hostWeight);
        }
      } else if (pool.scope === "project") {
        if (pool.targetId === run.project_id) addUsage(pool, run.project_id, 1);
      } else if (pool.scope === "workflow") {
        if (effectiveTemplateId && pool.targetId === effectiveTemplateId && stage.allow_agent_dispatch !== 1) {
          addUsage(pool, run.project_id, 1);
        }
      }
    }

    const parsedExisting = parseResourceClaimsJson(stage.resource_claims_json ?? "[]");
    if (!parsedExisting.ok) {
      onCorruptClaims(stage.id);
    } else {
      for (const claim of parsedExisting.claims) {
        const pool = poolByKey.get(`id:${claim.poolId}`);
        if (pool && releaseHeld(pool.release)) addUsage(pool, run.project_id, claim.cost);
      }
    }
    for (const [poolKey, cost] of addedStageClaims.get(stage.id) ?? []) {
      const pool = poolByKey.get(poolKey);
      if (pool && releaseHeld(pool.release)) addUsage(pool, run.project_id, cost);
    }
  }

  const conflicts: MigrationConflictItem[] = [];
  for (const bucket of [...usageByBucket.values()].sort((a, b) =>
    a.pool.ref !== b.pool.ref
      ? (a.pool.ref < b.pool.ref ? -1 : 1)
      : ((a.partitionId ?? "") < (b.partitionId ?? "") ? -1 : (a.partitionId ?? "") > (b.partitionId ?? "") ? 1 : 0),
  )) {
    if (bucket.used > bucket.capacity) {
      const source = bucket.partitionId ? `pool:${bucket.pool.ref}:${bucket.partitionId}` : `pool:${bucket.pool.ref}`;
      conflicts.push({
        code: "over_budget_inflight",
        source,
        message: `Projected in-flight usage (${bucket.used}) exceeds capacity (${bucket.capacity}) for pool “${bucket.pool.name}”${bucket.partitionId ? ` (project ${bucket.partitionId})` : ""}. Increase capacity or set confirmOverBudget=true after verifying.`,
        details: {
          poolRef: bucket.pool.ref,
          poolName: bucket.pool.name,
          partitionId: bucket.partitionId,
          used: bucket.used,
          capacity: bucket.capacity,
        },
      });
    }
  }
  return conflicts;
}

export function findCorruptClaimConflicts(scan: Pick<LegacyScanSnapshot, "workflowStages" | "taskStages">): MigrationConflictItem[] {
  const conflicts: MigrationConflictItem[] = [];
  for (const ws of scan.workflowStages) {
    if (!parseResourceClaimsJson(ws.resource_claims_json ?? "[]").ok) {
      conflicts.push({
        code: "invalid_manifest",
        source: `workflow_stage:${ws.id}`,
        message: `Workflow stage “${ws.id}” contains corrupt resource_claims_json.`,
        details: { stageId: ws.id, templateId: ws.template_id },
      });
    }
  }
  for (const ts of scan.taskStages) {
    if (!parseResourceClaimsJson(ts.resource_claims_json ?? "[]").ok) {
      conflicts.push({
        code: "invalid_manifest",
        source: `stage:${ts.id}`,
        message: `Task stage “${ts.id}” contains corrupt resource_claims_json.`,
        details: { stageId: ts.id, taskId: ts.task_id },
      });
    }
  }
  return conflicts;
}

export function previewResourceMigration(
  dbPath: string,
  manifest?: Partial<ResourceMigrationManifest> | null,
): ResourceMigrationPreviewReport {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const scan = scanLegacyDatabase(db);
    const conflicts = [...scan.conflicts];
    const evalResult = manifest ? evaluateManifestAgainstScan(scan, manifest) : null;

    const remainingConflicts = evalResult
      ? conflicts.filter((conflict) => {
          if (conflict.code === "unreconciled_inflight_creation") return true;
          return !evalResult.validSourceDecisions.has(conflict.source);
        })
      : conflicts;

    if (!evalResult) {
      remainingConflicts.push(...findCorruptClaimConflicts(scan));
    }

    if (evalResult) {
      const conflictSources = new Set(remainingConflicts.map((c) => c.source));
      const invalidSources = new Set(evalResult.invalidConflicts.map((c) => c.source));
      for (const src of scan.sources) {
        if (!evalResult.validSourceDecisions.has(src.source) && !conflictSources.has(src.source) && !invalidSources.has(src.source)) {
          remainingConflicts.push({
            code: "invalid_manifest",
            source: src.source,
            message: `Legacy source “${src.source}” is missing a valid decision in the manifest.`,
          });
        }
      }
      for (const invalid of evalResult.invalidConflicts) {
        if (!conflictSources.has(invalid.source)) {
          remainingConflicts.push(invalid);
          conflictSources.add(invalid.source);
        }
      }
      if (manifest?.confirmOverBudget !== true) {
        remainingConflicts.push(...evalResult.overBudgetConflicts);
      }
    }

    const removedProjectCaps = evalResult?.removedProjectCaps ?? new Set<string>();
    for (const host of scan.hosts) {
      const needsHostDecision = !manifest || host.requiredBecauseSources.some((src) => removedProjectCaps.has(src));
      if (!needsHostDecision) continue;
      const valid = Boolean(evalResult && evalResult.validHostConnections.has(host.connectionId));
      if (!valid) {
        remainingConflicts.push({
          code: "host_budget_unconfirmed",
          source: `host:${host.connectionId}`,
          message: `Affected host “${host.connectionName}” (${host.connectionId}) must bind a host pool (poolRef) or explicitly confirm unbounded=true when removing project concurrency caps.`,
          details: { connectionId: host.connectionId, aliasConnectionIds: host.aliasConnectionIds },
        });
      }
    }

    const planToken = computePlanToken(scan, manifest);
    const affectedOpenTasksCount = new Set(scan.taskDiffs.map((t) => t.taskId)).size;
    return {
      alreadyMigrated: scan.alreadyMigrated,
      requiresCutover: !scan.alreadyMigrated && scan.sources.length > 0,
      sourceVersion: scan.sourceVersion,
      baselineHash: scan.baselineHash,
      planToken,
      sources: scan.sources,
      conflicts: remainingConflicts,
      suggestedPools: scan.suggestedPools,
      hosts: scan.hosts,
      taskDiffs: scan.taskDiffs,
      summary: {
        legacySourcesCount: scan.sources.length,
        unresolvedConflictsCount: remainingConflicts.length,
        affectedOpenTasksCount,
        affectedHostsCount: scan.hosts.length,
      },
    };
  } finally {
    db.close();
  }
}
