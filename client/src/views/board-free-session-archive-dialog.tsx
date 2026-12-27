import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import type { FreeSessionArchiveAvailability, FreeSessionArchiveBlockReason } from "@/features/board/free-sessions";
import { useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";

export type PendingFreeSessionArchive = {
  connectionId: string;
  agentId: string;
  title: string;
  hostName: string;
};

const BLOCK_REASON_MESSAGE: Record<FreeSessionArchiveBlockReason, MessageKey> = {
  already_archiving: "freeSessionArchiveAlreadyArchiving",
  host_offline: "freeSessionArchiveHostOffline",
  removed_or_bound: "freeSessionArchiveRemovedOrBound",
  permission: "freeSessionArchivePermission",
  error: "freeSessionArchiveError",
  running: "freeSessionArchiveRunning",
  unavailable: "freeSessionArchiveUnavailable",
};

export function FreeSessionArchiveDialog({
  target,
  availability,
  onCancel,
  onConfirm,
}: {
  target: PendingFreeSessionArchive | null;
  availability: FreeSessionArchiveAvailability;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslator();
  const cancelRef = useRef<HTMLButtonElement>(null);
  if (!target) return null;
  return (
    <Dialog
      open
      className="free-archive-dialog"
      title={t("freeSessionArchiveConfirmTitle")}
      description={t("freeSessionArchiveConfirmDesc")}
      onOpenChange={(next) => { if (!next) onCancel(); }}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancelRef.current?.focus();
      }}
    >
      <dl className="free-archive-snapshot">
        <dt>{t("freeSessionArchiveSessionLabel")}</dt>
        <dd>{target.title}</dd>
        <dt>{t("freeSessionArchiveHostLabel")}</dt>
        <dd>{target.hostName}</dd>
      </dl>
      {!availability.archivable ? (
        <p className="free-archive-alert" role="alert">{t(BLOCK_REASON_MESSAGE[availability.reason])}</p>
      ) : null}
      <div className="free-archive-actions">
        <Button ref={cancelRef} type="button" variant="outline" onClick={onCancel}>{t("cancel")}</Button>
        <Button type="button" disabled={!availability.archivable} onClick={onConfirm}>{t("freeSessionArchiveConfirmAction")}</Button>
      </div>
    </Dialog>
  );
}
