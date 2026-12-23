import { afterEach, describe, expect, it, vi } from "vitest";
import { createObservability } from "../server/observability/index.js";
import type { MetricsSnapshot } from "../server/observability/registry.js";
import {
  DEFAULT_EVENT_LOOP_RESOLUTION_MS,
  DEFAULT_EVENT_LOOP_WINDOW_MS,
  RuntimeSampler,
  type EventLoopMonitor,
} from "../server/observability/runtime.js";
import { startMetricsServer } from "../server/observability/server.js";

function createFakeMonitor() {
  const state = {
    enabled: false,
    resetCalls: 0,
    enableCalls: 0,
    disableCalls: 0,
    count: 0,
    p50: 0,
    p95: 0,
    p99: 0,
    max: 0,
  };
  const monitor: EventLoopMonitor = {
    enable: () => {
      state.enableCalls += 1;
      const changed = !state.enabled;
      state.enabled = true;
      return changed;
    },
    disable: () => {
      state.disableCalls += 1;
      const changed = state.enabled;
      state.enabled = false;
      return changed;
    },
    reset: () => {
      state.resetCalls += 1;
      state.count = 0;
      state.p50 = 511;
      state.p95 = 511;
      state.p99 = 511;
      state.max = 0;
    },
    percentile: (value: number) => {
      if (value === 50) return state.p50;
      if (value === 95) return state.p95;
      if (value === 99) return state.p99;
      return 0;
    },
    get max() {
      return state.max;
    },
    get count() {
      return state.count;
    },
  };
  return { state, monitor };
}

function seriesValue(snapshot: MetricsSnapshot, name: string, labels: Record<string, string> = {}): number | undefined {
  return snapshot[name]?.series.find((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value))?.value;
}

function busyWaitMs(durationMs: number): void {
  const end = performance.now() + durationMs;
  while (performance.now() < end) {
    // Deliberate synchronous stall to produce measurable event loop delay.
  }
}

function parseEventLoopLagFromText(body: string): Record<"p50" | "p95" | "p99" | "max", number> {
  const read = (quantile: string): number => {
    const match = body.match(new RegExp(`^folio_nodejs_eventloop_lag_seconds\\{quantile="${quantile}"\\} ([\\d.e+-]+)$`, "m"));
    if (!match) throw new Error(`missing quantile ${quantile} in metrics output`);
    return Number(match[1]);
  };
  return {
    p50: read("p50"),
    p95: read("p95"),
    p99: read("p99"),
    max: read("max"),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RuntimeSampler deterministic window rotation and baseline subtraction", () => {
  it("subtracts the 20ms resolution baseline, clamps non-negative, and masks empty histogram noise", () => {
    vi.useFakeTimers();
    const { state, monitor } = createFakeMonitor();
    const sampler = new RuntimeSampler({ monitor });

    expect(DEFAULT_EVENT_LOOP_RESOLUTION_MS).toBe(20);
    expect(DEFAULT_EVENT_LOOP_WINDOW_MS).toBe(30_000);
    expect(state.enableCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(sampler.sample().eventLoopLagSeconds).toEqual({ p50: 0, p95: 0, p99: 0, max: 0 });

    sampler.enable();
    expect(vi.getTimerCount()).toBe(1);

    // Node 24 HDRHistogram returns 511ns noise when count === 0.
    state.count = 0;
    state.p50 = 511;
    state.p95 = 511;
    state.p99 = 511;
    state.max = 0;
    expect(sampler.sample().eventLoopLagSeconds).toEqual({ p50: 0, p95: 0, p99: 0, max: 0 });

    // Values below resolutionNs clamp to +0 (never negative or -0).
    state.count = 5;
    state.p50 = 15_000_000;
    state.p95 = 20_000_000;
    state.p99 = 22_500_000;
    state.max = 102_500_000;
    const sample = sampler.sample().eventLoopLagSeconds;
    expect(Object.is(sample.p50, 0)).toBe(true);
    expect(Object.is(sample.p95, 0)).toBe(true);
    expect(sample.p99).toBeCloseTo(0.0025, 9);
    expect(sample.max).toBeCloseTo(0.0825, 9);
    expect(sample.p50).toBeLessThanOrEqual(sample.p95);
    expect(sample.p95).toBeLessThanOrEqual(sample.p99);
    expect(sample.p99).toBeLessThanOrEqual(sample.max);

    // Non-finite values collapse safely to 0.
    state.p50 = Number.NaN;
    state.p95 = Number.POSITIVE_INFINITY;
    state.p99 = Number.NEGATIVE_INFINITY;
    state.max = Number.NaN;
    expect(sampler.sample().eventLoopLagSeconds).toEqual({ p50: 0, p95: 0, p99: 0, max: 0 });

    sampler.disable();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads live histogram non-destructively before first window, then serves immutable completed snapshots", () => {
    vi.useFakeTimers();
    const { state, monitor } = createFakeMonitor();
    const sampler = new RuntimeSampler({ monitor });

    sampler.enable();
    const resetAfterEnable = state.resetCalls;

    // Before first 30s rotation, scrapes read live values without calling reset().
    state.count = 10;
    state.p50 = 23_000_000;
    state.p95 = 29_000_000;
    state.p99 = 30_000_000;
    state.max = 326_000_000;
    const firstRead = sampler.sample().eventLoopLagSeconds;
    const secondRead = sampler.sample().eventLoopLagSeconds;
    expect(firstRead).toEqual(secondRead);
    expect(firstRead.p50).toBeCloseTo(0.003, 9);
    expect(firstRead.max).toBeCloseTo(0.306, 9);
    expect(state.resetCalls).toBe(resetAfterEnable);

    // Advance one full 30s window: snapshot captures spike and resets monitor.
    vi.advanceTimersByTime(DEFAULT_EVENT_LOOP_WINDOW_MS);
    expect(state.resetCalls).toBe(resetAfterEnable + 1);
    expect(state.count).toBe(0);

    // Subsequent window is idle with new values; scrapes must still return the completed spike snapshot.
    state.count = 20;
    state.p50 = 21_000_000;
    state.p95 = 22_000_000;
    state.p99 = 23_000_000;
    state.max = 24_000_000;
    const snap1 = sampler.sample().eventLoopLagSeconds;
    snap1.max = 999; // Mutating caller's copy must not corrupt internal snapshot.
    const snap2 = sampler.sample().eventLoopLagSeconds;
    const snap3 = sampler.sample().eventLoopLagSeconds;
    expect(snap2).toEqual(snap3);
    expect(snap2.max).toBeCloseTo(0.306, 9);
    expect(snap2.p50).toBeCloseTo(0.003, 9);
    expect(state.resetCalls).toBe(resetAfterEnable + 1);

    // Next 30s window completes: spike is gone and idle window is published.
    vi.advanceTimersByTime(DEFAULT_EVENT_LOOP_WINDOW_MS);
    expect(state.resetCalls).toBe(resetAfterEnable + 2);
    const idleSnap = sampler.sample().eventLoopLagSeconds;
    expect(idleSnap.p50).toBeCloseTo(0.001, 9);
    expect(idleSnap.p95).toBeCloseTo(0.002, 9);
    expect(idleSnap.p99).toBeCloseTo(0.003, 9);
    expect(idleSnap.max).toBeCloseTo(0.004, 9);

    // Completed empty window resets snapshot to all zeroes instead of holding stale data.
    vi.advanceTimersByTime(DEFAULT_EVENT_LOOP_WINDOW_MS);
    expect(state.resetCalls).toBe(resetAfterEnable + 3);
    expect(sampler.sample().eventLoopLagSeconds).toEqual({ p50: 0, p95: 0, p99: 0, max: 0 });

    sampler.disable();
  });

  it("releases unref'd interval on disable, ignores duplicate enable/disable, and clears stale state on re-enable", () => {
    vi.useFakeTimers();
    const { state, monitor } = createFakeMonitor();
    const sampler = new RuntimeSampler({ monitor });

    // Pre-populate stale monitor data before enable.
    state.count = 99;
    state.p50 = 100_000_000;
    state.max = 500_000_000;

    sampler.enable();
    expect(state.count).toBe(0);
    expect(vi.getTimerCount()).toBe(1);

    // Calling enable again is idempotent.
    sampler.enable();
    expect(vi.getTimerCount()).toBe(1);
    expect(state.enableCalls).toBe(1);

    // Rotate a spike into snapshot, then disable.
    state.count = 10;
    state.p50 = 50_000_000;
    state.max = 200_000_000;
    vi.advanceTimersByTime(DEFAULT_EVENT_LOOP_WINDOW_MS);
    expect(sampler.sample().eventLoopLagSeconds.max).toBeCloseTo(0.18, 9);

    sampler.disable();
    expect(sampler.active).toBe(false);
    expect(state.disableCalls).toBe(1);
    expect(state.count).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(sampler.sample().eventLoopLagSeconds).toEqual({ p50: 0, p95: 0, p99: 0, max: 0 });

    // Calling disable again is idempotent.
    sampler.disable();
    expect(state.disableCalls).toBe(1);

    // Re-enabling starts clean without leaking the previous snapshot or stale histogram values.
    state.count = 12;
    state.p50 = 80_000_000;
    state.max = 400_000_000;
    sampler.enable();
    expect(vi.getTimerCount()).toBe(1);
    expect(sampler.sample().eventLoopLagSeconds).toEqual({ p50: 0, p95: 0, p99: 0, max: 0 });

    sampler.disable();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not allocate any interval timer when observability metrics are disabled", () => {
    vi.useFakeTimers();
    const observability = createObservability({ metricsEnabled: false });
    try {
      expect(observability.eventLoopMonitorActive).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      observability.registry.render();
      const snapshot = observability.registry.snapshot();
      for (const quantile of ["p50", "p95", "p99", "max"]) {
        expect(seriesValue(snapshot, "folio_nodejs_eventloop_lag_seconds", { quantile })).toBe(0);
      }
    } finally {
      observability.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("marks the rotation timer as unref so it never blocks process exit", () => {
    const unref = vi.fn();
    const fakeTimer = { unref } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(fakeTimer);
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
    const { monitor } = createFakeMonitor();
    const sampler = new RuntimeSampler({ monitor });
    sampler.enable();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), DEFAULT_EVENT_LOOP_WINDOW_MS);
    expect(unref).toHaveBeenCalledTimes(1);
    sampler.disable();
    expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);
  });
});

describe("RuntimeSampler real perf_hooks window rotation integration", () => {
  it("removes the 20ms baseline, serves consistent concurrent scrapes, and recovers after a spike window", async () => {
    const windowMs = 1_000;
    const observability = createObservability({ metricsEnabled: true, eventLoopWindowMs: windowMs });
    const handle = await startMetricsServer({ registry: observability.registry, port: 0, host: "127.0.0.1" });
    const url = `http://127.0.0.1:${handle.port}/metrics`;
    const scrape = async () => parseEventLoopLagFromText(await (await fetch(url)).text());

    try {
      // Allow one full idle window to finish, then confirm baseline offset is gone.
      await new Promise((resolve) => setTimeout(resolve, windowMs + 150));
      const idleBefore = await scrape();
      expect(idleBefore.p50).toBeGreaterThanOrEqual(0);
      expect(idleBefore.p50).toBeLessThan(0.02);

      // Inject a ~120ms synchronous stall inside the next window.
      await new Promise((resolve) => setTimeout(resolve, 40));
      busyWaitMs(120);

      // Poll until the rotated window publishes the spike snapshot.
      let spike: Record<"p50" | "p95" | "p99" | "max", number> | undefined;
      await expect.poll(async () => {
        const current = await scrape();
        if (current.max >= 0.05) {
          spike = current;
          return true;
        }
        return false;
      }, { timeout: windowMs * 4, interval: 25 }).toBe(true);

      // Concurrent and repeated scrapes within the same window must return identical readings without clearing.
      const [c1, c2, c3] = await Promise.all([scrape(), scrape(), scrape()]);
      expect(c1.max).toBeGreaterThanOrEqual(0.05);
      expect(c1).toEqual(c2);
      expect(c2).toEqual(c3);
      expect(spike).toBeDefined();

      // After the spike window completes and an idle window rotates, max drops back to idle level.
      await expect.poll(async () => {
        const current = await scrape();
        return current.max < 0.05 && current.p50 < 0.02;
      }, { timeout: windowMs * 5, interval: 50 }).toBe(true);
    } finally {
      await handle.close();
      observability.close();
    }
    expect(observability.eventLoopMonitorActive).toBe(false);
  }, 15_000);
});
