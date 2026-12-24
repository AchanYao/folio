import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { applyIncrementalMigrations, loadIncrementalMigrations } from "../server/store/migrations/index.js";
import {
  assertSchemaContractsMatch,
  byCodePoint,
  formatTableContract,
  listUserIndexesForTable,
} from "./db-schema-contract.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_MIGRATIONS = path.join(REPO_ROOT, "server", "store", "migrations");
const SRC_CONTRACTS = path.join(REPO_ROOT, "tests", "contracts", "db-schema");

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function writeContractsForTables(db: Database.Database, outDir: string, tableNames: readonly string[]): void {
  for (const tableName of tableNames) {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { sql: string };
    const indexes = listUserIndexesForTable(db, tableName);
    writeFileSync(path.join(outDir, `${tableName}.txt`), formatTableContract(tableName, row.sql, indexes));
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parallel branch DB migration merge drill", () => {
  it("loads the repository timestamped migrations cleanly in ASCII code-point order", () => {
    const loaded = loadIncrementalMigrations();
    const ids = loaded.map((migration) => migration.id);
    expect(ids).toEqual([...ids].sort(byCodePoint));
  });

  it("merges two independent migrations alongside a pre-existing baseline timestamped migration with zero conflicts", () => {
    const repo = makeTempDir("folio-merge-drill-");
    const repoMigrations = path.join(repo, "server", "store", "migrations");
    const repoContracts = path.join(repo, "tests", "contracts", "db-schema");
    mkdirSync(repoMigrations, { recursive: true });
    mkdirSync(repoContracts, { recursive: true });

    // Copy only migration infrastructure helpers/types so the isolated drill never
    // reloads already-executed repository migrations or depends on repo-local modules.
    cpSync(path.join(SRC_MIGRATIONS, "helpers.ts"), path.join(repoMigrations, "helpers.ts"));
    cpSync(path.join(SRC_MIGRATIONS, "types.ts"), path.join(repoMigrations, "types.ts"));
    cpSync(SRC_CONTRACTS, repoContracts, { recursive: true });

    const baselineMigration = `import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  id: "20261224000000-baseline-note",
  up(db: Database.Database) {
    db.exec(\`
      CREATE TABLE IF NOT EXISTS baseline_notes (
        id TEXT PRIMARY KEY,
        body TEXT NOT NULL
      );
    \`);
    ensureColumn(db, "tasks", "baseline_note", "baseline_note TEXT");
  },
};
`;

    writeFileSync(path.join(repoMigrations, "20261224000000-baseline-note.ts"), baselineMigration);
    const baselineStore = new FolioStore(":memory:");
    try {
      applyIncrementalMigrations(baselineStore.db, loadIncrementalMigrations(repoMigrations));
      writeContractsForTables(baselineStore.db, repoContracts, ["baseline_notes", "tasks"]);
    } finally {
      baselineStore.close();
    }

    git(repo, "init", "-b", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "base");

    const baselineIds = loadIncrementalMigrations(repoMigrations).map((m) => m.id);
    expect(baselineIds).toEqual(["20261224000000-baseline-note"]);

    const migrationA = `import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  id: "20261224010000-add-alpha-table",
  up(db: Database.Database) {
    db.exec(\`
      CREATE TABLE IF NOT EXISTS parallel_alpha (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_parallel_alpha_name ON parallel_alpha(name);
    \`);
    ensureColumn(db, "tasks", "alpha_note", "alpha_note TEXT");
  },
};
`;

    const migrationB = `import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  id: "20261224020000-add-zeta-table",
  up(db: Database.Database) {
    db.exec(\`
      CREATE TABLE IF NOT EXISTS parallel_zeta (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_parallel_zeta_label ON parallel_zeta(label);
    \`);
    ensureColumn(db, "tasks", "zeta_note", "zeta_note TEXT");
  },
};
`;

    // Branch A: independent table + index + early alphabetical column on tasks.
    git(repo, "checkout", "-b", "branch-a", "main");
    writeFileSync(path.join(repoMigrations, "20261224010000-add-alpha-table.ts"), migrationA);
    const storeA = new FolioStore(":memory:");
    try {
      applyIncrementalMigrations(storeA.db, loadIncrementalMigrations(repoMigrations));
      writeContractsForTables(storeA.db, repoContracts, ["parallel_alpha", "tasks"]);
    } finally {
      storeA.close();
    }
    git(repo, "add", ".");
    git(repo, "commit", "-m", "branch A migration");

    // Branch B: independent table + index + late alphabetical column on tasks.
    git(repo, "checkout", "-b", "branch-b", "main");
    writeFileSync(path.join(repoMigrations, "20261224020000-add-zeta-table.ts"), migrationB);
    const storeB = new FolioStore(":memory:");
    try {
      applyIncrementalMigrations(storeB.db, loadIncrementalMigrations(repoMigrations));
      writeContractsForTables(storeB.db, repoContracts, ["parallel_zeta", "tasks"]);
    } finally {
      storeB.close();
    }
    git(repo, "add", ".");
    git(repo, "commit", "-m", "branch B migration");

    // Real conflict-free 3-way tree check via git merge-tree --write-tree.
    const treeOid = git(repo, "merge-tree", "--write-tree", "branch-a", "branch-b");
    expect(treeOid).toMatch(/^[0-9a-f]{40}$/);

    // Materialize the merge and verify union of baseline + branch A + branch B migrations.
    git(repo, "checkout", "-b", "merged", "branch-a");
    git(repo, "merge", "--no-edit", "branch-b");

    const expectedIds = [
      ...new Set([...baselineIds, "20261224010000-add-alpha-table", "20261224020000-add-zeta-table"]),
    ].sort(byCodePoint);

    const mergedLoaded = loadIncrementalMigrations(repoMigrations);
    expect(mergedLoaded.map((m) => m.id)).toEqual(expectedIds);

    // 1. Fresh DB applies merged migrations twice and satisfies all per-table contracts.
    const fresh = new FolioStore(":memory:");
    try {
      applyIncrementalMigrations(fresh.db, mergedLoaded);
      applyIncrementalMigrations(fresh.db, mergedLoaded);
      assertSchemaContractsMatch(fresh.db, repoContracts);
    } finally {
      fresh.close();
    }

    // 2. Existing DB with pre-migration rows preserves data across repeated upgrades.
    const existingDir = makeTempDir("folio-merge-existing-");
    const existingFile = path.join(existingDir, "desk.sqlite");
    const before = new FolioStore(existingFile);
    const now = "2026-12-24T00:00:00.000Z";
    before.tasks.ensureDefaultProject();
    before.db.prepare(
      `INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, created_at, updated_at)
       VALUES ('tsk_keep', (SELECT id FROM projects LIMIT 1), 'Keep me', 'backlog', 'human', 'Owner', 'Owner', ?, ?)`,
    ).run(now, now);
    before.close();

    const upgraded = new FolioStore(existingFile);
    try {
      applyIncrementalMigrations(upgraded.db, mergedLoaded);
      applyIncrementalMigrations(upgraded.db, mergedLoaded);
      const row = upgraded.db
        .prepare("SELECT id, title, baseline_note, alpha_note, zeta_note FROM tasks WHERE id = 'tsk_keep'")
        .get();
      expect(row).toEqual({
        id: "tsk_keep",
        title: "Keep me",
        baseline_note: null,
        alpha_note: null,
        zeta_note: null,
      });
      assertSchemaContractsMatch(upgraded.db, repoContracts);
    } finally {
      upgraded.close();
    }
  });
});
