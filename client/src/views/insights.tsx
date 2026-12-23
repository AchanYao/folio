import { useEffect, useRef, useState } from "react";
import type { InsightsResponseDto, InsightsWindowDays } from "@shared/dto/insights";
import type { ProjectDto } from "@shared/dto/task";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { formatTokenCount, formatUsd } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import { projectOptionText } from "@/lib/project-label";

type PortfolioScope = "active" | "all";
type ScopeValue = PortfolioScope | `project:${string}`;

function formatInsightsDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 59_500) return ms < 1_000 ? "<1s" : `${Math.round(ms / 1_000)}s`;
  if (ms < 3_570_000) return `${Math.round(ms / 60_000)}m`;
  const hours = ms / 3_600_000;
  if (hours >= 1000) return `${(hours / 24).toFixed(1)}d`;
  return `${hours.toFixed(1)}h`;
}

function formatRate(ratio: number | null, digits = 1): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${(Math.max(ratio, 0) * 100).toFixed(digits)}%`;
}

function formatWholeRate(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  const clamped = Math.max(ratio, 0);
  const pct = Math.round(clamped * 100);
  if (clamped < 1 && pct === 100) return "99%";
  return `${pct}%`;
}

function reasonLabel(code: string, t: Translator): string {
  switch (code) {
    case "rate_limit": return t("modelSwitchCategoryRate");
    case "balance_exhausted": return t("modelSwitchCategoryBalance");
    case "quota_exhausted": return t("modelSwitchCategoryQuota");
    case "overloaded": return t("modelSwitchCategoryOverloaded");
    case "account_disabled": return t("modelSwitchCategoryAccountDisabled");
    case "model_unavailable": return t("modelSwitchCategoryModelUnavailable");
    case "custom": return t("modelSwitchCategoryCustom");
    case "disabled": return t("modelSwitchReasonDisabled");
    case "no_target": return t("modelSwitchReasonNoTarget");
    case "max_switches_reached": return t("modelSwitchReasonMax");
    case "all_targets_in_cooldown": return t("modelSwitchReasonCooldown");
    default: return code;
  }
}

function formatTokenTriplet(
  input: number | null,
  cached: number | null,
  output: number | null,
): string {
  if (input === null && cached === null && output === null) return "—";
  const part = (value: number | null) => (value === null ? "—" : formatTokenCount(value));
  return `${part(input)} / ${part(cached)} / ${part(output)}`;
}

export function Insights({
  projects,
  revision,
  onOpenProject,
  onExpired,
}: {
  projects: ProjectDto[];
  revision: number;
  onOpenProject: (id: string) => void;
  onExpired: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [days, setDays] = useState<InsightsWindowDays>(30);
  const [scope, setScope] = useState<ScopeValue>("active");
  const [returnScope, setReturnScope] = useState<PortfolioScope>("active");
  const [result, setResult] = useState<{ key: string; payload: InsightsResponseDto } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DisplayText | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const seqRef = useRef(0);

  const activeProjects = projects.filter((item) => !item.archivedAt);
  const archivedProjects = projects.filter((item) => Boolean(item.archivedAt));
  const hasArchived = archivedProjects.length > 0;
  const selectedProjectId = scope.startsWith("project:") ? scope.slice("project:".length) : null;
  const selectedProject = selectedProjectId ? projects.find((item) => item.id === selectedProjectId) ?? null : null;
  const currentKey = `${days}:${scope}`;

  useEffect(() => {
    if (!hasArchived) {
      if (scope === "all") setScope("active");
      if (returnScope === "all") setReturnScope("active");
    }
  }, [scope, returnScope, hasArchived]);

  useEffect(() => {
    if (selectedProjectId && projects.length > 0 && !projects.some((item) => item.id === selectedProjectId)) {
      setScope(returnScope);
    }
  }, [selectedProjectId, projects, returnScope]);

  useEffect(() => {
    const ticket = seqRef.current + 1;
    seqRef.current = ticket;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ days: String(days) });
    if (selectedProjectId) {
      params.set("projectId", selectedProjectId);
    } else if (scope === "all") {
      params.set("includeArchived", "true");
    }
    api.request<InsightsResponseDto>(`/api/insights?${params.toString()}`, { signal: controller.signal })
      .then((payload) => {
        if (controller.signal.aborted || ticket !== seqRef.current) return;
        setResult({ key: currentKey, payload });
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || ticket !== seqRef.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onExpired();
          return;
        }
        setError(errorText(err));
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [days, scope, selectedProjectId, currentKey, revision, reloadTick, onExpired]);

  function handleScopeChange(next: string) {
    if (next === "active" || next === "all") {
      setScope(next);
      setReturnScope(next);
      return;
    }
    if (next.startsWith("project:")) {
      if (scope === "active" || scope === "all") setReturnScope(scope);
      setScope(next as ScopeValue);
    }
  }

  function drillIntoProject(projectId: string) {
    if (scope === "active" || scope === "all") setReturnScope(scope);
    setScope(`project:${projectId}`);
  }

  const isSingleProject = selectedProjectId !== null;
  const matchedData = result?.key === currentKey ? result.payload : null;
  const data = error ? null : matchedData;
  const throughput = data?.throughput;
  const cycle = data?.cycle;
  const quality = data?.quality;
  const telemetry = data?.telemetry;
  const switches = data?.modelSwitches;
  const windowEmpty = data !== null
    && data.throughput.completedCount === 0
    && data.throughput.closedCount === 0
    && data.telemetry.totalAgentRuns === 0
    && data.quality.windowRejectCount === 0;
  const showComparisonTable = data !== null && !isSingleProject && !windowEmpty;
  const showDiagnostics = data !== null && !windowEmpty;
  const activeDays = data?.window.days ?? days;

  const drillProjectName = selectedProject?.name ?? (data?.scope.projectId === selectedProjectId ? data.scope.projectName : null) ?? selectedProjectId ?? "";
  const drillIsArchived = selectedProject
    ? Boolean(selectedProject.archivedAt)
    : Boolean(data?.scope.projectId === selectedProjectId && data.scope.includeArchived);
  const drillIsDefault = Boolean(selectedProject?.isDefault);

  return (
    <div className="stack page-wrap wide insights-page" aria-busy={loading}>
      <header className="page-head insights-head">
        <div>
          <h2>{t("qualityInsights")}</h2>
          <p className="tiny">{t("insightsSubtitle")}</p>
        </div>
        <div className="insights-filters">
          <Select
            aria-label={t("insightsWindowLabel")}
            value={String(days)}
            onChange={(event) => {
              const parsed = Number(event.target.value);
              if (parsed === 7 || parsed === 30 || parsed === 90) setDays(parsed);
            }}
          >
            <option value="7">{t("insightsDaysSeven")}</option>
            <option value="30">{t("insightsDaysThirty")}</option>
            <option value="90">{t("insightsDaysNinety")}</option>
          </Select>
          <Select
            aria-label={t("insightsScopeLabel")}
            value={scope}
            onChange={(event) => handleScopeChange(event.target.value)}
          >
            <option value="active">{t("insightsScopeActive")}</option>
            {hasArchived ? <option value="all">{t("insightsScopeAll")}</option> : null}
            {activeProjects.length > 0 ? (
              <optgroup label={t("insightsActiveProjectsGroup")}>
                {activeProjects.map((project) => (
                  <option key={project.id} value={`project:${project.id}`}>
                    {projectOptionText(project.name, project.isDefault, t("defaultProjectMark"))}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {archivedProjects.length > 0 ? (
              <optgroup label={t("insightsArchivedProjectsGroup")}>
                {archivedProjects.map((project) => (
                  <option key={project.id} value={`project:${project.id}`}>
                    {projectOptionText(project.name, project.isDefault, t("defaultProjectMark"), true, t("archivedProjectMark"))}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
        </div>
      </header>

      {isSingleProject ? (
        <div className="insights-drill-bar">
          <div className="chips">
            <button type="button" className="linkish" onClick={() => setScope(returnScope)}>
              ← {t("insightsBackToPortfolio")}
            </button>
            <span className="tiny" aria-hidden="true">·</span>
            <strong>{drillProjectName}</strong>
            {drillIsDefault ? <Badge tone="neutral">{t("defaultProjectBadge")}</Badge> : null}
            {drillIsArchived ? <Badge tone="neutral">{t("archivedBadge")}</Badge> : null}
          </div>
          <button type="button" className="linkish" onClick={() => onOpenProject(selectedProjectId)}>
            {t("insightsOpenOnBoard")} ↗
          </button>
        </div>
      ) : null}

      {error ? (
        <p className="note bad" role="status">
          {t("resourceLoadFailed", t("qualityInsights"), display(error, language))}
          <button type="button" className="linkish" onClick={() => setReloadTick((value) => value + 1)}>{t("retry")}</button>
        </p>
      ) : null}

      {loading && data === null ? (
        <section className="panel">
          <p className="tiny" role="status">{t("insightsLoading")}</p>
        </section>
      ) : null}

      {data && throughput && cycle && quality && telemetry && switches ? (
        <>
          <div className="metric-row insights-kpi-row" role="group" aria-label={t("qualityInsights")}>
            <div className="metric insights-kpi">
              <span className="metric-label">{t("insightsThroughputTitle")}</span>
              <div className="insights-kpi-main">
                <span className="metric-value">{throughput.completedCount}</span>
                <span className="insights-kpi-unit">{t("insightsCompletedUnit")}</span>
              </div>
              <span className="insights-kpi-sub">
                {t("insightsThroughputSub", throughput.closedCount, formatRate(throughput.closeRate), throughput.createdCount, throughput.currentActiveCount)}
              </span>
            </div>

            <div className="metric insights-kpi">
              <span className="metric-label">{t("insightsCycleTitle")}</span>
              <div className="insights-kpi-main">
                <span className="metric-value">{formatInsightsDuration(cycle.wallClockMs.medianMs)}</span>
                <span className="insights-kpi-unit">
                  {cycle.wallClockMs.medianMs !== null ? t("insightsMedianTotalUnit") : t("insightsNoCompletedUnit")}
                </span>
              </div>
              <span className="insights-kpi-sub">
                {t("insightsCycleSub", formatInsightsDuration(cycle.wallClockMs.p90Ms), formatInsightsDuration(cycle.activeRunMs.medianMs), formatRate(cycle.flowEfficiency.median))}
              </span>
            </div>

            <div className="metric insights-kpi">
              <span className="metric-label">{t("insightsFpyTitle")}</span>
              <div className="insights-kpi-main">
                <span className="metric-value">{formatRate(quality.firstPassRate)}</span>
                <span className="insights-kpi-unit">
                  {quality.workflowCompletedCount > 0 ? `${quality.firstPassCount} / ${quality.workflowCompletedCount}` : t("insightsFpyZeroUnit")}
                </span>
              </div>
              <span className="insights-kpi-sub">
                {t(
                  "insightsFpySub",
                  t("insightsRejectCountLabel", quality.windowRejectCount),
                  t("insightsTaskCountLabel", quality.windowRejectedTaskCount),
                )}
              </span>
            </div>

            <div className="metric insights-kpi">
              <span className="metric-label">{t("insightsCostTitle")}</span>
              <div className="insights-kpi-main">
                <span className="metric-value">{telemetry.totalCostUsd !== null ? formatUsd(telemetry.totalCostUsd) : "—"}</span>
                <span className="insights-kpi-unit">
                  {telemetry.totalAgentRuns === 0
                    ? t("insightsCostZeroRunsUnit")
                    : telemetry.totalCostUsd !== null
                      ? t("insightsCostReportedUnit")
                      : t("insightsCostUnreportedUnit")}
                </span>
              </div>
              <span className="insights-kpi-sub">
                {t("insightsCostSub", formatWholeRate(telemetry.costCoverageRate), formatWholeRate(telemetry.tokenCoverageRate), formatWholeRate(telemetry.contextCoverageRate))}
              </span>
              {telemetry.totalAgentRuns > 0 && telemetry.costReportedRuns === 0 ? (
                <span className="insights-coverage-hint">{t("insightsCostNoneHint")}</span>
              ) : telemetry.totalAgentRuns > 0 && telemetry.costReportedRuns < telemetry.totalAgentRuns ? (
                <span className="insights-coverage-hint">{t("insightsCostPartialHint", telemetry.costReportedRuns, telemetry.totalAgentRuns)}</span>
              ) : null}
            </div>
          </div>

          {windowEmpty ? (
            <section className="panel insights-empty" role="status">
              <h3>{t("insightsEmptyTitle", activeDays)}</h3>
              <p className="tiny">
                {activeDays === 7
                  ? (throughput.currentActiveCount > 0
                    ? t("insightsEmptyHintWithActive", throughput.currentActiveCount)
                    : t("insightsEmptyHintNoActive"))
                  : activeDays === 30
                    ? (throughput.currentActiveCount > 0
                      ? t("insightsEmptyHintNinetyWithActive", throughput.currentActiveCount)
                      : t("insightsEmptyHintNinetyNoActive"))
                    : (throughput.currentActiveCount > 0
                      ? t("insightsEmptyHintMaxWithActive", throughput.currentActiveCount)
                      : t("insightsEmptyHintMaxNoActive"))}
              </p>
              {activeDays !== 90 || isSingleProject ? (
                <div className="detail-actions">
                  {activeDays === 7 ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => setDays(30)}>
                      {t("insightsSwitchWindowThirty")}
                    </Button>
                  ) : activeDays === 30 ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => setDays(90)}>
                      {t("insightsSwitchWindowNinety")}
                    </Button>
                  ) : null}
                  {isSingleProject ? (
                    <Button type="button" size="sm" variant="ghost" onClick={() => setScope(returnScope)}>
                      {t("insightsBackToPortfolio")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : null}

          {showComparisonTable ? (
            <section className="panel">
              <div className="pool-head">
                <h3>{t("insightsProjectComparison")}</h3>
                <span className="tiny">{t("insightsProjectTableMeta", data.projects.length, activeDays)}</span>
              </div>
              <div className="table-wrap">
                <table className="project-table insights-table">
                  <thead>
                    <tr>
                      <th>{t("project")}</th>
                      <th>{t("insightsColActive")}</th>
                      <th>{t("insightsColDone")}</th>
                      <th>{t("insightsColCloseRate")}</th>
                      <th>{t("insightsColCycle")}</th>
                      <th>{t("insightsColFpy")}</th>
                      <th>{t("insightsColRejects")}</th>
                      <th>{t("insightsColCost")}</th>
                      <th>{t("actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.projects.map((row) => (
                      <tr key={row.projectId}>
                        <td className="insights-cell-project">
                          <div className="chips">
                            <button type="button" onClick={() => drillIntoProject(row.projectId)}>
                              {row.projectName}
                            </button>
                            {row.isDefault ? <Badge tone="neutral">{t("defaultProjectBadge")}</Badge> : null}
                            {row.archivedAt ? <Badge tone="neutral">{t("archivedBadge")}</Badge> : null}
                          </div>
                          <button type="button" className="linkish insights-mobile-board" onClick={() => onOpenProject(row.projectId)}>
                            {t("insightsOpenBoardShort")}
                          </button>
                        </td>
                        <td className="insights-num">
                          <span className="project-cell-label">{t("insightsColActive")} </span>
                          {row.currentActiveCount}
                        </td>
                        <td className="insights-num">
                          <span className="project-cell-label">{t("insightsColDone")} </span>
                          {row.completedCount}
                        </td>
                        <td className="insights-num">
                          <span className="project-cell-label">{t("insightsColCloseRate")} </span>
                          {formatRate(row.closeRate)}
                        </td>
                        <td className="insights-num insights-cell-compound">
                          <span className="project-cell-label">{t("insightsColCycleShort")} </span>
                          <span className="insights-primary-val">{formatInsightsDuration(row.medianWallClockMs)}</span>
                          {row.medianActiveRunMs !== null ? (
                            <span className="insights-sub-val">
                              {row.medianFlowEfficiency !== null
                                ? t("insightsActiveFlowSub", formatInsightsDuration(row.medianActiveRunMs), formatWholeRate(row.medianFlowEfficiency))
                                : t("insightsActiveOnlySub", formatInsightsDuration(row.medianActiveRunMs))}
                            </span>
                          ) : null}
                        </td>
                        <td className="insights-num">
                          <span className="project-cell-label">{t("insightsColFpy")} </span>
                          {formatRate(row.firstPassRate)}
                        </td>
                        <td className="insights-num">
                          <span className="project-cell-label">{t("insightsColRejects")} </span>
                          {row.windowRejectCount}
                        </td>
                        <td className="insights-num insights-cell-compound">
                          <span className="project-cell-label">{t("insightsColCostShort")} </span>
                          <span className="insights-primary-val">{row.totalCostUsd !== null ? formatUsd(row.totalCostUsd) : "—"}</span>
                          {row.costCoverageRate !== null ? (
                            <span className="insights-sub-val">{t("insightsCostCoverageSub", formatWholeRate(row.costCoverageRate))}</span>
                          ) : null}
                        </td>
                        <td className="row-actions insights-cell-action">
                          <button type="button" className="linkish" onClick={() => onOpenProject(row.projectId)}>
                            {t("insightsOpenBoardShort")}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          {showDiagnostics ? (
            <div className="insights-diagnostics">
              <section className="panel">
                <div className="pool-head">
                  <h3>{t("insightsRejectionsByStage")}</h3>
                  <span className="tiny">
                    {t(
                      "insightsRejectionsSummary",
                      t("insightsRejectCountLabel", quality.windowRejectCount),
                      t("insightsTaskCountLabel", quality.windowRejectedTaskCount),
                    )}
                  </span>
                </div>
                {quality.rejectionsByStage.length === 0 ? (
                  <p className="tiny">{t("insightsNoRejections")}</p>
                ) : (
                  <div className="table-wrap">
                    <table className="insights-mini-table">
                      <thead>
                        <tr>
                          <th>{t("insightsColStageName")}</th>
                          <th>{t("insightsColRejectCount")}</th>
                          <th>{t("insightsColShare")}</th>
                          <th>{t("insightsColAffectedTasks")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {quality.rejectionsByStage.map((item) => (
                          <tr key={item.stageName}>
                            <td>{item.stageName === "(unnamed)" ? t("insightsUnnamedStage") : item.stageName}</td>
                            <td className="insights-num">{item.rejectCount}</td>
                            <td className="insights-num">{formatRate(item.share)}</td>
                            <td className="insights-num">{item.affectedTaskCount}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="panel">
                <div className="pool-head">
                  <h3>{t("insightsModelSwitchTelemetry")}</h3>
                  <span className="tiny">{t("insightsRunsWithFallback", switches.runsWithFallbackCount)}</span>
                </div>
                {switches.truncated ? (
                  <p className="insights-truncation-notice" role="status">
                    {t("insightsTruncationNotice", switches.retentionLimit)}
                  </p>
                ) : null}
                <div className="insights-telemetry-strip">
                  <div>
                    <span className="tiny">{t("insightsContextMetric")}</span>
                    <strong className="insights-num">
                      {telemetry.contextRatioMedian !== null && telemetry.contextRatioMax !== null
                        ? `${formatWholeRate(telemetry.contextRatioMedian)} / ${formatWholeRate(telemetry.contextRatioMax)}`
                        : "—"}
                    </strong>
                  </div>
                  <div>
                    <span className="tiny">{t("insightsSwitchEventsMetric")}</span>
                    <strong className="insights-num">
                      {switches.totalEvents} ({switches.switchedCount} / {switches.skippedCount} / {switches.failedCount})
                    </strong>
                  </div>
                  <div>
                    <span className="tiny">{t("insightsTokensMetric")}</span>
                    <strong className="insights-num">
                      {formatTokenTriplet(telemetry.inputTokens, telemetry.cachedInputTokens, telemetry.outputTokens)}
                    </strong>
                  </div>
                </div>
                {switches.totalEvents === 0 ? (
                  <p className="tiny">{t("insightsNoSwitchEvents")}</p>
                ) : (
                  <div className="insights-switch-tables">
                    <div>
                      <p className="insights-subtable-title">{t("insightsTopReasonsTitle")}</p>
                      <table className="insights-mini-table">
                        <thead>
                          <tr>
                            <th>{t("insightsColReason")}</th>
                            <th>{t("insightsColCount")}</th>
                            <th>{t("insightsColSwitched")}</th>
                            <th>{t("insightsColFailed")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {switches.byReason.map((row) => (
                            <tr key={row.reasonCode}>
                              <td>{reasonLabel(row.reasonCode, t)}</td>
                              <td className="insights-num">{row.count}</td>
                              <td className="insights-num">{row.switchedCount}</td>
                              <td className="insights-num">{row.failedCount}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div>
                      <p className="insights-subtable-title">{t("insightsTopProvidersTitle")}</p>
                      <table className="insights-mini-table">
                        <thead>
                          <tr>
                            <th>{t("insightsColProvider")}</th>
                            <th>{t("insightsColCount")}</th>
                            <th>{t("insightsColSwitched")}</th>
                            <th>{t("insightsColFailed")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {switches.byProvider.map((row) => (
                            <tr key={row.fromProvider}>
                              <td className="mono">{row.fromProvider}</td>
                              <td className="insights-num">{row.count}</td>
                              <td className="insights-num">{row.switchedCount}</td>
                              <td className="insights-num">{row.failedCount}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </section>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
