export const INSIGHTS_WINDOWS = [7, 30, 90] as const;
export type InsightsWindowDays = (typeof INSIGHTS_WINDOWS)[number];

export type InsightsWindowDto = {
  days: InsightsWindowDays;
  from: string;
  to: string;
};

export type InsightsScopeDto = {
  projectId: string | null;
  projectName: string | null;
  includeArchived: boolean;
  projectCount: number;
  activeProjectCount: number;
  archivedProjectCount: number;
};

export type InsightsThroughputDto = {
  createdCount: number;
  completedCount: number;
  closedCount: number;
  terminalCount: number;
  closeRate: number | null;
  currentActiveCount: number;
};

export type InsightsDurationStatsDto = {
  medianMs: number | null;
  p90Ms: number | null;
  sampleSize: number;
};

export type InsightsFlowEfficiencyDto = {
  median: number | null;
  p25: number | null;
  sampleSize: number;
};

export type InsightsCycleDto = {
  wallClockMs: InsightsDurationStatsDto;
  activeRunMs: InsightsDurationStatsDto;
  flowEfficiency: InsightsFlowEfficiencyDto;
};

export type InsightsStageRejectionDto = {
  stageName: string;
  rejectCount: number;
  share: number;
  affectedTaskCount: number;
  avgPosition: number;
};

export type InsightsQualityDto = {
  workflowCompletedCount: number;
  firstPassCount: number;
  firstPassRate: number | null;
  avgRejectsPerCompletedTask: number | null;
  windowRejectCount: number;
  windowRejectedTaskCount: number;
  rejectionsByStage: InsightsStageRejectionDto[];
};

export type InsightsTelemetryDto = {
  totalAgentRuns: number;
  tokenReportedRuns: number;
  costReportedRuns: number;
  contextReportedRuns: number;
  tokenCoverageRate: number | null;
  costCoverageRate: number | null;
  contextCoverageRate: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalCostUsd: number | null;
  contextRatioMedian: number | null;
  contextRatioMax: number | null;
};

export type InsightsModelSwitchReasonDto = {
  reasonCode: string;
  count: number;
  switchedCount: number;
  skippedCount: number;
  failedCount: number;
};

export type InsightsModelSwitchProviderDto = {
  fromProvider: string;
  count: number;
  switchedCount: number;
  failedCount: number;
};

export type InsightsModelSwitchesDto = {
  totalEvents: number;
  switchedCount: number;
  skippedCount: number;
  failedCount: number;
  runsWithFallbackCount: number;
  retentionLimit: number;
  truncated: boolean;
  byReason: InsightsModelSwitchReasonDto[];
  byProvider: InsightsModelSwitchProviderDto[];
};

export type InsightsProjectRowDto = {
  projectId: string;
  projectName: string;
  isDefault: boolean;
  archivedAt: string | null;
  currentActiveCount: number;
  createdCount: number;
  completedCount: number;
  closedCount: number;
  closeRate: number | null;
  medianWallClockMs: number | null;
  medianActiveRunMs: number | null;
  medianFlowEfficiency: number | null;
  workflowCompletedCount: number;
  firstPassRate: number | null;
  windowRejectCount: number;
  totalAgentRuns: number;
  totalCostUsd: number | null;
  costCoverageRate: number | null;
  modelSwitchCount: number;
};

export type InsightsResponseDto = {
  window: InsightsWindowDto;
  scope: InsightsScopeDto;
  throughput: InsightsThroughputDto;
  cycle: InsightsCycleDto;
  quality: InsightsQualityDto;
  telemetry: InsightsTelemetryDto;
  modelSwitches: InsightsModelSwitchesDto;
  projects: InsightsProjectRowDto[];
};
