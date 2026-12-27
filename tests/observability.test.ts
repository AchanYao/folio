import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { loadMetricsConfig, loadStartupConfig, type MetricsStartupConfig } from "../server/config.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import type { WorkflowConnectionState, WorkflowObservationPaseoPort } from "../server/domain/ports/paseo.js";
import { WorkflowObservations } from "../server/domain/workflow-observations.js";
import { createObservability } from "../server/observability/index.js";
import { MetricsRegistry, type MetricsSnapshot } from "../server/observability/registry.js";
import { startMetricsServer } from "../server/observability/server.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { STANDARD_TEMPLATE_ID, seedStandardWorkflowTemplate } from "../server/store/templates.js";
import { eventStreamResponse } from "../server/task-event-http.js";
import { authed, bindRunToken, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close().catch(() => undefined);
    await cleanup(item.root).catch(() => undefined);
  }
});

function track(rootDir: string, close: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const onceClose = () => {
    pending ??= close();
    return pending;
  };
  opened.push({ root: rootDir, close: onceClose });
  return onceClose;
}

async function openTestDesk(env: NodeJS.ProcessEnv = {}, extras: Parameters<typeof openFolio>[1] = {}): Promise<{ desk: OpenedFolio; root: string; close: () => Promise<void> }> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "folio-observability-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(rootDir, "desk"), ...env },
    { opener: () => new FakeSession(), serveClient: false, ...extras },
  );
  const close = track(rootDir, () => desk.close());
  return { desk, root: rootDir, close };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function seriesValue(snapshot: MetricsSnapshot, name: string, labels: Record<string, string> = {}): number | undefined {
  const series = snapshot[name]?.series.find((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value));
  return series?.value;
}

function seriesEntry(snapshot: MetricsSnapshot, name: string, labels: Record<string, string> = {}) {
  return snapshot[name]?.series.find((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value));
}

function capturedLines(...spies: Array<{ mock: { calls: unknown[][] } }>): string[] {
  return spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" ")));
}

function baseMainEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, DESK_DEMO: "0", DESK_DATA_DIR: dataDir, TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json") };
  delete env.FOLIO_METRICS_PORT;
  delete env.FOLIO_METRICS_BIND;
  delete env.DESK_PORT;
  delete env.DESK_BIND;
  delete env.DESK_CONTAINER;
  delete env.DESK_DEV;
  return env;
}

function metricsEnabledOk(config: MetricsStartupConfig): boolean {
  return config.enabled && config.ok;
}

function runMain(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("process timeout"));
    }, timeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function insertSampleRun(desk: OpenedFolio, status: "running" | "starting" = "running"): { runId: string; taskId: string } {
  const now = new Date().toISOString();
  desk.store.tasks.ensureDefaultProject();
  seedStandardWorkflowTemplate(desk.store.templates);
  const taskId = `tsk_obs_${Math.random().toString(36).slice(2, 8)}`;
  desk.store.workflow.insertTaskWithTemplate(buildTaskRow({
    id: taskId,
    project_id: DEFAULT_PROJECT_ID,
    title: "观测夹具",
    owner_name: "人",
    reviewer_name: "人",
    created_at: now,
    updated_at: now,
  }), STANDARD_TEMPLATE_ID);
  const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
  const runId = `run_obs_${Math.random().toString(36).slice(2, 8)}`;
  desk.store.runs.insertStageRun({
    id: runId,
    task_id: taskId,
    task_stage_id: stage.id,
    attempt: 1,
    kind: "agent",
    status,
    connection_id: null,
    paseo_agent_id: null,
    paseo_agent_title: null,
    paseo_workspace_id: null,
    paseo_endpoint_generation: null,
    provider: null,
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    rejection_json: null,
    cwd: null,
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    finished_at: null,
    updated_at: now,
    auto_reject_parked: 0,
  });
  return { runId, taskId };
}

describe("observability configuration", () => {
  it("keeps metrics export off by default and validates explicit settings", () => {
    expect(loadStartupConfig({}).metrics).toEqual({ enabled: false });
    expect(loadStartupConfig({ FOLIO_METRICS_PORT: "   " }).metrics).toEqual({ enabled: false });
    expect(loadStartupConfig({ FOLIO_METRICS_BIND: "0.0.0.0" }).metrics).toEqual({ enabled: false });
    for (const bad of ["0", "65536", "1.5", "abc", "+47322", "47322px"]) {
      expect(loadStartupConfig({ FOLIO_METRICS_PORT: bad }).metrics).toEqual({
        enabled: true,
        ok: false,
        message: "[folio] FOLIO_METRICS_PORT 不是有效端口。",
      });
    }
    expect(loadMetricsConfig({ FOLIO_METRICS_PORT: " 47322 " })).toEqual({ enabled: true, ok: true, port: 47322, host: "127.0.0.1" });
    expect(loadStartupConfig({ DESK_PORT: "48000", FOLIO_METRICS_PORT: "48000" }).metrics).toEqual({
      enabled: true,
      ok: false,
      message: "[folio] FOLIO_METRICS_PORT 不能与 DESK_PORT 相同。",
    });
    expect(metricsEnabledOk(loadStartupConfig({ DESK_PORT: "47321", FOLIO_METRICS_PORT: "47321" }).metrics)).toBe(false);
    expect(metricsEnabledOk(loadStartupConfig({ FOLIO_METRICS_PORT: "47322", FOLIO_METRICS_BIND: "0.0.0.0" }).metrics)).toBe(false);
    expect(metricsEnabledOk(loadStartupConfig({ FOLIO_METRICS_PORT: "47322", FOLIO_METRICS_BIND: "192.168.1.8", DESK_CONTAINER: "1" }).metrics)).toBe(false);
    expect(loadStartupConfig({ FOLIO_METRICS_PORT: "47322", FOLIO_METRICS_BIND: "0.0.0.0", DESK_CONTAINER: "1" }).metrics).toEqual({
      enabled: true,
      ok: true,
      port: 47322,
      host: "0.0.0.0",
    });
  });

  it("exits startup with a clear error for invalid metrics settings", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "folio-metrics-invalid-"));
    try {
      const cases: Array<{ name: string; env: NodeJS.ProcessEnv; pattern: RegExp }> = [
        { name: "bad-port", env: { FOLIO_METRICS_PORT: "99999" }, pattern: /FOLIO_METRICS_PORT 不是有效端口/ },
        { name: "same-port", env: { DESK_PORT: "49101", FOLIO_METRICS_PORT: "49101" }, pattern: /FOLIO_METRICS_PORT 不能与 DESK_PORT 相同/ },
        {
          name: "non-loopback",
          env: { FOLIO_METRICS_PORT: "49102", FOLIO_METRICS_BIND: "0.0.0.0" },
          pattern: /FOLIO_METRICS_BIND.*拒绝监听 0\.0\.0\.0/,
        },
      ];
      await Promise.all(cases.map(async (item) => {
        const caseDir = path.join(dataDir, item.name);
        const result = await runMain(["server/main.ts"], { ...baseMainEnv(caseDir), ...item.env }, 15_000);
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(item.pattern);
      }));
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 25_000);
});

describe("metrics registry and independent listener", () => {
  it("serializes Prometheus text with escaping and a JSON snapshot", () => {
    const registry = new MetricsRegistry();
    const counter = registry.counter("folio_test_requests_total", "Test counter.", ["route", "note"]);
    counter.inc({ route: "/a", note: "quote\"slash\\line\nbreak" }, 2);
    const histogram = registry.histogram("folio_test_duration_seconds", "Test histogram.", [0.1, 1], ["route"]);
    histogram.observe({ route: "/a" }, 0.05);
    histogram.observe({ route: "/a" }, 2);
    const text = registry.render();
    expect(text).toContain("# HELP folio_test_requests_total Test counter.");
    expect(text).toContain("# TYPE folio_test_requests_total counter");
    expect(text).toContain('folio_test_requests_total{route="/a",note="quote\\"slash\\\\line\\nbreak"} 2');
    expect(text).toContain("# TYPE folio_test_duration_seconds histogram");
    expect(text).toContain('folio_test_duration_seconds_bucket{route="/a",le="0.1"} 1');
    expect(text).toContain('folio_test_duration_seconds_bucket{route="/a",le="1"} 1');
    expect(text).toContain('folio_test_duration_seconds_bucket{route="/a",le="+Inf"} 2');
    expect(text).toContain('folio_test_duration_seconds_sum{route="/a"} 2.05');
    expect(text).toContain('folio_test_duration_seconds_count{route="/a"} 2');
    const snapshot = registry.snapshot();
    expect(seriesValue(snapshot, "folio_test_requests_total", { route: "/a" })).toBe(2);
    expect(seriesEntry(snapshot, "folio_test_duration_seconds", { route: "/a" })?.count).toBe(2);
  });

  it("serves GET and HEAD /metrics with 404/405 for other requests and closes its listener", async () => {
    const observability = createObservability({ metricsEnabled: true });
    const handle = await startMetricsServer({ registry: observability.registry, port: 0, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const get = await fetch(`${base}/metrics`);
      expect(get.status).toBe(200);
      expect(get.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(get.headers.get("cache-control")).toBe("no-store");
      expect(get.headers.get("x-content-type-options")).toBe("nosniff");
      const body = await get.text();
      expect(body).toContain("# HELP folio_http_requests_total");
      expect(body).toContain("# TYPE folio_http_requests_total counter");
      expect(body.endsWith("\n")).toBe(true);

      const head = await fetch(`${base}/metrics`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(await head.text()).toBe("");

      const missing = await fetch(`${base}/not-metrics`);
      expect(missing.status).toBe(404);
      const post = await fetch(`${base}/metrics`, { method: "POST" });
      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET, HEAD");
    } finally {
      await handle.close();
      observability.close();
    }
    await expect(fetch(`http://127.0.0.1:${handle.port}/metrics`)).rejects.toThrow();
    expect(observability.eventLoopMonitorActive).toBe(false);
  });

  it("starts the independent listener from explicit env and releases it with the site", async () => {
    const port = await freePort();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { desk, close } = await openTestDesk({ FOLIO_METRICS_PORT: String(port) });
    warn.mockRestore();
    expect(desk.observability.metricsEnabled).toBe(true);
    expect(desk.observability.eventLoopMonitorActive).toBe(true);
    await desk.app.request("http://localhost/health");
    const config = loadMetricsConfig({ FOLIO_METRICS_PORT: String(port) });
    expect(metricsEnabledOk(config)).toBe(true);
    if (!config.enabled || !config.ok) throw new Error("metrics is not enabled");
    const handle = await startMetricsServer({ registry: desk.observability.registry, port: config.port, host: config.host });
    try {
      expect(handle.port).toBe(port);
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('folio_http_requests_total{method="GET",route="/health",status_class="2xx"} 1');
      expect(body).toMatch(/folio_process_resident_memory_bytes [1-9]/);
      expect(body).toMatch(/folio_process_heap_used_bytes [1-9]/);
      expect(body).toContain('folio_process_cpu_seconds_total{mode="user"}');
      expect(body).toContain('folio_process_cpu_seconds_total{mode="system"}');
      expect(body).toMatch(/folio_process_uptime_seconds [\d.]+/);
      for (const quantile of ["p50", "p95", "p99", "max"]) {
        expect(body).toMatch(new RegExp(`folio_nodejs_eventloop_lag_seconds\\{quantile="${quantile}"\\} [\\d.e+-]+`));
      }
      const mainMetrics = await desk.app.request("http://localhost/metrics");
      expect(mainMetrics.status).toBe(404);
    } finally {
      await handle.close();
    }
    await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
    await close();
    expect(desk.observability.eventLoopMonitorActive).toBe(false);
  });

  it("starts main with metrics disabled by default and with an independent listener when configured", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "folio-metrics-main-"));
    try {
      const mainPort = await freePort();
      const baseUrl = `http://127.0.0.1:${mainPort}`;
      const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "server/main.ts"], {
        cwd: root,
        env: { ...baseMainEnv(dataDir), DESK_PORT: String(mainPort) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = once(child, "exit");
      child.stdout.resume();
      child.stderr.resume();
      try {
        await expect.poll(async () => (await fetch(`${baseUrl}/health`).catch(() => undefined))?.status, { timeout: 8_000 }).toBe(200);
        const mainMetrics = await fetch(`${baseUrl}/metrics`);
        const mainBody = await mainMetrics.text();
        expect(mainMetrics.headers.get("content-type") ?? "").not.toContain("text/plain; version=0.0.4");
        expect(mainBody).not.toContain("folio_http_requests_total");
      } finally {
        child.kill("SIGTERM");
        await exited;
      }
      expect(child.exitCode).toBe(0);

      const metricsPort = await freePort();
      const metricsUrl = `http://127.0.0.1:${metricsPort}/metrics`;
      const enabled = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "server/main.ts"], {
        cwd: root,
        env: { ...baseMainEnv(dataDir), DESK_PORT: String(mainPort), FOLIO_METRICS_PORT: String(metricsPort) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const enabledExit = once(enabled, "exit");
      enabled.stdout.resume();
      enabled.stderr.resume();
      try {
        await expect.poll(async () => (await fetch(`${baseUrl}/health`).catch(() => undefined))?.status, { timeout: 8_000 }).toBe(200);
        await expect.poll(async () => (await fetch(metricsUrl).catch(() => undefined))?.status, { timeout: 8_000 }).toBe(200);
        const body = await (await fetch(metricsUrl)).text();
        expect(body).toContain("# TYPE folio_http_requests_total counter");
        expect(body).toContain('folio_http_requests_total{method="GET",route="/health",status_class="2xx"}');
        const mainMetrics = await fetch(`${baseUrl}/metrics`);
        const mainBody = await mainMetrics.text();
        expect(mainMetrics.headers.get("content-type") ?? "").not.toContain("text/plain; version=0.0.4");
        expect(mainBody).not.toContain("# TYPE folio_http_requests_total");
      } finally {
        enabled.kill("SIGTERM");
        await enabledExit;
      }
      expect(enabled.exitCode).toBe(0);
      await expect(fetch(metricsUrl)).rejects.toThrow();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 25_000);
});

describe("four-layer collection", () => {
  it("collects normalized HTTP, SQLite, and file metrics without high-cardinality labels", async () => {
    const { desk } = await openTestDesk();
    await desk.app.request("http://localhost/health");
    await desk.app.request("http://localhost/api/tasks/tsk_secret_one?token=query-secret-xyz");
    await desk.app.request("http://localhost/api/tasks/tsk_secret_two");
    await desk.app.request("http://localhost/api/unknown/abc123");
    await desk.app.request("http://localhost/assets/app.js");
    desk.store.transaction(() => {
      desk.store.settings.setSetting("obs_commit", "1");
    });
    expect(() => desk.store.transaction(() => {
      desk.store.settings.setSetting("obs_rollback", "2");
      throw new Error("rollback-fixture");
    })).toThrow("rollback-fixture");
    desk.store.db.prepare("SELECT value FROM settings WHERE key = ?").get("bound-secret-xyz");
    const rendered = desk.observability.registry.render();
    expect(rendered).toContain('folio_http_requests_total{method="GET",route="/health",status_class="2xx"} 1');
    expect(rendered).toContain('folio_http_requests_total{method="GET",route="/api/tasks/:id",status_class="4xx"} 2');
    expect(rendered).toContain('route="unmatched"');
    expect(rendered).toContain('route="static"');
    expect(rendered).not.toContain("tsk_secret_one");
    expect(rendered).not.toContain("tsk_secret_two");
    expect(rendered).not.toContain("abc123");
    expect(rendered).not.toContain("query-secret-xyz");
    expect(rendered).not.toContain("bound-secret-xyz");
    const snapshot = desk.observability.registry.snapshot();
    expect(seriesValue(snapshot, "folio_http_in_flight_requests")).toBe(0);
    expect(seriesEntry(snapshot, "folio_http_request_duration_seconds", { method: "GET", route: "/health" })?.count).toBe(1);
    expect(seriesValue(snapshot, "folio_db_queries_total", { op: "insert" }) ?? 0).toBeGreaterThanOrEqual(2);
    expect(seriesValue(snapshot, "folio_db_queries_total", { op: "select" }) ?? 0).toBeGreaterThanOrEqual(1);
    expect(seriesValue(snapshot, "folio_db_transactions_total", { outcome: "commit" }) ?? 0).toBeGreaterThanOrEqual(1);
    expect(seriesValue(snapshot, "folio_db_transactions_total", { outcome: "rollback" }) ?? 0).toBeGreaterThanOrEqual(1);
    expect(seriesEntry(snapshot, "folio_db_transaction_duration_seconds")?.count ?? 0).toBeGreaterThanOrEqual(2);
    expect(seriesEntry(snapshot, "folio_db_query_duration_seconds", { op: "select" })?.count ?? 0).toBeGreaterThanOrEqual(1);
    expect(seriesValue(snapshot, "folio_db_file_bytes", { file: "main" }) ?? 0).toBeGreaterThan(0);
    expect(seriesEntry(snapshot, "folio_db_file_bytes", { file: "wal" })).toBeDefined();
    expect(seriesEntry(snapshot, "folio_db_file_bytes", { file: "shm" })).toBeDefined();

    const memory = new FolioStore(":memory:");
    try {
      memory.observability.registry.render();
      expect(seriesEntry(memory.observability.registry.snapshot(), "folio_db_file_bytes", { file: "main" })).toBeUndefined();
    } finally {
      memory.close();
    }
  });

  it("collects runtime process and event loop gauges while metrics are enabled", async () => {
    const port = await freePort();
    const { desk } = await openTestDesk({ FOLIO_METRICS_PORT: String(port) });
    desk.observability.registry.render();
    const snapshot = desk.observability.registry.snapshot();
    expect(seriesValue(snapshot, "folio_process_resident_memory_bytes") ?? 0).toBeGreaterThan(0);
    expect(seriesValue(snapshot, "folio_process_heap_used_bytes") ?? 0).toBeGreaterThan(0);
    expect(seriesValue(snapshot, "folio_process_heap_total_bytes") ?? 0).toBeGreaterThan(0);
    expect(seriesValue(snapshot, "folio_process_external_memory_bytes") ?? -1).toBeGreaterThanOrEqual(0);
    expect(seriesValue(snapshot, "folio_process_cpu_seconds_total", { mode: "user" }) ?? -1).toBeGreaterThanOrEqual(0);
    expect(seriesValue(snapshot, "folio_process_cpu_seconds_total", { mode: "system" }) ?? -1).toBeGreaterThanOrEqual(0);
    expect(seriesValue(snapshot, "folio_process_uptime_seconds") ?? 0).toBeGreaterThan(0);
    for (const quantile of ["p50", "p95", "p99", "max"]) {
      const value = seriesValue(snapshot, "folio_nodejs_eventloop_lag_seconds", { quantile });
      expect(typeof value).toBe("number");
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });

  it("tracks SSE client counts idempotently across abort and cancel", async () => {
    const { desk } = await openTestDesk();
    const abortFirst = new AbortController();
    const abortSecond = new AbortController();
    const first = eventStreamResponse(desk.store, { afterSeq: 0, limit: 50 }, abortFirst.signal);
    const second = eventStreamResponse(desk.store, { afterSeq: 0, limit: 50 }, abortSecond.signal);
    try {
      const value = () => {
        desk.observability.registry.render();
        return seriesValue(desk.observability.registry.snapshot(), "folio_sse_clients_active");
      };
      expect(value()).toBe(2);
      abortFirst.abort();
      abortFirst.abort();
      expect(value()).toBe(1);
      await second.body?.cancel();
      await second.body?.cancel().catch(() => undefined);
      expect(value()).toBe(0);
      await first.body?.cancel().catch(() => undefined);
      expect(value()).toBe(0);
    } finally {
      abortFirst.abort();
      abortSecond.abort();
      await first.body?.cancel().catch(() => undefined);
      await second.body?.cancel().catch(() => undefined);
    }
  });

  it("counts Paseo reconnects on connection loss", () => {
    const observability = createObservability();
    let emit: (connectionId: string, state: WorkflowConnectionState) => void = () => undefined;
    const idle: WorkflowConnectionState = { phase: "idle", ready: false, reason: null, retryAttempt: 0 };
    const port: WorkflowObservationPaseoPort = {
      knownSecrets: () => [],
      onWorkflowConnectionState: (listener) => {
        emit = listener;
        return () => undefined;
      },
      onAgentsUpdate: () => () => undefined,
      workflowConnectionState: () => idle,
      sampleWorkflowConnection: () => idle,
      acceptWorkflowObservation: () => undefined,
      wait: async () => ({ status: "idle", error: null, lastMessage: null }),
      inspectLive: async () => null,
      listAgentsLive: async () => [],
      matchPromptTurn: async () => null,
      openingPrompt: async () => null,
      inspectClosedTurn: async () => ({ kind: "finished", lastMessage: null }),
      verifySettledTurnUsage: async () => ({ kind: "inconclusive" }),
    };
    const observations = new WorkflowObservations(port, () => undefined, { onReconnect: () => observability.paseoReconnected() });
    try {
      const connected: WorkflowConnectionState = { phase: "connected", ready: true, reason: null, retryAttempt: 0 };
      emit("c1", connected);
      emit("c1", connected);
      emit("c1", { phase: "connecting", ready: false, reason: "retry", retryAttempt: 1 });
      emit("c1", connected);
      emit("c1", { phase: "disconnected", ready: false, reason: "gone", retryAttempt: 1 });
      observability.registry.render();
      expect(seriesValue(observability.registry.snapshot(), "folio_paseo_reconnects_total")).toBe(2);
    } finally {
      observations.close();
      observability.close();
    }
  });

  it("collects Paseo connection, stage run, timer sweep, and MCP tool metrics", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { desk } = await openTestDesk();
    warn.mockRestore();
    catalogConnectionFor(desk.store);
    const { runId, taskId } = insertSampleRun(desk);
    desk.store.tasks.updateTask(taskId, {
      current_run_id: runId,
      current_stage_id: desk.store.workflow.listTaskStages(taskId)[0]!.id,
      workflow_state: "running",
      updated_at: new Date().toISOString(),
    });
    await desk.engine.processDueTimers();

    const passphrase = fixturePassphrase(desk.store);
    const auth = await login(desk.app, passphrase);
    const tokenResponse = await desk.app.request("http://localhost/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "obs-mcp" }),
    }));
    expect(tokenResponse.status).toBe(201);
    const tokenPayload: unknown = await tokenResponse.json();
    if (!tokenPayload || typeof tokenPayload !== "object" || !("secret" in tokenPayload) || typeof tokenPayload.secret !== "string") {
      throw new Error("token response missing secret");
    }
    const adminToken = tokenPayload.secret;
    const mcp = (token: string, name: string, args: Record<string, unknown> = {}) =>
      desk.app.request("http://localhost/api/agent/v1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
    const ok = await mcp(adminToken, "list_projects");
    expect(ok.status).toBe(200);
    const unknown = await mcp(adminToken, "definitely_not_a_tool");
    expect(unknown.status).toBe(200);
    const runToken = bindRunToken(desk.store, runId);
    const denied = await mcp(runToken, "create_task", { projectId: DEFAULT_PROJECT_ID, title: "越权" });
    expect(denied.status).toBe(200);

    const rendered = desk.observability.registry.render();
    const snapshot = desk.observability.registry.snapshot();
    expect(seriesValue(snapshot, "folio_paseo_connections", { phase: "idle" }) ?? 0).toBeGreaterThanOrEqual(1);
    expect(seriesValue(snapshot, "folio_stage_runs", { status: "running" }) ?? 0).toBeGreaterThanOrEqual(1);
    expect(seriesValue(snapshot, "folio_stage_runs", { status: "starting" })).toBe(0);
    expect(seriesEntry(snapshot, "folio_timer_sweep_duration_seconds")?.count ?? 0).toBeGreaterThanOrEqual(1);
    expect(seriesValue(snapshot, "folio_mcp_tool_calls_total", { tool: "list_projects", outcome: "ok" })).toBe(1);
    expect(seriesValue(snapshot, "folio_mcp_tool_calls_total", { tool: "unknown", outcome: "error" })).toBe(1);
    expect(seriesValue(snapshot, "folio_mcp_tool_calls_total", { tool: "create_task", outcome: "denied" })).toBe(1);
    expect(seriesEntry(snapshot, "folio_mcp_tool_duration_seconds", { tool: "list_projects" })?.count).toBe(1);
    expect(rendered).not.toContain("definitely_not_a_tool");
  });
});

describe("slow logs and redaction", () => {
  it("emits single-line slow request and 5xx logs without query strings or headers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { desk } = await openTestDesk({}, { slowRequestMs: 0 });
    warn.mockClear();
    error.mockClear();
    const response = await desk.app.request("http://localhost/health?secret=query-secret-xyz", {
      headers: {
        authorization: "Bearer bearer-secret-xyz",
        cookie: "folio_session=cookie-secret-xyz",
      },
    });
    expect(response.status).toBe(200);
    const slowLines = capturedLines(warn, error).filter((line) => line.includes('"event":"http_slow_request"'));
    expect(slowLines).toHaveLength(1);
    expect(slowLines[0]).not.toContain("\n");
    expect(slowLines[0]).not.toContain("query-secret-xyz");
    expect(slowLines[0]).not.toContain("bearer-secret-xyz");
    expect(slowLines[0]).not.toContain("cookie-secret-xyz");
    const payload = JSON.parse(slowLines[0]!) as Record<string, unknown>;
    expect(payload).toMatchObject({ event: "http_slow_request", method: "GET", route: "/health", status: 200 });
    expect(typeof payload.durationMs).toBe("number");
    expect(Number.isFinite(Date.parse(String(payload.at)))).toBe(true);
  });

  it("logs 5xx responses as redacted slow request events", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { desk } = await openTestDesk();
    vi.spyOn(desk.store.settings, "getSetting").mockImplementation(() => {
      throw new Error("internal-secret-detail");
    });
    const response = await desk.app.request("http://localhost/api/meta?secret=query-secret-xyz");
    expect(response.status).toBe(500);
    const slowLines = capturedLines(warn, error).filter((line) => line.startsWith("{") && line.includes('"event":"http_slow_request"'));
    expect(slowLines).toHaveLength(1);
    const payload = JSON.parse(slowLines[0]!) as Record<string, unknown>;
    expect(payload).toMatchObject({ event: "http_slow_request", method: "GET", route: "/api/meta", status: 500 });
    expect(slowLines[0]).not.toContain("internal-secret-detail");
    expect(slowLines[0]).not.toContain("query-secret-xyz");
  });

  it("stays silent for normal fast requests, queries, and transactions", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { desk } = await openTestDesk();
    warn.mockClear();
    error.mockClear();
    await desk.app.request("http://localhost/health");
    desk.store.settings.getSetting("missing-key");
    desk.store.transaction(() => {
      desk.store.settings.setSetting("fast_key", "fast_value");
    });
    expect(capturedLines(warn, error)).toEqual([]);
  });

  it("logs slow queries and write transactions with normalized SQL and no bound values", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { desk } = await openTestDesk({}, { slowQueryMs: 0, slowTransactionMs: 0 });
    warn.mockClear();
    const boundSecret = "bound-secret-value-xyz";
    const literalSecret = "literal-secret-value-xyz";
    desk.store.db.prepare("SELECT value FROM settings WHERE key = ?").get(boundSecret);
    desk.store.db.prepare(`SELECT value FROM settings WHERE key = '${literalSecret}'`).get();
    const queryLines = capturedLines(warn).filter((line) => line.includes('"event":"sqlite_slow_query"'));
    expect(queryLines).toHaveLength(2);
    for (const line of queryLines) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain(boundSecret);
      expect(line).not.toContain(literalSecret);
      const payload = JSON.parse(line) as Record<string, unknown>;
      expect(payload).toMatchObject({ event: "sqlite_slow_query", op: "select" });
      expect(String(payload.sqlSummary)).toContain("?");
      expect(typeof payload.durationMs).toBe("number");
      expect(Number.isFinite(Date.parse(String(payload.at)))).toBe(true);
    }

    const transactionSecret = "tx-bound-secret-xyz";
    warn.mockClear();
    desk.store.transaction(() => {
      desk.store.settings.setSetting("tx_slow", transactionSecret);
    });
    const transactionLines = capturedLines(warn).filter((line) => line.includes('"event":"sqlite_slow_transaction"'));
    expect(transactionLines).toHaveLength(1);
    expect(transactionLines[0]).not.toContain("\n");
    expect(transactionLines[0]).not.toContain(transactionSecret);
    const transactionPayload = JSON.parse(transactionLines[0]!) as Record<string, unknown>;
    expect(transactionPayload).toMatchObject({ event: "sqlite_slow_transaction", op: "transaction" });
    expect(String(transactionPayload.sqlSummary)).toContain("settings");
    expect(typeof transactionPayload.durationMs).toBe("number");

    warn.mockClear();
    desk.store.transaction(() => {
      desk.store.settings.getSetting("tx_slow");
    });
    expect(capturedLines(warn).filter((line) => line.includes('"event":"sqlite_slow_transaction"'))).toEqual([]);
  });
});