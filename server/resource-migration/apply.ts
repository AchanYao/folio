import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  canonicalizeResourceClaims,
  MAX_RESOURCE_POOLS,
  parseResourceClaimsJson,
  type ResourceClaimDto,
  type ResourcePoolDto,
} from "@shared/resource-pools.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import { runMigrations } from "../store/migrations/index.js";
import { RESOURCE_MIGRATION_SETTING_KEY, SCHEDULING_SETTING_KEY } from "../store/settings.js";
import { computePlanToken, evaluateManifestAgainstScan, findCorruptClaimConflicts } from "./evaluate.js";
import { scanLegacyDatabase, type LegacyScanSnapshot } from "./inspect.js";
import type {
  BackupVerificationResult,
  ResourceMigrationApplyResult,
  ResourceMigrationManifest,
} from "./types.js";

export type ApplyResourceMigrationOptions = {
  dbPath: string;
  manifest?: ResourceMigrationManifest | null;
  backupPath: string;
  createBackup?: boolean;
  attachmentsDir?: string;
  now?: string;
  /** Test-only hook to verify atomic rollback on transaction failure. */
  _injectFailureAfterWrite?: boolean;
};

/**
 * Mandatory pre-write verification gate: opens the backup independently read-only,
 * checks SQLite integrity, foreign-key integrity, SHA-256 digest, baseline match,
 * and optional attachment directory readability.
 */
export function verifyResourceMigrationBackup(options: {
  backupPath: string;
  expectedBaselineHash: string;
  attachmentsDir?: string;
}): BackupVerificationResult {
  const { backupPath, expectedBaselineHash, attachmentsDir } = options;
  if (!backupPath || !existsSync(backupPath)) {
    throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
      reason: "Backup file does not exist.",
    });
  }
  let stat;
  try {
    stat = statSync(backupPath);
  } catch {
    throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
      reason: "Backup file is unreadable.",
    });
  }
  if (!stat.isFile() || stat.size === 0) {
    throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
      reason: "Backup file is empty or not a regular file.",
    });
  }

  let sha256: string;
  try {
    sha256 = createHash("sha256").update(readFileSync(backupPath)).digest("hex");
  } catch {
    throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
      reason: "Failed to hash backup file.",
    });
  }

  let backupDb: Database.Database | null = null;
  try {
    backupDb = new Database(backupPath, { readonly: true, fileMustExist: true });
    const integrity = backupDb.pragma("integrity_check") as Array<{ integrity_check: string }>;
    if (!integrity.length || integrity.some((row) => row.integrity_check !== "ok")) {
      throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
        reason: "SQLite integrity_check failed on backup.",
      });
    }
    const fkIssues = backupDb.pragma("foreign_key_check") as unknown[];
    if (fkIssues.length > 0) {
      throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
        reason: `SQLite foreign_key_check found ${fkIssues.length} issue(s) on backup.`,
      });
    }
    const backupScan = scanLegacyDatabase(backupDb);
    if (backupScan.baselineHash !== expectedBaselineHash) {
      throw httpError(409, "resource_migration_stale", "resource.migration_backup_invalid", {
        reason: "Backup baseline fingerprint does not match the current database.",
      });
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error.code === "resource_migration_required" || error.code === "resource_migration_stale")) {
      throw error;
    }
    throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
      reason: error instanceof Error ? error.message : "Failed to open backup SQLite database.",
    });
  } finally {
    backupDb?.close();
  }

  let attachmentsVerified = false;
  if (attachmentsDir) {
    try {
      const aStat = statSync(attachmentsDir);
      if (!aStat.isDirectory()) throw new Error("not a directory");
      accessSync(attachmentsDir, constants.R_OK);
      attachmentsVerified = true;
    } catch {
      throw httpError(409, "resource_migration_required", "resource.migration_backup_invalid", {
        reason: "Attachments directory is missing or unreadable.",
      });
    }
  }

  return {
    ok: true,
    backupPath,
    sha256,
    baselineHash: expectedBaselineHash,
    attachmentsVerified,
  };
}

export async function applyResourceMigration(
  options: ApplyResourceMigrationOptions,
): Promise<ResourceMigrationApplyResult> {
  const now = options.now ?? new Date().toISOString();

  // Read-only pre-flight check before any write or backup creation.
  const preDb = new Database(options.dbPath, { readonly: true, fileMustExist: true });
  let preScan: LegacyScanSnapshot;
  try {
    preScan = scanLegacyDatabase(preDb);
  } finally {
    preDb.close();
  }

  if (preScan.alreadyMigrated) {
    return {
      status: "already_migrated",
      planToken: null,
      backupSha256: null,
      createdPools: [],
      updatedWorkflowStages: 0,
      updatedTaskStages: 0,
      updatedTasks: 0,
      clearedProjects: 0,
      completedAt: now,
    };
  }

  if (findCorruptClaimConflicts(preScan).length > 0) {
    throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
  }

  // Clean database with zero legacy concurrency limits: no manifest needed, auto-complete transparently.
  if (preScan.sources.length === 0) {
    const db = new Database(options.dbPath);
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("foreign_keys = ON");
      runMigrations(db, { schedulingSettingKey: SCHEDULING_SETTING_KEY });
      db.transaction(() => {
        const existingMarker = db.prepare("SELECT value FROM settings WHERE key = ?").get(RESOURCE_MIGRATION_SETTING_KEY);
        if (existingMarker) return;
        const claimRows = [
          ...(db.prepare("SELECT resource_claims_json FROM workflow_stages WHERE archived_at IS NULL").all() as Array<{ resource_claims_json: string | null }>),
          ...(db.prepare("SELECT resource_claims_json FROM task_stages WHERE archived_at IS NULL").all() as Array<{ resource_claims_json: string | null }>),
        ];
        for (const row of claimRows) {
          if (!parseResourceClaimsJson(row.resource_claims_json).ok) {
            throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
          }
        }
        db.prepare("UPDATE tasks SET slot_wait_seq = 1 WHERE workflow_state = 'waiting_slot' AND slot_wait_seq IS NULL").run();
        db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").run(
          RESOURCE_MIGRATION_SETTING_KEY,
          JSON.stringify({ version: 1, mode: "auto_empty", completedAt: now }),
        );
      })();
    } finally {
      db.close();
    }
    return {
      status: "auto_empty",
      planToken: null,
      backupSha256: null,
      createdPools: [],
      updatedWorkflowStages: 0,
      updatedTaskStages: 0,
      updatedTasks: 0,
      clearedProjects: 0,
      completedAt: now,
    };
  }

  const manifest = options.manifest;
  if (!manifest) {
    throw httpError(409, "resource_migration_required", "resource.migration_required");
  }

  validateManifestAgainstScan(preScan, manifest);

  // Create consistent SQLite backup if requested, then enforce mandatory read-only backup verification gate.
  if (options.createBackup) {
    mkdirSync(path.dirname(options.backupPath), { recursive: true });
    const srcDb = new Database(options.dbPath, { readonly: true, fileMustExist: true });
    try {
      await srcDb.backup(options.backupPath);
    } finally {
      srcDb.close();
    }
  }

  const verifiedBackup = verifyResourceMigrationBackup({
    backupPath: options.backupPath,
    expectedBaselineHash: preScan.baselineHash,
    attachmentsDir: options.attachmentsDir,
  });

  // Open live database for atomic single-transaction cutover.
  const db = new Database(options.dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    runMigrations(db, { schedulingSettingKey: SCHEDULING_SETTING_KEY });

    const outcome = db.transaction((): ResourceMigrationApplyResult => {
      const liveScan = scanLegacyDatabase(db);
      if (liveScan.alreadyMigrated) {
        return {
          status: "already_migrated",
          planToken: null,
          backupSha256: verifiedBackup.sha256,
          createdPools: [],
          updatedWorkflowStages: 0,
          updatedTaskStages: 0,
          updatedTasks: 0,
          clearedProjects: 0,
          completedAt: now,
        };
      }
      if (liveScan.baselineHash !== preScan.baselineHash) {
        throw httpError(409, "resource_migration_stale", "resource.migration_stale");
      }
      validateManifestAgainstScan(liveScan, manifest);

      // Read current scheduling config to preserve schedulingPolicy and existing pools (if any).
      const rawConfig = (db.prepare("SELECT value FROM settings WHERE key = ?").get(SCHEDULING_SETTING_KEY) as { value: string } | undefined)?.value;
      const parsedConfig = rawConfig ? (JSON.parse(rawConfig) as { schedulingPolicy?: string; resourcePools?: ResourcePoolDto[]; version?: number }) : {};
      const schedulingPolicy = parsedConfig.schedulingPolicy === "earlier_first" ? "earlier_first" : "continue_current";
      const existingPools: ResourcePoolDto[] = Array.isArray(parsedConfig.resourcePools) ? parsedConfig.resourcePools : [];
      const currentVersion = typeof parsedConfig.version === "number" && Number.isInteger(parsedConfig.version) ? parsedConfig.version : 0;

      const usedIds = new Set([...existingPools.map((p) => p.id), ...liveScan.retiredPoolIds]);
      const poolByRef = new Map<string, ResourcePoolDto>();
      const createdPools: ResourcePoolDto[] = [];

      for (const spec of manifest.pools ?? []) {
        let id: string;
        do {
          id = newId("rpl");
        } while (usedIds.has(id));
        usedIds.add(id);
        const pool: ResourcePoolDto = {
          id,
          name: spec.name.trim(),
          scope: spec.scope,
          targetId: spec.scope === "global" || spec.scope === "per_project" ? null : (spec.targetId ?? null),
          capacity: spec.capacity,
          release: spec.scope === "host" ? "run" : spec.release,
          ...(spec.scope === "per_project" && spec.partitionCapacities?.length
            ? {
                partitionCapacities: [...spec.partitionCapacities].sort((a, b) =>
                  a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0,
                ),
              }
            : {}),
        };
        poolByRef.set(spec.poolRef, pool);
        createdPools.push(pool);
      }

      const nextPools = [...existingPools, ...createdPools];
      if (nextPools.length > MAX_RESOURCE_POOLS) {
        throw httpError(400, "bad_field", "resource.pools_limit");
      }

      db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").run(
        SCHEDULING_SETTING_KEY,
        JSON.stringify({
          schedulingPolicy,
          resourcePools: nextPools,
          version: currentVersion + 1,
          updatedAt: now,
        }),
      );

      // Apply stage claims for bound sources
      const decisionBySource = new Map((manifest.decisions ?? []).map((d) => [d.source, d]));
      const wsClaimsToAdd = new Map<string, ResourceClaimDto[]>();
      const tsClaimsToAdd = new Map<string, ResourceClaimDto[]>();

      const addClaim = (map: Map<string, ResourceClaimDto[]>, stageId: string, poolId: string, cost = 1) => {
        const list = map.get(stageId) ?? [];
        if (!list.some((c) => c.poolId === poolId)) list.push({ poolId, cost });
        map.set(stageId, list);
      };

      const sourceMapping: Record<string, { action: string; poolId: string | null }> = {};
      for (const src of liveScan.sources) {
        const decision = decisionBySource.get(src.source)!;
        const pool = decision.action === "bind" && decision.poolRef ? poolByRef.get(decision.poolRef) ?? null : null;
        sourceMapping[src.source] = { action: decision.action, poolId: pool?.id ?? null };
        if (decision.action !== "bind" || !pool) continue;

        if (src.kind === "project_cap") {
          // Project-scoped pool matches automatically; no per-stage explicit claims needed.
          continue;
        }
        if (src.kind === "key_scope" && src.projectId && src.concurrencyKey) {
          for (const ts of liveScan.taskStages) {
            if (ts.project_id === src.projectId && ts.concurrency_key?.trim() === src.concurrencyKey) {
              addClaim(tsClaimsToAdd, ts.id, pool.id, 1);
            }
          }
          // Also bind template stages folded into this key_scope (uniquely used by this project).
          for (const ws of liveScan.workflowStages) {
            const users = liveScan.projectsUsingTemplate.get(ws.template_id);
            if (users?.size === 1 && users.has(src.projectId) && ws.concurrency_key?.trim() === src.concurrencyKey) {
              addClaim(wsClaimsToAdd, ws.id, pool.id, 1);
            }
          }
          continue;
        }
        if (src.kind === "template_key" && src.stageId) {
          addClaim(wsClaimsToAdd, src.stageId, pool.id, 1);
          continue;
        }
        if (src.kind === "stage_cap" && src.stageId) {
          const ws = liveScan.workflowStages.find((w) => w.id === src.stageId);
          if (ws && !ws.concurrency_key?.trim() && ws.max_concurrency != null) {
            addClaim(wsClaimsToAdd, src.stageId, pool.id, 1);
          }
          for (const ts of liveScan.taskStages) {
            if (ts.source_stage_id === src.stageId && !ts.concurrency_key?.trim() && ts.max_concurrency != null) {
              addClaim(tsClaimsToAdd, ts.id, pool.id, 1);
            }
          }
          continue;
        }
        if (src.kind === "stage_cap_orphan" && src.stageId) {
          addClaim(tsClaimsToAdd, src.stageId, pool.id, 1);
        }
      }

      // Persist workflow_stages claims (fail-closed on corrupt existing JSON)
      let updatedWorkflowStages = 0;
      const updateWs = db.prepare("UPDATE workflow_stages SET resource_claims_json = ? WHERE id = ?");
      const readWsClaims = db.prepare("SELECT resource_claims_json FROM workflow_stages WHERE id = ?");
      for (const [stageId, added] of wsClaimsToAdd) {
        const existingRow = readWsClaims.get(stageId) as { resource_claims_json?: string } | undefined;
        const parsed = parseResourceClaimsJson(existingRow?.resource_claims_json ?? "[]");
        if (!parsed.ok) {
          throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
        }
        const merged = mergeClaims(parsed.claims, added);
        updateWs.run(JSON.stringify(merged), stageId);
        updatedWorkflowStages += 1;
      }

      // Persist task_stages claims (fail-closed on corrupt existing JSON)
      let updatedTaskStages = 0;
      const updateTs = db.prepare("UPDATE task_stages SET resource_claims_json = ? WHERE id = ?");
      const readTsClaims = db.prepare("SELECT resource_claims_json FROM task_stages WHERE id = ?");
      for (const [stageId, added] of tsClaimsToAdd) {
        const existingRow = readTsClaims.get(stageId) as { resource_claims_json?: string } | undefined;
        const parsed = parseResourceClaimsJson(existingRow?.resource_claims_json ?? "[]");
        if (!parsed.ok) {
          throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
        }
        const merged = mergeClaims(parsed.claims, added);
        updateTs.run(JSON.stringify(merged), stageId);
        updatedTaskStages += 1;
      }

      // Backfill task resource_template_id & waiting_slot batch sequence
      const backfilledTpl = db.prepare(
        "UPDATE tasks SET resource_template_id = template_id WHERE template_id IS NOT NULL AND resource_template_id IS NULL AND EXISTS (SELECT 1 FROM task_stages WHERE task_id = tasks.id AND archived_at IS NULL)",
      ).run().changes;
      const backfilledWait = db.prepare(
        "UPDATE tasks SET slot_wait_seq = 1 WHERE workflow_state = 'waiting_slot' AND slot_wait_seq IS NULL",
      ).run().changes;

      // Clear legacy columns so they can never resurface
      const clearedProjects = db.prepare("UPDATE projects SET max_concurrency = 0 WHERE COALESCE(max_concurrency, 0) <> 0").run().changes;
      db.prepare("UPDATE workflow_stages SET max_concurrency = NULL, concurrency_key = NULL WHERE max_concurrency IS NOT NULL OR concurrency_key IS NOT NULL").run();
      db.prepare("UPDATE task_stages SET max_concurrency = NULL, concurrency_key = NULL WHERE max_concurrency IS NOT NULL OR concurrency_key IS NOT NULL").run();

      // Record unique completion marker
      db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)").run(
        RESOURCE_MIGRATION_SETTING_KEY,
        JSON.stringify({
          version: 1,
          mode: "applied",
          planToken: manifest.planToken,
          baselineHash: liveScan.baselineHash,
          backupSha256: verifiedBackup.sha256,
          sourceMapping,
          completedAt: now,
        }),
      );

      // Verify FK integrity inside the transaction before commit
      const fkIssues = db.pragma("foreign_key_check") as unknown[];
      if (fkIssues.length > 0) {
        throw httpError(500, "internal", "resource.migration_fk_failed");
      }

      if (options._injectFailureAfterWrite) {
        throw new Error("Injected resource migration rollback failure");
      }

      return {
        status: "applied",
        planToken: manifest.planToken,
        backupSha256: verifiedBackup.sha256,
        createdPools,
        updatedWorkflowStages,
        updatedTaskStages,
        updatedTasks: backfilledTpl + backfilledWait,
        clearedProjects,
        completedAt: now,
      };
    }).immediate();

    return outcome;
  } finally {
    db.close();
  }
}

function validateManifestAgainstScan(scan: LegacyScanSnapshot, manifest: ResourceMigrationManifest): void {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw httpError(400, "bad_field", "resource.migration_required");
  }
  if (
    (manifest.pools !== undefined && !Array.isArray(manifest.pools))
    || (manifest.decisions !== undefined && !Array.isArray(manifest.decisions))
    || (manifest.hosts !== undefined && !Array.isArray(manifest.hosts))
  ) {
    throw httpError(400, "bad_field", "resource.migration_required");
  }
  if (findCorruptClaimConflicts(scan).length > 0) {
    throw httpError(409, "resource_pool_missing", "resource.claim_corrupt");
  }
  if (manifest.sourceVersion !== scan.sourceVersion) {
    throw httpError(409, "resource_migration_stale", "resource.migration_stale");
  }
  const expectedToken = computePlanToken(scan, manifest);
  if (manifest.planToken !== expectedToken) {
    throw httpError(409, "resource_migration_stale", "resource.migration_stale");
  }

  // Blocking runtime conflicts (e.g. unreconciled in-flight creation) cannot be bypassed by manifest.
  if (scan.conflicts.some((c) => c.code === "unreconciled_inflight_creation")) {
    throw httpError(409, "resource_migration_required", "resource.migration_required");
  }

  const evalResult = evaluateManifestAgainstScan(scan, manifest);
  if (evalResult.firstApplyError) {
    throw evalResult.firstApplyError;
  }

  // Every scanned legacy source must have an explicit, valid decision (no wildcards or omissions).
  for (const src of scan.sources) {
    if (!evalResult.validSourceDecisions.has(src.source)) {
      throw httpError(409, "resource_migration_required", "resource.migration_required");
    }
  }

  // Every host affected by a removed project_cap must explicitly bind a host pool OR confirm unbounded=true.
  for (const host of scan.hosts) {
    const affectedByRemoval = host.requiredBecauseSources.some((src) => evalResult.removedProjectCaps.has(src));
    if (!affectedByRemoval) continue;
    if (!evalResult.validHostConnections.has(host.connectionId)) {
      throw httpError(409, "resource_migration_required", "resource.migration_required");
    }
  }

  // Projected in-flight over-budget holdings require explicit operator confirmation before cutover.
  if (evalResult.overBudgetConflicts.length > 0 && manifest.confirmOverBudget !== true) {
    throw httpError(409, "resource_migration_required", "resource.migration_required");
  }
}

function mergeClaims(existing: readonly ResourceClaimDto[], added: readonly ResourceClaimDto[]): ResourceClaimDto[] {
  const byPool = new Map<string, number>();
  for (const c of existing) byPool.set(c.poolId, c.cost);
  for (const c of added) byPool.set(c.poolId, Math.max(byPool.get(c.poolId) ?? 0, c.cost));
  return canonicalizeResourceClaims([...byPool.entries()].map(([poolId, cost]) => ({ poolId, cost })));
}
