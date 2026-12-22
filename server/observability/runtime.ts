import { monitorEventLoopDelay, type ELDHistogram } from "node:perf_hooks";

export const DEFAULT_EVENT_LOOP_RESOLUTION_MS = 20;
export const DEFAULT_EVENT_LOOP_WINDOW_MS = 30_000;

export type EventLoopLagSeconds = {
  p50: number;
  p95: number;
  p99: number;
  max: number;
};

export type EventLoopMonitor = Pick<ELDHistogram, "enable" | "disable" | "reset" | "percentile" | "max" | "count">;

export type RuntimeSamplerOptions = {
  resolutionMs?: number;
  windowMs?: number;
  monitor?: EventLoopMonitor;
};

export type RuntimeSample = {
  residentMemoryBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalMemoryBytes: number;
  cpuUserSeconds: number;
  cpuSystemSeconds: number;
  uptimeSeconds: number;
  eventLoopLagSeconds: EventLoopLagSeconds;
};

function zeroEventLoopLag(): EventLoopLagSeconds {
  return { p50: 0, p95: 0, p99: 0, max: 0 };
}

function normalizePositiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export class RuntimeSampler {
  private readonly monitor: EventLoopMonitor;
  private readonly resolutionMs: number;
  private readonly windowMs: number;
  private enabled = false;
  private rotateTimer: ReturnType<typeof setInterval> | null = null;
  private snapshot: EventLoopLagSeconds | null = null;

  constructor(options: RuntimeSamplerOptions = {}) {
    this.resolutionMs = normalizePositiveMs(options.resolutionMs, DEFAULT_EVENT_LOOP_RESOLUTION_MS);
    this.windowMs = normalizePositiveMs(options.windowMs, DEFAULT_EVENT_LOOP_WINDOW_MS);
    this.monitor = options.monitor ?? monitorEventLoopDelay({ resolution: this.resolutionMs });
  }

  get active(): boolean {
    return this.enabled;
  }

  enable(): void {
    if (this.enabled) return;
    this.snapshot = null;
    this.monitor.reset();
    this.monitor.enable();
    this.enabled = true;
    this.rotateTimer = setInterval(() => this.rotate(), this.windowMs);
    this.rotateTimer.unref?.();
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    if (this.rotateTimer !== null) {
      clearInterval(this.rotateTimer);
      this.rotateTimer = null;
    }
    this.snapshot = null;
    this.monitor.disable();
    this.monitor.reset();
  }

  sample(): RuntimeSample {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const eventLoopLagSeconds = !this.enabled
      ? zeroEventLoopLag()
      : this.snapshot
        ? { ...this.snapshot }
        : this.readEventLoopLag();
    return {
      residentMemoryBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalMemoryBytes: memory.external,
      cpuUserSeconds: cpu.user / 1e6,
      cpuSystemSeconds: cpu.system / 1e6,
      uptimeSeconds: process.uptime(),
      eventLoopLagSeconds,
    };
  }

  private rotate(): void {
    if (!this.enabled) return;
    this.snapshot = this.readEventLoopLag();
    this.monitor.reset();
  }

  private readEventLoopLag(): EventLoopLagSeconds {
    if (!this.enabled) return zeroEventLoopLag();
    const rawCount: number | bigint = this.monitor.count;
    const count = typeof rawCount === "bigint" ? Number(rawCount) : rawCount;
    if (!Number.isFinite(count) || count <= 0) return zeroEventLoopLag();
    const baselineNs = this.resolutionMs * 1e6;
    const toSeconds = (value: number | bigint): number => {
      const numeric = typeof value === "bigint" ? Number(value) : value;
      if (!Number.isFinite(numeric)) return 0;
      const adjusted = numeric - baselineNs;
      return adjusted > 0 ? adjusted / 1e9 : 0;
    };
    return {
      p50: toSeconds(this.monitor.percentile(50)),
      p95: toSeconds(this.monitor.percentile(95)),
      p99: toSeconds(this.monitor.percentile(99)),
      max: toSeconds(this.monitor.max),
    };
  }
}