import { rejectHardLimit } from "@shared/reject-policy.js";
import type { AgentUsageDto } from "@shared/dto/connection.js";
import type { StageRunUsageDto } from "@shared/dto/workflow.js";
import type { TaskCostSummaryDto } from "@shared/dto/task.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";

const totals = ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd"] as const;
export type UsageTotalField = (typeof totals)[number];
const contexts = ["contextWindowUsedTokens", "contextWindowMaxTokens"] as const;
const usageFields = [...totals, ...contexts] as const;

export type UpdateUsageOptions = {
  noNewSegment?: boolean;
  usageScopeKey?: string | null;
};

export type UsageSegment = {
  paseoAgentId: string;
  endpoint: string;
  segmentSeq: number;
  baseline: AgentUsageDto | null;
  baselineIncomplete: boolean;
  latest: AgentUsageDto | null;
  snapshotUpdatedAt: string | null;
  observedAt: string | null;
  /** Previous range totals. Subtract only while the new counters continue that range. */
  carry?: Partial<Pick<AgentUsageDto, UsageTotalField>> | null;
  openedScopeKey?: string | null;
  usageScopeKey?: string | null;
};

type UsageHistory = { usage_segments: UsageSegment[] };
type CostRun = Pick<StageRunRow, "id" | "kind" | "status" | "task_stage_id" | "started_at" | "finished_at" | "usage_json">;
type CostTask = Pick<TaskRow, "current_run_id" | "completed_at" | "closed_at" | "auto_reject_count" | "max_rejects">;

export function readUsageSegments(json: string | null | undefined): UsageSegment[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as Partial<UsageHistory> | null;
    return Array.isArray(parsed?.usage_segments) ? parsed.usage_segments : [];
  } catch {
    return [];
  }
}

function readUsage(json: string | null | undefined): UsageSegment[] {
  return readUsageSegments(json);
}

export function reuseUsageBaseline(
  runs: Pick<StageRunRow, "usage_json">[], binding: { agentId: string; connectionId: string; endpointGeneration: number },
  snapshot: { lastUsage?: AgentUsageDto | null; updatedAt: string; usageScopeKey?: string | null },
): { baseline: AgentUsageDto | null; updatedAt: string } {
  const endpoint = `${binding.connectionId}:${binding.endpointGeneration}`;
  const scope = snapshot.usageScopeKey || null;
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
      // A provider switch resets the counters under a new scope. The old range's
      // higher raw totals are not a floor for the range the host is reporting now.
      if (scope && segment.usageScopeKey !== scope) continue;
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

/** Late settlement gate: at least one newly reported or strictly increased cumulative total. */
export function hasNewUsageTotals(previous: AgentUsageDto | null | undefined, next: AgentUsageDto): boolean {
  return totals.some((key) => {
    const prev = previous?.[key] ?? null;
    const value = next[key] ?? null;
    return value !== null && (prev === null || value > prev);
  });
}

function mergeTotals(
  previous: AgentUsageDto | null | undefined,
  next: AgentUsageDto,
): Pick<AgentUsageDto, UsageTotalField> {
  const merged = {} as Pick<AgentUsageDto, UsageTotalField>;
  for (const key of totals) {
    const prev = previous?.[key] ?? null;
    const value = next[key] ?? null;
    merged[key] = value === null ? prev : prev === null || value > prev ? value : prev;
  }
  return merged;
}

function sameUsage(left: AgentUsageDto | null | undefined, right: AgentUsageDto | null | undefined): boolean {
  return usageFields.every((key) => (left?.[key] ?? null) === (right?.[key] ?? null));
}

export function updateUsageHistory(
  run: StageRunRow,
  observation: { usage: AgentUsageDto; updatedAt?: string; observedAt: string; usageScopeKey?: string | null } | null,
  reuse?: { baseline: AgentUsageDto | null; updatedAt?: string; usageScopeKey?: string | null },
  options?: UpdateUsageOptions,
): string | null {
  const { paseo_agent_id: agentId, connection_id: connectionId } = run;
  if (!agentId || !connectionId) return null;
  const endpoint = `${connectionId}:${run.paseo_endpoint_generation ?? 0}`;
  const segments = readUsage(run.usage_json);
  const initialCount = segments.length;
  const initialLast = initialCount > 0 ? JSON.stringify(segments.at(-1)) : null;
  const last = segments.at(-1);
  const matches = last !== undefined && last.paseoAgentId === agentId && last.endpoint === endpoint;
  const noNewSegment = options?.noNewSegment === true;
  const openSegment = (): UsageSegment => {
    const segment: UsageSegment = {
      paseoAgentId: agentId, endpoint, segmentSeq: segments.length, baseline: reuse?.baseline ?? null,
      baselineIncomplete: reuse !== undefined && totals.some((key) => reuse.baseline?.[key] == null),
      latest: null, snapshotUpdatedAt: reuse?.updatedAt ?? null, observedAt: null,
      usageScopeKey: options?.usageScopeKey !== undefined ? options.usageScopeKey : reuse?.usageScopeKey ?? null,
    };
    segments.push(segment);
    return segment;
  };
  if (!observation) {
    // Existing null-observation behavior still opens a segment on mismatch/reuse.
    if ((!matches || reuse !== undefined) && !noNewSegment) openSegment();
    else if (matches && !noNewSegment && options?.usageScopeKey && last.latest === null && last.usageScopeKey == null
      && !last.baseline && !last.baselineIncomplete && last.openedScopeKey == null) last.usageScopeKey = options.usageScopeKey;
    else return null;
    return JSON.stringify({ usage_segments: segments } satisfies UsageHistory);
  }
  let segment: UsageSegment;
  let created = false;
  if (noNewSegment) {
    if (!matches || reuse !== undefined) return null;
    segment = last!;
  } else if (!matches || reuse !== undefined) {
    segment = openSegment();
    created = true;
  } else {
    segment = last!;
  }
  const obsScope = observation.usageScopeKey ?? null;
  const activeScope = segment.usageScopeKey ?? null;
  if (segment.openedScopeKey && segment.usageScopeKey && segment.usageScopeKey !== segment.openedScopeKey
    && obsScope === segment.openedScopeKey) return null;
  if (noNewSegment && obsScope !== activeScope) return null;
  const updatedAt = observation.updatedAt ?? null;
  const time = updatedAt ? Date.parse(updatedAt) : NaN;
  const watermark = segment.snapshotUpdatedAt ? Date.parse(segment.snapshotUpdatedAt) : NaN;
  const stale = Number.isFinite(watermark) && (!Number.isFinite(time) || time < watermark);
  if (stale) {
    // A range opened after a provider transition may still have no scope key.
    // An older unscoped counter might belong to the range frozen in its carry.
    if (obsScope !== activeScope || (obsScope === null && segment.openedScopeKey !== undefined)) return null;
    if (!segment.latest) return null;
    const merged: AgentUsageDto = {
      ...mergeTotals(segment.latest, observation.usage),
      contextWindowUsedTokens: segment.latest.contextWindowUsedTokens ?? null,
      contextWindowMaxTokens: segment.latest.contextWindowMaxTokens ?? null,
    };
    if (sameUsage(merged, segment.latest)) return null;
    segment.latest = merged;
    return JSON.stringify({ usage_segments: segments } satisfies UsageHistory);
  }
  const scopeChanged = obsScope !== null && activeScope !== null && obsScope !== activeScope;
  if (scopeChanged) {
    if (!segment.carry && (segment.latest || segment.baseline || segment.baselineIncomplete)) {
      const carry = carryFrom(segment.latest);
      const opened = segment.usageScopeKey!;
      segment = {
        paseoAgentId: segment.paseoAgentId, endpoint: segment.endpoint, segmentSeq: segments.length,
        baseline: null, baselineIncomplete: false, latest: null, snapshotUpdatedAt: null, observedAt: null,
        carry, openedScopeKey: opened, usageScopeKey: obsScope,
      };
      segments.push(segment);
      created = true;
    } else {
      segment.latest = null;
    }
  }
  const previous = segment.latest;
  const previousScope = segment.usageScopeKey ?? null;
  const merged: AgentUsageDto = {
    ...mergeTotals(previous, observation.usage),
    contextWindowUsedTokens: observation.usage.contextWindowUsedTokens ?? previous?.contextWindowUsedTokens ?? null,
    contextWindowMaxTokens: observation.usage.contextWindowMaxTokens ?? previous?.contextWindowMaxTokens ?? null,
  };
  if (!created && previous && updatedAt && segment.snapshotUpdatedAt === updatedAt
    && (obsScope === null || obsScope === previousScope) && sameUsage(merged, previous)) return null;
  if (observation.usageScopeKey) segment.usageScopeKey = observation.usageScopeKey;
  segment.latest = merged;
  if (updatedAt) segment.snapshotUpdatedAt = updatedAt;
  segment.observedAt = observation.observedAt;
  if (segments.length === initialCount && JSON.stringify(segments.at(-1)) === initialLast) return null;
  return JSON.stringify({ usage_segments: segments } satisfies UsageHistory);
}

/** Freeze the current counters and open a segment for a provider session that may reset them. */
export function openUsageRange(run: Pick<StageRunRow, "paseo_agent_id" | "connection_id" | "paseo_endpoint_generation" | "usage_json">, openedScopeKey: string | null): string | null {
  const agentId = run.paseo_agent_id;
  const connectionId = run.connection_id;
  if (!agentId || !connectionId) return null;
  const segments = readUsage(run.usage_json);
  const endpoint = `${connectionId}:${run.paseo_endpoint_generation ?? 0}`;
  const last = segments.at(-1);
  const same = last && last.paseoAgentId === agentId && last.endpoint === endpoint ? last : null;
  if (same?.carry && same.latest == null) return null;
  const carry = same ? carryFrom(same.latest) : null;
  // The frozen counters belong to the segment that produced them. A directory
  // snapshot can still name the previous provider session.
  const frozenScope = same?.usageScopeKey ?? openedScopeKey ?? null;
  segments.push({
    paseoAgentId: agentId, endpoint, segmentSeq: segments.length, baseline: null, baselineIncomplete: false,
    latest: null, snapshotUpdatedAt: null, observedAt: null, carry, openedScopeKey: frozenScope,
    usageScopeKey: null,
  });
  return JSON.stringify({ usage_segments: segments } satisfies UsageHistory);
}

function carryFrom(latest: AgentUsageDto | null | undefined): Partial<Pick<AgentUsageDto, UsageTotalField>> | null {
  if (!latest) return null;
  const carry: Partial<Pick<AgentUsageDto, UsageTotalField>> = {};
  for (const key of totals) if (latest[key] != null) carry[key] = latest[key];
  return totals.some((key) => carry[key] != null) ? carry : null;
}

function netUsage(segment: UsageSegment, key: UsageTotalField): number | null {
  const latest = segment.latest?.[key];
  if (latest == null) return null;
  const baseline = segment.baseline?.[key];
  if (baseline != null) return Math.max(0, latest - baseline);
  const carry = segment.carry?.[key];
  if (carry == null) return latest;
  const reset = segment.usageScopeKey != null && segment.openedScopeKey != null && segment.usageScopeKey !== segment.openedScopeKey;
  if (reset || latest < carry) return latest;
  return Math.max(0, latest - carry);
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

export function latestContextWindowRatio(segments: readonly UsageSegment[]): number | null {
  let context: AgentUsageDto | null = null;
  for (const segment of segments) {
    if (segment.latest?.contextWindowUsedTokens != null || segment.latest?.contextWindowMaxTokens != null) {
      context = segment.latest;
    }
  }
  const used = context?.contextWindowUsedTokens ?? null;
  const max = context?.contextWindowMaxTokens ?? null;
  if (used == null || max == null || !Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return null;
  return used / max;
}

export function sumUsageSessions(sessions: Iterable<UsageSegment[]>, key: UsageTotalField): number | null {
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

function taskTotal(sessions: Iterable<UsageSegment[]>, key: UsageTotalField): number | null {
  return sumUsageSessions(sessions, key);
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
