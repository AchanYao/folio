import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  FROZEN_MIGRATION_FILES,
  applyIncrementalMigrations,
  loadIncrementalMigrations,
} from "../server/store/migrations/index.js";
import type { IncrementalMigration, LoadedIncrementalMigration } from "../server/store/migrations/types.js";
import {
  assertSchemaContractsMatch,
  formatTableContract,
  listUserIndexesForTable,
  parseCreateTableDdl,
} from "./db-schema-contract.js";

const dirs: string[] = [];

function makeTempDir(prefix = "folio-mig-disc-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("timestamped migration auto-discovery", () => {
  it("loads valid timestamped migrations in ASCII code-point order and ignores frozen/infra files", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "index.ts"), "// infra placeholder\n");
    writeFileSync(path.join(dir, "helpers.ts"), "export const marker = 1;\n");
    writeFileSync(path.join(dir, "types.ts"), "export type T = string;\n");
    writeFileSync(path.join(dir, "001-base-schema.ts"), "// frozen placeholder\n");
    writeFileSync(path.join(dir, "021-paseo-workspace-labels-rules-and-titles.ts"), "// frozen placeholder\n");
    writeFileSync(
      path.join(dir, "20261224010000-b-second.ts"),
      `export const migration = {
        id: "20261224010000-b-second",
        up(db: import("better-sqlite3").Database) {
          db.exec("CREATE TABLE IF NOT EXISTS mig_b (id TEXT PRIMARY KEY)");
        },
      };\n`,
    );
    writeFileSync(
      path.join(dir, "20261224010000-a-first.ts"),
      `export const migration = {
        up(db: import("better-sqlite3").Database) {
          db.exec("CREATE TABLE IF NOT EXISTS mig_a (id TEXT PRIMARY KEY)");
        },
      };\n`,
    );
    writeFileSync(
      path.join(dir, "20261224020000-c-outside.ts"),
      `export const migration = {
        mode: "outside_transaction" as const,
        up(db: import("better-sqlite3").Database) {
          db.exec("CREATE TABLE IF NOT EXISTS mig_c (id TEXT PRIMARY KEY)");
        },
      };\n`,
    );
    writeFileSync(
      path.join(dir, "20261224030000-d-alias.ts"),
      `import { STAGE_KINDS } from "@shared/vocab.js";
       import { marker } from "./helpers.js";
       export const migration = {
         up(db: import("better-sqlite3").Database) {
           db.exec(\`CREATE TABLE IF NOT EXISTS mig_d (kind TEXT CHECK(kind IN (\${STAGE_KINDS.map((k) => "'" + k + "'").join(",")})), m INTEGER DEFAULT \${marker})\`);
         },
       };\n`,
    );

    const loaded = loadIncrementalMigrations(dir);
    expect(loaded.map((m) => [m.id, m.file, m.mode])).toEqual([
      ["20261224010000-a-first", "20261224010000-a-first.ts", "transactional"],
      ["20261224010000-b-second", "20261224010000-b-second.ts", "transactional"],
      ["20261224020000-c-outside", "20261224020000-c-outside.ts", "outside_transaction"],
      ["20261224030000-d-alias", "20261224030000-d-alias.ts", "transactional"],
    ]);

    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys = ON");
      applyIncrementalMigrations(db, loaded);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
        .map((row) => row.name);
      expect(tables).toEqual(["mig_a", "mig_b", "mig_c", "mig_d"]);
    } finally {
      db.close();
    }
  });

  it("freezes historical 001-021 watermark and rejects new sequential numbering", () => {
    expect(FROZEN_MIGRATION_FILES.size).toBe(21);
    expect(FROZEN_MIGRATION_FILES.has("001-base-schema.ts")).toBe(true);
    expect(FROZEN_MIGRATION_FILES.has("021-paseo-workspace-labels-rules-and-titles.ts")).toBe(true);
    expect(FROZEN_MIGRATION_FILES.has("022-next.ts")).toBe(false);

    const dir = makeTempDir();
    writeFileSync(path.join(dir, "022-forbidden.ts"), "export const migration = { up() {} };\n");
    expect(() => loadIncrementalMigrations(dir)).toThrow(/022-forbidden\.ts.*frozen/i);
  });

  it.each([
    ["20251231235959-before-2026.ts", /timestamp/i],
    ["20260001000000-zero-month.ts", /timestamp/i],
    ["20261301000000-month-13.ts", /timestamp/i],
    ["20260100000000-zero-day.ts", /timestamp/i],
    ["20260230000000-feb-30.ts", /timestamp/i],
    ["20260101240000-hour-24.ts", /timestamp/i],
    ["20260101006000-min-60.ts", /timestamp/i],
    ["20260101000060-sec-60.ts", /timestamp/i],
    ["20261224010000-UpperCase.ts", /YYYYMMDDHHMMSS/],
    ["20261224010000-bad_slug.ts", /YYYYMMDDHHMMSS/],
    ["20261224010000-.ts", /YYYYMMDDHHMMSS/],
    ["20261224010000-trailing-.ts", /YYYYMMDDHHMMSS/],
    ["2026122401000-short-ts.ts", /YYYYMMDDHHMMSS/],
    ["20261224010000-foo.js", /YYYYMMDDHHMMSS/],
    ["20261224010000-foo.mjs", /YYYYMMDDHHMMSS/],
    ["20261224010000-foo.cjs", /YYYYMMDDHHMMSS/],
    ["20261224010000-foo.sql", /YYYYMMDDHHMMSS/],
    ["random-helper.ts", /YYYYMMDDHHMMSS/],
  ])("rejects invalid file name %s", (fileName, pattern) => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, fileName), "export const migration = { up() {} };\n");
    expect(() => loadIncrementalMigrations(dir)).toThrow(pattern);
  });

  it("rejects unexpected subdirectories in migrations directory", () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, "nested"));
    expect(() => loadIncrementalMigrations(dir)).toThrow(/nested/);
  });

  it.each([
    ["missing migration export", "export function up() {}\n", /export const migration/i],
    ["non-object migration export", "export const migration = 'bad';\n", /export const migration/i],
    ["missing up function", "export const migration = { id: '20261224010000-bad' };\n", /up/i],
    ["mismatched id", "export const migration = { id: '20261224010000-other', up() {} };\n", /id/i],
    ["invalid mode", "export const migration = { mode: 'async', up() {} };\n", /mode/i],
    ["async up function", "export const migration = { async up() {} };\n", /synchronous|async/i],
  ])("rejects invalid module contract: %s", (_label, source, pattern) => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "20261224010000-bad.ts"), source);
    expect(() => loadIncrementalMigrations(dir)).toThrow(pattern);
  });

  it("rejects async up functions at compile time via IncrementalMigration", () => {
    const _badAsync: IncrementalMigration = {
      // @ts-expect-error async migration handlers must be rejected at compile time
      async up() {},
    };
    const _badPromise: IncrementalMigration = {
      // @ts-expect-error Promise-returning migration handlers must be rejected at compile time
      up: () => Promise.resolve(),
    };
    expect([_badAsync, _badPromise]).toHaveLength(2);
  });

  it("rejects async functions before running earlier migrations, rolls back batches on error/thenable, and guards outside_transaction", () => {
    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys = ON");

      // 1. Async function anywhere in list throws BEFORE executing earlier migrations.
      const beforeAsync: string[] = [];
      expect(() =>
        applyIncrementalMigrations(db, [
          {
            id: "sync-first",
            file: "sync-first.ts",
            mode: "transactional",
            up(inner) {
              beforeAsync.push("sync-first");
              inner.exec("CREATE TABLE should_not_exist (id TEXT PRIMARY KEY)");
            },
          },
          {
            id: "async-second",
            file: "async-second.ts",
            mode: "transactional",
            up: (async () => {}) as unknown as (inner: Database.Database) => void,
          },
        ]),
      ).toThrow(/async-second.*synchronous/i);
      expect(beforeAsync).toEqual([]);

      // 2. Synchronous throw inside batch rolls back entire batch and skips later migrations.
      const afterThrow: string[] = [];
      expect(() =>
        applyIncrementalMigrations(db, [
          {
            id: "batch-a",
            file: "batch-a.ts",
            mode: "transactional",
            up(inner) {
              inner.exec("CREATE TABLE rolled_back_sync (id TEXT PRIMARY KEY)");
            },
          },
          {
            id: "batch-throw",
            file: "batch-throw.ts",
            mode: "transactional",
            up() {
              throw new Error("boom");
            },
          },
          {
            id: "batch-after",
            file: "batch-after.ts",
            mode: "transactional",
            up() {
              afterThrow.push("ran");
            },
          },
        ]),
      ).toThrow("boom");
      expect(afterThrow).toEqual([]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rolled_back_sync'").get()).toBeUndefined();

      // 3. Plain function returning a Promise rolls back entire transactional batch and skips later migrations.
      const afterPromise: string[] = [];
      expect(() =>
        applyIncrementalMigrations(db, [
          {
            id: "promise-a",
            file: "promise-a.ts",
            mode: "transactional",
            up(inner) {
              inner.exec("CREATE TABLE rolled_back_promise (id TEXT PRIMARY KEY)");
            },
          },
          {
            id: "promise-b",
            file: "promise-b.ts",
            mode: "transactional",
            up: (() => Promise.resolve()) as unknown as (inner: Database.Database) => void,
          },
          {
            id: "promise-after",
            file: "promise-after.ts",
            mode: "transactional",
            up() {
              afterPromise.push("ran");
            },
          },
        ]),
      ).toThrow(/promise-b.*Promise|thenable/i);
      expect(afterPromise).toEqual([]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rolled_back_promise'").get()).toBeUndefined();

      // 4. Plain function returning a custom thenable rolls back transactional batch and skips later migrations.
      const afterThenable: string[] = [];
      expect(() =>
        applyIncrementalMigrations(db, [
          {
            id: "thenable-a",
            file: "thenable-a.ts",
            mode: "transactional",
            up(inner) {
              inner.exec("CREATE TABLE rolled_back_thenable (id TEXT PRIMARY KEY)");
            },
          },
          {
            id: "thenable-b",
            file: "thenable-b.ts",
            mode: "transactional",
            up: (() => ({ then() {} })) as unknown as (inner: Database.Database) => void,
          },
          {
            id: "thenable-after",
            file: "thenable-after.ts",
            mode: "transactional",
            up() {
              afterThenable.push("ran");
            },
          },
        ]),
      ).toThrow(/thenable-b.*Promise|thenable/i);
      expect(afterThenable).toEqual([]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rolled_back_thenable'").get()).toBeUndefined();

      // 5. outside_transaction returning a thenable throws and skips later migrations.
      const afterOutsideThenable: string[] = [];
      expect(() =>
        applyIncrementalMigrations(db, [
          {
            id: "outside-thenable",
            file: "outside-thenable.ts",
            mode: "outside_transaction",
            up: (() => ({ then() {} })) as unknown as (inner: Database.Database) => void,
          },
          {
            id: "outside-after",
            file: "outside-after.ts",
            mode: "transactional",
            up() {
              afterOutsideThenable.push("ran");
            },
          },
        ]),
      ).toThrow(/outside-thenable.*Promise|thenable/i);
      expect(afterOutsideThenable).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("caches the default migrations directory result within a process", () => {
    const first = loadIncrementalMigrations();
    const second = loadIncrementalMigrations();
    expect(first).toEqual(second);
    expect(Array.isArray(first)).toBe(true);
    expect(first).not.toBe(second);
  });

  it("batches adjacent transactional migrations and enforces foreign_keys === 1 after outside_transaction", () => {
    const events: string[] = [];
    const migrations: LoadedIncrementalMigration[] = [
      {
        id: "t1",
        file: "t1.ts",
        mode: "transactional",
        up(db) {
          events.push(`t1:inTx=${db.inTransaction}`);
          db.exec("CREATE TABLE a (id TEXT PRIMARY KEY)");
        },
      },
      {
        id: "t2",
        file: "t2.ts",
        mode: "transactional",
        up(db) {
          events.push(`t2:inTx=${db.inTransaction}`);
          db.exec("INSERT INTO a(id) VALUES ('1')");
        },
      },
      {
        id: "o1",
        file: "o1.ts",
        mode: "outside_transaction",
        up(db) {
          events.push(`o1:inTx=${db.inTransaction}`);
          expect((db.prepare("SELECT COUNT(*) as n FROM a").get() as { n: number }).n).toBe(1);
          db.pragma("foreign_keys = OFF");
          try {
            db.exec("CREATE TABLE b (id TEXT PRIMARY KEY)");
          } finally {
            db.pragma("foreign_keys = ON");
          }
        },
      },
      {
        id: "t3",
        file: "t3.ts",
        mode: "transactional",
        up(db) {
          events.push(`t3:inTx=${db.inTransaction}`);
          db.exec("INSERT INTO b(id) VALUES ('2')");
        },
      },
    ];

    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys = ON");
      applyIncrementalMigrations(db, migrations);
      expect(events).toEqual([
        "t1:inTx=true",
        "t2:inTx=true",
        "o1:inTx=false",
        "t3:inTx=true",
      ]);

      // Must throw if an outside_transaction migration leaves foreign_keys disabled.
      expect(() =>
        applyIncrementalMigrations(db, [
          {
            id: "bad-fk",
            file: "bad-fk.ts",
            mode: "outside_transaction",
            up(inner) {
              inner.pragma("foreign_keys = OFF");
            },
          },
        ]),
      ).toThrow(/bad-fk.*foreign_keys/i);
    } finally {
      db.close();
    }
  });
});

describe("SQLite DDL contract parser", () => {
  it("parses nested parens, comments, quotes, table options, quoted columns, and table constraints", () => {
    const sql = `
      CREATE TABLE complex_demo (
        -- inline comment with comma, ignored
        "check" TEXT NOT NULL DEFAULT 'a, b''c' /* block, comment */ CHECK("check" IN ('a, b''c', 'd')),
        zeta INTEGER NOT NULL DEFAULT (coalesce(1, 2)),
        alpha TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES parents(id) ON DELETE CASCADE,
        CHECK(zeta >= 0),
        UNIQUE(alpha, zeta),
        FOREIGN KEY (parent_id) REFERENCES parents(id) ON DELETE CASCADE
      ) STRICT, WITHOUT ROWID;
    `;
    const parsed = parseCreateTableDdl(sql);
    expect(parsed.options).toBe("STRICT, WITHOUT ROWID");
    expect(parsed.columns.map((c) => c.name)).toEqual(["alpha", "check", "parent_id", "zeta"]);
    expect(parsed.columns.find((c) => c.name === "check")?.definition).toBe(
      `"check" TEXT NOT NULL DEFAULT 'a, b''c' CHECK("check" IN ('a, b''c', 'd'))`,
    );
    expect(parsed.constraints).toEqual([
      "CHECK(zeta >= 0)",
      "FOREIGN KEY (parent_id) REFERENCES parents(id) ON DELETE CASCADE",
      "UNIQUE(alpha, zeta)",
    ]);

    const contract = formatTableContract("complex_demo", sql, [
      {
        name: "idx_complex_zeta",
        sql: "CREATE UNIQUE INDEX idx_complex_zeta ON complex_demo(zeta) WHERE zeta > 0",
      },
      {
        name: "idx_complex_alpha",
        sql: "CREATE INDEX idx_complex_alpha ON complex_demo(alpha)",
      },
    ]);
    expect(contract).toBe(
      [
        "table complex_demo STRICT, WITHOUT ROWID",
        "",
        "[columns]",
        "alpha TEXT PRIMARY KEY",
        `"check" TEXT NOT NULL DEFAULT 'a, b''c' CHECK("check" IN ('a, b''c', 'd'))`,
        "parent_id TEXT REFERENCES parents(id) ON DELETE CASCADE",
        "zeta INTEGER NOT NULL DEFAULT (coalesce(1, 2))",
        "",
        "[constraints]",
        "CHECK(zeta >= 0)",
        "FOREIGN KEY (parent_id) REFERENCES parents(id) ON DELETE CASCADE",
        "UNIQUE(alpha, zeta)",
        "",
        "[indexes]",
        "CREATE INDEX idx_complex_alpha ON complex_demo(alpha)",
        "CREATE UNIQUE INDEX idx_complex_zeta ON complex_demo(zeta) WHERE zeta > 0",
        "",
      ].join("\n"),
    );
  });

  it("omits empty [constraints] and [indexes] sections", () => {
    const contract = formatTableContract("simple", "CREATE TABLE simple (b TEXT, a INTEGER PRIMARY KEY)", []);
    expect(contract).toBe("table simple\n\n[columns]\na INTEGER PRIMARY KEY\nb TEXT\n");
  });

  it("detects sqlite-prefixed user tables, indexes, views, triggers, and contract drift", () => {
    const contractDir = makeTempDir("folio-contract-neg-");
    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys = ON");
      db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
      writeFileSync(
        path.join(contractDir, "items.txt"),
        formatTableContract("items", "CREATE TABLE items (id TEXT PRIMARY KEY)", listUserIndexesForTable(db, "items")),
      );
      expect(() => assertSchemaContractsMatch(db, contractDir)).not.toThrow();

      // Missing table contract for a user table whose name starts with `sqlite` (no underscore).
      db.exec("CREATE TABLE sqliteProbe (id TEXT PRIMARY KEY)");
      expect(() => assertSchemaContractsMatch(db, contractDir)).toThrow(/sqliteProbe/);
      db.exec("DROP TABLE sqliteProbe");

      // Missing index contract for a user index whose name starts with `sqlite` (no underscore).
      db.exec("CREATE INDEX sqliteIndex ON items(id)");
      expect(() => assertSchemaContractsMatch(db, contractDir)).toThrow(/Schema contract drift on table "items"/);
      db.exec("DROP INDEX sqliteIndex");

      // Unexpected view whose name starts with `sqlite` (no underscore).
      db.exec("CREATE VIEW sqliteView AS SELECT id FROM items");
      expect(() => assertSchemaContractsMatch(db, contractDir)).toThrow(/view:sqliteView/);
      db.exec("DROP VIEW sqliteView");

      // Unexpected trigger whose name starts with `sqlite` (no underscore).
      db.exec("CREATE TRIGGER sqliteTrigger AFTER INSERT ON items BEGIN SELECT 1; END");
      expect(() => assertSchemaContractsMatch(db, contractDir)).toThrow(/trigger:sqliteTrigger/);
      db.exec("DROP TRIGGER sqliteTrigger");

      // Orphan contract file for dropped table.
      writeFileSync(path.join(contractDir, "orphan.txt"), "table orphan\n\n[columns]\nid TEXT PRIMARY KEY\n");
      expect(() => assertSchemaContractsMatch(db, contractDir)).toThrow(/orphan/);
    } finally {
      db.close();
    }
  });
});
