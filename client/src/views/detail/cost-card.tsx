import { useTranslator } from "@/lib/language";
import type { TaskCostSummaryDto } from "@shared/dto/task";
import { Disclosure } from "@/components/ui/disclosure";
import { formatDuration, formatPercent, formatTokenCount, formatUsd } from "@/lib/format";

/**
 * Read-only snapshot of reported usage. Missing values stay missing; a real
 * zero from the provider renders as zero, never as "not reported".
 */
export function CostCard({ summary, currentRunId }: { summary: TaskCostSummaryDto | null; currentRunId: string | null }) {
  const t = useTranslator();
  if (!summary) return null;
  const coverage = summary.usageCoverage;
  const tokenCoverage = coverage.totalAgentRuns === 0
    ? t("usageNoAgentRuns")
    : coverage.reportedTokenRuns < coverage.totalAgentRuns
      ? t("usageCoveragePartial", coverage.reportedTokenRuns, coverage.totalAgentRuns)
      : t("usageCoverageFull", coverage.reportedTokenRuns, coverage.totalAgentRuns);
  const tokens = [
    ["usageInput", summary.inputTokens],
    ["usageCached", summary.cachedInputTokens],
    ["usageOutput", summary.outputTokens],
  ] as const;
  const hasTokens = tokens.some(([, value]) => value !== null);
  const context = summary.contextWindow;
  const ratio = context?.ratio ?? (context?.maxTokens ? context.usedTokens / context.maxTokens : null);
  const fallback = Boolean(context && currentRunId !== context.runId);
  const rejects = summary.rejects;
  const showCurrentRejects = rejects.currentAutoRejectCount > 0 || rejects.currentAutoRejectCount !== rejects.totalRejects;
  const costText = summary.totalCostUsd === null ? t("usageCostUnavailable") : formatUsd(summary.totalCostUsd);
  const contextSummary = context
    ? `${formatTokenCount(context.usedTokens)} / ${context.maxTokens === null ? "—" : formatTokenCount(context.maxTokens)}${ratio !== null && Number.isFinite(ratio) ? ` (${formatPercent(ratio)})` : ""}`
    : t("notReported");
  return (
    <Disclosure
      className="cost-card"
      aria-label={t("costAndContext")}
      summary={<span className="cost-summary">
        <strong>{t("costAndContext")}</strong>
        <span className="cost-metrics">
          <span className="cost-metric" data-missing={summary.totalCostUsd === null ? "true" : undefined}><span className="cost-metric-label">{t("usageCost")} </span><span className="mono">{costText}</span></span>
          <span className="cost-metric" data-missing={!context ? "true" : undefined}><span className="cost-metric-label">{t("usageContextWindow")} </span><span className="mono">{contextSummary}</span></span>
          <span className="cost-metric"><span className="cost-metric-label">{t("usageActiveRun")} </span><span className="mono">{formatDuration(summary.duration.activeRunMs)}</span></span>
          <span className="cost-metric">{t("usageRejectsTotal", rejects.totalRejects)}</span>
        </span>
      </span>}
    >
      <p className="tiny cost-coverage">{tokenCoverage}</p>
      <dl className="cost-grid">
        <div className="cost-item">
          <dt>{t("usageTokenTitle")}</dt>
          <dd>{hasTokens ? (
            <span className="cost-tokens">
              {tokens.map(([label, value]) => (
                <span key={label}>{t(label)} <span className="mono">{value === null ? t("notReported") : formatTokenCount(value)}</span></span>
              ))}
            </span>
          ) : <span className="muted">{t("notReported")}</span>}</dd>
        </div>
        <div className="cost-item">
          <dt>{t("usageCost")}</dt>
          <dd>
            <span className="mono">{costText}</span>
            {coverage.totalAgentRuns > 0 && coverage.reportedCostRuns < coverage.totalAgentRuns
              ? <span className="tiny block">{t("usageCostCoverage", coverage.reportedCostRuns, coverage.totalAgentRuns)}</span>
              : null}
          </dd>
        </div>
        <div className="cost-item">
          <dt>{t("usageContextWindow")}</dt>
          <dd>{context ? (
            <>
              <span className="mono">{formatTokenCount(context.usedTokens)} / {context.maxTokens === null ? "—" : formatTokenCount(context.maxTokens)}</span>
              {ratio !== null && Number.isFinite(ratio) ? <span className="tiny"> ({formatPercent(ratio)})</span> : null}
              {context.maxTokens !== null && context.maxTokens > 0
                ? <progress value={Math.min(context.usedTokens, context.maxTokens)} max={context.maxTokens} aria-label={t("usageContextWindow")} />
                : null}
              <span className="tiny block">{fallback ? t("usageContextFallback", context.stageName) : t("usageContextCurrent")}</span>
            </>
          ) : <span className="muted">{t("notReported")}</span>}</dd>
        </div>
        <div className="cost-item">
          <dt>{t("usageDuration")}</dt>
          <dd className="cost-durations">
            <span>{t("usageActiveRun")} <span className="mono">{formatDuration(summary.duration.activeRunMs)}</span></span>
            <span>{t("usageWallClock")} <span className="mono">{summary.duration.wallClockMs === null ? t("usageNotStarted") : formatDuration(summary.duration.wallClockMs)}</span></span>
          </dd>
        </div>
        <div className="cost-item">
          <dt>{t("usageRejects")}</dt>
          <dd>
            <span>{t("usageRejectsTotal", rejects.totalRejects)}</span>
            {showCurrentRejects ? <span className="tiny block">{t("usageRejectsCurrent", rejects.currentAutoRejectCount, rejects.softLimit, rejects.hardLimit)}</span> : null}
          </dd>
        </div>
      </dl>
    </Disclosure>
  );
}