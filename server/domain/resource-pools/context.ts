import {
  isResourcePoolRelease,
  isResourcePoolScope,
  isValidPoolCapacity,
  type ResourcePoolAliasMergeNotice,
  type ResourcePoolDto,
  type ResourcePoolPartitionCapacity,
} from "@shared/resource-pools.js";
import { isSchedulingPolicy, type SchedulingPolicy } from "@shared/vocab.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { ConnectionRow } from "../../store/connections.js";
import { RESOURCE_MIGRATION_SETTING_KEY, SCHEDULING_SETTING_KEY } from "../../store/settings.js";
import type { ProjectRow } from "../../store/tasks.js";
import type { WorkflowTemplateRow } from "../../store/templates.js";
import { resolveServerId } from "../ports/paseo-helpers.js";

export type StoredSchedulingConfig = {
  schedulingPolicy: SchedulingPolicy;
  resourcePools: ResourcePoolDto[];
  version: number;
  updatedAt: string | null;
};

export type EffectiveHostPool = {
  pool: ResourcePoolDto;
  effectiveCapacity: number;
  mergedPoolIds: string[];
  connectionIds: string[];
};

export type EffectivePoolContext = {
  config: StoredSchedulingConfig;
  pools: ResourcePoolDto[];
  poolById: Map<string, ResourcePoolDto>;
  canonicalHostPoolByPoolId: Map<string, EffectiveHostPool>;
  hostPoolByConnectionId: Map<string, EffectiveHostPool>;
  autoProjectPools: Map<string, ResourcePoolDto[]>;
  autoWorkflowPools: Map<string, ResourcePoolDto[]>;
  mergedHostAliases: ResourcePoolAliasMergeNotice[];
  connectionsById: Map<string, ConnectionRow>;
  serverIdByConnectionId: Map<string, string | null>;
  projectsById: Map<string, ProjectRow>;
  templatesById: Map<string, WorkflowTemplateRow>;
};

export function defaultSchedulingConfig(): StoredSchedulingConfig {
  return {
    schedulingPolicy: "continue_current",
    resourcePools: [],
    version: 0,
    updatedAt: null,
  };
}

export function readStoredSchedulingConfig(store: Pick<FolioStore, "settings">): StoredSchedulingConfig {
  const raw = store.settings.getSetting(SCHEDULING_SETTING_KEY);
  if (!raw) return defaultSchedulingConfig();
  try {
    return normalizeStoredSchedulingConfig(JSON.parse(raw));
  } catch {
    return defaultSchedulingConfig();
  }
}

export function normalizeStoredSchedulingConfig(value: unknown): StoredSchedulingConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultSchedulingConfig();
  const record = value as Record<string, unknown>;
  const version = record.version;
  const pools: ResourcePoolDto[] = [];
  if (Array.isArray(record.resourcePools)) {
    for (const item of record.resourcePools) {
      const normalized = normalizeStoredPool(item);
      if (normalized) pools.push(normalized);
    }
  }
  return {
    schedulingPolicy: isSchedulingPolicy(record.schedulingPolicy) ? record.schedulingPolicy : "continue_current",
    resourcePools: pools,
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}

function normalizeStoredPool(value: unknown): ResourcePoolDto | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id.trim()) return null;
  if (typeof record.name !== "string" || !record.name.trim()) return null;
  if (!isResourcePoolScope(record.scope)) return null;
  if (!isResourcePoolRelease(record.release)) return null;
  if (!isValidPoolCapacity(record.capacity, record.scope)) return null;
  const targetId = record.targetId == null ? null : typeof record.targetId === "string" && record.targetId.trim() ? record.targetId.trim() : null;
  const pool: ResourcePoolDto = {
    id: record.id.trim(),
    name: record.name.trim(),
    scope: record.scope,
    targetId,
    capacity: record.capacity,
    release: record.scope === "host" ? "run" : record.release,
  };
  if (record.scope === "per_project" && Array.isArray(record.partitionCapacities)) {
    const parts: ResourcePoolPartitionCapacity[] = [];
    for (const entry of record.partitionCapacities) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      if (typeof item.projectId !== "string" || !item.projectId.trim()) continue;
      if (!isValidPoolCapacity(item.capacity, "per_project")) continue;
      parts.push({ projectId: item.projectId.trim(), capacity: item.capacity });
    }
    if (parts.length > 0) {
      parts.sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));
      pool.partitionCapacities = parts;
    }
  }
  return pool;
}

export function buildEffectivePoolContext(store: FolioStore, configOverride?: StoredSchedulingConfig): EffectivePoolContext {
  const config = configOverride ?? readStoredSchedulingConfig(store);
  const connections = store.connections.listConnections();
  const projects = store.tasks.listProjects({ includeArchived: true });
  const templates = store.templates.listWorkflowTemplates();

  const connectionsById = new Map(connections.map((c) => [c.id, c]));
  const serverIdByConnectionId = new Map<string, string | null>();
  const connectionIdsByServerId = new Map<string, string[]>();
  for (const conn of connections) {
    const sid = resolveServerId(conn);
    serverIdByConnectionId.set(conn.id, sid);
    if (sid) {
      const list = connectionIdsByServerId.get(sid) ?? [];
      list.push(conn.id);
      connectionIdsByServerId.set(sid, list);
    }
  }

  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const templatesById = new Map(templates.map((t) => [t.id, t]));
  const poolById = new Map(config.resourcePools.map((p) => [p.id, p]));

  // Group host pools by known non-empty server_id; unknown server_id stays per connectionId.
  const hostGroups = new Map<string, ResourcePoolDto[]>();
  for (const pool of config.resourcePools) {
    if (pool.scope !== "host" || !pool.targetId) continue;
    const sid = serverIdByConnectionId.get(pool.targetId) ?? null;
    const key = sid ? `srv:${sid}` : `con:${pool.targetId}`;
    const list = hostGroups.get(key) ?? [];
    list.push(pool);
    hostGroups.set(key, list);
  }

  const canonicalHostPoolByPoolId = new Map<string, EffectiveHostPool>();
  const hostPoolByConnectionId = new Map<string, EffectiveHostPool>();
  const mergedHostAliases: ResourcePoolAliasMergeNotice[] = [];

  for (const [groupKey, groupPools] of hostGroups) {
    const sorted = [...groupPools].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const canonical = sorted[0]!;
    const effectiveCapacity = sorted.reduce((min, p) => Math.min(min, p.capacity), canonical.capacity);
    const mergedPoolIds = sorted.map((p) => p.id);
    let connectionIds: string[];
    if (groupKey.startsWith("srv:")) {
      const sid = groupKey.slice(4);
      const known = connectionIdsByServerId.get(sid) ?? [];
      const fromPools = sorted.map((p) => p.targetId).filter((id): id is string => Boolean(id));
      connectionIds = [...new Set([...known, ...fromPools])].sort();
    } else {
      connectionIds = sorted.map((p) => p.targetId).filter((id): id is string => Boolean(id)).sort();
    }
    const effective: EffectiveHostPool = {
      pool: { ...canonical, capacity: effectiveCapacity },
      effectiveCapacity,
      mergedPoolIds,
      connectionIds,
    };
    for (const p of sorted) canonicalHostPoolByPoolId.set(p.id, effective);
    for (const cid of connectionIds) hostPoolByConnectionId.set(cid, effective);
    if (mergedPoolIds.length > 1 || (groupKey.startsWith("srv:") && connectionIds.length > 1)) {
      if (mergedPoolIds.length > 1) {
        mergedHostAliases.push({
          canonicalPoolId: canonical.id,
          mergedPoolIds,
          connectionIds,
          effectiveCapacity,
        });
      }
    }
  }
  mergedHostAliases.sort((a, b) => (a.canonicalPoolId < b.canonicalPoolId ? -1 : a.canonicalPoolId > b.canonicalPoolId ? 1 : 0));

  const autoProjectPools = new Map<string, ResourcePoolDto[]>();
  const autoWorkflowPools = new Map<string, ResourcePoolDto[]>();
  for (const pool of config.resourcePools) {
    if (pool.scope === "project" && pool.targetId) {
      const list = autoProjectPools.get(pool.targetId) ?? [];
      list.push(pool);
      autoProjectPools.set(pool.targetId, list);
    } else if (pool.scope === "workflow" && pool.targetId) {
      const list = autoWorkflowPools.get(pool.targetId) ?? [];
      list.push(pool);
      autoWorkflowPools.set(pool.targetId, list);
    }
  }

  return {
    config,
    pools: config.resourcePools,
    poolById,
    canonicalHostPoolByPoolId,
    hostPoolByConnectionId,
    autoProjectPools,
    autoWorkflowPools,
    mergedHostAliases,
    connectionsById,
    serverIdByConnectionId,
    projectsById,
    templatesById,
  };
}

export function resolvePoolTargetName(ctx: EffectivePoolContext, pool: ResourcePoolDto): string | null {
  if (!pool.targetId) return null;
  if (pool.scope === "host") return ctx.connectionsById.get(pool.targetId)?.name ?? null;
  if (pool.scope === "project") return ctx.projectsById.get(pool.targetId)?.name ?? null;
  if (pool.scope === "workflow") return ctx.templatesById.get(pool.targetId)?.name ?? null;
  return null;
}

export function poolInstanceKey(poolId: string, scope: ResourcePoolDto["scope"], projectId: string | null): string {
  return scope === "per_project" ? `pool:${poolId}:project:${projectId ?? ""}` : `pool:${poolId}`;
}

/**
 * Fail-closed startup guard: refuses to enter the unified resource engine if legacy
 * concurrency limits exist without a completed cutover marker. Clean DBs with zero
 * legacy restrictions auto-complete transparently.
 */
export function assertResourceMigrationReady(store: FolioStore): void {
  const marker = store.settings.getSetting(RESOURCE_MIGRATION_SETTING_KEY);
  if (marker) return;
  if (store.resources.hasLegacyConcurrencyData()) {
    throw httpError(409, "resource_migration_required", "resource.migration_required");
  }
  store.transaction(() => {
    if (store.settings.getSetting(RESOURCE_MIGRATION_SETTING_KEY)) return;
    if (store.resources.hasLegacyConcurrencyData()) {
      throw httpError(409, "resource_migration_required", "resource.migration_required");
    }
    store.db.prepare(
      `UPDATE tasks SET slot_wait_seq = 1 WHERE workflow_state = 'waiting_slot' AND slot_wait_seq IS NULL`,
    ).run();
    store.settings.setSetting(
      RESOURCE_MIGRATION_SETTING_KEY,
      JSON.stringify({ version: 1, mode: "auto_empty", completedAt: new Date().toISOString() }),
    );
  });
}
