import { expect, it } from "vitest";
import type { StageRunRow } from "../server/store/stage-runs.js";
import { reuseUsageBaseline, stageRunUsage, summarizeTaskCost, updateUsageHistory } from "../server/domain/task-cost.js";

it("keeps unreported metrics null and separates Agent runtime from human wait", () => {
  const task = { current_run_id: null, closed_at: null, completed_at: "2026-12-01T21:00:00Z", auto_reject_count: 0, max_rejects: 3 };
  const agent = { id: "run_old", task_stage_id: "old", kind: "agent", status: "rejected",
    started_at: "2026-12-01T09:00:00Z", finished_at: "2026-12-01T09:30:00Z", usage_json: null } as const;
  const review = { id: "run_review", task_stage_id: "review", kind: "human_only", status: "delivered",
    started_at: "2026-12-01T09:30:00Z", finished_at: task.completed_at, usage_json: null } as const;
  expect(summarizeTaskCost(task, [agent, review], [], new Date("2026-12-02T00:00:00Z"))).toEqual({
    inputTokens: null, cachedInputTokens: null, outputTokens: null, totalCostUsd: null, contextWindow: null,
    usageCoverage: { totalAgentRuns: 1, reportedTokenRuns: 0, reportedCostRuns: 0 },
    duration: { activeRunMs: 1_800_000, wallClockMs: 43_200_000 },
    rejects: { totalRejects: 1, currentAutoRejectCount: 0, softLimit: 3, hardLimit: 6 },
  });
});

it("keeps known counters across reuse without borrowing another Agent or endpoint's counters", () => {
  const updatedAt = "2026-12-01T10:00:00Z";
  const matching = { paseoAgentId: "agt_1", endpoint: "con_1:2", latest: { inputTokens: 41, contextWindowUsedTokens: 100 },
    snapshotUpdatedAt: updatedAt };
  const unrelated = { latest: { inputTokens: 999, outputTokens: 999 }, snapshotUpdatedAt: "2026-12-01T12:00:00Z" };
  const runs = [{ usage_json: JSON.stringify({ usage_segments: [matching,
    { ...matching, endpoint: "con_1:1", ...unrelated }, { ...matching, paseoAgentId: "agt_2", ...unrelated },
    { ...matching, latest: null, baseline: { totalCostUsd: 0 } },
  ] }) }];
  expect(reuseUsageBaseline(runs, { agentId: "agt_1", connectionId: "con_1", endpointGeneration: 2 }, { updatedAt: "2026-12-01T09:00:00Z" })).toEqual({
    updatedAt,
    baseline: { inputTokens: 41, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
      contextWindowUsedTokens: null, contextWindowMaxTokens: null },
  });
});

it("reuses the confirmed usage scope instead of an older higher range", () => {
  const binding = { agentId: "agt_1", connectionId: "con_1", endpointGeneration: 0 };
  const endpoint = "con_1:0";
  const context = { contextWindowUsedTokens: 10, contextWindowMaxTokens: 1000 };
  const runs = [{ usage_json: JSON.stringify({ usage_segments: [
    { paseoAgentId: binding.agentId, endpoint, usageScopeKey: "scope-a", snapshotUpdatedAt: "2026-12-13T00:00:00.000Z",
      latest: { inputTokens: 1000, cachedInputTokens: 8, outputTokens: 10, totalCostUsd: 1, ...context } },
    { paseoAgentId: binding.agentId, endpoint, usageScopeKey: "scope-b", snapshotUpdatedAt: "2026-12-13T00:00:02.000Z",
      latest: { inputTokens: 20, cachedInputTokens: null, outputTokens: 2, totalCostUsd: 0.02, ...context } },
  ] }) }];
  const baseline = reuseUsageBaseline(runs, binding, {
    updatedAt: "2026-12-13T00:00:02.000Z", usageScopeKey: "scope-b",
    lastUsage: { inputTokens: 20, cachedInputTokens: null, outputTokens: 2, totalCostUsd: 0.02, ...context },
  });
  expect(baseline.baseline).toEqual({
    inputTokens: 20, cachedInputTokens: null, outputTokens: 2, totalCostUsd: 0.02,
    contextWindowUsedTokens: null, contextWindowMaxTokens: null,
  });
  const run = {
    paseo_agent_id: binding.agentId, connection_id: binding.connectionId,
    paseo_endpoint_generation: binding.endpointGeneration, usage_json: null,
  } as StageRunRow;
  const history = updateUsageHistory(run, {
    usage: { inputTokens: 35, cachedInputTokens: null, outputTokens: 3, totalCostUsd: 0.035, contextWindowUsedTokens: 12, contextWindowMaxTokens: 1000 },
    updatedAt: "2026-12-13T00:00:04.000Z", observedAt: "2026-12-13T00:00:04.000Z", usageScopeKey: "scope-b",
  }, { baseline: baseline.baseline, updatedAt: baseline.updatedAt });
  const reported = stageRunUsage({ ...run, usage_json: history });
  expect(reported).toMatchObject({ inputTokens: 15, outputTokens: 1, cachedInputTokens: null });
  expect(reported?.totalCostUsd).toBeCloseTo(0.015);
});
