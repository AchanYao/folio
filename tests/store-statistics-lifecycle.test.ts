import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-stats-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openService(dataDir: string): OpenedFolio {
  const service = openFolio({ DESK_DATA_DIR: dataDir, DESK_DEMO: "0" }, { walMaintenanceIntervalMs: 0 });
  cleanups.push(() => service.store.isOpen() ? service.close() : undefined);
  return service;
}

function openReader(dataDir: string): Database.Database {
  const db = new Database(path.join(dataDir, "desk.sqlite"), { readonly: true, fileMustExist: true });
  cleanups.push(() => { db.close(); });
  return db;
}

function seedTasks(store: FolioStore): void {
  const projectId = store.tasks.ensureDefaultProject().id;
  const at = "2026-12-01T00:00:00.000Z";
  store.transaction(() => {
    for (let i = 0; i < 50; i += 1) {
      store.tasks.insertTask(buildTaskRow({
        id: `tsk_stats_${i}`, title: `Task ${i}`, project_id: projectId, owner_name: "", reviewer_name: "", created_at: at, updated_at: at,
      }));
    }
  });
}

function businessSnapshot(db: Database.Database) {
  return {
    schema: db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_stat[0-9]*' ORDER BY name").all(),
    tasks: db.prepare("SELECT * FROM tasks ORDER BY id").all(),
  };
}

function taskIndexStat(db: Database.Database): unknown {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()) return undefined;
  return db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'idx_tasks_updated_at'").pluck().get();
}

function expectConnectionSettings(db: Database.Database, busyTimeout = 3000): void {
  expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(db.pragma("synchronous", { simple: true })).toBe(1);
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  expect(db.pragma("busy_timeout", { simple: true })).toBe(busyTimeout);
}

describe("SQLite service statistics maintenance", () => {
  it("builds usable stats on startup of an existing file without changing business data or schema", async () => {
    const dir = makeDataDir();
    const seed = new FolioStore(path.join(dir, "desk.sqlite"));
    cleanups.push(() => seed.close());
    seedTasks(seed);
    const baseline = businessSnapshot(seed.db);
    seed.close();
    const reader = openReader(dir);
    expect(taskIndexStat(reader)).toBeUndefined();

    const service = openService(dir);
    expect(taskIndexStat(service.store.db)).toBe("50 50 1");
    expect(businessSnapshot(service.store.db)).toEqual(baseline);
    expectConnectionSettings(service.store.db);
    await service.close();
    await service.close();
    const reopened = openService(dir);
    expect(taskIndexStat(reopened.store.db)).toBe("50 50 1");
    expect(businessSnapshot(reopened.store.db)).toEqual(baseline);
    expectConnectionSettings(reopened.store.db);
  });

  it("persists stats for data added after startup before the final WAL checkpoint", async () => {
    const dir = makeDataDir();
    const service = openService(dir);
    const reader = openReader(dir);
    seedTasks(service.store);
    const baseline = businessSnapshot(service.store.db);
    expect(taskIndexStat(reader)).toBeUndefined();
    expect(service.store.tasks.getTask("tsk_stats_49")?.title).toBe("Task 49");
    const wal = path.join(dir, "desk.sqlite-wal");
    expect(statSync(wal).size).toBeGreaterThan(0);

    await service.close();
    expect(service.store.isOpen()).toBe(false);
    expect(taskIndexStat(reader)).toBe("50 50 1");
    expect(businessSnapshot(reader)).toEqual(baseline);
    expect(statSync(wal, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
  });

  it("skips a contended startup analysis without waiting and restores SQLite connection settings", () => {
    const dir = makeDataDir();
    const seed = new FolioStore(path.join(dir, "desk.sqlite"));
    cleanups.push(() => seed.close());
    seedTasks(seed);
    seed.close();
    const locker = new Database(path.join(dir, "desk.sqlite"));
    cleanups.push(() => { locker.close(); });
    const pragma = Database.prototype.pragma;
    let optimizeTimeout: unknown;
    let sqliteError: unknown;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
      if (!source.startsWith("optimize")) return pragma.call(this, source, options);
      optimizeTimeout = pragma.call(this, "busy_timeout", { simple: true });
      // Acquire the writer lock only after migrations, so it blocks statistics, not database opening.
      locker.exec("BEGIN IMMEDIATE");
      try {
        return pragma.call(this, source, options);
      } catch (error) {
        sqliteError = error;
        throw error;
      } finally {
        locker.exec("ROLLBACK");
      }
    });

    const service = openService(dir);
    expect(optimizeTimeout).toBe(0);
    expect(sqliteError).toMatchObject({ code: "SQLITE_BUSY" });
    expect(taskIndexStat(service.store.db)).toBeUndefined();
    expectConnectionSettings(service.store.db);
    service.store.settings.setSetting("statistics_fixture_199", "updated");
    expect(service.store.settings.getSetting("statistics_fixture_199")).toBe("updated");
  });

  it("does not bypass read-only mode or skip the final checkpoint on a maintenance error", async () => {
    const dir = makeDataDir();
    const service = openService(dir);
    const reader = openReader(dir);
    seedTasks(service.store);
    expect(taskIndexStat(reader)).toBeUndefined();
    const wal = path.join(dir, "desk.sqlite-wal");
    expect(statSync(wal).size).toBeGreaterThan(0);
    const { db } = service.store;
    db.pragma("query_only=ON");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const pragma = db.pragma.bind(db);
    let sqliteError: unknown;
    vi.spyOn(db, "pragma").mockImplementation((source, options) => {
      try {
        return pragma(source, options);
      } catch (error) {
        if (source.startsWith("optimize")) sqliteError = error;
        throw error;
      }
    });

    await service.close();
    expect(sqliteError).toMatchObject({ code: "SQLITE_READONLY" });
    expect(service.store.isOpen()).toBe(false);
    expect(taskIndexStat(reader)).toBeUndefined();
    expect(reader.prepare("SELECT title FROM tasks WHERE id = 'tsk_stats_49'").pluck().get()).toBe("Task 49");
    expect(statSync(wal, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
  });

  it("leaves standalone file and memory stores without statistics maintenance", () => {
    const dbFile = path.join(makeDataDir(), "desk.sqlite");
    for (const file of [dbFile, ":memory:"]) {
      const store = new FolioStore(file);
      cleanups.push(() => store.close());
      seedTasks(store);
      if (file === ":memory:") store.optimizeStatistics("startup");
      expect(store.tasks.getTask("tsk_stats_49")?.title).toBe("Task 49");
      expect(taskIndexStat(store.db)).toBeUndefined();
      store.close();
    }
    expect(taskIndexStat(openReader(path.dirname(dbFile)))).toBeUndefined();
  });
});
