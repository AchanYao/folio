import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { FolioStore } from "../server/store/index.js";

const root = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

function createTempDir(prefix = "folio-sync-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function walSize(dbFile: string): number {
  try {
    return statSync(`${dbFile}-wal`).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("FolioStore SQLite synchronous mode and crash recovery", () => {
  it("explicitly sets PRAGMA synchronous = NORMAL on new and reopened WAL file databases before migrations", () => {
    const dbFile = path.join(createTempDir(), "desk.sqlite");
    const calls: string[] = [];
    let syncAtFirstExec: unknown = null;
    const origPragma = Database.prototype.pragma;
    const origExec = Database.prototype.exec;

    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      calls.push(source.trim().toLowerCase());
      return origPragma.call(this, source, options);
    });
    vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, source: string) {
      if (syncAtFirstExec === null) {
        syncAtFirstExec = origPragma.call(this, "synchronous", { simple: true });
      }
      return origExec.call(this, source);
    });

    const first = new FolioStore(dbFile);
    try {
      const walIdx = calls.findIndex((c) => c === "journal_mode = wal");
      const syncIdx = calls.findIndex((c) => c === "synchronous = normal");
      expect(walIdx).toBeGreaterThanOrEqual(0);
      expect(syncIdx).toBeGreaterThan(walIdx);
      expect(syncAtFirstExec).toBe(1);
      expect(first.db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(first.db.pragma("synchronous", { simple: true })).toBe(1);
      expect(first.db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(first.db.pragma("busy_timeout", { simple: true })).toBe(3000);
      expect(first.db.pragma("journal_size_limit", { simple: true })).toBe(8 * 1024 * 1024);
      expect(first.db.pragma("wal_autocheckpoint", { simple: true })).toBe(1000);
    } finally {
      first.close();
    }

    calls.length = 0;
    const reopened = new FolioStore(dbFile);
    try {
      const walIdx = calls.findIndex((c) => c === "journal_mode = wal");
      const syncIdx = calls.findIndex((c) => c === "synchronous = normal");
      expect(walIdx).toBeGreaterThanOrEqual(0);
      expect(syncIdx).toBeGreaterThan(walIdx);
      expect(reopened.db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(reopened.db.pragma("synchronous", { simple: true })).toBe(1);
      expect(reopened.db.pragma("foreign_keys", { simple: true })).toBe(1);
    } finally {
      reopened.close();
    }
  });

  it("does not lower synchronous on :memory: databases or connections that fail to enter WAL", () => {
    const calls: string[] = [];
    const origPragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      const normalized = source.trim().toLowerCase();
      calls.push(normalized);
      return origPragma.call(this, source, options);
    });

    const mem = new FolioStore(":memory:");
    try {
      expect(mem.db.pragma("journal_mode", { simple: true })).toBe("memory");
      expect(mem.db.pragma("synchronous", { simple: true })).toBe(2);
      expect(calls).not.toContain("synchronous = normal");
    } finally {
      mem.close();
    }

    vi.restoreAllMocks();
    const nonWalCalls: string[] = [];
    const dbFile = path.join(createTempDir(), "non-wal.sqlite");
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      const normalized = source.trim().toLowerCase();
      nonWalCalls.push(normalized);
      if (normalized === "journal_mode = wal") {
        // Simulate a filesystem/connection that stayed in DELETE journal mode.
        return options && (options as { simple?: boolean }).simple ? "delete" : [{ journal_mode: "delete" }];
      }
      return origPragma.call(this, source, options);
    });

    const store = new FolioStore(dbFile);
    try {
      expect(nonWalCalls).not.toContain("synchronous = normal");
      expect(origPragma.call(store.db, "synchronous", { simple: true })).toBe(2);
      expect(origPragma.call(store.db, "journal_mode", { simple: true })).toBe("delete");
    } finally {
      store.close();
    }
  });

  it("recovers committed changes, discards uncommitted changes, preserves integrity/FK, and keeps WAL reclaim/shutdown working after SIGKILL", async () => {
    const dir = createTempDir("folio-crash-");
    const dbFile = path.join(dir, "desk.sqlite");
    const now = "2026-12-27T16:00:00.000Z";

    // Seed baseline task & run before child crash.
    const seed = new FolioStore(dbFile);
    seed.tasks.ensureDefaultProject();
    const taskId = "tsk_crash_1";
    const stageId = "tstg_crash_1";
    const runId = "run_crash_1";
    seed.transaction(() => {
      seed.tasks.insertTask(buildTaskRow({
        id: taskId,
        project_id: DEFAULT_PROJECT_ID,
        title: "Crash recovery task",
        owner_name: "Owner",
        reviewer_name: "Reviewer",
        status: "in_progress",
        workflow_state: "running",
        current_stage_id: stageId,
        current_run_id: runId,
        created_at: now,
        updated_at: now,
      }));
      seed.db.prepare(`INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at)
        VALUES (?, ?, 0, 'Implement', 'agent', ?, ?)`).run(stageId, taskId, now, now);
      seed.runs.insertStageRun({
        id: runId,
        task_id: taskId,
        task_stage_id: stageId,
        attempt: 1,
        kind: "agent",
        status: "running",
        connection_id: "conn_1",
        paseo_agent_id: "agt_1",
        paseo_agent_title: "Agent 1",
        paseo_workspace_id: "ws_1",
        paseo_endpoint_generation: 1,
        provider: "codex/gpt-5",
        candidate_index: 0,
        fallback_history_json: "[]",
        spawn_nonce: null,
        unreconciled_nonce: null,
        pending_switch_json: null,
        rejection_json: null,
        cwd: "/tmp/repo",
        wake_at: null,
        delivery_summary: null,
        delivered_by: null,
        last_message: "initial",
        error: null,
        started_at: now,
        active_running_since: now,
        finished_at: null,
        updated_at: now,
        auto_reject_parked: 0,
      });
    });
    seed.close();

    // Spawn child process that commits one update, starts an uncommitted update, signals READY, and waits to be SIGKILLed.
    const childScript = `
      import { FolioStore } from ${JSON.stringify(path.join(root, "server/store/index.ts"))};
      const store = new FolioStore(process.env.TEST_DB_FILE);
      if (store.db.pragma("synchronous", { simple: true }) !== 1) {
        process.stderr.write("unexpected sync=" + store.db.pragma("synchronous", { simple: true }));
        process.exit(2);
      }
      store.db.pragma("wal_autocheckpoint = 0");
      store.runs.updateStageRun("run_crash_1", {
        last_message: "committed-before-crash",
        updated_at: "2026-12-27T16:05:00.000Z",
      });
      store.db.exec("BEGIN IMMEDIATE");
      store.db.prepare("UPDATE stage_runs SET last_message = ?, updated_at = ? WHERE id = ?")
        .run("uncommitted-in-flight", "2026-12-27T16:06:00.000Z", "run_crash_1");
      process.stdout.write("READY\\n");
      setInterval(() => {}, 1000);
    `;

    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", childScript],
      {
        cwd: root,
        env: { ...process.env, TEST_DB_FILE: dbFile, TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json") },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });

    try {
      const ready = await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`child timed out. stdout=${stdout} stderr=${stderr}`)), 10_000);
        child.stdout.on("data", () => {
          if (stdout.includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          reject(new Error(`child exited before READY (code=${code} signal=${signal}): ${stderr}`));
        });
      });
      void ready;

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      child.kill("SIGKILL");
      const exited = await exitPromise;
      expect(exited.signal).toBe("SIGKILL");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }

    // Reopen after abrupt crash: committed data must be intact, uncommitted rolled back.
    const recovered = new FolioStore(dbFile, undefined, {
      journalSizeLimitBytes: 512 * 1024,
      truncateThresholdBytes: 16 * 1024,
      idleMs: 10_000,
    });
    try {
      expect(recovered.db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(recovered.db.pragma("synchronous", { simple: true })).toBe(1);
      expect(recovered.db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(recovered.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(recovered.db.pragma("foreign_key_check")).toEqual([]);

      const run = recovered.runs.getStageRun(runId);
      expect(run?.last_message).toBe("committed-before-crash");
      expect(run?.updated_at).toBe("2026-12-27T16:05:00.000Z");

      // Verify idle reclaim (non-blocking when reader holds snapshot) and graceful close truncation still work.
      recovered.db.pragma("wal_autocheckpoint = 0");
      recovered.db.exec("CREATE TABLE IF NOT EXISTS _reclaim_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
      const insert = recovered.db.prepare("INSERT INTO _reclaim_probe (body) VALUES (?)");
      recovered.transaction(() => {
        for (let i = 0; i < 16; i += 1) insert.run("z".repeat(4000));
      });
      expect(walSize(dbFile)).toBeGreaterThan(16 * 1024);

      const reader = new Database(dbFile, { readonly: true });
      try {
        reader.exec("BEGIN; SELECT count(*) FROM _reclaim_probe;");
        expect(recovered.reclaimWalIfOversized({ force: true })).toBe(false);
        expect(recovered.db.pragma("busy_timeout", { simple: true })).toBe(3000);
        reader.exec("COMMIT;");
      } finally {
        reader.close();
      }

      expect(recovered.reclaimWalIfOversized({ force: true })).toBe(true);
      expect(walSize(dbFile)).toBe(0);
    } finally {
      recovered.close();
    }
    expect(walSize(dbFile)).toBe(0);
  }, 20_000);
});
