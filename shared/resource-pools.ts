import type { SchedulingPolicy } from "./vocab.js";

export const RESOURCE_POOL_SCOPES = ["host", "global", "per_project", "project", "workflow"] as const;
export type ResourcePoolScope = (typeof RESOURCE_POOL_SCOPES)[number];

export const RESOURCE_POOL_RELEASES = ["run", "stage"] as const;
export type ResourcePoolRelease = (typeof RESOURCE_POOL_RELEASES)[number];

export const HOST_WEIGHTS = [0, 1, 2, 3] as const;
export type HostWeight = (typeof HOST_WEIGHTS)[number];

export const DEFAULT_HOST_WEIGHT: HostWeight = 1;
export const POOL_NAME_MIN = 1;
export const POOL_NAME_MAX = 80;
export const POOL_CAPACITY_MIN = 1;
export const HOST_POOL_CAPACITY_MIN = 3;
export const POOL_CAPACITY_MAX = 100;
export const MAX_RESOURCE_POOLS = 200;
export const MAX_STAGE_RESOURCE_CLAIMS = 32;

export const RETIRED_RESOURCE_KEYS = [
  "maxConcurrency",
  "max_concurrency",
  "expectedMaxConcurrency",
  "expected_max_concurrency",
  "concurrencyKey",
  "concurrency_key",
] as const;

export const RESOURCE_RESUME_KINDS = [
  "brief_continue",
  "interrupted",
  "outage",
  "switch_model",
  "create_retry",
] as const;
export type ResourceResumeKind = (typeof RESOURCE_RESUME_KINDS)[number];

export const RESOURCE_RESUME_PHASES = ["queued", "sending", "unknown"] as const;
export type ResourceResumePhase = (typeof RESOURCE_RESUME_PHASES)[number];

export type ResourcePoolPartitionCapacity = {
  projectId: string;
  capacity: number;
};

export type ResourcePoolDto = {
  id: string;
  name: string;
  scope: ResourcePoolScope;
  targetId: string | null;
  capacity: number;
  release: ResourcePoolRelease;
  partitionCapacities?: ResourcePoolPartitionCapacity[];
};

export type ResourceClaimDto = {
  poolId: string;
  cost: number;
};

export type ResourcePoolUsageDto = {
  poolId: string;
  partitionId: string | null;
  capacity: number;
  used: number;
  remaining: number;
};

export type ResourcePoolAliasMergeNotice = {
  canonicalPoolId: string;
  mergedPoolIds: string[];
  connectionIds: string[];
  effectiveCapacity: number;
};

export type SchedulingSettingsDto = {
  schedulingPolicy: SchedulingPolicy;
  resourcePools: ResourcePoolDto[];
  version: number;
  updatedAt: string | null;
  poolUsage?: ResourcePoolUsageDto[];
  mergedHostAliases?: ResourcePoolAliasMergeNotice[];
};

export type ResourceResumeMeta = {
  briefId?: string;
  rev?: number;
  decisionCount?: number;
  approvalAnnotationCount?: number;
  approvalAnnotationRefs?: string[];
  snapshotAt?: string;
  attempt?: number;
  blockedOutageAt?: string;
  collected?: boolean;
  spawnNonce?: string;
  switchReason?: string;
};

export type ResourceResumeRecord = {
  kind: ResourceResumeKind;
  messageId: string;
  sourceRef: string | null;
  connectionId: string | null;
  endpointGeneration: number | null;
  agentId: string | null;
  phase: ResourceResumePhase;
  updatedAt: string;
  unknownSince?: string | null;
  meta?: ResourceResumeMeta;
};

export type ResourceResumeReconcileBlockReason =
  | "offline"
  | "running"
  | "endpoint_changed"
  | "no_session"
  | "create_retry"
  | "archived"
  | "missing"
  | "permissions"
  | "waiting_on";

export type ResourceResumeDto = {
  kind: ResourceResumeKind;
  messageId: string;
  phase: ResourceResumePhase;
  updatedAt: string;
  unknownSince: string | null;
  hostName: string | null;
  canReconcile: boolean;
  blockReason: ResourceResumeReconcileBlockReason | null;
};

export type SlotWaitUsageItemDto = ResourcePoolUsageDto & {
  name: string;
  scope: ResourcePoolScope;
  targetName: string | null;
  release: ResourcePoolRelease;
  held?: number;
};

export type SlotWaitMissingItemDto = SlotWaitUsageItemDto & {
  required: number;
  cause: "capacity" | "order";
};

export type SlotWaitDto = {
  mode: "start" | "resume";
  held: SlotWaitUsageItemDto[];
  missing: SlotWaitMissingItemDto[];
};

export type StageResourceReadoutItemDto = {
  poolId: string;
  name: string;
  scope: ResourcePoolScope;
  targetName: string | null;
  partitionId: string | null;
  release: ResourcePoolRelease;
  required: number;
  held: number;
  source: "host" | "claim" | "auto";
};

export type StageResourceReadoutDto = {
  hostWeight: HostWeight;
  hostName: string | null;
  hostPoolConfigured: boolean;
  items: StageResourceReadoutItemDto[];
};

const CONTROL_CHARS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`);
const CREDENTIAL_PATTERN = /(?:\bbearer\s+\S+|\b(?:desk_|folio_run_|fsh_|whs_|sk-|ghp_|github_pat_)[a-z0-9_-]{6,}|\b(?:password|secret|token)\s*[:=]\s*\S+)/i;

export function isResourcePoolScope(value: unknown): value is ResourcePoolScope {
  return typeof value === "string" && (RESOURCE_POOL_SCOPES as readonly string[]).includes(value);
}

export function isResourcePoolRelease(value: unknown): value is ResourcePoolRelease {
  return typeof value === "string" && (RESOURCE_POOL_RELEASES as readonly string[]).includes(value);
}

export function isHostWeight(value: unknown): value is HostWeight {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3;
}

export function isResourceResumeKind(value: unknown): value is ResourceResumeKind {
  return typeof value === "string" && (RESOURCE_RESUME_KINDS as readonly string[]).includes(value);
}

export function isResourceResumePhase(value: unknown): value is ResourceResumePhase {
  return typeof value === "string" && (RESOURCE_RESUME_PHASES as readonly string[]).includes(value);
}

export function isClaimablePoolScope(scope: ResourcePoolScope): boolean {
  return scope === "global" || scope === "per_project";
}

export function isAutoPoolScope(scope: ResourcePoolScope): boolean {
  return scope === "project" || scope === "workflow";
}

export function poolNameHasControlChars(value: string): boolean {
  return CONTROL_CHARS.test(value);
}

export function poolNameLooksLikeSecret(value: string): boolean {
  return CREDENTIAL_PATTERN.test(value);
}

export function poolCapacityMinForScope(scope: ResourcePoolScope): number {
  return scope === "host" ? HOST_POOL_CAPACITY_MIN : POOL_CAPACITY_MIN;
}

export function isValidPoolCapacity(capacity: unknown, scope: ResourcePoolScope): capacity is number {
  return typeof capacity === "number"
    && Number.isInteger(capacity)
    && capacity >= poolCapacityMinForScope(scope)
    && capacity <= POOL_CAPACITY_MAX;
}

export function findRetiredResourceField(record: Record<string, unknown>): string | null {
  for (const key of RETIRED_RESOURCE_KEYS) {
    if (Object.hasOwn(record, key) && record[key] !== undefined) return key;
  }
  return null;
}

export function effectiveHostWeight(stage: { kind: string; hostWeight?: number | null; host_weight?: number | null }): HostWeight {
  if (stage.kind !== "agent") return 0;
  const raw = stage.hostWeight !== undefined ? stage.hostWeight : stage.host_weight;
  if (raw == null) return DEFAULT_HOST_WEIGHT;
  return isHostWeight(raw) ? raw : DEFAULT_HOST_WEIGHT;
}

export function canonicalizeResourceClaims(claims: readonly ResourceClaimDto[]): ResourceClaimDto[] {
  return [...claims]
    .map((claim) => ({ poolId: claim.poolId, cost: claim.cost }))
    .sort((a, b) => (a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : 0));
}

export function parseResourceClaimsJson(raw: string | null | undefined): { ok: true; claims: ResourceClaimDto[] } | { ok: false; reason: string } {
  if (raw == null || raw === "") return { ok: true, claims: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: "not_array" };
  const seen = new Set<string>();
  const claims: ResourceClaimDto[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, reason: "bad_item" };
    const record = item as { poolId?: unknown; cost?: unknown };
    if (typeof record.poolId !== "string" || !record.poolId.trim()) return { ok: false, reason: "bad_pool_id" };
    if (typeof record.cost !== "number" || !Number.isInteger(record.cost) || record.cost < 1 || record.cost > POOL_CAPACITY_MAX) {
      return { ok: false, reason: "bad_cost" };
    }
    const poolId = record.poolId.trim();
    if (seen.has(poolId)) return { ok: false, reason: "duplicate_pool" };
    seen.add(poolId);
    claims.push({ poolId, cost: record.cost });
  }
  return { ok: true, claims: canonicalizeResourceClaims(claims) };
}

export function parseResourceResumeJson(raw: string | null | undefined): { ok: true; resume: ResourceResumeRecord | null } | { ok: false; reason: string } {
  if (raw == null || raw === "") return { ok: true, resume: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "not_object" };
  const record = parsed as Record<string, unknown>;
  if (!isResourceResumeKind(record.kind)) return { ok: false, reason: "bad_kind" };
  if (typeof record.messageId !== "string" || !record.messageId.trim()) return { ok: false, reason: "bad_message_id" };
  if (!isResourceResumePhase(record.phase)) return { ok: false, reason: "bad_phase" };
  if (typeof record.updatedAt !== "string" || !record.updatedAt.trim()) return { ok: false, reason: "bad_updated_at" };
  const sourceRef = record.sourceRef == null ? null : typeof record.sourceRef === "string" ? record.sourceRef : null;
  const connectionId = record.connectionId == null ? null : typeof record.connectionId === "string" ? record.connectionId : null;
  const endpointGeneration = record.endpointGeneration == null
    ? null
    : typeof record.endpointGeneration === "number" && Number.isInteger(record.endpointGeneration)
      ? record.endpointGeneration
      : null;
  const agentId = record.agentId == null ? null : typeof record.agentId === "string" ? record.agentId : null;
  const unknownSince = record.unknownSince == null ? null : typeof record.unknownSince === "string" ? record.unknownSince : null;
  const meta = record.meta && typeof record.meta === "object" && !Array.isArray(record.meta)
    ? record.meta as ResourceResumeMeta
    : undefined;
  return {
    ok: true,
    resume: {
      kind: record.kind,
      messageId: record.messageId,
      sourceRef,
      connectionId,
      endpointGeneration,
      agentId,
      phase: record.phase,
      updatedAt: record.updatedAt,
      ...(unknownSince !== null ? { unknownSince } : {}),
      ...(meta ? { meta } : {}),
    },
  };
}

export function poolCapacityForProject(pool: Pick<ResourcePoolDto, "scope" | "capacity" | "partitionCapacities">, projectId: string): number {
  if (pool.scope !== "per_project" || !pool.partitionCapacities?.length) return pool.capacity;
  const hit = pool.partitionCapacities.find((entry) => entry.projectId === projectId);
  return hit ? hit.capacity : pool.capacity;
}

export function poolMinEffectiveCapacity(pool: Pick<ResourcePoolDto, "scope" | "capacity" | "partitionCapacities">): number {
  if (pool.scope !== "per_project" || !pool.partitionCapacities?.length) return pool.capacity;
  return pool.partitionCapacities.reduce((min, entry) => Math.min(min, entry.capacity), pool.capacity);
}

export function serializeResourceClaims(claims: readonly ResourceClaimDto[]): string {
  return JSON.stringify(canonicalizeResourceClaims(claims));
}
