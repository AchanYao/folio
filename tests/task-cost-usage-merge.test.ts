import { expect, it } from "vitest";
import type { AgentUsageDto } from "@shared/dto/connection.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import {
  hasNewUsageTotals, openUsageRange, readUsageSegments, stageRunUsage, updateUsageHistory,
} from "../server/domain/task-cost.js";

const usage = (values: Partial<AgentUsageDto> = {}): AgentUsageDto => ({
  inputTokens: null, cachedInputTokens: null, outputTokens: null, totalCostUsd: null,
  contextWindowUsedTokens: null, contextWindowMaxTokens: null, ...values,
});
const run = (usageJson: string | null = null, overrides: Partial<StageRunRow> = {}): StageRunRow => ({
  paseo_agent_id: "agt_1", connection_id: "con_1", paseo_endpoint_generation: 0,
  usage_json: usageJson, ...overrides,
} as StageRunRow);
const observed = (value: AgentUsageDto, updatedAt: string, observedAt = updatedAt, usageScopeKey: string | null = "scope-a") =>
  ({ usage: value, updatedAt, observedAt, usageScopeKey });

it("monotonically merges cumulative totals per field and updates instantaneous context", () => {
  const first = updateUsageHistory(run(), observed(usage({
    inputTokens: 100, outputTokens: 10, totalCostUsd: 1,
    contextWindowUsedTokens: 50, contextWindowMaxTokens: 100,
  }), "2026-12-28T00:00:00.000Z"));
  expect(first).not.toBeNull();
  const second = updateUsageHistory(run(first), observed(usage({
    inputTokens: 80, cachedInputTokens: 20,
    contextWindowUsedTokens: 30,
  }), "2026-12-28T00:00:02.000Z"));
  expect(second).not.toBeNull();
  const latest = readUsageSegments(second)[0]?.latest;
  expect(latest).toEqual({
    inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, totalCostUsd: 1,
    contextWindowUsedTokens: 30, contextWindowMaxTokens: 100,
  });
  expect(stageRunUsage(run(second))).toMatchObject({
    inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, totalCostUsd: 1,
    contextWindowUsedTokens: 30, contextWindowMaxTokens: 100,
  });
  expect(updateUsageHistory(run(second), observed(usage({
    inputTokens: 80, cachedInputTokens: 20,
    contextWindowUsedTokens: 30, contextWindowMaxTokens: null,
  }), "2026-12-28T00:00:02.000Z", "2026-12-28T00:00:05.000Z"))).toBeNull();
});

it("keeps stale snapshots from regressing context while max-merging same-scope totals", () => {
  const active = JSON.stringify({ usage_segments: [{
    paseoAgentId: "agt_1", endpoint: "con_1:0", segmentSeq: 0,
    baseline: null, baselineIncomplete: false,
    latest: usage({
      inputTokens: 100, outputTokens: 10, totalCostUsd: 0,
      contextWindowUsedTokens: 50, contextWindowMaxTokens: 100,
    }),
    snapshotUpdatedAt: "2026-12-28T00:00:02.000Z",
    observedAt: "2026-12-28T00:00:02.000Z",
    usageScopeKey: "scope-a",
  }] });
  const stale = updateUsageHistory(run(active), observed(usage({
    inputTokens: 120, cachedInputTokens: 7, outputTokens: null, totalCostUsd: null,
    contextWindowUsedTokens: 10, contextWindowMaxTokens: 200,
  }), "2026-12-28T00:00:01.000Z", "2026-12-28T00:00:03.000Z", "scope-a"));
  expect(stale).not.toBeNull();
  const segment = readUsageSegments(stale)[0]!;
  expect(segment.latest).toEqual({
    inputTokens: 120, cachedInputTokens: 7, outputTokens: 10, totalCostUsd: 0,
    contextWindowUsedTokens: 50, contextWindowMaxTokens: 100,
  });
  expect(segment.snapshotUpdatedAt).toBe("2026-12-28T00:00:02.000Z");
  expect(segment.observedAt).toBe("2026-12-28T00:00:02.000Z");
  expect(updateUsageHistory(run(active), observed(usage({ inputTokens: 100 }),
    "2026-12-28T00:00:01.000Z", "2026-12-28T00:00:03.000Z", "scope-a"))).toBeNull();
  expect(updateUsageHistory(run(active), observed(usage({ inputTokens: 200 }),
    "2026-12-28T00:00:01.000Z", "2026-12-28T00:00:03.000Z", "scope-b"))).toBeNull();
  const missingScope = updateUsageHistory(run(active), observed(usage({ inputTokens: 200 }),
    "2026-12-28T00:00:01.000Z", "2026-12-28T00:00:03.000Z", null));
  expect(missingScope).toBeNull();
});

it("does not merge a stale unscoped counter across an unscoped provider reset", () => {
  const before = observed(usage({ inputTokens: 1000 }), "2026-12-28T00:00:01.000Z", undefined, null);
  const original = updateUsageHistory(run(), before);
  const opened = openUsageRange(run(original), null);
  const reset = updateUsageHistory(run(opened), observed(usage({ inputTokens: 40 }), "2026-12-28T00:00:02.000Z", undefined, null));
  expect(stageRunUsage(run(reset))?.inputTokens).toBe(1040);
  const merged = updateUsageHistory(run(reset), before);
  expect(stageRunUsage(run(merged ?? reset))?.inputTokens).toBe(1040);
});

it("preserves legal zero, distinguishes unreported null, and gates only on new totals", () => {
  const zero = usage({ inputTokens: 0 });
  expect(hasNewUsageTotals(null, zero)).toBe(true);
  expect(hasNewUsageTotals(undefined, zero)).toBe(true);
  expect(hasNewUsageTotals(zero, usage({ inputTokens: 0 }))).toBe(false);
  expect(hasNewUsageTotals(zero, usage({ inputTokens: null }))).toBe(false);
  expect(hasNewUsageTotals(usage(), usage())).toBe(false);
  expect(hasNewUsageTotals(usage({ inputTokens: 5 }), usage({ inputTokens: 6 }))).toBe(true);
  expect(hasNewUsageTotals(usage({ inputTokens: 5 }), usage({ inputTokens: 5 }))).toBe(false);

  const first = updateUsageHistory(run(), observed(usage({
    inputTokens: 0, cachedInputTokens: null, totalCostUsd: 0,
    contextWindowUsedTokens: 10, contextWindowMaxTokens: 100,
  }), "2026-12-28T00:00:00.000Z"));
  const next = updateUsageHistory(run(first), observed(usage({
    inputTokens: null, cachedInputTokens: 0, totalCostUsd: null,
    contextWindowUsedTokens: 0, contextWindowMaxTokens: null,
  }), "2026-12-28T00:00:02.000Z"));
  expect(stageRunUsage(run(next))).toMatchObject({
    inputTokens: 0, cachedInputTokens: 0, outputTokens: null, totalCostUsd: 0,
    contextWindowUsedTokens: 0, contextWindowMaxTokens: 100,
  });
});

it("strict noNewSegment blocks missing, mismatched, and changed-scope observations", () => {
  const obs = observed(usage({ inputTokens: 140 }), "2026-12-28T00:00:04.000Z", undefined, "scope-a");
  expect(updateUsageHistory(run(), obs, undefined, { noNewSegment: true })).toBeNull();

  const active = updateUsageHistory(run(), observed(usage({ inputTokens: 100 }),
    "2026-12-28T00:00:00.000Z", undefined, "scope-a"))!;
  const same = updateUsageHistory(run(active), obs, undefined, { noNewSegment: true });
  expect(same).not.toBeNull();
  expect(readUsageSegments(same)).toHaveLength(1);
  expect(stageRunUsage(run(same))?.inputTokens).toBe(140);

  const otherScope = { ...obs, usageScopeKey: "scope-b" };
  expect(updateUsageHistory(run(active), otherScope, undefined, { noNewSegment: true })).toBeNull();
  const nullScope = { ...obs, usageScopeKey: null };
  expect(updateUsageHistory(run(active), nullScope, undefined, { noNewSegment: true })).toBeNull();
  expect(updateUsageHistory(run(active, { paseo_agent_id: "agt_2" }), obs, undefined, { noNewSegment: true })).toBeNull();
  expect(updateUsageHistory(run(active, { paseo_endpoint_generation: 1 }), obs, undefined, { noNewSegment: true })).toBeNull();

  const switched = updateUsageHistory(run(active), observed(usage({ inputTokens: 40 }),
    "2026-12-28T00:00:04.000Z", undefined, "scope-b"));
  expect(switched).not.toBeNull();
  const segments = readUsageSegments(switched);
  expect(segments).toHaveLength(2);
  expect(segments[1]).toMatchObject({
    carry: { inputTokens: 100 }, openedScopeKey: "scope-a", usageScopeKey: "scope-b",
    latest: expect.objectContaining({ inputTokens: 40 }),
  });
  expect(stageRunUsage(run(switched))?.inputTokens).toBe(140);
  const beforeSwitch = observed(usage({ inputTokens: 100 }), "2026-12-28T00:00:00.000Z", undefined, null);
  expect(updateUsageHistory(run(switched), beforeSwitch)).toBeNull();
});

it("seeds explicit empty segments with a nullable scope and initializes reuse scope", () => {
  const seeded = updateUsageHistory(run(), null, undefined, { usageScopeKey: "scope-seed" });
  expect(seeded).not.toBeNull();
  expect(readUsageSegments(seeded)[0]).toMatchObject({
    paseoAgentId: "agt_1", endpoint: "con_1:0", latest: null, observedAt: null, usageScopeKey: "scope-seed",
  });
  expect(updateUsageHistory(run(seeded), null)).toBeNull();
  const late = updateUsageHistory(run(seeded), observed(usage({ inputTokens: 12 }),
    "2026-12-28T00:00:05.000Z", undefined, "scope-seed"), undefined, { noNewSegment: true });
  expect(late).not.toBeNull();
  expect(readUsageSegments(late)).toHaveLength(1);
  expect(stageRunUsage(run(late))?.inputTokens).toBe(12);

  const nullSeeded = updateUsageHistory(run(), null, undefined, { usageScopeKey: null })!;
  expect(readUsageSegments(nullSeeded)[0]?.usageScopeKey).toBeNull();
  expect(updateUsageHistory(run(nullSeeded), observed(usage({ inputTokens: 9 }),
    "2026-12-28T00:00:05.000Z", undefined, "scope-other"), undefined, { noNewSegment: true })).toBeNull();
  const nullLate = updateUsageHistory(run(nullSeeded), observed(usage({ inputTokens: 9 }),
    "2026-12-28T00:00:05.000Z", undefined, null), undefined, { noNewSegment: true });
  expect(nullLate).not.toBeNull();
  expect(stageRunUsage(run(nullLate))?.inputTokens).toBe(9);

  const baseline = usage({ inputTokens: 20 });
  const reused = updateUsageHistory(run(), null, {
    baseline, updatedAt: "2026-12-28T00:00:00.000Z", usageScopeKey: "scope-r",
  })!;
  expect(readUsageSegments(reused)[0]).toMatchObject({ baseline, usageScopeKey: "scope-r" });
  const continued = updateUsageHistory(run(reused), observed(usage({ inputTokens: 25 }),
    "2026-12-28T00:00:04.000Z", undefined, "scope-r"));
  expect(stageRunUsage(run(continued))?.inputTokens).toBe(5);
  const countersReset = updateUsageHistory(run(reused), observed(usage({ inputTokens: 8 }),
    "2026-12-28T00:00:04.000Z", undefined, "scope-other"));
  expect(stageRunUsage(run(countersReset))?.inputTokens).toBe(8);
});
