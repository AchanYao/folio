import type {
  OutboundWebhookDeliveryDto,
  OutboundWebhookDeliveryStatus,
} from "@shared/dto/outbound-webhooks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";

export function deliveryStatusTone(
  status: OutboundWebhookDeliveryStatus,
): "success" | "warning" | "primary" | "danger" | "neutral" {
  switch (status) {
    case "delivered":
      return "success";
    case "retrying":
      return "warning";
    case "pending":
    case "in_flight":
      return "primary";
    case "failed":
      return "danger";
    case "canceled":
      return "neutral";
  }
}

export function deliveryStatusKey(status: OutboundWebhookDeliveryStatus) {
  switch (status) {
    case "delivered":
      return "outboundStatusDelivered" as const;
    case "retrying":
      return "outboundStatusRetrying" as const;
    case "pending":
      return "outboundStatusPending" as const;
    case "in_flight":
      return "outboundStatusInFlight" as const;
    case "failed":
      return "outboundStatusFailed" as const;
    case "canceled":
      return "outboundStatusCanceled" as const;
  }
}

export function formatHttpDuration(
  responseStatus: number | null,
  durationMs: number | null,
): string {
  const statusPart = responseStatus !== null ? String(responseStatus) : null;
  const durationPart = durationMs !== null ? `${durationMs.toLocaleString("en-US")} ms` : null;
  if (statusPart && durationPart) return `${statusPart} · ${durationPart}`;
  if (statusPart) return statusPart;
  if (durationPart) return `— · ${durationPart}`;
  return "—";
}

export function OutboundWebhookDeliveries({
  webhookName,
  deliveries,
  loading,
  onRefresh,
  onOpenTask,
}: {
  webhookName: string;
  deliveries: OutboundWebhookDeliveryDto[];
  loading: boolean;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();

  return (
    <section className="panel outbound-deliveries-panel">
      <div className="pool-head">
        <div className="outbound-deliveries-head">
          <h3>{t("outboundDeliveriesTitle", webhookName)}</h3>
          <span className="tiny">{t("outboundDeliveriesRetention")}</span>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={loading} onClick={onRefresh}>
          {t("outboundRefresh")}
        </Button>
      </div>

      {deliveries.length === 0 ? (
        <p className="tiny">{t("outboundNoDeliveries")}</p>
      ) : (
        <>
          <div className="table-wrap outbound-delivery-table-wrap">
            <table className="list outbound-delivery-table">
              <thead>
                <tr>
                  <th>{t("outboundColTime")}</th>
                  <th>{t("outboundColEvent")}</th>
                  <th>{t("outboundColTask")}</th>
                  <th>{t("outboundColStatus")}</th>
                  <th>{t("outboundColAttempts")}</th>
                  <th>{t("outboundColHttpDuration")}</th>
                  <th>{t("outboundColResult")}</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((item) => (
                  <tr key={item.id}>
                    <td className="num">{formatWhen(item.lastAttemptAt ?? item.createdAt, language)}</td>
                    <td className="mono">{item.eventType}</td>
                    <td>
                      {item.taskId ? (
                        <button type="button" className="linkish mono" onClick={() => onOpenTask(item.taskId!)}>
                          {item.taskId}
                        </button>
                      ) : "—"}
                    </td>
                    <td>
                      <Badge tone={deliveryStatusTone(item.status)}>{t(deliveryStatusKey(item.status))}</Badge>
                    </td>
                    <td className="num">{`${item.attemptCount}/${item.maxAttempts}`}</td>
                    <td className="num">{formatHttpDuration(item.responseStatus, item.durationMs)}</td>
                    <td className={item.status === "failed" ? "tiny outbound-result-failed" : "tiny"}>
                      {item.errorSummary || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="outbound-delivery-cards">
            {deliveries.map((item) => (
              <article key={item.id} className="outbound-delivery-card">
                <div className="outbound-delivery-card-top">
                  <div className="chips">
                    <Badge tone={deliveryStatusTone(item.status)}>{t(deliveryStatusKey(item.status))}</Badge>
                    <span className="mono outbound-delivery-event">{item.eventType}</span>
                  </div>
                  <span className="tiny num">{formatWhen(item.lastAttemptAt ?? item.createdAt, language)}</span>
                </div>
                <div className="outbound-delivery-card-meta">
                  {item.taskId ? (
                    <button
                      type="button"
                      className="linkish mono outbound-task-link"
                      onClick={() => onOpenTask(item.taskId!)}
                    >
                      {`${t("eventTask")} ${item.taskId}`}
                    </button>
                  ) : (
                    <span className="tiny">{t("outboundManualTestLabel")}</span>
                  )}
                  <span className="tiny num">
                    {t("outboundAttemptLabel", item.attemptCount, item.maxAttempts)}
                    {item.responseStatus !== null || item.durationMs !== null
                      ? ` · ${formatHttpDuration(item.responseStatus, item.durationMs)}`
                      : ""}
                  </span>
                </div>
                {item.errorSummary ? (
                  <p className={item.status === "failed" ? "tiny outbound-result-failed" : "tiny"}>
                    {item.errorSummary}
                  </p>
                ) : null}
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
