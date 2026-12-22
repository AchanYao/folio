import { statSync } from "node:fs";
import { STAGE_RUN_STATUSES } from "@shared/vocab.js";
import { normalizeSql, roundDurationMs, writeStructuredLog, type SqlMeta } from "./logging.js";
import { MetricsRegistry, type Counter, type Gauge, type Histogram } from "./registry.js";
import { RuntimeSampler } from "./runtime.js";

export type ObservabilityOptions = {
  metricsEnabled?: boolean;
  dbFile?: string;
  slowRequestMs?: number;
  slowQueryMs?: number;
  slowTransactionMs?: number;
  eventLoopWindowMs?: number;
};

export type HttpObservation = {
  method: string;
  route: string;
  status: number;
  durationMs: number;
};

export type McpToolOutcome = "ok" | "error" | "denied";

export type TransactionObservation = {
  end: (outcome: "commit" | "rollback") => void;
};

type TransactionState = {
  start: number;
  writes: number;
  sqlSummary: string;
};

const CONNECTION_PHASES = ["idle", "connecting", "connected", "disconnected", "disposed", "error", "other"] as const;
const STAGE_STATUS_LABELS = [...STAGE_RUN_STATUSES, "other"] as const;
const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const DB_DURATION_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 5];
const MCP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const TIMER_SWEEP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

export class Observability {
  readonly registry: MetricsRegistry;
  readonly metricsEnabled: boolean;
  private readonly runtime: RuntimeSampler;
  private readonly slowRequestMs: number;
  private readonly slowQueryMs: number;
  private readonly slowTransactionMs: number;
  private readonly httpRequests: Counter;
  private readonly httpDuration: Histogram;
  private readonly httpInFlight: Gauge;
  private readonly dbQueries: Counter;
  private readonly dbQueryDuration: Histogram;
  private readonly dbTransactions: Counter;
  private readonly dbTransactionDuration: Histogram;
  private readonly dbFileBytes: Gauge;
  private readonly processResidentMemory: Gauge;
  private readonly processHeapUsed: Gauge;
  private readonly processHeapTotal: Gauge;
  private readonly processExternalMemory: Gauge;
  private readonly processCpu: Gauge;
  private readonly processUptime: Gauge;
  private readonly eventLoopLag: Gauge;
  private readonly sseClients: Gauge;
  private readonly paseoConnections: Gauge;
  private readonly paseoReconnects: Counter;
  private readonly stageRuns: Gauge;
  private readonly timerSweep: Histogram;
  private readonly mcpToolCalls: Counter;
  private readonly mcpToolDuration: Histogram;
  private readonly transactions: TransactionState[] = [];
  private readonly unsubscribers: Array<() => void> = [];
  private closed = false;

  constructor(options: ObservabilityOptions = {}) {
    this.metricsEnabled = options.metricsEnabled === true;
    this.runtime = new RuntimeSampler({ windowMs: options.eventLoopWindowMs });
    this.slowRequestMs = options.slowRequestMs ?? 500;
    this.slowQueryMs = options.slowQueryMs ?? 50;
    this.slowTransactionMs = options.slowTransactionMs ?? 100;
    this.registry = new MetricsRegistry();
    this.httpRequests = this.registry.counter("folio_http_requests_total", "HTTP requests by method, normalized route, and status class.", ["method", "route", "status_class"]);
    this.httpDuration = this.registry.histogram("folio_http_request_duration_seconds", "HTTP request duration in seconds.", HTTP_DURATION_BUCKETS, ["method", "route"]);
    this.httpInFlight = this.registry.gauge("folio_http_in_flight_requests", "HTTP requests currently being handled.");
    this.dbQueries = this.registry.counter("folio_db_queries_total", "SQLite statements by operation.", ["op"]);
    this.dbQueryDuration = this.registry.histogram("folio_db_query_duration_seconds", "SQLite statement duration in seconds.", DB_DURATION_BUCKETS, ["op"]);
    this.dbTransactions = this.registry.counter("folio_db_transactions_total", "SQLite transactions by outcome.", ["outcome"]);
    this.dbTransactionDuration = this.registry.histogram("folio_db_transaction_duration_seconds", "SQLite transaction duration in seconds.", DB_DURATION_BUCKETS);
    this.dbFileBytes = this.registry.gauge("folio_db_file_bytes", "SQLite file size in bytes.", ["file"]);
    this.processResidentMemory = this.registry.gauge("folio_process_resident_memory_bytes", "Resident memory size in bytes.");
    this.processHeapUsed = this.registry.gauge("folio_process_heap_used_bytes", "V8 heap used bytes.");
    this.processHeapTotal = this.registry.gauge("folio_process_heap_total_bytes", "V8 heap total bytes.");
    this.processExternalMemory = this.registry.gauge("folio_process_external_memory_bytes", "V8 external memory bytes.");
    this.processCpu = this.registry.gauge("folio_process_cpu_seconds_total", "Process CPU time in seconds.", ["mode"]);
    this.processUptime = this.registry.gauge("folio_process_uptime_seconds", "Process uptime in seconds.");
    this.eventLoopLag = this.registry.gauge("folio_nodejs_eventloop_lag_seconds", "Node.js event loop delay in seconds.", ["quantile"]);
    this.sseClients = this.registry.gauge("folio_sse_clients_active", "Active SSE event stream clients.");
    this.paseoConnections = this.registry.gauge("folio_paseo_connections", "Paseo connections by connection phase.", ["phase"]);
    this.paseoReconnects = this.registry.counter("folio_paseo_reconnects_total", "Paseo connection reconnects.");
    this.stageRuns = this.registry.gauge("folio_stage_runs", "Stage runs by status.", ["status"]);
    this.timerSweep = this.registry.histogram("folio_timer_sweep_duration_seconds", "Workflow timer sweep duration in seconds.", TIMER_SWEEP_BUCKETS);
    this.mcpToolCalls = this.registry.counter("folio_mcp_tool_calls_total", "MCP tool calls by tool and outcome.", ["tool", "outcome"]);
    this.mcpToolDuration = this.registry.histogram("folio_mcp_tool_duration_seconds", "MCP tool call duration in seconds.", MCP_DURATION_BUCKETS, ["tool"]);
    this.httpInFlight.set({}, 0);
    this.sseClients.set({}, 0);
    this.paseoReconnects.inc({}, 0);
    this.dbTransactions.inc({ outcome: "commit" }, 0);
    this.dbTransactions.inc({ outcome: "rollback" }, 0);
    this.unsubscribers.push(this.registry.onScrape(() => this.collectRuntimeMetrics()));
    if (options.dbFile && options.dbFile !== ":memory:") {
      const dbFile = options.dbFile;
      this.unsubscribers.push(this.registry.onScrape(() => this.collectDbFileBytes(dbFile)));
    }
    if (this.metricsEnabled) this.runtime.enable();
  }

  get eventLoopMonitorActive(): boolean {
    return this.runtime.active;
  }

  httpRequestStarted(): void {
    this.httpInFlight.inc();
  }

  httpRequestFinished(): void {
    this.httpInFlight.dec();
  }

  observeHttpRequest(observation: HttpObservation): void {
    const statusClass = observation.status >= 100 && observation.status <= 599
      ? `${Math.floor(observation.status / 100)}xx`
      : "other";
    this.httpRequests.inc({ method: observation.method, route: observation.route, status_class: statusClass });
    this.httpDuration.observe({ method: observation.method, route: observation.route }, observation.durationMs / 1000);
    if (observation.status < 500 && observation.durationMs < this.slowRequestMs) return;
    writeStructuredLog(observation.status >= 500 ? "error" : "warn", {
      event: "http_slow_request",
      method: observation.method,
      route: observation.route,
      status: observation.status,
      durationMs: roundDurationMs(observation.durationMs),
      at: new Date().toISOString(),
    });
  }

  sqlMeta(sql: string): SqlMeta {
    return normalizeSql(sql);
  }

  beginTransaction(): TransactionObservation {
    const state: TransactionState = { start: performance.now(), writes: 0, sqlSummary: "" };
    this.transactions.push(state);
    let ended = false;
    return {
      end: (outcome) => {
        if (ended) return;
        ended = true;
        const durationMs = performance.now() - state.start;
        const index = this.transactions.lastIndexOf(state);
        if (index >= 0) this.transactions.splice(index, 1);
        this.dbTransactions.inc({ outcome });
        this.dbTransactionDuration.observe({}, durationMs / 1000);
        if (state.writes === 0 || durationMs < this.slowTransactionMs) return;
        writeStructuredLog("warn", {
          event: "sqlite_slow_transaction",
          op: "transaction",
          sqlSummary: state.sqlSummary || "transaction",
          durationMs: roundDurationMs(durationMs),
          at: new Date().toISOString(),
        });
      },
    };
  }

  observeDbQuery(meta: SqlMeta, durationMs: number): void {
    this.dbQueries.inc({ op: meta.op });
    this.dbQueryDuration.observe({ op: meta.op }, durationMs / 1000);
    if (meta.op === "insert" || meta.op === "update" || meta.op === "delete") {
      const transaction = this.transactions.at(-1);
      if (transaction) {
        transaction.writes += 1;
        if (!transaction.sqlSummary) transaction.sqlSummary = meta.sqlSummary;
      }
    }
    if (durationMs < this.slowQueryMs) return;
    writeStructuredLog("warn", {
      event: "sqlite_slow_query",
      op: meta.op,
      sqlSummary: meta.sqlSummary,
      durationMs: roundDurationMs(durationMs),
      at: new Date().toISOString(),
    });
  }

  sseClientOpened(): void {
    this.sseClients.inc();
  }

  sseClientClosed(): void {
    this.sseClients.dec();
  }

  paseoReconnected(): void {
    this.paseoReconnects.inc();
  }

  setPaseoConnections(counts: Record<string, number>): void {
    const totals: Record<string, number> = Object.fromEntries(CONNECTION_PHASES.map((phase) => [phase, 0]));
    for (const [phase, count] of Object.entries(counts)) {
      const label = (CONNECTION_PHASES as readonly string[]).includes(phase) ? phase : "other";
      totals[label] = (totals[label] ?? 0) + count;
    }
    for (const phase of CONNECTION_PHASES) this.paseoConnections.set({ phase }, totals[phase] ?? 0);
  }

  setStageRuns(counts: Record<string, number>): void {
    const totals: Record<string, number> = Object.fromEntries(STAGE_STATUS_LABELS.map((status) => [status, 0]));
    for (const [status, count] of Object.entries(counts)) {
      const label = (STAGE_RUN_STATUSES as readonly string[]).includes(status) ? status : "other";
      totals[label] = (totals[label] ?? 0) + count;
    }
    for (const status of STAGE_STATUS_LABELS) this.stageRuns.set({ status }, totals[status] ?? 0);
  }

  observeTimerSweep(durationMs: number): void {
    this.timerSweep.observe({}, durationMs / 1000);
  }

  observeMcpToolCall(tool: string, outcome: McpToolOutcome, durationMs: number): void {
    const label = tool || "unknown";
    this.mcpToolCalls.inc({ tool: label, outcome });
    this.mcpToolDuration.observe({ tool: label }, durationMs / 1000);
  }

  onScrape(callback: () => void): () => void {
    const unsubscribe = this.registry.onScrape(callback);
    this.unsubscribers.push(unsubscribe);
    return unsubscribe;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.runtime.disable();
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.transactions.length = 0;
  }

  private collectRuntimeMetrics(): void {
    const sample = this.runtime.sample();
    this.processResidentMemory.set({}, sample.residentMemoryBytes);
    this.processHeapUsed.set({}, sample.heapUsedBytes);
    this.processHeapTotal.set({}, sample.heapTotalBytes);
    this.processExternalMemory.set({}, sample.externalMemoryBytes);
    this.processCpu.set({ mode: "user" }, sample.cpuUserSeconds);
    this.processCpu.set({ mode: "system" }, sample.cpuSystemSeconds);
    this.processUptime.set({}, sample.uptimeSeconds);
    this.eventLoopLag.set({ quantile: "p50" }, sample.eventLoopLagSeconds.p50);
    this.eventLoopLag.set({ quantile: "p95" }, sample.eventLoopLagSeconds.p95);
    this.eventLoopLag.set({ quantile: "p99" }, sample.eventLoopLagSeconds.p99);
    this.eventLoopLag.set({ quantile: "max" }, sample.eventLoopLagSeconds.max);
  }

  private collectDbFileBytes(file: string): void {
    for (const [role, suffix] of [["main", ""], ["wal", "-wal"], ["shm", "-shm"]] as const) {
      let size = 0;
      try {
        size = statSync(`${file}${suffix}`).size;
      } catch {
        // Missing WAL/SHM files mean zero bytes on disk.
      }
      this.dbFileBytes.set({ file: role }, size);
    }
  }
}

export function createObservability(options: ObservabilityOptions = {}): Observability {
  return new Observability(options);
}