import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";

const root = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

function createTempDir(prefix = "folio-wal-test-"): string {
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

function growWal(db: Database.Database, bytes: number): void {
  db.exec("CREATE TABLE IF NOT EXISTS _wal_bloat (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  const chunk = "x".repeat(4000);
  const insert = db.prepare("INSERT INTO _wal_bloat (body) VALUES (?)");
  const count = Math.ceil(bytes / 4000);
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) insert.run(chunk);
  })();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("failed to allocate port"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite WAL size cap and reclaim", () => {
  it("applies default 8 MiB journal_size_limit on file databases and caps WAL after checkpoint restart", () => {
    const dbFile = path.join(createTempDir(), "desk.sqlite");
    const store = new FolioStore(dbFile);
    try {
      expect(store.db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(store.db.pragma("busy_timeout", { simple: true })).toBe(3000);
      expect(store.db.pragma("journal_size_limit", { simple: true })).toBe(8 * 1024 * 1024);

      store.db.pragma("wal_autocheckpoint = 0");
      growWal(store.db, 10 * 1024 * 1024);
      expect(walSize(dbFile)).toBeGreaterThan(8 * 1024 * 1024);

      store.db.pragma("wal_checkpoint(PASSIVE)");
      // Next write resets the WAL header, triggering SQLite to truncate to journal_size_limit.
      store.db.exec("INSERT INTO _wal_bloat (body) VALUES ('reset')");
      store.db.pragma("wal_checkpoint(PASSIVE)");
      expect(walSize(dbFile)).toBeLessThanOrEqual(8 * 1024 * 1024);
    } finally {
      store.close();
    }
  });

  it("truncates an oversized WAL left by an unclosed connection on startup", () => {
    const dbFile = path.join(createTempDir(), "desk.sqlite");
    const raw = new Database(dbFile);
    raw.pragma("journal_mode = WAL");
    raw.pragma("wal_autocheckpoint = 0");
    growWal(raw, 6 * 1024 * 1024);
    // Keep a separate reader open while closing raw? No, close raw with checkpoint skipped via wal_autocheckpoint=0 + reader,
    // then close reader without write so the oversized -wal remains on disk before FolioStore opens.
    const reader = new Database(dbFile, { readonly: true });
    reader.exec("BEGIN; SELECT count(*) FROM _wal_bloat;");
    raw.close();
    expect(walSize(dbFile)).toBeGreaterThan(4 * 1024 * 1024);
    reader.close();
    expect(walSize(dbFile)).toBeGreaterThan(4 * 1024 * 1024);

    const store = new FolioStore(dbFile);
    try {
      expect(walSize(dbFile)).toBe(0);
    } finally {
      store.close();
    }
  });

  it("skips reclaim non-blockingly when a reader holds a snapshot and restores busy_timeout", () => {
    const dbFile = path.join(createTempDir(), "desk.sqlite");
    const store = new FolioStore(dbFile, undefined, {
      journalSizeLimitBytes: 512 * 1024,
      truncateThresholdBytes: 64 * 1024,
      idleMs: 10_000,
    });
    const reader = new Database(dbFile, { readonly: true });
    try {
      store.db.pragma("wal_autocheckpoint = 0");
      growWal(store.db, 256 * 1024);
      expect(walSize(dbFile)).toBeGreaterThan(64 * 1024);

      // Snapshot taken after writes: PASSIVE can finish, but TRUNCATE is blocked by the active read mark.
      reader.exec("BEGIN; SELECT count(*) FROM _wal_bloat;");
      const startAfterWrite = performance.now();
      const blockedAfterWrite = store.reclaimWalIfOversized({ force: true });
      const elapsedAfterWrite = performance.now() - startAfterWrite;

      expect(blockedAfterWrite).toBe(false);
      expect(elapsedAfterWrite).toBeLessThan(200);
      expect(store.db.pragma("busy_timeout", { simple: true })).toBe(3000);
      expect(walSize(dbFile)).toBeGreaterThan(64 * 1024);

      // More writes while reader holds the older snapshot: PASSIVE itself cannot checkpoint all frames.
      growWal(store.db, 128 * 1024);
      const startStaleSnapshot = performance.now();
      const blockedStaleSnapshot = store.reclaimWalIfOversized({ force: true });
      const elapsedStaleSnapshot = performance.now() - startStaleSnapshot;

      expect(blockedStaleSnapshot).toBe(false);
      expect(elapsedStaleSnapshot).toBeLessThan(200);
      expect(store.db.pragma("busy_timeout", { simple: true })).toBe(3000);

      // Once the reader releases its snapshot, reclaim truncates the WAL to 0 B.
      reader.exec("COMMIT");
      expect(store.reclaimWalIfOversized({ force: true })).toBe(true);
      expect(walSize(dbFile)).toBe(0);
      expect(store.db.pragma("busy_timeout", { simple: true })).toBe(3000);
    } finally {
      if (reader.open) reader.close();
      store.close();
    }
  });

  it("handles threshold, idle window, hard cap, and timer cleanup in openFolio", async () => {
    const dataDir = createTempDir();
    const dbFile = path.join(dataDir, "desk.sqlite");
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
      {
        walMaintenanceIntervalMs: 40,
        walTruncateThresholdBytes: 64 * 1024,
        walJournalSizeLimitBytes: 512 * 1024,
        walIdleMs: 180,
      },
    );
    try {
      desk.store.db.pragma("wal_autocheckpoint = 0");

      // Below threshold: timer does nothing.
      growWal(desk.store.db, 8 * 1024);
      const smallSize = walSize(dbFile);
      expect(smallSize).toBeGreaterThan(0);
      expect(smallSize).toBeLessThanOrEqual(64 * 1024);
      await sleep(120);
      expect(walSize(dbFile)).toBe(smallSize);

      // Above threshold but below hard cap, inside idle window: deferred until idle elapses.
      growWal(desk.store.db, 160 * 1024);
      const midSize = walSize(dbFile);
      expect(midSize).toBeGreaterThan(64 * 1024);
      expect(midSize).toBeLessThan(512 * 1024);
      await sleep(60);
      expect(walSize(dbFile)).toBe(midSize);

      // After idle window elapses: periodic maintenance truncates to 0 B.
      await sleep(240);
      expect(walSize(dbFile)).toBe(0);

      // Above hard cap: reclaimed promptly even inside idle window.
      growWal(desk.store.db, 640 * 1024);
      expect(walSize(dbFile)).toBeGreaterThan(512 * 1024);
      await sleep(100);
      expect(walSize(dbFile)).toBe(0);
    } finally {
      await desk.close();
    }

    // Timer must be cleared on close and not touch the closed store.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reclaimSpy = vi.spyOn(desk.store, "reclaimWalIfOversized");
    await sleep(100);
    expect(reclaimSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("supports idempotent close with truncation and works on :memory: databases", () => {
    const dbFile = path.join(createTempDir(), "desk.sqlite");
    const fileStore = new FolioStore(dbFile);
    fileStore.db.pragma("wal_autocheckpoint = 0");
    growWal(fileStore.db, 128 * 1024);
    expect(walSize(dbFile)).toBeGreaterThan(0);

    fileStore.transaction(() => {
      expect(fileStore.reclaimWalIfOversized({ force: true })).toBe(false);
    });

    fileStore.close();
    expect(walSize(dbFile)).toBe(0);
    expect(() => fileStore.close()).not.toThrow();

    const memStore = new FolioStore(":memory:");
    expect(memStore.reclaimWalIfOversized({ force: true })).toBe(false);
    expect(() => memStore.close()).not.toThrow();
    expect(() => memStore.close()).not.toThrow();
  });

  it("exits gracefully on SIGTERM and cleans up WAL when launched via node --import tsx", async () => {
    const dataDir = createTempDir();
    const dbFile = path.join(dataDir, "desk.sqlite");
    // Seed an oversized WAL before launching main.ts to verify startup reclaim + clean SIGTERM shutdown.
    const raw = new Database(dbFile);
    raw.pragma("journal_mode = WAL");
    raw.pragma("wal_autocheckpoint = 0");
    growWal(raw, 5 * 1024 * 1024);
    const reader = new Database(dbFile, { readonly: true });
    reader.exec("BEGIN; SELECT count(*) FROM _wal_bloat;");
    raw.close();
    reader.close();
    expect(walSize(dbFile)).toBeGreaterThan(4 * 1024 * 1024);

    const port = await getFreePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DESK_DEMO: "0",
      DESK_DEV: "0",
      DESK_DATA_DIR: dataDir,
      DESK_PORT: String(port),
      DESK_BIND: "127.0.0.1",
      TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json"),
    };
    delete env.DESK_CONTAINER;
    delete env.FOLIO_METRICS_PORT;
    delete env.FOLIO_METRICS_BIND;

    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(root, "server/main.ts")], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });

    try {
      const deadline = Date.now() + 10_000;
      while (!stdout.includes("数据目录")) {
        if (child.exitCode !== null) {
          throw new Error(`server exited early (${child.exitCode}): ${stderr}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`server did not become ready in time. stdout=${stdout} stderr=${stderr}`);
        }
        await sleep(50);
      }

      // Startup reclaim should have truncated the 5+ MiB WAL; only small post-open init writes may remain.
      expect(walSize(dbFile)).toBeLessThan(64 * 1024);

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      child.kill("SIGTERM");
      const { code, signal } = await exitPromise;
      expect(signal).toBeNull();
      expect(code).toBe(0);
      expect(walSize(dbFile)).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 20_000);

  it("launches server/main.ts directly with node --import tsx in Dockerfile", () => {
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const cmdLines = dockerfile
      .split(/\r?\n/)
      .filter((line) => line.startsWith("CMD "));
    expect(cmdLines).toEqual(['CMD ["node", "--import", "tsx", "server/main.ts"]']);
  });
});
