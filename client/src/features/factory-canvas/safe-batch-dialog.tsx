import { useEffect, useMemo, useRef, useState } from "react";
import type { InboxItemDto } from "@shared/dto/inbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import {
  BATCH_BLOCK_REASON_MESSAGE,
  executeBatchItem,
  executeBatchPlans,
  hydrateBatchPreview,
  type BatchExecutionPlan,
  type BatchItemReceipt,
  type HydratedBatchPreview,
} from "./safe-batch";
import type { FactoryCard } from "./swimlanes";

export function SafeBatchDialog({
  open,
  selectedCards,
  inboxRef,
  onClose,
  onOpenTask,
  onChanged,
  onExpired,
}: {
  open: boolean;
  selectedCards: readonly FactoryCard[];
  inboxRef: { current: readonly InboxItemDto[] };
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
  onChanged: () => void;
  onExpired: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [phase, setPhase] = useState<"hydrating" | "preview" | "running" | "done">("hydrating");
  const [preview, setPreview] = useState<HydratedBatchPreview>({ plans: [], blocked: [] });
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [progress, setProgress] = useState({ completed: 0, total: 0 });
  const [receipts, setReceipts] = useState<BatchItemReceipt[]>([]);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const runningLockRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const selectedCardsRef = useRef(selectedCards);
  selectedCardsRef.current = selectedCards;

  // Phase 2: Forced real-time GET /api/tasks/:id hydration when dialog opens.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    runningLockRef.current = false;
    stopRequestedRef.current = false;
    setPhase("hydrating");
    setReceipts([]);
    setProgress({ completed: 0, total: 0 });
    void hydrateBatchPreview(selectedCardsRef.current, {
      signal: controller.signal,
      concurrency: 3,
      onExpired,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setPreview(result);
      setCheckedIds(new Set(result.plans.map((plan) => plan.cardId)));
      setPhase("preview");
    });
    return () => {
      controller.abort();
    };
  }, [open, onExpired]);

  const activePlans = useMemo(
    () => preview.plans.filter((plan) => checkedIds.has(plan.cardId)),
    [preview.plans, checkedIds],
  );

  function togglePlan(cardId: string) {
    setCheckedIds((current) => {
      const next = new Set(current);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  }

  async function handleConfirmRun() {
    if (runningLockRef.current || activePlans.length === 0) return;
    runningLockRef.current = true;
    stopRequestedRef.current = false;
    setPhase("running");
    setReceipts([]);
    setProgress({ completed: 0, total: activePlans.length });
    try {
      const results = await executeBatchPlans(activePlans, {
        isStopRequested: () => stopRequestedRef.current,
        getLiveInboxItem: (taskId) => inboxRef.current.find((item) => item.taskId === taskId),
        onExpired,
        onProgress: (completed, total, receipt) => {
          setProgress({ completed, total });
          setReceipts((prev) => [...prev, receipt]);
        },
      });
      setReceipts(results);
      setPhase("done");
      onChanged();
    } finally {
      runningLockRef.current = false;
    }
  }

  async function handleReplayUnknown(target: BatchItemReceipt) {
    if (replayingId || target.status !== "unknown") return;
    setReplayingId(target.plan.cardId);
    try {
      const { receipt } = await executeBatchItem(target.plan, {
        onExpired,
        skipPrecheck: true,
      });
      setReceipts((prev) => prev.map((item) => (item.plan.cardId === target.plan.cardId ? receipt : item)));
      onChanged();
    } finally {
      setReplayingId(null);
    }
  }

  const counts = useMemo(() => {
    let succeeded = 0;
    let deliveryWarn = 0;
    let skippedOrConflict = 0;
    let unknown = 0;
    let failed = 0;
    for (const r of receipts) {
      if (r.status === "succeeded") succeeded += 1;
      else if (r.status === "succeeded_delivery_warn") deliveryWarn += 1;
      else if (r.status === "skipped_stale" || r.status === "conflict_409" || r.status === "stopped") skippedOrConflict += 1;
      else if (r.status === "unknown") unknown += 1;
      else failed += 1;
    }
    return { succeeded, deliveryWarn, skippedOrConflict, unknown, failed };
  }, [receipts]);

  function effectBadgeText(plan: BatchExecutionPlan): string {
    if (plan.kind === "human_stage_approve") {
      return plan.isFinalStage ? t("safeBatchEffectFinal") : t("safeBatchEffectComplete");
    }
    if (plan.isFinalStage) return t("safeBatchEffectFinal");
    if (plan.approvalEffect === "continue_stage") return t("safeBatchEffectContinue");
    return t("safeBatchEffectComplete");
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && phase !== "running") onClose();
      }}
      title={t("safeBatchTitle")}
      description={t("safeBatchDescription")}
      className="fc-batch-dialog"
    >
      {phase === "hydrating" ? (
        <div className="fc-batch-loading" role="status">
          <p className="meta">{t("safeBatchHydrating")}</p>
        </div>
      ) : null}

      {phase === "preview" ? (
        <div className="fc-batch-body">
          <section className="fc-batch-section">
            <h3 className="fc-batch-section-title" data-tone="success">
              <i className="dot success" aria-hidden="true" />
              <span>{t("safeBatchExecutableHeading", preview.plans.length)}</span>
            </h3>
            {preview.plans.length === 0 ? (
              <p className="tiny">{t("safeBatchNoEligible")}</p>
            ) : (
              <ul className="fc-batch-list">
                {preview.plans.map((plan) => (
                  <li key={plan.cardId} className="fc-batch-row" data-kind="eligible">
                    <label className="fc-batch-check">
                      <input
                        type="checkbox"
                        checked={checkedIds.has(plan.cardId)}
                        onChange={() => togglePlan(plan.cardId)}
                      />
                      <span className="fc-batch-row-main">
                        <span className="fc-batch-row-title">{plan.title}</span>
                        <span className="tiny fc-batch-row-desc">
                          {plan.kind === "human_stage_approve"
                            ? t("safeBatchPlanHumanDesc", plan.stageName)
                            : t("safeBatchPlanBriefDesc", plan.expectedRev, plan.attachmentCount)}
                          {" · "}
                          {effectBadgeText(plan)}
                        </span>
                        {plan.kind === "brief_approve" && (plan.briefTitle || plan.bottomLine) ? (
                          <span className="tiny fc-batch-row-brief">
                            {[plan.stageName, plan.briefTitle, plan.bottomLine].filter(Boolean).join(" · ")}
                          </span>
                        ) : null}
                      </span>
                    </label>
                    <Badge tone="success">
                      {t(plan.kind === "human_stage_approve" ? "safeBatchBadgeHuman" : "safeBatchBadgeBrief")}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {preview.blocked.length > 0 ? (
            <section className="fc-batch-section">
              <h3 className="fc-batch-section-title" data-tone="danger">
                <i className="dot danger" aria-hidden="true" />
                <span>{t("safeBatchBlockedHeading", preview.blocked.length)}</span>
              </h3>
              <ul className="fc-batch-list">
                {preview.blocked.map((entry) => (
                  <li key={entry.cardId} className="fc-batch-row" data-kind="blocked">
                    <div className="fc-batch-row-main">
                      <span className="fc-batch-row-title">{entry.title}</span>
                      <span className="tiny fc-batch-row-desc">{t(BATCH_BLOCK_REASON_MESSAGE[entry.reason])}</span>
                    </div>
                    <Badge tone="danger">{t("safeBatchBadgeBlocked")}</Badge>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <footer className="fc-batch-footer">
            <span className="tiny fc-batch-residual">{t("safeBatchResidualRisk")}</span>
            <div className="fc-batch-footer-actions">
              <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t("cancel")}</Button>
              <Button
                type="button"
                size="sm"
                disabled={activePlans.length === 0}
                onClick={() => void handleConfirmRun()}
              >
                {t("safeBatchConfirmRun", activePlans.length)}
              </Button>
            </div>
          </footer>
        </div>
      ) : null}

      {phase === "running" || phase === "done" ? (
        <div className="fc-batch-body">
          <div className="fc-batch-progress-head" role="status">
            <strong>
              {phase === "running"
                ? t("safeBatchRunningProgress", progress.completed, progress.total)
                : t("safeBatchDoneHeading")}
            </strong>
            {phase === "done" ? (
              <span className="tiny">
                {t("safeBatchSummaryLine", counts.succeeded, counts.deliveryWarn, counts.skippedOrConflict, counts.unknown, counts.failed)}
              </span>
            ) : null}
          </div>
          <ul className="fc-batch-list">
            {receipts.map((item) => {
              const tone = item.status === "succeeded"
                ? "success"
                : item.status === "succeeded_delivery_warn" || item.status === "unknown" || item.status === "skipped_stale" || item.status === "stopped"
                  ? "warning"
                  : "danger";
              const statusLabel = item.status === "succeeded"
                ? t("safeBatchStatusSucceeded")
                : item.status === "succeeded_delivery_warn"
                  ? t("safeBatchStatusDeliveryWarn")
                  : item.status === "skipped_stale"
                    ? t("safeBatchStatusSkippedStale")
                    : item.status === "conflict_409"
                      ? t("safeBatchStatusConflict")
                      : item.status === "unknown"
                        ? t("safeBatchStatusUnknown")
                        : item.status === "stopped"
                          ? t("safeBatchStatusStopped")
                          : t("safeBatchStatusFailed");
              return (
                <li key={item.plan.cardId} className="fc-batch-row" data-status={item.status}>
                  <div className="fc-batch-row-main">
                    <span className="fc-batch-row-title">{item.plan.title}</span>
                    {item.deliveryWarning ? (
                      <span className="tiny fc-batch-row-desc">
                        {t("safeBatchDeliveryDetail", item.deliveryWarning.reason)}
                      </span>
                    ) : null}
                    {item.blockReason ? (
                      <span className="tiny fc-batch-row-desc">{t(BATCH_BLOCK_REASON_MESSAGE[item.blockReason])}</span>
                    ) : null}
                    {item.errorDisplay ? (
                      <span className="tiny fc-batch-row-desc">{display(item.errorDisplay, language)}</span>
                    ) : null}
                  </div>
                  <div className="fc-batch-receipt-actions">
                    <Badge tone={tone}>{statusLabel}</Badge>
                    {phase === "done" && item.status === "unknown" && item.plan.kind === "brief_approve" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={replayingId !== null}
                        onClick={() => void handleReplayUnknown(item)}
                      >
                        {t("safeBatchRetryUnknown")}
                      </Button>
                    ) : null}
                    {phase === "done" && item.status !== "succeeded" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          onClose();
                          onOpenTask(item.plan.taskId);
                        }}
                      >
                        {t("safeBatchOpenTask")}
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
          <footer className="fc-batch-footer">
            <span className="tiny fc-batch-residual">{t("safeBatchResidualRisk")}</span>
            <div className="fc-batch-footer-actions">
              {phase === "running" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => { stopRequestedRef.current = true; }}
                >
                  {t("safeBatchStopRemaining")}
                </Button>
              ) : (
                <Button type="button" size="sm" onClick={onClose}>{t("done")}</Button>
              )}
            </div>
          </footer>
        </div>
      ) : null}
    </Dialog>
  );
}
