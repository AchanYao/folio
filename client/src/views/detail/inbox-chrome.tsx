import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import type { BoardReviewBridge } from "@/features/board/use-board-review";
import { inboxNext } from "@/lib/inbox-copy";
import { useLanguage, useTranslator } from "@/lib/language";
import type { InboxDetailBridge } from "./types";

export function InboxChrome({ inbox, onClose, backRef }: { inbox: InboxDetailBridge; onClose: () => void; backRef: { current: HTMLButtonElement | null } }) {
  const t = useTranslator();
  return (
    <div className="inbox-chrome">
      <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" /><span className="inbox-chrome-label">{t(inbox.wide ? "inboxClosePanel" : "inboxBackToList")}</span></Button>
      {inbox.index ? <span className="inbox-position">{t("inboxPosition", inbox.index, inbox.total)}</span> : null}
      <Button type="button" size="sm" variant="outline" disabled={!inbox.canPrevious} onClick={inbox.onPrevious}><ChevronLeft size={16} className="inbox-chrome-icon" aria-hidden="true" /><span className="inbox-chrome-label">{t("inboxPrevious")}</span></Button>
      <Button type="button" size="sm" variant="outline" disabled={!inbox.canNext} onClick={inbox.onNext}><ChevronRight size={16} className="inbox-chrome-icon" aria-hidden="true" /><span className="inbox-chrome-label">{t("inboxNextItem")}</span></Button>
      {inbox.wide ? <Button type="button" size="sm" variant="outline" onClick={inbox.onExpand}>{t("inboxExpand")}</Button> : null}
    </div>
  );
}

export function ReviewChrome({ review, onClose, backRef }: { review: BoardReviewBridge; onClose: () => void; backRef: { current: HTMLButtonElement | null } }) {
  const t = useTranslator();
  return (
    <div className="inbox-chrome" role="navigation" aria-label={t("tasks")}>
      <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" /><span className="inbox-chrome-label">{t("backToTasks")}</span></Button>
      {review.index ? (
        <span className="inbox-position">
          <span className="inbox-position-prefix">{t("boardReviewPositionPrefix")}</span>{" "}
          {review.index} / {review.total}
        </span>
      ) : null}
      <Button type="button" size="sm" variant="outline" disabled={!review.canPrevious} onClick={review.onPrevious}><ChevronLeft size={16} className="inbox-chrome-icon" aria-hidden="true" /><span className="inbox-chrome-label">{t("inboxPrevious")}</span></Button>
      <Button type="button" size="sm" variant="outline" disabled={!review.canNext} onClick={review.onNext}><ChevronRight size={16} className="inbox-chrome-icon" aria-hidden="true" /><span className="inbox-chrome-label">{t("inboxNextItem")}</span></Button>
      <label className="review-auto-next">
        <input
          type="checkbox"
          checked={review.autoNext}
          onChange={(event) => review.onAutoNextChange(event.target.checked)}
        />
        <span className="review-auto-next-track" aria-hidden="true" />
        <span className="review-auto-next-full">{t("boardReviewAutoNext")}</span>
        <span className="review-auto-next-short" aria-hidden="true">{t("boardReviewAutoNextShort")}</span>
      </label>
    </div>
  );
}

export function ReviewContext({ review }: { review: BoardReviewBridge }) {
  const t = useTranslator();
  if (review.handled) return <p className="inbox-context" role="status">{t("inboxHandled")}{review.title ? ` · ${review.title}` : ""}</p>;
  if (review.departed) return <p className="inbox-context" role="status">{t("boardReviewDeparted")}</p>;
  return null;
}

export function InboxContext({ inbox }: { inbox: InboxDetailBridge }) {
  const t = useTranslator();
  const language = useLanguage();
  const item = inbox.item;
  if (inbox.handled) return <p className="inbox-context" role="status">{t("inboxHandled")}{item ? ` · ${item.title}` : ""}</p>;
  if (inbox.departed || !item) return <p className="inbox-context" role="status">{t("inboxNoLongerPending")}</p>;
  return (
    <div className="inbox-context" role="status">
      <p className="console-label">{t("inboxWhyWaiting")}</p>
      <p>{item.detailByLanguage?.[language] ?? item.detail}</p>
      <p className="inbox-next">{t("inboxNextStep", t(inboxNext[item.reason]))}</p>
    </div>
  );
}

export function InboxLeaveDialog({ pendingLeave, onDismiss, onConfirm, onCloseAutoFocus }: {
  pendingLeave: (() => void) | null;
  onDismiss: () => void;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const t = useTranslator();
  return (
    <Dialog
      open={pendingLeave !== null}
      onOpenChange={(open) => { if (!open) onDismiss(); }}
      title={t("inboxDiscardDraftTitle")}
      description={t("inboxDiscardDraftBody")}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <div className="detail-actions">
        <Button type="button" variant="outline" onClick={onDismiss}>{t("inboxDiscardDraftStay")}</Button>
        <Button type="button" onClick={onConfirm}>{t("inboxDiscardDraftConfirm")}</Button>
      </div>
    </Dialog>
  );
}
