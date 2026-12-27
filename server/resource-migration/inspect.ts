import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import type { ResourcePoolDto, ResourcePoolPartitionCapacity } from "@shared/resource-pools.js";
import { resolveServerId } from "../paseo/current-workspace.js";
import { RETIRED_POOL_IDS_SETTING_KEY, RESOURCE_MIGRATION_SETTING_KEY, SCHEDULING_SETTING_KEY } from "../store/settings.js";
import type {
  MigrationConflictItem,
  MigrationHostRequirement,
  MigrationSourceItem,
  MigrationTaskDiff,
  ResourceMigrationPoolSpec,
} from "./types.js";

type DbProject = {
  id: string;
  name: string;
  default_template_id: string | null;
  default_connection_id: string | null;
  max_concurrency: number;
  archived_at: string | null;
};

type DbTemplate = {
  id: string;
  name: string;
};

type DbWorkflowStage = {
  id: string;
  template_id: string;
  name: string;
  kind: string;
  connection_id: string | null;
  max_concurrency: number | null;
  concurrency_key: string | null;
  resource_claims_json: string;
  archived_at: string | null;
};

type DbTaskStage = {
  id: string;
  task_id: string;
  project_id: string;
  task_status: string;
  workflow_state: string;
  template_id: string | null;
  source_stage_id: string | null;
  name: string;
  kind: string;
  connection_id: string | null;
  max_concurrency: number | null;
  concurrency_key: string | null;
  host_weight: number | null;
  resource_claims_json: string;
  allow_agent_dispatch: number;
  archived_at: string | null;
};

type DbConnection = {
  id: string;
  name: string;
  url: string;
  transport: string;
  server_id: string | null;
};

type DbOpenRun = {
  id: string;
  task_id: string;
  task_stage_id: string;
  project_id: string;
  template_id: string | null;
  resource_template_id: string | null;
  workflow_state: string;
  status: string;
  connection_id: string | null;
  paseo_agent_id: string | null;
  spawn_nonce: string | null;
  unreconciled_nonce: string | null;
  auto_reject_parked: number;
};

export type LegacyScanSnapshot = {
  alreadyMigrated: boolean;
  sourceVersion: number;
  existingPools: ResourcePoolDto[];
  retiredPoolIds: Set<string>;
  projects: DbProject[];
  templates: DbTemplate[];
  workflowStages: DbWorkflowStage[];
  taskStages: DbTaskStage[];
  connections: DbConnection[];
  openRuns: DbOpenRun[];
  sources: MigrationSourceItem[];
  conflicts: MigrationConflictItem[];
  suggestedPools: ResourceMigrationPoolSpec[];
  hosts: MigrationHostRequirement[];
  projectsUsingTemplate: Map<string, Set<string>>;
  taskDiffs: MigrationTaskDiff[];
  baselineHash: string;
};

function trimExactKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readSetting(db: Database.Database, key: string): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function readSchedulingState(db: Database.Database): { version: number; existingPools: ResourcePoolDto[] } {
  const raw = readSetting(db, SCHEDULING_SETTING_KEY);
  if (!raw) return { version: 0, existingPools: [] };
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; resourcePools?: unknown };
    const version = typeof parsed.version === "number" && Number.isInteger(parsed.version) && parsed.version >= 0
      ? parsed.version
      : 0;
    const existingPools = Array.isArray(parsed.resourcePools) ? (parsed.resourcePools as ResourcePoolDto[]) : [];
    return { version, existingPools };
  } catch {
    return { version: 0, existingPools: [] };
  }
}

function readRetiredPoolIds(db: Database.Database): Set<string> {
  const raw = readSetting(db, RETIRED_POOL_IDS_SETTING_KEY);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0))
      : new Set();
  } catch {
    return new Set();
  }
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

export function scanLegacyDatabase(db: Database.Database): LegacyScanSnapshot {
  const alreadyMigrated = Boolean(readSetting(db, RESOURCE_MIGRATION_SETTING_KEY));
  const { version: sourceVersion, existingPools } = readSchedulingState(db);
  const retiredPoolIds = readRetiredPoolIds(db);
  const projectCols = tableColumns(db, "projects");
  const taskCols = tableColumns(db, "tasks");
  const wsCols = tableColumns(db, "workflow_stages");
  const tsCols = tableColumns(db, "task_stages");
  const runCols = tableColumns(db, "stage_runs");

  const projects = db.prepare(
    `SELECT id, name, default_template_id, default_connection_id,
            ${projectCols.has("max_concurrency") ? "COALESCE(max_concurrency, 0)" : "0"} AS max_concurrency,
            ${projectCols.has("archived_at") ? "archived_at" : "NULL"} AS archived_at
     FROM projects
     ORDER BY id ASC`,
  ).all() as DbProject[];

  const templates = db.prepare("SELECT id, name FROM workflow_templates ORDER BY id ASC").all() as DbTemplate[];

  const workflowStages = db.prepare(
    `SELECT id, template_id, name, kind, connection_id,
            ${wsCols.has("max_concurrency") ? "max_concurrency" : "NULL"} AS max_concurrency,
            ${wsCols.has("concurrency_key") ? "concurrency_key" : "NULL"} AS concurrency_key,
            ${wsCols.has("resource_claims_json") ? "COALESCE(resource_claims_json, '[]')" : "'[]'"} AS resource_claims_json,
            ${wsCols.has("archived_at") ? "archived_at" : "NULL"} AS archived_at
     FROM workflow_stages
     WHERE ${wsCols.has("archived_at") ? "archived_at IS NULL" : "1=1"}
     ORDER BY template_id ASC, position ASC, id ASC`,
  ).all() as DbWorkflowStage[];

  const taskStages = db.prepare(
    `SELECT ts.id, ts.task_id, t.project_id, t.status AS task_status, t.workflow_state, t.template_id,
            ts.source_stage_id, ts.name, ts.kind, ts.connection_id,
            ${tsCols.has("max_concurrency") ? "ts.max_concurrency" : "NULL"} AS max_concurrency,
            ${tsCols.has("concurrency_key") ? "ts.concurrency_key" : "NULL"} AS concurrency_key,
            ${tsCols.has("host_weight") ? "ts.host_weight" : "NULL"} AS host_weight,
            ${tsCols.has("resource_claims_json") ? "COALESCE(ts.resource_claims_json, '[]')" : "'[]'"} AS resource_claims_json,
            ${tsCols.has("allow_agent_dispatch") ? "COALESCE(ts.allow_agent_dispatch, 0)" : "0"} AS allow_agent_dispatch,
            ${tsCols.has("archived_at") ? "ts.archived_at" : "NULL"} AS archived_at
     FROM task_stages ts
     JOIN tasks t ON t.id = ts.task_id
     WHERE ${tsCols.has("archived_at") ? "ts.archived_at IS NULL" : "1=1"}
     ORDER BY t.project_id ASC, ts.task_id ASC, ts.position ASC, ts.id ASC`,
  ).all() as DbTaskStage[];

  const connections = db.prepare(
    "SELECT id, name, url, transport, server_id FROM connections ORDER BY id ASC",
  ).all() as DbConnection[];

  const openRuns = db.prepare(
    `SELECT r.id, r.task_id, r.task_stage_id, t.project_id, t.template_id,
            ${taskCols.has("resource_template_id") ? "t.resource_template_id" : "NULL"} AS resource_template_id,
            t.workflow_state, r.status,
            r.connection_id, r.paseo_agent_id,
            ${runCols.has("spawn_nonce") ? "r.spawn_nonce" : "NULL"} AS spawn_nonce,
            ${runCols.has("unreconciled_nonce") ? "r.unreconciled_nonce" : "NULL"} AS unreconciled_nonce,
            ${runCols.has("auto_reject_parked") ? "COALESCE(r.auto_reject_parked, 0)" : "0"} AS auto_reject_parked
     FROM stage_runs r
     JOIN tasks t ON t.current_run_id = r.id
     WHERE t.status NOT IN ('done', 'closed')
       AND r.status IN ('starting', 'running', 'awaiting_delivery', 'waiting_human', 'waiting_timer')
     ORDER BY r.id ASC`,
  ).all() as DbOpenRun[];

  const projectById = new Map(projects.map((p) => [p.id, p]));
  const templateById = new Map(templates.map((t) => [t.id, t]));
  const wsById = new Map(workflowStages.map((s) => [s.id, s]));

  // Map templateId -> set of projects known to use it (default template or task binding).
  const projectsUsingTemplate = new Map<string, Set<string>>();
  for (const p of projects) {
    if (p.default_template_id) {
      const set = projectsUsingTemplate.get(p.default_template_id) ?? new Set<string>();
      set.add(p.id);
      projectsUsingTemplate.set(p.default_template_id, set);
    }
  }
  const taskTemplateLinks = db.prepare(
    "SELECT DISTINCT project_id, template_id FROM tasks WHERE template_id IS NOT NULL",
  ).all() as Array<{ project_id: string; template_id: string }>;
  for (const link of taskTemplateLinks) {
    const set = projectsUsingTemplate.get(link.template_id) ?? new Set<string>();
    set.add(link.project_id);
    projectsUsingTemplate.set(link.template_id, set);
  }

  const openTasksByProject = new Map<string, number>();
  const totalTasksByProject = new Map<string, number>();
  const taskCountRows = db.prepare(
    "SELECT project_id, COUNT(*) AS total, SUM(CASE WHEN status NOT IN ('done', 'closed') THEN 1 ELSE 0 END) AS open_cnt FROM tasks GROUP BY project_id",
  ).all() as Array<{ project_id: string; total: number; open_cnt: number }>;
  for (const row of taskCountRows) {
    totalTasksByProject.set(row.project_id, row.total);
    openTasksByProject.set(row.project_id, row.open_cnt ?? 0);
  }

  const sources: MigrationSourceItem[] = [];
  const conflicts: MigrationConflictItem[] = [];
  const suggestedPools: ResourceMigrationPoolSpec[] = [];
  const poolRefByKey = new Map<string, string>();
  let poolSeq = 0;
  const allocRef = (prefix: string): string => {
    poolSeq += 1;
    return `${prefix}_${poolSeq}`;
  };

  // 1. Project caps (`projects.max_concurrency > 0`)
  const cappedProjectIds = new Set<string>();
  for (const project of projects) {
    if (project.max_concurrency <= 0) continue;
    cappedProjectIds.add(project.id);
    const source = `project_cap:${project.id}`;
    sources.push({
      source,
      kind: "project_cap",
      projectId: project.id,
      projectName: project.name,
      projectArchived: project.archived_at !== null,
      legacyCapacity: project.max_concurrency,
      affectedOpenTasks: openTasksByProject.get(project.id) ?? 0,
      affectedTotalTasks: totalTasksByProject.get(project.id) ?? 0,
      suggestedAction: "confirm",
      suggestedPoolRef: null,
      requiresConfirmation: true,
      conflictCodes: ["unknown_project_cap_motive"],
    });
    conflicts.push({
      code: "unknown_project_cap_motive",
      source,
      message: `Project “${project.name}” has legacy max_concurrency=${project.max_concurrency}. Confirm whether it is an anti-overload cap (remove + configure host pools) or a real business quota (bind to a project pool).`,
      details: { projectId: project.id, legacyCapacity: project.max_concurrency },
    });
  }

  // 2. Explicit concurrency keys grouped by exact key -> per_project partitions
  type KeyPartitionData = {
    projectId: string;
    exactKey: string;
    capacities: Set<number>;
    openTaskIds: Set<string>;
    allTaskIds: Set<string>;
  };
  const keyPartitions = new Map<string, KeyPartitionData>();
  const keyToProjects = new Map<string, Set<string>>();

  const recordKeyPartition = (projectId: string, exactKey: string, cap: number, taskId?: string, isOpen?: boolean) => {
    const mapKey = `${projectId}\0${exactKey}`;
    const entry = keyPartitions.get(mapKey) ?? {
      projectId,
      exactKey,
      capacities: new Set<number>(),
      openTaskIds: new Set<string>(),
      allTaskIds: new Set<string>(),
    };
    entry.capacities.add(cap);
    if (taskId) {
      entry.allTaskIds.add(taskId);
      if (isOpen) entry.openTaskIds.add(taskId);
    }
    keyPartitions.set(mapKey, entry);
    const pSet = keyToProjects.get(exactKey) ?? new Set<string>();
    pSet.add(projectId);
    keyToProjects.set(exactKey, pSet);
  };

  for (const ts of taskStages) {
    const exactKey = trimExactKey(ts.concurrency_key);
    if (!exactKey) continue;
    const cap = ts.max_concurrency ?? 1;
    const isOpen = ts.task_status !== "done" && ts.task_status !== "closed";
    recordKeyPartition(ts.project_id, exactKey, cap, ts.task_id, isOpen);
  }

  // Workflow template stages with explicit concurrency_key
  const ambiguousTemplateKeys: Array<{ ws: DbWorkflowStage; exactKey: string; cap: number; projectIds: string[] }> = [];
  for (const ws of workflowStages) {
    const exactKey = trimExactKey(ws.concurrency_key);
    if (!exactKey) continue;
    const cap = ws.max_concurrency ?? 1;
    const matchedProjects = [...(projectsUsingTemplate.get(ws.template_id) ?? [])].sort();
    if (matchedProjects.length === 1) {
      recordKeyPartition(matchedProjects[0]!, exactKey, cap);
    } else {
      ambiguousTemplateKeys.push({ ws, exactKey, cap, projectIds: matchedProjects });
      if (!keyToProjects.has(exactKey)) keyToProjects.set(exactKey, new Set());
    }
  }

  // Build one suggested per_project stage pool per exact key
  for (const exactKey of [...keyToProjects.keys()].sort()) {
    const projectIds = [...(keyToProjects.get(exactKey) ?? [])].sort();
    const parts: ResourcePoolPartitionCapacity[] = [];
    let minCap = Number.POSITIVE_INFINITY;
    for (const projectId of projectIds) {
      const part = keyPartitions.get(`${projectId}\0${exactKey}`);
      if (!part) continue;
      const partMin = Math.min(...part.capacities);
      minCap = Math.min(minCap, partMin);
      parts.push({ projectId, capacity: partMin });
    }
    const defaultCap = Number.isFinite(minCap) ? minCap : 1;
    const nonDefaultParts = parts.filter((p) => p.capacity !== defaultCap);
    const poolRef = allocRef("pool_key");
    poolRefByKey.set(exactKey, poolRef);
    suggestedPools.push({
      poolRef,
      name: exactKey,
      scope: "per_project",
      targetId: null,
      capacity: defaultCap,
      release: "stage",
      ...(nonDefaultParts.length > 0 ? { partitionCapacities: nonDefaultParts } : {}),
    });
  }

  for (const entry of [...keyPartitions.values()].sort((a, b) =>
    a.projectId !== b.projectId ? (a.projectId < b.projectId ? -1 : 1) : (a.exactKey < b.exactKey ? -1 : 1),
  )) {
    const source = `key_scope:${entry.projectId}/${entry.exactKey}`;
    const caps = [...entry.capacities].sort((a, b) => a - b);
    const heterogeneous = caps.length > 1;
    const project = projectById.get(entry.projectId);
    const poolRef = poolRefByKey.get(entry.exactKey) ?? null;
    sources.push({
      source,
      kind: "key_scope",
      projectId: entry.projectId,
      projectName: project?.name ?? null,
      projectArchived: project?.archived_at !== null,
      concurrencyKey: entry.exactKey,
      legacyCapacity: caps[0]!,
      ...(heterogeneous ? { candidateCapacities: caps } : {}),
      affectedOpenTasks: entry.openTaskIds.size,
      affectedTotalTasks: entry.allTaskIds.size,
      suggestedAction: "bind",
      suggestedPoolRef: poolRef,
      requiresConfirmation: heterogeneous,
      conflictCodes: heterogeneous ? ["heterogeneous_partition_limit"] : [],
    });
    if (heterogeneous) {
      conflicts.push({
        code: "heterogeneous_partition_limit",
        source,
        message: `Key “${entry.exactKey}” in project “${project?.name ?? entry.projectId}” has heterogeneous legacy limits (${caps.join(", ")}). Confirm normalizing to the strictest limit (${caps[0]}).`,
        details: { projectId: entry.projectId, key: entry.exactKey, capacities: caps, recommendedCapacity: caps[0] },
      });
    }
  }

  for (const item of ambiguousTemplateKeys) {
    const source = `template_key:${item.ws.template_id}/${item.ws.id}/${item.exactKey}`;
    const tpl = templateById.get(item.ws.template_id);
    const poolRef = poolRefByKey.get(item.exactKey) ?? null;
    sources.push({
      source,
      kind: "template_key",
      projectId: null,
      projectName: null,
      templateId: item.ws.template_id,
      templateName: tpl?.name ?? null,
      stageId: item.ws.id,
      stageName: item.ws.name,
      concurrencyKey: item.exactKey,
      legacyCapacity: item.cap,
      affectedOpenTasks: 0,
      affectedTotalTasks: 0,
      suggestedAction: "bind",
      suggestedPoolRef: poolRef,
      requiresConfirmation: true,
      conflictCodes: ["ambiguous_template_key_scope"],
    });
    conflicts.push({
      code: "ambiguous_template_key_scope",
      source,
      message: `Template “${tpl?.name ?? item.ws.template_id}” stage “${item.ws.name}” uses concurrencyKey “${item.exactKey}” (limit ${item.cap}) across ${item.projectIds.length} projects. Confirm target per_project/global pool binding and partition capacities.`,
      details: { templateId: item.ws.template_id, stageId: item.ws.id, key: item.exactKey, projectIds: item.projectIds, legacyCapacity: item.cap },
    });
  }

  // 3. Anonymous stage caps (`max_concurrency != null` and empty `concurrency_key`)
  type AnonBucket = {
    sourceStageId: string;
    templateId: string;
    stageName: string;
    capacitiesByProject: Map<string, Set<number>>;
    templateCapacity: number | null;
    openTaskIds: Set<string>;
    allTaskIds: Set<string>;
  };
  const anonBySourceStage = new Map<string, AnonBucket>();
  for (const ws of workflowStages) {
    if (trimExactKey(ws.concurrency_key) || ws.max_concurrency == null) continue;
    anonBySourceStage.set(ws.id, {
      sourceStageId: ws.id,
      templateId: ws.template_id,
      stageName: ws.name,
      capacitiesByProject: new Map(),
      templateCapacity: ws.max_concurrency,
      openTaskIds: new Set(),
      allTaskIds: new Set(),
    });
  }

  const orphanTaskStages: DbTaskStage[] = [];
  for (const ts of taskStages) {
    if (trimExactKey(ts.concurrency_key) || ts.max_concurrency == null) continue;
    const isOpen = ts.task_status !== "done" && ts.task_status !== "closed";
    if (ts.source_stage_id && (anonBySourceStage.has(ts.source_stage_id) || wsById.has(ts.source_stage_id))) {
      const ws = wsById.get(ts.source_stage_id);
      const bucket = anonBySourceStage.get(ts.source_stage_id) ?? {
        sourceStageId: ts.source_stage_id,
        templateId: ws?.template_id ?? ts.template_id ?? "",
        stageName: ws?.name ?? ts.name,
        capacitiesByProject: new Map(),
        templateCapacity: ws?.max_concurrency ?? null,
        openTaskIds: new Set(),
        allTaskIds: new Set(),
      };
      const caps = bucket.capacitiesByProject.get(ts.project_id) ?? new Set<number>();
      caps.add(ts.max_concurrency);
      bucket.capacitiesByProject.set(ts.project_id, caps);
      bucket.allTaskIds.add(ts.task_id);
      if (isOpen) bucket.openTaskIds.add(ts.task_id);
      anonBySourceStage.set(ts.source_stage_id, bucket);
    } else {
      orphanTaskStages.push(ts);
    }
  }

  for (const bucket of [...anonBySourceStage.values()].sort((a, b) => (a.sourceStageId < b.sourceStageId ? -1 : 1))) {
    const source = `stage_cap:${bucket.sourceStageId}`;
    const tpl = templateById.get(bucket.templateId);
    const allCaps = new Set<number>();
    if (bucket.templateCapacity != null) allCaps.add(bucket.templateCapacity);
    let heterogeneous = false;
    const parts: ResourcePoolPartitionCapacity[] = [];
    for (const [projectId, caps] of [...bucket.capacitiesByProject.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const effectiveCaps = new Set(caps);
      if (bucket.templateCapacity != null) effectiveCaps.add(bucket.templateCapacity);
      for (const c of effectiveCaps) allCaps.add(c);
      if (effectiveCaps.size > 1) heterogeneous = true;
      const minP = Math.min(...effectiveCaps);
      parts.push({ projectId, capacity: minP });
    }
    const defaultCap = bucket.templateCapacity ?? Math.min(...allCaps);
    const nonDefaultParts = parts.filter((p) => p.capacity !== defaultCap);
    const poolRef = allocRef("pool_stage");
    suggestedPools.push({
      poolRef,
      name: `${tpl?.name ?? "Stage"} · ${bucket.stageName}`.slice(0, 80),
      scope: "per_project",
      targetId: null,
      capacity: defaultCap,
      release: "run",
      ...(nonDefaultParts.length > 0 ? { partitionCapacities: nonDefaultParts } : {}),
    });
    const sortedCaps = [...allCaps].sort((a, b) => a - b);
    sources.push({
      source,
      kind: "stage_cap",
      projectId: null,
      projectName: null,
      templateId: bucket.templateId || null,
      templateName: tpl?.name ?? null,
      stageId: bucket.sourceStageId,
      stageName: bucket.stageName,
      legacyCapacity: defaultCap,
      ...(sortedCaps.length > 1 ? { candidateCapacities: sortedCaps } : {}),
      affectedOpenTasks: bucket.openTaskIds.size,
      affectedTotalTasks: bucket.allTaskIds.size,
      suggestedAction: "bind",
      suggestedPoolRef: poolRef,
      requiresConfirmation: heterogeneous,
      conflictCodes: heterogeneous ? ["heterogeneous_stage_limit"] : [],
    });
    if (heterogeneous) {
      conflicts.push({
        code: "heterogeneous_stage_limit",
        source,
        message: `Anonymous stage bucket “${bucket.stageName}” has heterogeneous capacities within the same project (${sortedCaps.join(", ")}). Confirm normalizing to the strictest limit.`,
        details: { sourceStageId: bucket.sourceStageId, capacities: sortedCaps },
      });
    }
  }

  for (const ts of orphanTaskStages) {
    const source = `stage_cap_orphan:${ts.id}`;
    const project = projectById.get(ts.project_id);
    const isOpen = ts.task_status !== "done" && ts.task_status !== "closed";
    sources.push({
      source,
      kind: "stage_cap_orphan",
      projectId: ts.project_id,
      projectName: project?.name ?? null,
      projectArchived: project?.archived_at !== null,
      stageId: ts.id,
      stageName: ts.name,
      legacyCapacity: ts.max_concurrency!,
      affectedOpenTasks: isOpen ? 1 : 0,
      affectedTotalTasks: 1,
      suggestedAction: isOpen ? "bind" : "remove",
      suggestedPoolRef: null,
      requiresConfirmation: true,
      conflictCodes: [],
    });
  }

  // 4. Affected hosts when removing project_cap:
  //    project default host, project default & task-bound template stage hosts,
  //    task_stages hosts, openRuns hosts, and historical reused agent/workspace hosts on open tasks.
  const templatesByProject = new Map<string, Set<string>>();
  for (const p of projects) {
    if (p.default_template_id) {
      const set = templatesByProject.get(p.id) ?? new Set<string>();
      set.add(p.default_template_id);
      templatesByProject.set(p.id, set);
    }
  }
  for (const link of taskTemplateLinks) {
    const set = templatesByProject.get(link.project_id) ?? new Set<string>();
    set.add(link.template_id);
    templatesByProject.set(link.project_id, set);
  }
  const historicalReuseRows = db.prepare(
    `SELECT DISTINCT t.project_id, r.connection_id
     FROM stage_runs r
     JOIN tasks t ON t.id = r.task_id
     WHERE t.status NOT IN ('done', 'closed')
       AND r.connection_id IS NOT NULL
       AND (r.paseo_agent_id IS NOT NULL${runCols.has("paseo_workspace_id") ? " OR r.paseo_workspace_id IS NOT NULL" : ""})
     ORDER BY t.project_id ASC, r.connection_id ASC`,
  ).all() as Array<{ project_id: string; connection_id: string }>;
  const historicalHostsByProject = new Map<string, Set<string>>();
  for (const row of historicalReuseRows) {
    const set = historicalHostsByProject.get(row.project_id) ?? new Set<string>();
    set.add(row.connection_id);
    historicalHostsByProject.set(row.project_id, set);
  }

  const hostReasonMap = new Map<string, Set<string>>();
  const addHostReason = (connectionId: string | null | undefined, source: string) => {
    if (!connectionId) return;
    const set = hostReasonMap.get(connectionId) ?? new Set<string>();
    set.add(source);
    hostReasonMap.set(connectionId, set);
  };
  for (const projectId of cappedProjectIds) {
    const src = `project_cap:${projectId}`;
    const project = projectById.get(projectId);
    addHostReason(project?.default_connection_id, src);
    const projectTemplates = templatesByProject.get(projectId);
    if (projectTemplates && projectTemplates.size > 0) {
      for (const ws of workflowStages) {
        if (projectTemplates.has(ws.template_id)) addHostReason(ws.connection_id, src);
      }
    }
    for (const ts of taskStages) {
      if (ts.project_id === projectId) addHostReason(ts.connection_id, src);
    }
    for (const run of openRuns) {
      if (run.project_id === projectId) addHostReason(run.connection_id, src);
    }
    for (const histConnId of historicalHostsByProject.get(projectId) ?? []) {
      addHostReason(histConnId, src);
    }
  }

  const connById = new Map(connections.map((c) => [c.id, c]));
  const serverIdByConn = new Map<string, string | null>();
  const connsByServerId = new Map<string, string[]>();
  for (const c of connections) {
    const sid = resolveServerId({ url: c.url, transport: c.transport, server_id: c.server_id });
    serverIdByConn.set(c.id, sid);
    if (sid) {
      const list = connsByServerId.get(sid) ?? [];
      list.push(c.id);
      connsByServerId.set(sid, list);
    }
  }

  const hostGroups = new Map<string, { anchorId: string; allIds: Set<string>; reasons: Set<string>; serverId: string | null }>();
  for (const [cid, reasons] of [...hostReasonMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const sid = serverIdByConn.get(cid) ?? null;
    const groupKey = sid ? `srv:${sid}` : `con:${cid}`;
    const existing = hostGroups.get(groupKey);
    const aliases = sid ? (connsByServerId.get(sid) ?? [cid]) : [cid];
    if (!existing) {
      const sortedAliases = [...new Set([cid, ...aliases])].sort();
      hostGroups.set(groupKey, {
        anchorId: sortedAliases[0]!,
        allIds: new Set(sortedAliases),
        reasons: new Set(reasons),
        serverId: sid,
      });
    } else {
      for (const a of aliases) existing.allIds.add(a);
      for (const r of reasons) existing.reasons.add(r);
    }
  }

  const hosts: MigrationHostRequirement[] = [...hostGroups.values()]
    .sort((a, b) => (a.anchorId < b.anchorId ? -1 : 1))
    .map((group) => ({
      connectionId: group.anchorId,
      connectionName: connById.get(group.anchorId)?.name ?? group.anchorId,
      serverId: group.serverId,
      aliasConnectionIds: [...group.allIds].sort(),
      requiredBecauseSources: [...group.reasons].sort(),
      suggestedCapacity: 6,
    }));

  // 5. In-flight unreconciled creation check (blocking if unbound spawn cannot determine ownership)
  for (const run of openRuns) {
    if (
      run.status === "starting"
      && !run.paseo_agent_id
      && run.spawn_nonce
      && run.unreconciled_nonce === run.spawn_nonce
    ) {
      conflicts.push({
        code: "unreconciled_inflight_creation",
        source: `run:${run.id}`,
        message: `Task ${run.task_id} run ${run.id} has an unreconciled in-flight creation (${run.spawn_nonce}). Reconcile it before cutting over.`,
        details: { taskId: run.task_id, runId: run.id },
      });
    }
  }

  // 6. Task wait / hold diff for open tasks (IDs/states only — zero prompts/secrets)
  const taskDiffs: MigrationTaskDiff[] = [];
  const openTasks = db.prepare(
    `SELECT t.id, t.project_id, t.workflow_state, t.current_stage_id, r.status AS run_status
     FROM tasks t
     LEFT JOIN stage_runs r ON r.id = t.current_run_id
     WHERE t.status NOT IN ('done', 'closed')
       AND (t.workflow_state IN ('running', 'awaiting_delivery', 'waiting_slot', 'blocked') OR r.id IS NOT NULL)
     ORDER BY t.id ASC`,
  ).all() as Array<{ id: string; project_id: string; workflow_state: string; current_stage_id: string | null; run_status: string | null }>;

  const tsById = new Map(taskStages.map((s) => [s.id, s]));
  for (const task of openTasks) {
    const project = projectById.get(task.project_id);
    const stage = task.current_stage_id ? tsById.get(task.current_stage_id) ?? null : null;
    const legacyParts: string[] = [];
    const projected: string[] = [];
    if (project && project.max_concurrency > 0) {
      legacyParts.push(`project_cap=${project.max_concurrency}`);
      projected.push(`project_cap:${project.id} (pending decision)`);
    }
    const key = trimExactKey(stage?.concurrency_key);
    if (key) {
      legacyParts.push(`key:${key}=${stage?.max_concurrency ?? 1}`);
      projected.push(`per_project:${key} (stage)`);
    } else if (stage?.max_concurrency != null) {
      legacyParts.push(`stage_cap=${stage.max_concurrency}`);
      projected.push(stage.source_stage_id ? `stage_cap:${stage.source_stage_id} (run)` : `stage_cap_orphan:${stage.id}`);
    }
    if (legacyParts.length > 0) {
      taskDiffs.push({
        taskId: task.id,
        projectId: task.project_id,
        workflowState: task.workflow_state,
        runStatus: task.run_status,
        legacyLimitSummary: legacyParts.join(", "),
        projectedPools: projected,
      });
    }
  }

  // Anti-drift baseline fingerprint: ONLY configuration version, legacy sources, and affected hosts.
  // Explicitly excludes heartbeats, ordinary hold counts, and task updated_at/completed_at!
  const baselinePayload = {
    sourceVersion,
    sources: sources.map((s) => ({
      source: s.source,
      kind: s.kind,
      projectId: s.projectId,
      templateId: s.templateId ?? null,
      stageId: s.stageId ?? null,
      concurrencyKey: s.concurrencyKey ?? null,
      legacyCapacity: s.legacyCapacity,
      candidateCapacities: s.candidateCapacities ?? null,
    })),
    hosts: hosts.map((h) => ({
      connectionId: h.connectionId,
      serverId: h.serverId,
      aliasConnectionIds: h.aliasConnectionIds,
      requiredBecauseSources: h.requiredBecauseSources,
    })),
  };
  const baselineHash = createHash("sha256").update(JSON.stringify(baselinePayload)).digest("hex");

  return {
    alreadyMigrated,
    sourceVersion,
    existingPools,
    retiredPoolIds,
    projects,
    templates,
    workflowStages,
    taskStages,
    connections,
    openRuns,
    sources,
    conflicts,
    suggestedPools,
    hosts,
    projectsUsingTemplate,
    taskDiffs,
    baselineHash,
  };
}
