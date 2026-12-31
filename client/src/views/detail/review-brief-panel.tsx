import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  ReviewBriefAnnotationDto,
  ReviewBriefDecideResponseDto,
  ReviewBriefDeliveryReceiptDto,
  ReviewBriefDetailDto,
} from "@shared/dto/review-brief";
import type { ReviewBriefAnnotationStatus, ReviewBriefKind, ReviewBriefStatus } from "@shared/vocab";
import type { TaskDto } from "@shared/dto/task";
import type { TaskStageDto } from "@shared/dto/workflow";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { api, ApiError } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";
import { ReviewBriefDecisions, type LocalChoiceMap } from "./review-brief-decisions";
import { ReviewBriefAttachments } from "./review-brief-attachments";
import type { LightboxOpenRequest } from "./attachment-media";
import type { AttachmentAnnotationStats } from "./comment-attachments-view";
import { foldPendingComposerDraft, ReviewBriefPendingDraftBar } from "./review-brief-draft-bar";
import {
  ReviewBriefSections,
  type ActiveAnnotationComposer,
  type LocalAnnotationDraft,
} from "./review-brief-sections";
import { ReviewBriefSelectionBar } from "./review-brief-selection";

export type BriefReceiptBanner = {
  taskId: string;
  kind: "continue" | "ask";
  receipt?: ReviewBriefDeliveryReceiptDto;
  silent?: boolean;
};

type Props = {
  task: TaskDto;
  stages: TaskStageDto[];
  brief: ReviewBriefDetailDto;
  disabled: boolean;
  agentActivelyRunning: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onReceipt: (banner: BriefReceiptBanner | null) => void;
  onConflict: (error: DisplayText) => Promise<void>;
  onActionSettled: (action: "approve" | "reject" | "ask", completedStage: boolean) => Promise<void>;
  onRefresh: () => Promise<boolean>;
  annotationStatsByAttachment?: ReadonlyMap<string, AttachmentAnnotationStats>;
  goneAttachmentIds?: ReadonlySet<string>;
  onStorageSwitched?: (attachmentId: string) => void;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onLocateAttachment?: (attachmentId: string) => void;
};

export function ReviewBriefReceiptBanner({ banner }: { banner: BriefReceiptBanner }) {
  const t = useTranslator();
  if (banner.kind === "ask" && banner.silent) {
    return (
      <div className="rb-receipt" data-tone="neutral" role="status">
        {t("rbReceiptAskSilent")}
      </div>
    );
  }
  const receipt = banner.receipt;
  if (!receipt) return null;
  const hostSuffix = receipt.hostName ? ` · ${receipt.hostName}` : "";
  const reason = receipt.reason ?? "unknown";
  if (banner.kind === "continue") {
    if (receipt.status === "dispatched") {
      return <div className="rb-receipt" data-tone="success" role="status">{t("rbReceiptContinueDispatched", hostSuffix)}</div>;
    }
    if (receipt.status === "queued") {
      return <div className="rb-receipt" data-tone="neutral" role="status">{t("rbReceiptContinueQueued", hostSuffix)}</div>;
    }
    if (receipt.status === "skipped") {
      return <div className="rb-receipt" data-tone="warning" role="status">{t("rbReceiptContinueSkipped", reason)}</div>;
    }
    return <div className="rb-receipt" data-tone="danger" role="alert">{t("rbReceiptContinueFailed", reason)}</div>;
  }
  if (receipt.status === "dispatched") {
    return <div className="rb-receipt" data-tone="success" role="status">{t("rbReceiptAskDispatched", hostSuffix)}</div>;
  }
  if (receipt.status === "skipped") {
    return <div className="rb-receipt" data-tone="warning" role="status">{t("rbReceiptAskSkipped", reason)}</div>;
  }
  return <div className="rb-receipt" data-tone="danger" role="alert">{t("rbReceiptAskFailed", reason)}</div>;
}

export function briefKindMessageKey(kind: ReviewBriefKind): MessageKey {
  switch (kind) {
    case "plan": return "rbKindPlan";
    case "review": return "rbKindReview";
    case "handoff": return "rbKindHandoff";
    case "retro": return "rbKindRetro";
    default: return "rbKindDecision";
  }
}

export function briefStatusMeta(status: ReviewBriefStatus): { tone: BadgeTone; key: MessageKey } {
  switch (status) {
    case "pending_review": return { tone: "warning", key: "rbStatusPending" };
    case "revision_requested": return { tone: "danger", key: "rbStatusRevisionRequested" };
    case "approved": return { tone: "success", key: "rbStatusApproved" };
    case "informational": return { tone: "neutral", key: "rbStatusInformational" };
    case "superseded": return { tone: "neutral", key: "rbStatusSuperseded" };
  }
}

export function makeBriefOpKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `rb_${crypto.randomUUID()}`;
  }
  return `rb_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function ReviewBriefPanel({
  task,
  stages,
  brief,
  disabled,
  agentActivelyRunning,
  onDirtyChange,
  onReceipt,
  onConflict,
  onActionSettled,
  onRefresh,
  annotationStatsByAttachment,
  goneAttachmentIds,
  onStorageSwitched,
  onOpenLightbox,
  onOpenHtmlPreview,
  onLocateAttachment,
}: Props) {
  const language = useLanguage();
  const t = useTranslator();
  const containerRef = useRef<HTMLElement>(null);
  const missingAlertId = useId();
  const revSeqRef = useRef(0);

  const [viewedBrief, setViewedBrief] = useState<ReviewBriefDetailDto>(brief);
  const [loadingRev, setLoadingRev] = useState(false);
  const [filter, setFilter] = useState<"open" | "all" | "addressed">("open");
  const [localChoices, setLocalChoices] = useState<LocalChoiceMap>({});
  const [drafts, setDrafts] = useState<LocalAnnotationDraft[]>([]);
  const [composer, setComposer] = useState<ActiveAnnotationComposer | null>(null);
  const [note, setNote] = useState("");
  const [notifyCurrentRun, setNotifyCurrentRun] = useState(true);
  const [showTargetPicker, setShowTargetPicker] = useState(false);
  const [rejectTargetStageId, setRejectTargetStageId] = useState<string>(brief.taskStageId ?? task.currentStageId ?? "");
  const [missingDecisionIds, setMissingDecisionIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [togglingAnnId, setTogglingAnnId] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<DisplayText | null>(null);
  const [locateRequest, setLocateRequest] = useState<{ sectionId: string; seq: number } | null>(null);
  const locateSeqRef = useRef(0);
  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);

  // Sync latest brief props when viewing latest rev or when brief identity/latestRev changes.
  useEffect(() => {
    setViewedBrief((prev) => {
      if (prev.id !== brief.id) return brief;
      if (prev.rev === brief.latestRev || prev.latestRev !== brief.latestRev) return brief;
      return {
        ...prev,
        latestRev: brief.latestRev,
        status: brief.status,
        revisions: brief.revisions,
        openAnnotationCount: brief.openAnnotationCount,
        totalAnnotationCount: brief.totalAnnotationCount,
      };
    });
  }, [brief]);

  // Reset local interactive draft state when switching brief or latestRev.
  useEffect(() => {
    setLocalChoices({});
    setDrafts([]);
    setComposer(null);
    setNote("");
    setMissingDecisionIds([]);
    setPanelError(null);
    setShowTargetPicker(false);
    setRejectTargetStageId(brief.taskStageId ?? task.currentStageId ?? "");
    idempotencyRef.current = null;
  }, [brief.id, brief.latestRev, brief.taskStageId, task.currentStageId]);

  const isHistorical = viewedBrief.rev < brief.latestRev;
  const isRevisionRequested = brief.status === "revision_requested";
  const isPendingReview = brief.status === "pending_review";
  const isReadOnly = !isPendingReview || isHistorical;
  const isBusy = disabled || submitting;
  const canAct = !isReadOnly && !disabled;

  const hasUnsavedDraft = useMemo(() => {
    if (!isPendingReview) return false;
    return drafts.length > 0
      || Boolean(composer && composer.body.trim().length > 0)
      || note.trim().length > 0
      || Object.values(localChoices).some((item) => Boolean(item.optionId || item.note.trim()));
  }, [composer, drafts.length, isPendingReview, localChoices, note]);

  useEffect(() => {
    onDirtyChange(hasUnsavedDraft || submitting);
    return () => onDirtyChange(false);
  }, [hasUnsavedDraft, onDirtyChange, submitting]);

  const currentStage = stages.find((stage) => stage.id === (brief.taskStageId ?? task.currentStageId)) ?? null;
  const nextStage = currentStage ? stages.find((stage) => stage.position > currentStage.position) ?? null : null;
  const isFinalStage = Boolean(currentStage && !nextStage);
  const rejectTargetOptions = useMemo(() => {
    if (!currentStage) return [];
    return stages.filter(
      (stage) => stage.position <= currentStage.position
        && (stage.id === currentStage.id || !stage.allowAgentDispatch),
    );
  }, [currentStage, stages]);
  const selectedTargetStage = rejectTargetOptions.find((stage) => stage.id === rejectTargetStageId) ?? currentStage;
  const isEarlierTarget = Boolean(currentStage && selectedTargetStage && selectedTargetStage.position < currentStage.position);

  const openCount = viewedBrief.annotations.filter((ann) => ann.status === "open" && ann.submittedMode !== "approve").length;
  const resolvedCount = viewedBrief.annotations.filter((ann) => ann.status !== "open").length;
  const pendingDrafts = useMemo(
    () => (isHistorical ? [] : foldPendingComposerDraft(drafts, composer)),
    [composer, drafts, isHistorical],
  );
  const statusMeta = briefStatusMeta(brief.status);

  async function selectRevision(rev: number) {
    const seq = ++revSeqRef.current;
    if (rev === brief.latestRev) {
      setLoadingRev(false);
      setViewedBrief(brief);
      return;
    }
    setLoadingRev(true);
    setPanelError(null);
    try {
      const res = await api.request<{ brief: ReviewBriefDetailDto }>(
        `/api/tasks/${encodeURIComponent(task.id)}/briefs/${encodeURIComponent(brief.id)}?rev=${rev}`,
      );
      if (revSeqRef.current !== seq) return;
      setViewedBrief(res.brief);
    } catch (err) {
      if (revSeqRef.current !== seq) return;
      setPanelError(errorText(err));
    } finally {
      if (revSeqRef.current === seq) setLoadingRev(false);
    }
  }

  async function handleToggleAnnotation(ann: ReviewBriefAnnotationDto, nextStatus: ReviewBriefAnnotationStatus) {
    setTogglingAnnId(ann.id);
    setPanelError(null);
    try {
      const res = await api.request<{ annotation: ReviewBriefAnnotationDto; brief: ReviewBriefDetailDto }>(
        `/api/tasks/${encodeURIComponent(task.id)}/briefs/${encodeURIComponent(brief.id)}/annotations/${encodeURIComponent(ann.id)}`,
        { method: "PATCH", body: JSON.stringify({ status: nextStatus }) },
      );
      // Stay in place on the currently viewed revision (do not force jump back to latestRev).
      setViewedBrief((prev) => ({
        ...prev,
        openAnnotationCount: res.brief.openAnnotationCount,
        totalAnnotationCount: res.brief.totalAnnotationCount,
        annotations: prev.annotations.map((item) => (item.id === res.annotation.id ? res.annotation : item)),
      }));
      await onRefresh();
    } catch (err) {
      setPanelError(errorText(err));
    } finally {
      setTogglingAnnId(null);
    }
  }

  function saveDraft(draftInput: ActiveAnnotationComposer) {
    const trimmed = draftInput.body.trim();
    if (!trimmed) return;
    setDrafts((prev) => {
      if (draftInput.editingLocalId) {
        return prev.map((item) => (item.localId === draftInput.editingLocalId
          ? { ...item, anchorType: draftInput.anchorType, quote: draftInput.quote, body: trimmed }
          : item));
      }
      return [
        ...prev,
        {
          localId: makeBriefOpKey(),
          anchorType: draftInput.anchorType,
          sectionId: draftInput.sectionId,
          sectionHeading: draftInput.sectionHeading,
          quote: draftInput.quote,
          body: trimmed,
        },
      ];
    });
    setComposer(null);
    setPanelError(null);
  }

  function resolveIdempotencyKey(sig: string): string {
    if (idempotencyRef.current?.sig === sig) return idempotencyRef.current.key;
    const key = makeBriefOpKey();
    idempotencyRef.current = { sig, key };
    return key;
  }

  async function submitDecision(action: "approve" | "reject" | "ask") {
    if (!canAct || submitting) return;
    setPanelError(null);
    onReceipt(null);

    const decisions = viewedBrief.revision.decisions;
    const choicesPayload = action === "ask"
      ? []
      : decisions
          .map((decision) => {
            const entry = localChoices[decision.id];
            if (!entry?.optionId) return null;
            return {
              decisionId: decision.id,
              optionId: entry.optionId,
              ...(entry.note.trim() ? { note: entry.note.trim() } : {}),
            };
          })
          .filter((item): item is { decisionId: string; optionId: string; note?: string } => item !== null);

    if (action === "approve") {
      const missing = decisions.filter((decision) => !localChoices[decision.id]?.optionId).map((decision) => decision.id);
      if (missing.length > 0) {
        setMissingDecisionIds(missing);
        return;
      }
      setMissingDecisionIds([]);
    }

    // Fold any unsaved inline composer draft into approve/reject/ask submissions so typed feedback is never lost.
    const effectiveDrafts = foldPendingComposerDraft(drafts, composer);
    const annotationsPayload = effectiveDrafts.map((item) => ({
      anchorType: item.anchorType,
      sectionId: item.sectionId,
      ...(item.anchorType === "excerpt" ? { quote: item.quote } : {}),
      body: item.body,
    }));
    const trimmedNote = note.trim();

    if (action === "reject" && annotationsPayload.length === 0 && trimmedNote.length === 0 && choicesPayload.length === 0) {
      setPanelError(message("rbValidationNeedFeedbackReject"));
      return;
    }
    if (action === "ask" && annotationsPayload.length === 0 && trimmedNote.length === 0) {
      setPanelError(message("rbValidationNeedFeedbackAsk"));
      return;
    }

    const bodyObj = {
      action,
      expectedStageId: task.currentStageId,
      expectedRunId: task.currentRunId,
      expectedRev: brief.latestRev,
      expectedStatus: brief.status,
      ...(choicesPayload.length > 0 ? { choices: choicesPayload } : {}),
      ...(annotationsPayload.length > 0 ? { annotations: annotationsPayload } : {}),
      ...(trimmedNote ? { note: trimmedNote } : {}),
      ...(action === "reject" && selectedTargetStage ? { targetStageId: selectedTargetStage.id } : {}),
      ...(action === "ask" ? { notifyCurrentRun } : {}),
    };
    const key = resolveIdempotencyKey(JSON.stringify(bodyObj));

    setSubmitting(true);
    try {
      const res = await api.request<ReviewBriefDecideResponseDto>(
        `/api/tasks/${encodeURIComponent(task.id)}/briefs/${encodeURIComponent(brief.id)}/decide`,
        { method: "POST", body: JSON.stringify({ ...bodyObj, idempotencyKey: key }) },
      );
      idempotencyRef.current = null;
      setDrafts([]);
      setComposer(null);
      setNote("");
      setMissingDecisionIds([]);
      setViewedBrief(res.brief);

      if (action === "approve") {
        notify(
          res.createdAnnotations.length > 0
            ? message("rbNoticeApprovedWithCount", res.createdAnnotations.length)
            : message("rbNoticeApproved"),
        );
        if (brief.approvalEffect === "continue_stage") {
          onReceipt({ taskId: task.id, kind: "continue", receipt: res.continuation });
        }
      } else if (action === "reject") {
        notify(message("rbNoticeRejected"));
      } else {
        notify(message("rbNoticeAsked"));
        onReceipt({ taskId: task.id, kind: "ask", receipt: res.notification, silent: !notifyCurrentRun });
      }
      await onActionSettled(action, action === "approve" && brief.approvalEffect === "complete_stage");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        idempotencyRef.current = null;
        await onConflict(err.displayText);
      } else {
        setPanelError(errorText(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  const stageCaption = currentStage
    ? t("rbStageCaption", currentStage.position + 1, stages.length, currentStage.name, t(briefKindMessageKey(brief.kind)))
    : t("rbStageSimpleCaption", brief.stageName ?? "", t(briefKindMessageKey(brief.kind)));

  const draftCount = pendingDrafts.length;
  const primaryLabel = brief.approvalEffect === "continue_stage"
    ? (draftCount > 0 ? t("rbApproveContinueWithCount", draftCount) : t("rbApproveContinue"))
    : isFinalStage
      ? (draftCount > 0 ? t("rbApproveCompleteWithCount", draftCount) : t("rbApproveComplete"))
      : (draftCount > 0 ? t("rbApproveAdvanceWithCount", draftCount) : t("rbApproveAdvance"));

  const effectHint = brief.approvalEffect === "continue_stage"
    ? t("rbEffectHintContinue")
    : isFinalStage
      ? t("rbEffectHintComplete")
      : t("rbEffectHintAdvance", nextStage?.name ?? "");

  return (
    <section
      ref={containerRef}
      className="rb-panel"
      data-status={brief.status}
      aria-label={viewedBrief.revision.title}
    >
      <header className="rb-head">
        <div className="rb-head-main">
          <div className="rb-head-meta">
            <span className="tiny">{stageCaption}</span>
            <Badge tone={statusMeta.tone}>{t(statusMeta.key)}</Badge>
            {isRevisionRequested && agentActivelyRunning ? <Badge tone="primary">{t("rbAgentRerunning")}</Badge> : null}
          </div>
          <h3 className="rb-title break">{viewedBrief.revision.title}</h3>
        </div>
        <div className="rb-head-controls">
          <Select
            size="sm"
            className="rb-rev-select"
            aria-label={t("rbVersionSelectLabel")}
            value={String(viewedBrief.rev)}
            disabled={loadingRev}
            onChange={(event) => void selectRevision(Number(event.target.value))}
          >
            {[...brief.revisions].reverse().map((revItem) => (
              <option key={revItem.rev} value={String(revItem.rev)}>
                {revItem.rev === brief.latestRev
                  ? t("rbVersionCurrent", revItem.rev)
                  : t("rbVersionNumber", revItem.rev)}
              </option>
            ))}
          </Select>
          <div className="rb-filter-group" role="group" aria-label={t("rbFilterLabel")}>
            <button
              type="button"
              className="rb-filter-btn"
              aria-pressed={filter === "open"}
              onClick={() => setFilter("open")}
            >
              {t("rbFilterOpen", openCount)}
            </button>
            <button
              type="button"
              className="rb-filter-btn"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              {t("rbFilterAll", viewedBrief.annotations.length)}
            </button>
            <button
              type="button"
              className="rb-filter-btn"
              aria-pressed={filter === "addressed"}
              onClick={() => setFilter("addressed")}
            >
              {t("rbFilterAddressed", resolvedCount)}
            </button>
          </div>
        </div>
      </header>

      {isHistorical ? (
        <div className="rb-banner" data-tone="warning" role="status">
          <span>{t("rbHistoricalBanner", viewedBrief.rev)}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void selectRevision(brief.latestRev)}>
            {t("rbBackToLatest", brief.latestRev)}
          </Button>
        </div>
      ) : null}

      {isRevisionRequested && !isHistorical ? (
        <div className="rb-banner" data-tone="danger" role="status">
          <span>
            {openCount > 0
              ? t("rbRevisionRequestedBanner", openCount)
              : t("rbRevisionRequestedBannerNoAnn")}
          </span>
        </div>
      ) : null}

      <div className="rb-bottom-line">
        <div className="rb-bottom-line-label">{t("rbBottomLineLabel")}</div>
        <p className="rb-bottom-line-text break">{viewedBrief.revision.bottomLine}</p>
        {viewedBrief.revision.changeSummary ? (
          <p className="rb-change-summary tiny break">
            {t("rbChangeSummary", viewedBrief.rev, viewedBrief.revision.changeSummary)}
          </p>
        ) : null}
      </div>

      <ReviewBriefAttachments
        key={`${viewedBrief.id}:${viewedBrief.rev}`}
        taskId={task.id}
        attachmentIds={viewedBrief.revision.attachmentIds ?? []}
        attachments={viewedBrief.revision.attachments ?? []}
        defaultExpandHtml={!isHistorical}
        annotationStatsByAttachment={annotationStatsByAttachment}
        goneIds={goneAttachmentIds}
        onStorageSwitched={onStorageSwitched}
        onOpenLightbox={onOpenLightbox}
        onOpenHtmlPreview={onOpenHtmlPreview}
        onLocateAttachment={onLocateAttachment}
      />

      <ReviewBriefSections
        sections={viewedBrief.revision.sections}
        annotations={viewedBrief.annotations}
        drafts={isHistorical ? [] : drafts}
        filter={filter}
        canAnnotate={canAct}
        canToggleStatus={!disabled}
        togglingAnnotationId={togglingAnnId}
        composer={isHistorical ? null : composer}
        locateRequest={locateRequest}
        onOpenComposer={setComposer}
        onSaveDraft={saveDraft}
        onDeleteDraft={(localId) => {
          setDrafts((prev) => prev.filter((item) => item.localId !== localId));
          setComposer((prev) => (prev?.editingLocalId === localId ? null : prev));
        }}
        onToggleAnnotationStatus={(ann, next) => void handleToggleAnnotation(ann, next)}
      />

      <ReviewBriefSelectionBar
        containerRef={containerRef}
        disabled={!canAct}
        onAnnotateExcerpt={(sectionId, sectionHeading, quote) => {
          setComposer({
            sectionId,
            sectionHeading,
            anchorType: "excerpt",
            quote,
            body: "",
          });
        }}
      />

      <ReviewBriefDecisions
        decisions={viewedBrief.revision.decisions}
        recordedChoices={viewedBrief.revision.choices}
        localChoices={localChoices}
        readOnly={isReadOnly}
        disabled={isBusy}
        missingIds={missingDecisionIds}
        missingAlertId={missingAlertId}
        onSelectOption={(decisionId, optionId) => {
          setLocalChoices((prev) => ({
            ...prev,
            [decisionId]: { optionId, note: prev[decisionId]?.note ?? "" },
          }));
          setMissingDecisionIds((prev) => prev.filter((id) => id !== decisionId));
          setPanelError(null);
        }}
        onChangeNote={(decisionId, nextNote) => {
          setLocalChoices((prev) => ({
            ...prev,
            [decisionId]: { optionId: prev[decisionId]?.optionId ?? "", note: nextNote },
          }));
        }}
      />

      {panelError ? <div className="rb-error" role="alert">{display(panelError, language)}</div> : null}

      {isPendingReview && !isHistorical ? (
        <footer className="rb-footer">
          <input
            type="text"
            className="rb-overall-note"
            aria-label={t("rbOverallNoteAria")}
            value={note}
            maxLength={4000}
            disabled={!canAct || submitting}
            placeholder={t("rbOverallNotePlaceholder")}
            onChange={(event) => setNote(event.target.value)}
          />

          {showTargetPicker && rejectTargetOptions.length > 1 ? (
            <div className="rb-target-picker">
              <div className="rb-target-picker-row">
                <label className="rb-target-label" htmlFor={`${missingAlertId}-target`}>
                  {t("rbRejectTargetLabel")}
                </label>
                <Select
                  id={`${missingAlertId}-target`}
                  size="sm"
                  value={selectedTargetStage?.id ?? ""}
                  disabled={!canAct || submitting}
                  onChange={(event) => setRejectTargetStageId(event.target.value)}
                >
                  {rejectTargetOptions.map((stage) => (
                    <option key={stage.id} value={stage.id}>
                      {stage.id === currentStage?.id
                        ? t("rbRejectTargetCurrentOption", stage.position + 1, stage.name)
                        : t("rbRejectTargetEarlierOption", stage.position + 1, stage.name)}
                    </option>
                  ))}
                </Select>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="rb-target-hide-btn"
                  onClick={() => setShowTargetPicker(false)}
                >
                  {t("rbRejectTargetHide")}
                </Button>
              </div>
              {isEarlierTarget ? (
                <div className="rb-banner" data-tone="warning" role="status">
                  <span>{t("rbRejectEarlierWarning")}</span>
                </div>
              ) : null}
            </div>
          ) : null}

          <ReviewBriefPendingDraftBar
            drafts={pendingDrafts}
            disabled={!canAct || submitting}
            onLocateSection={(sectionId) => {
              locateSeqRef.current += 1;
              setLocateRequest({ sectionId, seq: locateSeqRef.current });
            }}
          />

          <div className="rb-action-row">
            <Button
              type="button"
              variant="default"
              disabled={!canAct || submitting}
              aria-describedby={missingDecisionIds.length > 0 ? missingAlertId : undefined}
              onClick={() => void submitDecision("approve")}
            >
              {primaryLabel}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!canAct || submitting}
              onClick={() => void submitDecision("reject")}
            >
              {draftCount > 0 ? t("rbRejectRevisionWithCount", draftCount) : t("rbRejectRevision")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={!canAct || submitting}
              onClick={() => void submitDecision("ask")}
            >
              {t("rbAskOnly")}
            </Button>
          </div>

          <div className="rb-footer-meta">
            <div className="rb-footer-hints">
              <span className="tiny">{effectHint}</span>
              <span className="tiny rb-target-summary">
                {isEarlierTarget && selectedTargetStage
                  ? t("rbRejectTargetCustom", selectedTargetStage.name)
                  : t("rbRejectTargetCurrent")}
                {rejectTargetOptions.length > 1 ? (
                  <>
                    {" · "}
                    <button
                      type="button"
                      className="linkish rb-target-change-btn"
                      onClick={() => setShowTargetPicker((prev) => !prev)}
                    >
                      {showTargetPicker ? t("rbRejectTargetHide") : t("rbRejectTargetChange")}
                    </button>
                  </>
                ) : null}
              </span>
            </div>
            <label className="rb-notify-check tiny">
              <input
                type="checkbox"
                checked={notifyCurrentRun}
                disabled={!canAct || submitting}
                onChange={(event) => setNotifyCurrentRun(event.target.checked)}
              />
              <span>{t("rbNotifyCurrentRun")}</span>
            </label>
          </div>
        </footer>
      ) : null}
    </section>
  );
}
