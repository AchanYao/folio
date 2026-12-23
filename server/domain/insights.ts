import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import {
  INSIGHTS_WINDOWS,
  type InsightsModelSwitchProviderDto,
  type InsightsModelSwitchReasonDto,
  type InsightsProjectRowDto,
  type InsightsResponseDto,
  type InsightsStageRejectionDto,
  type InsightsWindowDays,
} from "@shared/dto/insights.js";
import { MODEL_SWITCH_EVENT_LIMIT } from "@shared/model-switch.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import type { InsightsQuerySnapshot } from "../store/insights.js";
import type { ProjectRow } from "../store/tasks.js";
import { latestContextWindowRatio, readUsageSegments, sumUsageSessions, type UsageSegment } from "./task-cost.js";

const DAY_MS = 86_400_000;
const TOP_BREAKDOWN_LIMIT = 10;

export type InsightsRequestParams = {
  days: InsightsWindowDays;
  projectId: string | null;
  includeArchived: boolean;
};

export function parseInsightsDays(raw: unknown): InsightsWindowDays {
  if (raw === undefined || raw === null || raw === "") return 30;
  let numeric: number;
  if (typeof raw === "number") {
    numeric = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) throw httpError(400, "bad_field", "insights.days_invalid");
    numeric = Number(trimmed);
  } else {
    throw httpError(400, "bad_field", "insights.days_invalid");
  }
  if ((INSIGHTS_WINDOWS as readonly number[]).includes(numeric)) {
    return numeric as InsightsWindowDays;
  }
  throw httpError(400, "bad_field", "insights.days_invalid");
}

export function parseIncludeArchivedFlag(raw: unknown, defaultValue: boolean): boolean {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    if (raw === "true") return true;
    if (raw === "false") return false;
  }
  throw httpError(400, "bad_field", "project.include_archived_boolean");
}

export function parseInsightsProjectId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label: "projectId" });
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseInsightsParams(input: { days?: unknown; projectId?: unknown; includeArchived?: unknown }): InsightsRequestParams {
  return {
    days: parseInsightsDays(input.days),
    projectId: parseInsightsProjectId(input.projectId),
    includeArchived: parseIncludeArchivedFlag(input.includeArchived, false),
  };
}

export function computeProjectInsights(
  store: FolioStore,
  params: InsightsRequestParams,
  now: Date = new Date(),
): InsightsResponseDto {
  const allProjects = store.tasks.listProjects();
  let scopedProjects: ProjectRow[];
  let scopedProjectName: string | null = null;
  let effectiveIncludeArchived = params.includeArchived;

  if (params.projectId !== null) {
    const target = allProjects.find((item) => item.id === params.projectId) ?? store.tasks.getProject(params.projectId);
    if (!target) throw httpError(404, "not_found", "project.not_found");
    scopedProjects = [target];
    scopedProjectName = target.name;
    effectiveIncludeArchived = target.archived_at !== null;
  } else {
    scopedProjects = params.includeArchived
      ? allProjects
      : allProjects.filter((item) => item.archived_at === null);
  }

  const to = now.toISOString();
  const from = new Date(now.getTime() - params.days * DAY_MS).toISOString();
  const snapshot = store.insights.readSnapshot(
    scopedProjects.map((project) => project.id),
    from,
    to,
  );
  return aggregateInsights({
    days: params.days,
    from,
    to,
    projectId: params.projectId,
    projectName: scopedProjectName,
    includeArchived: effectiveIncludeArchived,
    projects: scopedProjects,
    snapshot,
  });
}

export function aggregateInsights(input: {
  days: InsightsWindowDays;
  from: string;
  to: string;
  projectId: string | null;
  projectName: string | null;
  includeArchived: boolean;
  projects: readonly ProjectRow[];
  snapshot: InsightsQuerySnapshot;
}): InsightsResponseDto {
  const { days, from, to, projectId, projectName, includeArchived, projects, snapshot } = input;
  const activeProjectCount = projects.filter((project) => project.archived_at === null).length;
  const archivedProjectCount = projects.length - activeProjectCount;

  const countsByProject = new Map(snapshot.projectCounts.map((row) => [row.project_id, row]));
  let createdCount = 0;
  let completedCount = 0;
  let closedCount = 0;
  let currentActiveCount = 0;
  for (const row of snapshot.projectCounts) {
    createdCount += row.created_count;
    completedCount += row.completed_count;
    closedCount += row.closed_count;
    currentActiveCount += row.current_active_count;
  }
  const terminalCount = completedCount + closedCount;
  const closeRate = terminalCount > 0 ? closedCount / terminalCount : null;

  // Group lifetime stage_runs for completed tasks in window.
  const runsByCompletedTask = new Map<string, InsightsQuerySnapshot["completedTaskRuns"]>();
  for (const run of snapshot.completedTaskRuns) {
    const list = runsByCompletedTask.get(run.task_id);
    if (list) list.push(run);
    else runsByCompletedTask.set(run.task_id, [run]);
  }

  const allWallClock: number[] = [];
  const allActiveRun: number[] = [];
  const allFlowEfficiency: number[] = [];
  let workflowCompletedCount = 0;
  let firstPassCount = 0;
  let totalCompletedRejects = 0;

  type ProjectAccum = {
    wallClock: number[];
    activeRun: number[];
    flowEfficiency: number[];
    workflowCompletedCount: number;
    firstPassCount: number;
    windowRejectCount: number;
    totalAgentRuns: number;
    costReportedRuns: number;
    usageSessions: Map<string, UsageSegment[]>;
    modelSwitchCount: number;
  };
  const perProject = new Map<string, ProjectAccum>();
  for (const project of projects) {
    perProject.set(project.id, {
      wallClock: [],
      activeRun: [],
      flowEfficiency: [],
      workflowCompletedCount: 0,
      firstPassCount: 0,
      windowRejectCount: 0,
      totalAgentRuns: 0,
      costReportedRuns: 0,
      usageSessions: new Map(),
      modelSwitchCount: 0,
    });
  }

  for (const task of snapshot.completedTasks) {
    const bucket = perProject.get(task.project_id);
    const createdMs = Date.parse(task.created_at);
    const completedMs = Date.parse(task.completed_at);
    let wallMs: number | null = null;
    if (Number.isFinite(createdMs) && Number.isFinite(completedMs)) {
      wallMs = Math.max(0, completedMs - createdMs);
      allWallClock.push(wallMs);
      bucket?.wallClock.push(wallMs);
    }

    const runs = runsByCompletedTask.get(task.id) ?? [];
    if (runs.length > 0) {
      workflowCompletedCount += 1;
      if (bucket) bucket.workflowCompletedCount += 1;
      let taskRejects = 0;
      let hasAgentRun = false;
      let activeMs = 0;
      for (const run of runs) {
        if (run.status === "rejected") taskRejects += 1;
        if (run.kind === "agent") {
          const startMs = Date.parse(run.started_at);
          const endMs = run.finished_at ? Date.parse(run.finished_at) : completedMs;
          if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
            hasAgentRun = true;
            activeMs += Math.max(0, endMs - startMs);
          }
        }
      }
      totalCompletedRejects += taskRejects;
      if (taskRejects === 0) {
        firstPassCount += 1;
        if (bucket) bucket.firstPassCount += 1;
      }
      if (hasAgentRun) {
        allActiveRun.push(activeMs);
        bucket?.activeRun.push(activeMs);
        if (wallMs !== null && wallMs > 0) {
          const eff = Math.min(1, activeMs / wallMs);
          allFlowEfficiency.push(eff);
          bucket?.flowEfficiency.push(eff);
        }
      }
    }
  }

  // Rejections in window & by stage name.
  const windowRejectedTaskIds = new Set<string>();
  const stageBuckets = new Map<string, { rejectCount: number; taskIds: Set<string>; positionSum: number }>();
  for (const row of snapshot.rejectedRuns) {
    windowRejectedTaskIds.add(row.task_id);
    const pBucket = perProject.get(row.project_id);
    if (pBucket) pBucket.windowRejectCount += 1;
    const stageName = (row.stage_name ?? "").trim() || "(unnamed)";
    let entry = stageBuckets.get(stageName);
    if (!entry) {
      entry = { rejectCount: 0, taskIds: new Set(), positionSum: 0 };
      stageBuckets.set(stageName, entry);
    }
    entry.rejectCount += 1;
    entry.taskIds.add(row.task_id);
    entry.positionSum += row.stage_position;
  }

  const windowRejectCount = snapshot.rejectedRuns.length;
  const rejectionsByStage: InsightsStageRejectionDto[] = [...stageBuckets.entries()]
    .map(([stageName, entry]) => ({
      stageName,
      rejectCount: entry.rejectCount,
      share: windowRejectCount > 0 ? entry.rejectCount / windowRejectCount : 0,
      affectedTaskCount: entry.taskIds.size,
      avgPosition: Math.round((entry.positionSum / entry.rejectCount) * 10) / 10,
    }))
    .sort((a, b) => (b.rejectCount - a.rejectCount) || (a.avgPosition - b.avgPosition) || codePointCompare(a.stageName, b.stageName));

  // Telemetry & fallback runs in window.
  let totalAgentRuns = 0;
  let tokenReportedRuns = 0;
  let costReportedRuns = 0;
  let contextReportedRuns = 0;
  let runsWithFallbackCount = 0;
  const allUsageSessions = new Map<string, UsageSegment[]>();
  const contextRatios: number[] = [];

  for (const run of snapshot.windowRuns) {
    if (run.kind !== "agent") continue;
    if (hasFallbackHistory(run.fallback_history_json)) {
      runsWithFallbackCount += 1;
    }
    totalAgentRuns += 1;
    const pBucket = perProject.get(run.project_id);
    if (pBucket) pBucket.totalAgentRuns += 1;

    const segments = readUsageSegments(run.usage_json);
    const hasTokens = segments.some(({ latest }) => latest?.inputTokens != null || latest?.cachedInputTokens != null || latest?.outputTokens != null);
    const hasCost = segments.some(({ latest }) => latest?.totalCostUsd != null);
    if (hasTokens) tokenReportedRuns += 1;
    if (hasCost) {
      costReportedRuns += 1;
      if (pBucket) pBucket.costReportedRuns += 1;
    }
    const ratio = latestContextWindowRatio(segments);
    if (ratio !== null) {
      contextReportedRuns += 1;
      contextRatios.push(ratio);
    }
    for (const segment of segments) {
      const key = `${run.task_id}\0${segment.endpoint}\0${segment.paseoAgentId}`;
      const existing = allUsageSessions.get(key);
      if (existing) existing.push(segment);
      else allUsageSessions.set(key, [segment]);
      if (pBucket) {
        const pExisting = pBucket.usageSessions.get(key);
        if (pExisting) pExisting.push(segment);
        else pBucket.usageSessions.set(key, [segment]);
      }
    }
  }

  const inputTokens = tokenReportedRuns > 0 ? sumUsageSessions(allUsageSessions.values(), "inputTokens") : null;
  const cachedInputTokens = tokenReportedRuns > 0 ? sumUsageSessions(allUsageSessions.values(), "cachedInputTokens") : null;
  const outputTokens = tokenReportedRuns > 0 ? sumUsageSessions(allUsageSessions.values(), "outputTokens") : null;
  const totalCostUsd = costReportedRuns > 0 ? sumUsageSessions(allUsageSessions.values(), "totalCostUsd") : null;

  const sortedContextRatios = sortNumeric(contextRatios);
  const contextRatioMedian = percentile(sortedContextRatios, 0.5);
  const contextRatioMax = sortedContextRatios.length > 0 ? sortedContextRatios[sortedContextRatios.length - 1]! : null;

  // Model switch events in window.
  let switchedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const reasonMap = new Map<string, InsightsModelSwitchReasonDto>();
  const providerMap = new Map<string, InsightsModelSwitchProviderDto>();

  for (const event of snapshot.modelSwitchEvents) {
    const pBucket = perProject.get(event.project_id);
    if (pBucket) pBucket.modelSwitchCount += 1;
    if (event.outcome === "switched") switchedCount += 1;
    else if (event.outcome === "skipped") skippedCount += 1;
    else if (event.outcome === "failed") failedCount += 1;

    const reasonCode = event.reason_code || "unknown";
    let rEntry = reasonMap.get(reasonCode);
    if (!rEntry) {
      rEntry = { reasonCode, count: 0, switchedCount: 0, skippedCount: 0, failedCount: 0 };
      reasonMap.set(reasonCode, rEntry);
    }
    rEntry.count += 1;
    if (event.outcome === "switched") rEntry.switchedCount += 1;
    else if (event.outcome === "skipped") rEntry.skippedCount += 1;
    else if (event.outcome === "failed") rEntry.failedCount += 1;

    const fromProvider = event.from_provider || "(unknown)";
    let pEntry = providerMap.get(fromProvider);
    if (!pEntry) {
      pEntry = { fromProvider, count: 0, switchedCount: 0, failedCount: 0 };
      providerMap.set(fromProvider, pEntry);
    }
    pEntry.count += 1;
    if (event.outcome === "switched") pEntry.switchedCount += 1;
    else if (event.outcome === "failed") pEntry.failedCount += 1;
  }

  const byReason = [...reasonMap.values()]
    .sort((a, b) => (b.count - a.count) || codePointCompare(a.reasonCode, b.reasonCode))
    .slice(0, TOP_BREAKDOWN_LIMIT);
  const byProvider = [...providerMap.values()]
    .sort((a, b) => (b.count - a.count) || codePointCompare(a.fromProvider, b.fromProvider))
    .slice(0, TOP_BREAKDOWN_LIMIT);

  const retentionLimit = MODEL_SWITCH_EVENT_LIMIT;
  const truncated = snapshot.modelSwitchRetention.total >= retentionLimit
    && snapshot.modelSwitchRetention.oldest_created_at !== null
    && snapshot.modelSwitchRetention.oldest_created_at > from;

  // Per-project rows.
  const projectRows: InsightsProjectRowDto[] = projects.map((project) => {
    const counts = countsByProject.get(project.id);
    const pCreated = counts?.created_count ?? 0;
    const pCompleted = counts?.completed_count ?? 0;
    const pClosed = counts?.closed_count ?? 0;
    const pActive = counts?.current_active_count ?? 0;
    const pTerminal = pCompleted + pClosed;
    const pBucket = perProject.get(project.id)!;
    const pWallSorted = sortNumeric(pBucket.wallClock);
    const pActiveSorted = sortNumeric(pBucket.activeRun);
    const pFlowSorted = sortNumeric(pBucket.flowEfficiency);
    return {
      projectId: project.id,
      projectName: project.name,
      isDefault: project.id === DEFAULT_PROJECT_ID,
      archivedAt: project.archived_at ?? null,
      currentActiveCount: pActive,
      createdCount: pCreated,
      completedCount: pCompleted,
      closedCount: pClosed,
      closeRate: pTerminal > 0 ? pClosed / pTerminal : null,
      medianWallClockMs: roundedPercentile(pWallSorted, 0.5),
      medianActiveRunMs: roundedPercentile(pActiveSorted, 0.5),
      medianFlowEfficiency: percentile(pFlowSorted, 0.5),
      workflowCompletedCount: pBucket.workflowCompletedCount,
      firstPassRate: pBucket.workflowCompletedCount > 0 ? pBucket.firstPassCount / pBucket.workflowCompletedCount : null,
      windowRejectCount: pBucket.windowRejectCount,
      totalAgentRuns: pBucket.totalAgentRuns,
      totalCostUsd: pBucket.costReportedRuns > 0 ? sumUsageSessions(pBucket.usageSessions.values(), "totalCostUsd") : null,
      costCoverageRate: pBucket.totalAgentRuns > 0 ? pBucket.costReportedRuns / pBucket.totalAgentRuns : null,
      modelSwitchCount: pBucket.modelSwitchCount,
    };
  }).sort((a, b) =>
    (b.completedCount - a.completedCount)
    || (b.totalAgentRuns - a.totalAgentRuns)
    || (b.currentActiveCount - a.currentActiveCount)
    || codePointCompare(a.projectName, b.projectName),
  );

  const sortedWallClock = sortNumeric(allWallClock);
  const sortedActiveRun = sortNumeric(allActiveRun);
  const sortedFlow = sortNumeric(allFlowEfficiency);

  return {
    window: { days, from, to },
    scope: {
      projectId,
      projectName,
      includeArchived,
      projectCount: projects.length,
      activeProjectCount,
      archivedProjectCount,
    },
    throughput: {
      createdCount,
      completedCount,
      closedCount,
      terminalCount,
      closeRate,
      currentActiveCount,
    },
    cycle: {
      wallClockMs: {
        medianMs: roundedPercentile(sortedWallClock, 0.5),
        p90Ms: roundedPercentile(sortedWallClock, 0.9),
        sampleSize: sortedWallClock.length,
      },
      activeRunMs: {
        medianMs: roundedPercentile(sortedActiveRun, 0.5),
        p90Ms: roundedPercentile(sortedActiveRun, 0.9),
        sampleSize: sortedActiveRun.length,
      },
      flowEfficiency: {
        median: percentile(sortedFlow, 0.5),
        p25: percentile(sortedFlow, 0.25),
        sampleSize: sortedFlow.length,
      },
    },
    quality: {
      workflowCompletedCount,
      firstPassCount,
      firstPassRate: workflowCompletedCount > 0 ? firstPassCount / workflowCompletedCount : null,
      avgRejectsPerCompletedTask: workflowCompletedCount > 0 ? totalCompletedRejects / workflowCompletedCount : null,
      windowRejectCount,
      windowRejectedTaskCount: windowRejectedTaskIds.size,
      rejectionsByStage,
    },
    telemetry: {
      totalAgentRuns,
      tokenReportedRuns,
      costReportedRuns,
      contextReportedRuns,
      tokenCoverageRate: totalAgentRuns > 0 ? tokenReportedRuns / totalAgentRuns : null,
      costCoverageRate: totalAgentRuns > 0 ? costReportedRuns / totalAgentRuns : null,
      contextCoverageRate: totalAgentRuns > 0 ? contextReportedRuns / totalAgentRuns : null,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalCostUsd,
      contextRatioMedian,
      contextRatioMax,
    },
    modelSwitches: {
      totalEvents: snapshot.modelSwitchEvents.length,
      switchedCount,
      skippedCount,
      failedCount,
      runsWithFallbackCount,
      retentionLimit,
      truncated,
      byReason,
      byProvider,
    },
    projects: projectRows,
  };
}

function sortNumeric(values: readonly number[]): number[] {
  return values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
}

export function percentile(sorted: readonly number[], p: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0]!;
  const idx = p * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const lower = sorted[lo]!;
  const upper = sorted[hi]!;
  if (lo === hi) return lower;
  return lower + (upper - lower) * (idx - lo);
}

function roundedPercentile(sorted: readonly number[], p: number): number | null {
  const value = percentile(sorted, p);
  return value === null ? null : Math.round(value);
}

function hasFallbackHistory(raw: string | null | undefined): boolean {
  if (!raw || raw === "[]" || raw.trim() === "") return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

function codePointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
