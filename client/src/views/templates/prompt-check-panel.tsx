import type { TemplatePromptCheck } from "@shared/template-prompt-lint";
import { Badge } from "@/components/ui/badge";
import { Disclosure } from "@/components/ui/disclosure";
import { useTranslator } from "@/lib/language";

export function PromptCheckPanel({
  check,
  defaultOpen = false,
  onJumpToStage,
}: {
  check: TemplatePromptCheck;
  defaultOpen?: boolean;
  onJumpToStage?: (stagePosition: number) => void;
}) {
  const t = useTranslator();
  if (!check.summary.hasIssues) return null;

  const total = check.summary.totalIssues;

  function lineLabel(startLine: number, endLine: number): string {
    return startLine === endLine
      ? t("promptCheckLineSingle", startLine)
      : t("promptCheckLineRange", startLine, endLine);
  }

  function renderStageRef(stagePosition: number, stageName: string, lineSuffix?: string) {
    const label = t("promptCheckJumpLabel", stagePosition + 1, stageName.trim() || t("templateStageUnnamed"));
    return (
      <span className="inline-flex flex-wrap items-center gap-1" key={`${stagePosition}:${lineSuffix ?? ""}`}>
        {onJumpToStage ? (
          <button
            type="button"
            className="template-import-jump"
            onClick={() => onJumpToStage(stagePosition)}
          >
            {label}
          </button>
        ) : (
          <span>{label}</span>
        )}
        {lineSuffix ? <span className="prompt-check-line">{lineSuffix}</span> : null}
      </span>
    );
  }

  return (
    <Disclosure
      className="prompt-check-panel"
      defaultOpen={defaultOpen}
      summary={
        <>
          <span>{t("promptCheckTitle")}</span>
          <Badge tone="warning">{total}</Badge>
        </>
      }
      meta={t(
        "promptCheckSummaryMeta",
        check.summary.intraDuplicateCount,
        check.summary.crossDuplicateCount,
        check.summary.longStageCount,
      )}
    >
      <div className="prompt-check-groups">
        {check.intraTemplateDuplicates.length > 0 ? (
          <section className="prompt-check-group">
            <h4 className="prompt-check-group-head">
              <span>{t("promptCheckGroupIntra")}</span>
              <Badge tone="warning">{check.summary.intraDuplicateCount}</Badge>
            </h4>
            <ul className="prompt-check-list">
              {check.intraTemplateDuplicates.map((item, idx) => (
                <li className="prompt-check-item" key={`intra:${idx}:${item.excerpt}`}>
                  <div className="prompt-check-meta">
                    {t("promptCheckRepeatMeta", item.count, item.charCount)}
                  </div>
                  <p className="prompt-check-excerpt">{item.excerpt}</p>
                  <div className="prompt-check-refs">
                    {item.locations.map((loc) =>
                      renderStageRef(loc.stagePosition, loc.stageName, lineLabel(loc.startLine, loc.endLine)),
                    )}
                    {item.omittedLocations > 0 ? (
                      <span>{t("promptCheckOmittedLocations", item.omittedLocations)}</span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            {check.omittedIntraDuplicates > 0 ? (
              <p className="prompt-check-meta">{t("promptCheckOmittedItems", check.omittedIntraDuplicates)}</p>
            ) : null}
          </section>
        ) : null}

        {check.crossTemplateDuplicates.length > 0 ? (
          <section className="prompt-check-group">
            <h4 className="prompt-check-group-head">
              <span>{t("promptCheckGroupCross")}</span>
              <Badge tone="warning">{check.summary.crossDuplicateCount}</Badge>
            </h4>
            <ul className="prompt-check-list">
              {check.crossTemplateDuplicates.map((item, idx) => (
                <li className="prompt-check-item" key={`cross:${idx}:${item.excerpt}`}>
                  <div className="prompt-check-meta">
                    {t("promptCheckCrossMeta", item.templateCount, item.count, item.charCount)}
                  </div>
                  <p className="prompt-check-excerpt">{item.excerpt}</p>
                  <div className="prompt-check-refs">
                    <span>{t("promptCheckLocalLabel")}</span>
                    {item.locations.map((loc) =>
                      renderStageRef(loc.stagePosition, loc.stageName, lineLabel(loc.startLine, loc.endLine)),
                    )}
                    {item.omittedLocations > 0 ? (
                      <span>{t("promptCheckOmittedLocations", item.omittedLocations)}</span>
                    ) : null}
                  </div>
                  <div className="prompt-check-refs">
                    <span>{t("promptCheckExternalLabel")}</span>
                    {item.matches.map((match, matchIdx) => (
                      <span
                        key={`${match.templateId}:${match.stagePosition}:${match.startLine}:${matchIdx}`}
                        className="inline-flex flex-wrap items-center gap-1"
                      >
                        <span>
                          {match.templateName} · {t("promptCheckJumpLabel", match.stagePosition + 1, match.stageName.trim() || t("templateStageUnnamed"))}
                        </span>
                        <span className="prompt-check-line">{lineLabel(match.startLine, match.endLine)}</span>
                      </span>
                    ))}
                    {item.omittedMatches > 0 ? (
                      <span>{t("promptCheckOmittedMatches", item.omittedMatches)}</span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            {check.omittedCrossDuplicates > 0 ? (
              <p className="prompt-check-meta">{t("promptCheckOmittedItems", check.omittedCrossDuplicates)}</p>
            ) : null}
          </section>
        ) : null}

        {check.longStages.length > 0 ? (
          <section className="prompt-check-group">
            <h4 className="prompt-check-group-head">
              <span>{t("promptCheckGroupLong")}</span>
              <Badge tone="warning">{check.summary.longStageCount}</Badge>
            </h4>
            <ul className="prompt-check-list">
              {check.longStages.map((item) => (
                <li className="prompt-check-item" key={`long:${item.stagePosition}`}>
                  <div className="prompt-check-long-row">
                    {renderStageRef(item.stagePosition, item.stageName)}
                    <span className="prompt-check-meta">
                      {t("promptCheckLongMeta", item.charCount, item.threshold)}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Disclosure>
  );
}
