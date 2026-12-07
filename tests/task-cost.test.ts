import { expect, it } from "vitest";
import { reuseUsageBaseline, summarizeTaskCost } from "../server/domain/task-cost.js";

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
