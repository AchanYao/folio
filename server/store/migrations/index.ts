import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { types as utilTypes } from "node:util";
import type Database from "better-sqlite3";
import { applyBaseSchema } from "./001-base-schema.js";
import { ensureConnectionColumns, ensureWorkflowColumns } from "./002-connection-and-workflow-columns.js";
import {
  archiveOpenBlockers,
  backfillLegacyModelCandidates,
  dropAllowAgentRejectColumn,
  ensureCommentAndTaskStatusMigrations,
  migrateClientTokens,
  migrateRejectBudget,
  migrateSchedulingPolicy,
} from "./003-comments-tasks-and-legacy-migrations.js";
import {
  convergeOpenStageRuns,
  ensurePostRebuildStageRunIndexes,
  rebuildLegacyStageChecks,
} from "./004-post-tx-stage-rebuild-and-converge.js";
import { ensureExternalEventSummary } from "./005-external-event-summary.js";
import { ensureOutageDeliveryBlockedColumn } from "./006-outage-delivery-blocked.js";
import { ensureRuntimeInterruptedColumns } from "./007-runtime-interrupted-recovery.js";
import { ensureTaskDispatchColumns } from "./008-task-dispatch.js";
import { ensureCommentSemantics } from "./009-comment-semantics.js";
import { ensureStageContextDedupColumns } from "./010-stage-context-dedup.js";
import { ensureProjectDirectRunColumns } from "./011-project-direct-run.js";
import { ensureConnectionSystemPromptColumn } from "./012-connection-system-prompt.js";
import { ensurePaseoWorkspaceLabelStateTable } from "./013-paseo-workspace-labels.js";
import { ensureOutboundWebhookTables } from "./014-outbound-webhooks.js";
import { ensureTemplateAndProjectVersionColumns } from "./015-template-project-version.js";
import { ensureTaskTypes } from "./016-task-types.js";
import { ensureCommentMediaAnnotationsAndRefs } from "./017-comment-media-annotations-refs.js";
import { ensureProjectArchiveAndInsightsIndexes } from "./018-project-archive-and-insights-indexes.js";
import { ensureRoles } from "./019-roles.js";
import { ensureReviewBriefTables } from "./020-review-briefs.js";
import { ensurePaseoWorkspaceLabelDynamicSlotsAndTitleState } from "./021-paseo-workspace-labels-rules-and-titles.js";
import type { IncrementalMigrationMode, LoadedIncrementalMigration } from "./types.js";

export type { IncrementalMigration, IncrementalMigrationMode, LoadedIncrementalMigration } from "./types.js";

const DEFAULT_MIGRATIONS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INFRA_FILES = new Set(["index.ts", "helpers.ts", "types.ts"]);
const TIMESTAMPED_MIGRATION_RE = /^(\d{14})-([a-z0-9]+(?:-[a-z0-9]+)*)\.ts$/;
const LEGACY_SEQUENTIAL_RE = /^\d{3}-/;
const VALID_MODES = new Set<IncrementalMigrationMode>(["transactional", "outside_transaction"]);

/** Historical sequential migration watermark frozen at 001-021. Never add 022+ files. */
export const FROZEN_MIGRATION_FILES: ReadonlySet<string> = new Set([
  "001-base-schema.ts",
  "002-connection-and-workflow-columns.ts",
  "003-comments-tasks-and-legacy-migrations.ts",
  "004-post-tx-stage-rebuild-and-converge.ts",
  "005-external-event-summary.ts",
  "006-outage-delivery-blocked.ts",
  "007-runtime-interrupted-recovery.ts",
  "008-task-dispatch.ts",
  "009-comment-semantics.ts",
  "010-stage-context-dedup.ts",
  "011-project-direct-run.ts",
  "012-connection-system-prompt.ts",
  "013-paseo-workspace-labels.ts",
  "014-outbound-webhooks.ts",
  "015-template-project-version.ts",
  "016-task-types.ts",
  "017-comment-media-annotations-refs.ts",
  "018-project-archive-and-insights-indexes.ts",
  "019-roles.ts",
  "020-review-briefs.ts",
  "021-paseo-workspace-labels-rules-and-titles.ts",
]);

const LEGACY_INCREMENTAL_MIGRATIONS: readonly LoadedIncrementalMigration[] = [
  legacyMigration("005-external-event-summary", ensureExternalEventSummary),
  legacyMigration("006-outage-delivery-blocked", ensureOutageDeliveryBlockedColumn),
  legacyMigration("007-runtime-interrupted-recovery", ensureRuntimeInterruptedColumns),
  legacyMigration("008-task-dispatch", ensureTaskDispatchColumns),
  legacyMigration("009-comment-semantics", ensureCommentSemantics),
  legacyMigration("010-stage-context-dedup", ensureStageContextDedupColumns),
  legacyMigration("011-project-direct-run", ensureProjectDirectRunColumns),
  legacyMigration("012-connection-system-prompt", ensureConnectionSystemPromptColumn),
  legacyMigration("013-paseo-workspace-labels", ensurePaseoWorkspaceLabelStateTable),
  legacyMigration("014-outbound-webhooks", ensureOutboundWebhookTables),
  legacyMigration("015-template-project-version", ensureTemplateAndProjectVersionColumns),
  legacyMigration("016-task-types", ensureTaskTypes),
  legacyMigration("017-comment-media-annotations-refs", ensureCommentMediaAnnotationsAndRefs),
  legacyMigration("018-project-archive-and-insights-indexes", ensureProjectArchiveAndInsightsIndexes),
  legacyMigration("019-roles", ensureRoles),
  legacyMigration("020-review-briefs", ensureReviewBriefTables),
  legacyMigration("021-paseo-workspace-labels-rules-and-titles", ensurePaseoWorkspaceLabelDynamicSlotsAndTitleState),
];

type TsxRequire = (id: string, fromFile: string | URL) => unknown;

let cachedDefaultMigrations: LoadedIncrementalMigration[] | null = null;
let cachedTsxRequire: TsxRequire | null = null;

function legacyMigration(id: string, up: (db: Database.Database) => void): LoadedIncrementalMigration {
  return { id, file: `${id}.ts`, mode: "transactional", up };
}

function byCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isValidUtcTimestamp(stamp: string): boolean {
  const year = Number(stamp.slice(0, 4));
  const month = Number(stamp.slice(4, 6));
  const day = Number(stamp.slice(6, 8));
  const hour = Number(stamp.slice(8, 10));
  const minute = Number(stamp.slice(10, 12));
  const second = Number(stamp.slice(12, 14));
  if (year < 2026 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function getTsxRequire(): TsxRequire {
  if (cachedTsxRequire) return cachedTsxRequire;
  const nodeRequire = createRequire(import.meta.url);
  const tsxApi = nodeRequire("tsx/cjs/api") as { require: TsxRequire };
  cachedTsxRequire = tsxApi.require;
  return cachedTsxRequire;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function assertSyncMigrationFunction(label: string, fn: unknown): asserts fn is (db: Database.Database) => void {
  if (typeof fn !== "function") {
    throw new Error(`Invalid migration module "${label}": migration.up must be a function.`);
  }
  if (utilTypes.isAsyncFunction(fn)) {
    throw new Error(`Invalid migration module "${label}": migration.up must be synchronous (async functions are not allowed).`);
  }
}

function runSyncMigration(migration: LoadedIncrementalMigration, db: Database.Database): void {
  const result: unknown = migration.up(db);
  if (isThenable(result)) {
    if (result instanceof Promise) {
      result.catch(() => {});
    }
    throw new Error(
      `Migration "${migration.id}" returned a Promise or thenable. Migrations must be synchronous.`,
    );
  }
}

function validateLoadedMigration(file: string, mod: unknown): LoadedIncrementalMigration {
  const stem = file.slice(0, -3);
  if (typeof mod !== "object" || mod === null) {
    throw new Error(`Invalid migration module "${file}": expected an object exporting "export const migration: IncrementalMigration".`);
  }
  const exported = (mod as Record<string, unknown>).migration;
  if (typeof exported !== "object" || exported === null || Array.isArray(exported)) {
    throw new Error(`Invalid migration module "${file}": must export const migration: IncrementalMigration.`);
  }
  const record = exported as Record<string, unknown>;
  assertSyncMigrationFunction(file, record.up);
  if (record.id !== undefined && record.id !== stem) {
    throw new Error(`Invalid migration module "${file}": migration.id (${String(record.id)}) must match file stem "${stem}".`);
  }
  const mode = record.mode === undefined ? "transactional" : record.mode;
  if (typeof mode !== "string" || !VALID_MODES.has(mode as IncrementalMigrationMode)) {
    throw new Error(
      `Invalid migration module "${file}": migration.mode (${String(record.mode)}) must be "transactional" or "outside_transaction".`,
    );
  }
  return {
    id: stem,
    file,
    mode: mode as IncrementalMigrationMode,
    up: record.up,
  };
}

/**
 * Synchronously discovers, validates, and loads timestamped incremental migrations
 * (`YYYYMMDDHHMMSS-<slug>.ts`) in strict ASCII code-point order.
 *
 * Results for the default migrations directory are cached once per process;
 * passing an explicit `dir` bypasses the cache for isolated testing.
 */
export function loadIncrementalMigrations(dir?: string): LoadedIncrementalMigration[] {
  const useCache = dir === undefined;
  if (useCache && cachedDefaultMigrations !== null) return [...cachedDefaultMigrations];

  const targetDir = useCache ? DEFAULT_MIGRATIONS_DIR : path.resolve(dir);
  const entries = readdirSync(targetDir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
  const files: string[] = [];

  for (const entry of entries) {
    const name = entry.name;
    if (name === ".DS_Store") continue;
    if (entry.isDirectory()) {
      throw new Error(
        `Unexpected directory "${name}" in migrations directory "${targetDir}". Only flat migration files matching YYYYMMDDHHMMSS-<slug>.ts are allowed.`,
      );
    }
    if (INFRA_FILES.has(name) || FROZEN_MIGRATION_FILES.has(name)) continue;
    if (LEGACY_SEQUENTIAL_RE.test(name)) {
      throw new Error(
        `Unexpected migration file "${name}": sequential numbering is frozen at 021. Use a UTC timestamp filename matching YYYYMMDDHHMMSS-<slug>.ts.`,
      );
    }
    const match = TIMESTAMPED_MIGRATION_RE.exec(name);
    if (!match) {
      throw new Error(
        `Unexpected file "${name}" in migrations directory "${targetDir}". New migrations must match YYYYMMDDHHMMSS-<slug>.ts.`,
      );
    }
    if (!isValidUtcTimestamp(match[1]!)) {
      throw new Error(
        `Invalid UTC timestamp in migration filename "${name}". Expected YYYYMMDDHHMMSS with year >= 2026 and valid calendar date/time.`,
      );
    }
    files.push(name);
  }

  if (files.length === 0) {
    if (useCache) cachedDefaultMigrations = [];
    return [];
  }

  const tsxRequire = getTsxRequire();
  const loaded = files.map((file) => {
    const fullPath = path.join(targetDir, file);
    const mod = tsxRequire(fullPath, import.meta.url);
    return validateLoadedMigration(file, mod);
  });

  if (useCache) cachedDefaultMigrations = loaded;
  return [...loaded];
}

/**
 * Runs Phase B incremental migrations, batching adjacent transactional migrations
 * into a single SQLite transaction and enforcing `foreign_keys === 1` after every
 * `outside_transaction` migration.
 */
export function applyIncrementalMigrations(
  db: Database.Database,
  migrations: readonly LoadedIncrementalMigration[],
): void {
  // Reject async functions upfront before starting any transaction or executing any SQL.
  for (const migration of migrations) {
    assertSyncMigrationFunction(migration.id, migration.up);
  }

  let batch: LoadedIncrementalMigration[] = [];
  const flushBatch = () => {
    if (batch.length === 0) return;
    const current = batch;
    batch = [];
    db.transaction(() => {
      for (const migration of current) runSyncMigration(migration, db);
    })();
  };

  for (const migration of migrations) {
    if (migration.mode === "outside_transaction") {
      flushBatch();
      runSyncMigration(migration, db);
      if (db.pragma("foreign_keys", { simple: true }) !== 1) {
        throw new Error(
          `Migration "${migration.id}" ran with mode "outside_transaction" and did not restore PRAGMA foreign_keys = ON (expected 1).`,
        );
      }
      continue;
    }
    batch.push(migration);
  }
  flushBatch();
}

export function runMigrations(db: Database.Database, options: { schedulingSettingKey: string }): void {
  // Phase A: frozen legacy bootstrap (001-004).
  // Rebuild runs before Phase B so incremental migrations on stage tables are never overwritten.
  const applyBootstrap = db.transaction(() => {
    applyBaseSchema(db);
    ensureConnectionColumns(db);
    ensureWorkflowColumns(db);
    ensureCommentAndTaskStatusMigrations(db);
    migrateClientTokens(db);
    backfillLegacyModelCandidates(db);
    archiveOpenBlockers(db);
    dropAllowAgentRejectColumn(db);
    migrateRejectBudget(db);
    migrateSchedulingPolicy(db, options.schedulingSettingKey);
  });
  applyBootstrap();
  // foreign_keys cannot change inside a transaction, so the stage rebuild stays outside.
  rebuildLegacyStageChecks(db);
  ensurePostRebuildStageRunIndexes(db);

  // Phase B: frozen historical incremental migrations (005-021) + auto-discovered timestamped migrations.
  applyIncrementalMigrations(db, [...LEGACY_INCREMENTAL_MIGRATIONS, ...loadIncrementalMigrations()]);

  // Phase C: runtime convergence after schema is completely up to date.
  convergeOpenStageRuns(db);
}
