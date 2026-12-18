import { monitorEventLoopDelay, type ELDHistogram } from "node:perf_hooks";

export type RuntimeSample = {
  residentMemoryBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalMemoryBytes: number;
  cpuUserSeconds: number;
  cpuSystemSeconds: number;
  uptimeSeconds: number;
  eventLoopLagSeconds: { p50: number; p95: number; p99: number; max: number };
};

export class RuntimeSampler {
  private readonly monitor: ELDHistogram;
  private enabled = false;

  constructor() {
    this.monitor = monitorEventLoopDelay({ resolution: 20 });
  }

  get active(): boolean {
    return this.enabled;
  }

  enable(): void {
    if (this.enabled) return;
    this.monitor.enable();
    this.enabled = true;
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.monitor.disable();
  }

  sample(): RuntimeSample {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const nanosToSeconds = (value: number | bigint): number => {
      const numeric = typeof value === "bigint" ? Number(value) : value;
      return Number.isFinite(numeric) && numeric > 0 ? numeric / 1e9 : 0;
    };
    const percentile = (value: number): number => {
      if (!this.enabled) return 0;
      return Number.isFinite(value) && value > 0 ? value / 1e9 : 0;
    };
    return {
      residentMemoryBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalMemoryBytes: memory.external,
      cpuUserSeconds: cpu.user / 1e6,
      cpuSystemSeconds: cpu.system / 1e6,
      uptimeSeconds: process.uptime(),
      eventLoopLagSeconds: {
        p50: percentile(this.monitor.percentile(50)),
        p95: percentile(this.monitor.percentile(95)),
        p99: percentile(this.monitor.percentile(99)),
        max: this.enabled ? nanosToSeconds(this.monitor.max) : 0,
      },
    };
  }
}