import { rejectHardLimit } from "@shared/reject-policy.js";
import type { AgentUsageDto, StageRunUsageDto, TaskCostSummaryDto } from "@shared/types.js";
import type { StageRunRow, TaskRow } from "../db.js";

const totals = ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd"] as const;
type TotalField = (typeof totals)[number];

type UsageSegment = {
  paseoAgentId: string;
  endpoint: string;
  segmentSeq: number;
  baseline: AgentUsageDto | null;
  baselineIncomplete: boolean;
  latest: AgentUsageDto | null;
  snapshotUpdatedAt: string | null;
  observedAt: string | null;
};

type UsageHistory = { usage_segments: UsageSegment[] };
type CostRun = Pick<StageRunRow, "id" | "kind" | "status" | "task_stage_id" | "started_at" | "finished_at" | "usage_json">;
type CostTask = Pick<TaskRow, "current_run_id" | "completed_at" | "closed_at" | "auto_reject_count" | "max_rejects">;

function readUsage(json: string | null | undefined): UsageSegment[] {
  if (!json) return [];
  return (JSON.parse(json) as UsageHistory).usage_segments;
}

export function reuseUsageBaseline(
  runs: Pick<StageRunRow, "usage_json">[], binding: { agentId: string; connectionId: string; endpointGeneration: number },
  snapshot: { lastUsage?: AgentUsageDto | null; updatedAt: string },
): { baseline: AgentUsageDto | null; updatedAt: string } {
  const endpoint = `${binding.connectionId}:${binding.endpointGeneration}`;
  const live = snapshot.lastUsage;
  const baseline: AgentUsageDto = {
    inputTokens: live?.inputTokens ?? null, cachedInputTokens: live?.cachedInputTokens ?? null,
    outputTokens: live?.outputTokens ?? null, totalCostUsd: live?.totalCostUsd ?? null,
    contextWindowUsedTokens: null, contextWindowMaxTokens: null,
  };
  let updatedAt = snapshot.updatedAt;
  let watermark = Date.parse(updatedAt);
  // These are cumulative session counters. Already observed values are a floor,
  // even when a fresh RPC returns an older or partial snapshot.
  for (const run of runs) {
    for (const segment of readUsage(run.usage_json)) {
      if (segment.paseoAgentId !== binding.agentId || segment.endpoint !== endpoint) continue;
      for (const key of totals) {
        const counter = Math.max(segment.baseline?.[key] ?? -1, segment.latest?.[key] ?? -1);
        if (counter > (baseline[key] ?? -1)) baseline[key] = counter;
      }
      if (!segment.snapshotUpdatedAt) continue;
      const time = Date.parse(segment.snapshotUpdatedAt);
      if (Number.isFinite(time) && (!Number.isFinite(watermark) || time > watermark)) {
        updatedAt = segment.snapshotUpdatedAt;
        watermark = time;
      }
    }
  }
  return { baseline: totals.some((key) => baseline[key] !== null) ? baseline : null, updatedAt };
}

export function updateUsageHistory(
  run: StageRunRow,
  observation: { usage: AgentUsageDto; updatedAt?: string; observedAt: string } | null,
  reuse?: { baseline: AgentUsageDto | null; updatedAt?: string },
): string | null {
  const { paseo_agent_id: agentId, connection_id: connectionId } = run;
  if (!agentId || !connectionId) return null;
  const endpoint = `${connectionId}:${run.paseo_endpoint_generation ?? 0}`;
  const segments = readUsage(run.usage_json);
  let segment = segments.at(-1);
  const newSegment = !segment || segment.paseoAgentId !== agentId || segment.endpoint !== endpoint || reuse !== undefined;
  if (newSegment) {
    segment = { paseoAgentId: agentId, endpoint, segmentSeq: segments.length, baseline: reuse?.baseline ?? null,
      baselineIncomplete: reuse !== undefined && totals.some((key) => reuse.baseline?.[key] == null),
      latest: null, snapshotUpdatedAt: reuse?.updatedAt ?? null, observedAt: null };
    segments.push(segment);
  }
  if (observation && segment) {
    const updatedAt = observation.updatedAt ?? null;
    const time = updatedAt ? Date.parse(updatedAt) : NaN;
    const watermark = segment.snapshotUpdatedAt ? Date.parse(segment.snapshotUpdatedAt) : NaN;
    if (Number.isFinite(watermark) && (!Number.isFinite(time) || time < watermark)) return null;
    if (!newSegment && updatedAt && segment.snapshotUpdatedAt === updatedAt && segment.latest
      && (Object.keys(observation.usage) as Array<keyof AgentUsageDto>).every((key) => observation.usage[key] === segment.latest?.[key])) return null;
    segment.latest = observation.usage;
    segment.snapshotUpdatedAt = updatedAt ?? segment.snapshotUpdatedAt;
    segment.observedAt = observation.observedAt;
  } else if (!newSegment) return null;
  return JSON.stringify({ usage_segments: segments } satisfies UsageHistory);
}

function netUsage(segment: UsageSegment, key: TotalField): number | null {
  const latest = segment.latest?.[key];
  if (latest == null) return null;
  const baseline = segment.baseline?.[key];
  return baseline == null ? latest : Math.max(0, latest - baseline);
}

function sumReported(values: Iterable<number | null>): number | null {
  let sum: number | null = null;
  for (const value of values) if (value !== null) sum = sum === null ? value : sum + value;
  return sum;
}

function summarizeRun(segments: UsageSegment[]): StageRunUsageDto | null {
  let observedAt: string | null = null;
  let context: AgentUsageDto | null = null;
  for (const segment of segments) {
    if (segment.observedAt !== null) observedAt = segment.observedAt;
    if (segment.latest?.contextWindowUsedTokens != null || segment.latest?.contextWindowMaxTokens != null) context = segment.latest;
  }
  if (!observedAt) return null;
  return {
    inputTokens: sumReported(segments.map((segment) => netUsage(segment, "inputTokens"))),
    cachedInputTokens: sumReported(segments.map((segment) => netUsage(segment, "cachedInputTokens"))),
    outputTokens: sumReported(segments.map((segment) => netUsage(segment, "outputTokens"))),
    totalCostUsd: sumReported(segments.map((segment) => netUsage(segment, "totalCostUsd"))),
    contextWindowUsedTokens: context?.contextWindowUsedTokens ?? null,
    contextWindowMaxTokens: context?.contextWindowMaxTokens ?? null,
    observedAt,
  };
}

export function stageRunUsage(run: StageRunRow): StageRunUsageDto | null {
  return summarizeRun(readUsage(run.usage_json));
}

function taskTotal(sessions: Iterable<UsageSegment[]>, key: TotalField): number | null {
  let sum: number | null = null;
  for (const segments of sessions) {
    // One missing baseline for this counter makes per-run addition unsafe for the entire session.
    const incomplete = segments.some((segment) => segment.baselineIncomplete && segment.baseline?.[key] == null && segment.latest?.[key] != null);
    let subtotal: number | null = null;
    for (const segment of segments) {
      const value = incomplete ? segment.latest?.[key] ?? null : netUsage(segment, key);
      if (value !== null) subtotal = subtotal === null ? value : incomplete ? Math.max(subtotal, value) : subtotal + value;
    }
    if (subtotal !== null) sum = sum === null ? subtotal : sum + subtotal;
  }
  return sum;
}

export function summarizeTaskCost(
  task: CostTask, runs: CostRun[], stages: Array<{ id: string; name: string }>, now: Date,
): TaskCostSummaryDto {
  const sessions = new Map<string, UsageSegment[]>();
  const usageCoverage = { totalAgentRuns: 0, reportedTokenRuns: 0, reportedCostRuns: 0 };
  let activeRunMs = 0;
  let startedAt: number | null = null;
  let totalRejects = 0;
  let context: { run: CostRun; segment: UsageSegment; current: boolean } | null = null;
  for (const run of runs) {
    const start = Date.parse(run.started_at);
    if (Number.isFinite(start)) startedAt = startedAt === null ? start : Math.min(startedAt, start);
    if (run.status === "rejected") totalRejects += 1;
    if (run.kind !== "agent") continue;
    if (Number.isFinite(start)) activeRunMs += Math.max(0, (run.finished_at ? Date.parse(run.finished_at) : now.getTime()) - start);
    usageCoverage.totalAgentRuns += 1;
    const segments = readUsage(run.usage_json);
    if (segments.some(({ latest }) => latest?.inputTokens != null || latest?.cachedInputTokens != null || latest?.outputTokens != null)) usageCoverage.reportedTokenRuns += 1;
    if (segments.some(({ latest }) => latest?.totalCostUsd != null)) usageCoverage.reportedCostRuns += 1;
    let contextSegment: UsageSegment | null = null;
    for (const segment of segments) {
      const key = `${segment.endpoint}:${segment.paseoAgentId}`;
      const session = sessions.get(key);
      if (session) session.push(segment);
      else sessions.set(key, [segment]);
      if (segment.latest?.contextWindowUsedTokens != null) contextSegment = segment;
    }
    const current = task.current_run_id === run.id && !run.finished_at;
    if (contextSegment && (!context || (current && !context.current) || (current === context.current
      && (run.started_at > context.run.started_at || (run.started_at === context.run.started_at && run.id > context.run.id))))) {
      context = { run, segment: contextSegment, current };
    }
  }
  const usedTokens = context?.segment.latest?.contextWindowUsedTokens ?? null;
  const maxTokens = context?.segment.latest?.contextWindowMaxTokens ?? null;
  const finishedAt = task.closed_at ?? task.completed_at;
  return {
    inputTokens: taskTotal(sessions.values(), "inputTokens"), cachedInputTokens: taskTotal(sessions.values(), "cachedInputTokens"),
    outputTokens: taskTotal(sessions.values(), "outputTokens"), totalCostUsd: taskTotal(sessions.values(), "totalCostUsd"),
    usageCoverage,
    contextWindow: context && usedTokens !== null ? {
      usedTokens, maxTokens, ratio: maxTokens !== null && maxTokens > 0 ? usedTokens / maxTokens : null,
      runId: context.run.id, stageName: stages.find(({ id }) => id === context.run.task_stage_id)?.name ?? context.run.task_stage_id,
      observedAt: context.segment.observedAt,
    } : null,
    duration: { activeRunMs, wallClockMs: startedAt === null ? null : Math.max(0, (finishedAt ? Date.parse(finishedAt) : now.getTime()) - startedAt) },
    rejects: { totalRejects, currentAutoRejectCount: task.auto_reject_count, softLimit: task.max_rejects, hardLimit: rejectHardLimit(task.max_rejects) },
  };
}
