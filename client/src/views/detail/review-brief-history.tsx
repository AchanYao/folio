import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ReviewBriefAnnotationDto,
  ReviewBriefDecideResponseDto,
  ReviewBriefDetailDto,
  ReviewBriefSummaryDto,
} from "@shared/dto/review-brief";
import type { ReviewBriefAnnotationStatus } from "@shared/vocab";
import type { TaskDto } from "@shared/dto/task";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { api, ApiError } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import { ReviewBriefDecisions } from "./review-brief-decisions";
import { ReviewBriefAttachments } from "./review-brief-attachments";
import type { LightboxOpenRequest } from "./attachment-media";
import type { AttachmentAnnotationStats } from "./comment-attachments-view";
import {
  briefKindMessageKey,
  briefStatusMeta,
  makeBriefOpKey,
  type BriefReceiptBanner,
} from "./review-brief-panel";
import { ReviewBriefSections } from "./review-brief-sections";

type Props = {
  task: TaskDto;
  briefs: ReviewBriefSummaryDto[];
  excludeBriefId?: string | null;
  readOnly: boolean;
  onChanged: () => Promise<boolean>;
  onReceipt: (banner: BriefReceiptBanner | null) => void;
  onDirtyChange: (dirty: boolean) => void;
  annotationStatsByAttachment?: ReadonlyMap<string, AttachmentAnnotationStats>;
  goneAttachmentIds?: ReadonlySet<string>;
  onStorageSwitched?: (attachmentId: string) => void;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onLocateAttachment?: (attachmentId: string) => void;
};

export function ReviewBriefHistory({
  task,
  briefs,
  excludeBriefId,
  readOnly,
  onChanged,
  onReceipt,
  onDirtyChange,
  annotationStatsByAttachment,
  goneAttachmentIds,
  onStorageSwitched,
  onOpenLightbox,
  onOpenHtmlPreview,
  onLocateAttachment,
}: Props) {
  const language = useLanguage();
  const t = useTranslator();
  const items = useMemo(
    () => briefs.filter((item) => item.id !== excludeBriefId),
    [briefs, excludeBriefId],
  );
  const [detailsById, setDetailsById] = useState<Record<string, ReviewBriefDetailDto>>({});
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({});
  const [loadingById, setLoadingById] = useState<Record<string, boolean>>({});
  const [askBriefId, setAskBriefId] = useState<string | null>(null);
  const [askText, setAskText] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [togglingAnnId, setTogglingAnnId] = useState<string | null>(null);
  const [itemError, setItemError] = useState<Record<string, DisplayText | null>>({});
  const askTextareaRef = useRef<HTMLTextAreaElement>(null);
  const askOpRef = useRef<{ sig: string; key: string } | null>(null);
  const seqByIdRef = useRef<Record<string, number>>({});
  const syncedSigByIdRef = useRef<Record<string, string>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadDetail = useCallback(async (briefId: string, rev?: number, syncSig?: string): Promise<boolean> => {
    const seq = (seqByIdRef.current[briefId] ?? 0) + 1;
    seqByIdRef.current[briefId] = seq;
    if (syncSig !== undefined) {
      syncedSigByIdRef.current[briefId] = syncSig;
    }
    setLoadingById((prev) => (prev[briefId] ? prev : { ...prev, [briefId]: true }));
    setItemError((prev) => (prev[briefId] ? { ...prev, [briefId]: null } : prev));
    try {
      const query = rev ? `?rev=${rev}` : "";
      const res = await api.request<{ brief: ReviewBriefDetailDto }>(
        `/api/tasks/${encodeURIComponent(task.id)}/briefs/${encodeURIComponent(briefId)}${query}`,
      );
      if (!mountedRef.current || seqByIdRef.current[briefId] !== seq) return false;
      if (syncSig === undefined) {
        syncedSigByIdRef.current[briefId] = `${res.brief.latestRev}:${res.brief.updatedAt}`;
      }
      setDetailsById((prev) => ({ ...prev, [briefId]: res.brief }));
      return true;
    } catch (err) {
      if (!mountedRef.current || seqByIdRef.current[briefId] !== seq) return false;
      setItemError((prev) => ({ ...prev, [briefId]: errorText(err) }));
      return false;
    } finally {
      if (mountedRef.current && seqByIdRef.current[briefId] === seq) {
        setLoadingById((prev) => {
          if (!prev[briefId]) return prev;
          const next = { ...prev };
          delete next[briefId];
          return next;
        });
      }
    }
  }, [task.id]);

  useEffect(() => {
    onDirtyChange(Boolean(askBriefId && askText.trim().length > 0) || askBusy);
    return () => onDirtyChange(false);
  }, [askBriefId, askBusy, askText, onDirtyChange]);

  useEffect(() => {
    if (askBriefId) {
      askTextareaRef.current?.focus();
    }
  }, [askBriefId]);

  // Keep already-expanded history briefs synchronized when latestRev/updatedAt advances, without in-flight/error loops.
  useEffect(() => {
    for (const item of items) {
      if (!openIds[item.id]) continue;
      const loaded = detailsById[item.id];
      if (!loaded) continue;
      const itemSig = `${item.latestRev}:${item.updatedAt}`;
      const loadedSig = `${loaded.latestRev}:${loaded.updatedAt}`;
      if (loadedSig === itemSig) {
        syncedSigByIdRef.current[item.id] = itemSig;
        continue;
      }
      if (syncedSigByIdRef.current[item.id] === itemSig) continue;
      void loadDetail(item.id, loaded.rev === loaded.latestRev ? undefined : loaded.rev, itemSig);
    }
  }, [detailsById, items, loadDetail, openIds]);

  if (items.length === 0) return null;

  async function handleToggle(briefId: string, ann: ReviewBriefAnnotationDto, nextStatus: ReviewBriefAnnotationStatus) {
    setTogglingAnnId(ann.id);
    try {
      const res = await api.request<{ annotation: ReviewBriefAnnotationDto; brief: ReviewBriefDetailDto }>(
        `/api/tasks/${encodeURIComponent(task.id)}/briefs/${encodeURIComponent(briefId)}/annotations/${encodeURIComponent(ann.id)}`,
        { method: "PATCH", body: JSON.stringify({ status: nextStatus }) },
      );
      setDetailsById((prev) => {
        const cur = prev[briefId];
        if (!cur) return prev;
        return {
          ...prev,
          [briefId]: {
            ...cur,
            openAnnotationCount: res.brief.openAnnotationCount,
            annotations: cur.annotations.map((item) => (item.id === res.annotation.id ? res.annotation : item)),
          },
        };
      });
      await onChanged();
    } catch (err) {
      setItemError((prev) => ({ ...prev, [briefId]: errorText(err) }));
    } finally {
      setTogglingAnnId(null);
    }
  }

  async function submitFollowUp(detail: ReviewBriefDetailDto) {
    const trimmed = askText.trim();
    if (!trimmed || askBusy) return;
    setAskBusy(true);
    setItemError((prev) => ({ ...prev, [detail.id]: null }));
    onReceipt(null);
    const bodyObj = {
      action: "ask" as const,
      expectedStageId: task.currentStageId,
      expectedRunId: task.currentRunId,
      expectedRev: detail.latestRev,
      expectedStatus: detail.status,
      note: trimmed,
      notifyCurrentRun: true,
    };
    const sig = `${detail.id}:${JSON.stringify(bodyObj)}`;
    const idempotencyKey = askOpRef.current?.sig === sig
      ? askOpRef.current.key
      : (askOpRef.current = { sig, key: makeBriefOpKey() }).key;
    try {
      const res = await api.request<ReviewBriefDecideResponseDto>(
        `/api/tasks/${encodeURIComponent(task.id)}/briefs/${encodeURIComponent(detail.id)}/decide`,
        {
          method: "POST",
          body: JSON.stringify({ ...bodyObj, idempotencyKey }),
        },
      );
      askOpRef.current = null;
      setDetailsById((prev) => ({ ...prev, [detail.id]: res.brief }));
      setAskBriefId(null);
      setAskText("");
      notify(message("rbNoticeAsked"));
      onReceipt({ taskId: task.id, kind: "ask", receipt: res.notification });
      await onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        askOpRef.current = null;
        const briefReloaded = await loadDetail(detail.id, detail.rev === detail.latestRev ? undefined : detail.rev);
        const taskReloaded = await onChanged();
        if (mountedRef.current) {
          const next = message(taskReloaded && briefReloaded ? "stateReloaded" : "stateReloadFailed");
          setItemError((prev) => ({
            ...prev,
            [detail.id]: {
              "zh-CN": `${display(err.displayText, "zh-CN")} ${next["zh-CN"]}`,
              en: `${display(err.displayText, "en")} ${next.en}`,
            },
          }));
        }
      } else if (mountedRef.current) {
        setItemError((prev) => ({ ...prev, [detail.id]: errorText(err) }));
      }
    } finally {
      if (mountedRef.current) setAskBusy(false);
    }
  }

  return (
    <section className="rb-history" aria-label={t("rbHistoryHeading")}>
      {items.map((item) => {
        const statusMeta = briefStatusMeta(item.status);
        const detail = detailsById[item.id];
        const canAsk = !readOnly && (item.status === "approved" || item.status === "informational");
        const attCount = item.attachmentCount ?? 0;
        const metaText = item.decisionCount > 0 || item.totalAnnotationCount > 0
          ? attCount > 0
            ? t("rbHistoryMetaCountsWithAtt", item.decisionCount, item.totalAnnotationCount, attCount)
            : t("rbHistoryMetaCounts", item.decisionCount, item.totalAnnotationCount)
          : attCount > 0
            ? t("rbHistoryNoDecisionsWithAtt", attCount)
            : t("rbHistoryNoDecisions");

        const choiceSummary = detail && detail.revision.choices.length > 0
          ? detail.revision.choices.map((choice) => {
              const dec = detail.revision.decisions.find((d) => d.id === choice.decisionId);
              const opt = dec?.options.find((o) => o.id === choice.optionId);
              return `${choice.decisionId.toUpperCase()} -> ${opt?.label ?? choice.optionId}`;
            }).join(" · ")
          : null;

        return (
          <Disclosure
            key={item.id}
            className="rb-history-item"
            summary={
              <span className="rb-history-summary">
                <span className="break">
                  {t("rbHistoryItemSummary", t(briefKindMessageKey(item.kind)), item.stageName || item.title, item.latestRev)}
                </span>
                <Badge tone={statusMeta.tone}>{t(statusMeta.key)}</Badge>
              </span>
            }
            meta={<span className="tiny">{metaText}</span>}
            onOpenChange={(open) => {
              setOpenIds((prev) => ({ ...prev, [item.id]: open }));
              if (open && (!detail || itemError[item.id]) && !loadingById[item.id]) {
                const targetRev = detail && detail.rev !== detail.latestRev ? detail.rev : undefined;
                void loadDetail(item.id, targetRev, `${item.latestRev}:${item.updatedAt}`);
              }
            }}
          >
            {loadingById[item.id] && !detail ? (
              <p className="muted">{t("rbHistoryLoading")}</p>
            ) : detail ? (
              <div className="rb-history-body">
                <div className="rb-bottom-line">
                  <div className="rb-bottom-line-label">{t("rbBottomLineLabel")}</div>
                  <p className="rb-bottom-line-text break">{detail.revision.bottomLine}</p>
                </div>

                <ReviewBriefAttachments
                  key={`${detail.id}:${detail.rev}`}
                  taskId={task.id}
                  attachmentIds={detail.revision.attachmentIds ?? []}
                  attachments={detail.revision.attachments ?? []}
                  defaultExpandHtml={false}
                  annotationStatsByAttachment={annotationStatsByAttachment}
                  goneIds={goneAttachmentIds}
                  onStorageSwitched={onStorageSwitched}
                  onOpenLightbox={onOpenLightbox}
                  onOpenHtmlPreview={onOpenHtmlPreview}
                  onLocateAttachment={onLocateAttachment}
                />

                {detail.revisions.length > 1 ? (
                  <div className="rb-history-rev-bar">
                    <Select
                      size="sm"
                      aria-label={t("rbVersionSelectLabel")}
                      value={String(detail.rev)}
                      disabled={Boolean(loadingById[item.id])}
                      onChange={(event) => void loadDetail(item.id, Number(event.target.value))}
                    >
                      {[...detail.revisions].reverse().map((revItem) => (
                        <option key={revItem.rev} value={String(revItem.rev)}>
                          {revItem.rev === detail.latestRev
                            ? t("rbVersionCurrent", revItem.rev)
                            : t("rbVersionNumber", revItem.rev)}
                        </option>
                      ))}
                    </Select>
                  </div>
                ) : null}

                {choiceSummary ? (
                  <div className="rb-history-choices tiny break">
                    <span>{t("rbRecordedChoicesPrefix")}{choiceSummary}</span>
                    {detail.revision.outcomeBy && detail.revision.outcomeAt ? (
                      <span> · {detail.revision.outcomeBy} · {formatWhen(detail.revision.outcomeAt, language)}</span>
                    ) : null}
                  </div>
                ) : null}

                <ReviewBriefSections
                  sections={detail.revision.sections}
                  annotations={detail.annotations}
                  drafts={[]}
                  filter="all"
                  canAnnotate={false}
                  canToggleStatus={!readOnly}
                  togglingAnnotationId={togglingAnnId}
                  composer={null}
                  onOpenComposer={() => undefined}
                  onSaveDraft={() => undefined}
                  onDeleteDraft={() => undefined}
                  onToggleAnnotationStatus={(ann, next) => void handleToggle(item.id, ann, next)}
                />

                <ReviewBriefDecisions
                  decisions={detail.revision.decisions}
                  recordedChoices={detail.revision.choices}
                  localChoices={{}}
                  readOnly
                  missingIds={[]}
                  missingAlertId={`hist-${item.id}`}
                  onSelectOption={() => undefined}
                  onChangeNote={() => undefined}
                />

                {itemError[item.id] ? (
                  <div className="rb-error" role="alert">{display(itemError[item.id]!, language)}</div>
                ) : null}

                {canAsk ? (
                  <div className="rb-history-ask">
                    {askBriefId === item.id ? (
                      <div className="rb-inline-editor">
                        <textarea
                          ref={askTextareaRef}
                          rows={2}
                          aria-label={t("rbOverallNoteAria")}
                          value={askText}
                          maxLength={4000}
                          placeholder={t("rbOverallNotePlaceholder")}
                          onChange={(event) => setAskText(event.target.value)}
                        />
                        <div className="rb-inline-editor-actions">
                          <Button type="button" variant="ghost" size="sm" onClick={() => { setAskBriefId(null); setAskText(""); }}>
                            {t("rbDraftCancel")}
                          </Button>
                          <Button type="button" variant="outline" size="sm" disabled={!askText.trim() || askBusy} onClick={() => void submitFollowUp(detail)}>
                            {t("rbHistoryAskSubmit")}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <Button type="button" variant="ghost" size="sm" onClick={() => { setAskBriefId(item.id); setAskText(""); }}>
                        {t("rbHistoryAskTrigger")}
                      </Button>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
          </Disclosure>
        );
      })}
    </section>
  );
}
