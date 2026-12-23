import { useId, useLayoutEffect, useRef } from "react";
import { EVIDENCE_KINDS } from "@shared/vocab";
import type { AcceptanceChecklistItemDto, ArtifactDto, AttachmentDto, EvidenceCriteriaRefDto, EvidencePackDto, TaskEvidenceDto } from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { useLanguage, useTranslator } from "@/lib/language";
import { formatWhen } from "@/lib/format";
import { Disclosure } from "@/components/ui/disclosure";

const kindLabel = { diff: "evidenceDiff", check: "evidenceCheck", review: "evidenceReview", note: "evidenceNote" } as const;
const statusLabel = { pass: "evidencePass", fail: "evidenceFail", warn: "evidenceWarn", skipped: "evidenceSkipped", info: "evidenceInfo" } as const;
const coverageLabel = { met: "evidenceMet", partial: "evidencePartial", unmet: "evidenceUnmet", na: "evidenceNA" } as const satisfies Record<EvidenceCriteriaRefDto["status"], string>;

export function EvidenceWarning({ pack, items }: { pack: EvidencePackDto; items: AcceptanceChecklistItemDto[] }) {
  const t = useTranslator();
  const language = useLanguage();
  const unchecked = items.reduce((count, item) => count + Number(!item.checked), 0);
  const missing = pack.missingCategories.map((kind) => t(kindLabel[kind])).join(language === "en" ? ", " : "、");
  const warning = [pack.hasFailedCheck ? t("evidenceHasFailed") : "", missing ? t("evidenceMissing", missing) : "", unchecked ? t("acceptanceUnchecked", unchecked) : ""].filter(Boolean).join(language === "en" ? " " : "");
  return warning ? <p className="note evidence-warning" role="status">{warning}</p> : null;
}

export function AcceptanceChecklist({
  items, readOnly, pending = false, showRecheck = false, currentCycleSince = null,
  focusedItemKey = null, focusTick = 0, onCheck,
}: {
  items: AcceptanceChecklistItemDto[]; readOnly: boolean; pending?: boolean; showRecheck?: boolean; currentCycleSince?: string | null;
  focusedItemKey?: string | null; focusTick?: number; onCheck: (key: string, value: boolean) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const titleId = useId();
  const listRef = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    if (!focusedItemKey || !focusTick) return;
    const node = listRef.current?.querySelector<HTMLElement>(`[data-criterion-key="${CSS.escape(focusedItemKey)}"]`);
    node?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [focusedItemKey, focusTick]);
  if (!items.length) return null;
  const checkedCount = items.reduce((count, item) => count + Number(item.checked), 0);
  return <section className="acceptance-checklist" aria-labelledby={titleId} aria-busy={pending}>
    <div className="acceptance-checklist-head">
      <h3 id={titleId}>{t("acceptanceChecklist")}</h3>
      <span className="acceptance-progress">{t("acceptanceProgress", checkedCount, items.length)}</span>
    </div>
    {showRecheck && currentCycleSince && items.some((item) => !item.checked) && <p className="tiny acceptance-recheck">{t("acceptanceRecheck")}</p>}
    <ol ref={listRef}>
      {items.map((item) => <li key={item.itemKey} data-criterion-key={item.itemKey} data-highlight={focusedItemKey === item.itemKey ? "true" : undefined}>
        <label className="acceptance-check-row">
          <input type="checkbox" checked={item.checked} disabled={readOnly} aria-disabled={pending || undefined}
            onChange={(event) => { if (!pending) onCheck(item.itemKey, event.target.checked); }}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); if (!pending && !readOnly) onCheck(item.itemKey, !item.checked); }
            }} />
          <span className="acceptance-check-text">{item.index}. {item.text}</span>
        </label>
        {(item.latestEvidenceStatus || item.checkedAt) && <div className="acceptance-check-meta chips">
          {item.latestEvidenceStatus && <span className="chip">{t(coverageLabel[item.latestEvidenceStatus])}</span>}
          {item.checkedAt && <span className="tiny">{item.checkedBy} · <time dateTime={item.checkedAt}>{formatWhen(item.checkedAt, language, "absolute")}</time></span>}
        </div>}
      </li>)}
    </ol>
  </section>;
}

export function EvidencePack({ pack, taskId, items, runs, stages, artifacts, attachments }: {
  pack: EvidencePackDto; taskId: string; items: AcceptanceChecklistItemDto[];
  runs: StageRunDto[]; stages: TaskStageDto[]; artifacts: ArtifactDto[]; attachments: AttachmentDto[];
}) {
  const t = useTranslator();
  const language = useLanguage();
  const titleId = useId();
  if (pack.evidences.length === 0) return null;
  const current = pack.evidences.filter((item) => item.currentCycle);
  const historical = pack.evidences.filter((item) => !item.currentCycle);
  const stageNames = new Map(stages.map((stage) => [stage.id, stage.name]));
  const checksByKey = new Map(items.map((item) => [item.itemKey, item]));
  const deliveries = runs.filter((run) => run.status === "delivered" && run.deliverySummary?.trim()).reverse();
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const artifactById = new Map(artifacts.map((item) => [item.id, item]));
  const attachmentById = new Map(attachments.map((item) => [item.id, item]));
  const linkedArtifacts = new Set(pack.evidences.flatMap((item) => item.artifactIds));
  const linkedAttachments = new Set(pack.evidences.flatMap((item) => item.attachmentIds));
  const standaloneArtifacts = artifacts.filter(({ id }) => !linkedArtifacts.has(id));
  const standaloneAttachments = attachments.filter(({ id }) => !linkedAttachments.has(id));
  const missing = pack.missingCategories.map((kind) => t(kindLabel[kind])).join(language === "en" ? ", " : "、");

  function source(name: string | null, attempt: number | null, actor: string | null, date: string | null, before = false) {
    return <p className="tiny evidence-source">
      {name && <span>{name}{attempt === null ? "" : ` #${attempt}`}</span>}
      {actor && <span>{actor}</span>}
      {date && <time dateTime={date}>{formatWhen(date, language, "absolute")}</time>}
      {before && <span>{t("evidenceHistorical")}</span>}
    </p>;
  }

  function before(date: string | null) { return date !== null && pack.currentCycleSince !== null && date < pack.currentCycleSince; }
  function artifact(item: ArtifactDto) {
    return <li key={item.id}>
      {/^https?:\/\//i.test(item.href) ? <a href={item.href} target="_blank" rel="noreferrer noopener">{item.label}</a> : <span>{item.label} · {item.href}</span>}
      {source(null, null, item.createdBy, item.createdAt, before(item.createdAt))}
    </li>;
  }

  function attachment(item: AttachmentDto) {
    const run = item.stageRunId && runsById.get(item.stageRunId);
    return <li key={item.id}>
      <a href={`/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(item.id)}`} download={item.filename}>{item.filename}</a>
      {source(run ? stageNames.get(run.taskStageId) ?? t("evidenceUnknownStage") : null, run ? run.attempt : null, item.uploadedByName, item.createdAt, before(item.createdAt))}
    </li>;
  }

  function rows(evidence: TaskEvidenceDto[]) {
    return EVIDENCE_KINDS.map((kind) => {
      const group = evidence.filter((entry) => entry.kind === kind);
      if (!group.length) return null;
      return <div key={kind} className="evidence-group">
        <h4>{t(kindLabel[kind])}</h4>
        {group.map((entry) => <article key={entry.id} className="evidence-row">
          <header><strong>{entry.title}</strong><span className="chip" data-evidence-status={entry.status}>{t(statusLabel[entry.status])}</span></header>
          {source(entry.stageName ?? t(entry.stageRunId ? "evidenceUnknownStage" : "evidenceUnbound"), entry.runAttempt, entry.actorName, entry.createdAt, !entry.currentCycle)}
          {entry.summary && <p className="evidence-text">{entry.summary}</p>}
          {entry.command && <code className="evidence-text">{entry.command}</code>}
          {entry.commitSha && <code>{entry.commitSha}</code>}
          {entry.filesChanged.length > 0 && <Disclosure summary={t("evidenceFilesChanged", entry.filesChanged.length)}>
            <ul>{entry.filesChanged.map((file, index) => <li key={index}><code>{file}</code></li>)}</ul>
          </Disclosure>}
          {entry.criteriaRefs.length > 0 && <ul className="evidence-refs">
            {entry.criteriaRefs.map((ref, index) => {
              const item = ref.currentItemKey === null ? undefined : checksByKey.get(ref.currentItemKey);
              return <li key={index} className="tiny">
                {item ? <span>{item.index}. {item.text}{item.index !== ref.index ? ` (${t("evidenceOriginalNumber", ref.index)})` : ""}</span>
                  : t("evidenceOriginalCriterion", ref.index)}
                {" · "}{t(coverageLabel[ref.status])}{ref.note && <> · {ref.note}</>}
              </li>;
            })}
          </ul>}
          {(entry.artifactIds.length > 0 || entry.attachmentIds.length > 0) && <ul>
            {[...new Set(entry.artifactIds)].map((id) => { const item = artifactById.get(id); return item && artifact(item); })}
            {[...new Set(entry.attachmentIds)].map((id) => { const item = attachmentById.get(id); return item && attachment(item); })}
          </ul>}
        </article>)}
      </div>;
    });
  }

  return <section className="evidence-pack" aria-labelledby={titleId}>
    <h3 id={titleId}>{t("evidencePack")}</h3>
    <div className="tiny evidence-source">
      <span>{t("evidenceCurrentCount", pack.counts.currentEvidences)}</span>
      <span>{t("evidenceDeliveryCount", pack.counts.deliveries)}</span>
      <span>{t("evidenceArtifactCount", pack.counts.artifacts)}</span>
      <span>{t("evidenceAttachmentCount", pack.counts.attachments)}</span>
    </div>
    {missing && <p className="tiny">{t("evidenceMissing", missing)}</p>}
    {pack.hasFailedCheck && <p className="tiny evidence-failure">{t("evidenceHasFailed")}</p>}
    {current.length === 0 && <p className="tiny">{t("evidenceRoundEmpty")}</p>}
    {rows(current)}
    {deliveries.length > 0 && <div className="evidence-group"><h4>{t("evidenceDeliveries")}</h4>
      {deliveries.map((run) => <article className="evidence-row" key={run.id}>
        {source(stageNames.get(run.taskStageId) ?? t("evidenceUnknownStage"), run.attempt, run.deliveredBy, run.finishedAt, before(run.finishedAt))}
        <p className="evidence-text">{run.deliverySummary}</p>
      </article>)}
    </div>}
    {(standaloneArtifacts.length > 0 || standaloneAttachments.length > 0) && <div className="evidence-group"><h4>{t("evidenceSupportingFiles")}</h4>
      <ul>{standaloneArtifacts.map(artifact)}{standaloneAttachments.map(attachment)}</ul>
    </div>}
    {historical.length > 0 && <Disclosure className="evidence-history" summary={t("evidenceHistory", historical.length)}>
      {rows(historical)}
    </Disclosure>}
  </section>;
}
