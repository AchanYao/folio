import { X, Zap } from "lucide-react";
import type { AgentQueueItemDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { useTranslator } from "@/lib/language";

export function QueueTray({
  items,
  busyId = null,
  onPromote,
  onWithdraw,
}: {
  items: AgentQueueItemDto[];
  busyId?: string | null;
  onPromote: (messageId: string) => void;
  onWithdraw: (messageId: string) => void;
}) {
  const t = useTranslator();
  if (items.length === 0) return null;

  return (
    <div className="ws-queue-tray" role="region" aria-label={t("ctrlSendQueue")}>
      {items.map((item, idx) => {
        const disabled = busyId === item.id;
        return (
          <div key={item.id} className="ws-queue-row">
            <Badge tone="neutral">{t("ctrlQueueBadge", idx + 1)}</Badge>
            <span className="ws-queue-text" title={item.text}>{item.text}</span>
            <div className="ws-queue-actions">
              <button
                type="button"
                className="ws-queue-btn"
                disabled={disabled}
                aria-label={t("ctrlQueuePromote")}
                title={t("ctrlQueuePromote")}
                onClick={() => onPromote(item.id)}
              >
                <Zap size={12} aria-hidden="true" />
                <span className="hide-mob">{t("ctrlQueuePromote")}</span>
              </button>
              <button
                type="button"
                className="ws-queue-btn"
                disabled={disabled}
                aria-label={t("ctrlQueueWithdraw")}
                title={t("ctrlQueueWithdraw")}
                onClick={() => onWithdraw(item.id)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
