import { useEffect, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { HostSchedulesDto, ScheduleSummaryDto } from "@shared/dto/schedules";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";

/** Quiet Layer 1 schedules digest: reads /api/schedules only while a Paseo host is online. */
export function ScheduleDigest({
  connections,
  revision,
  onOpenSchedules,
}: {
  connections: ConnectionDto[];
  revision: number;
  onOpenSchedules: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const hasLivePaseo = connections.some((connection) => (connection.driverType ?? "paseo") === "paseo" && connection.freshness === "live");
  const [schedules, setSchedules] = useState<ScheduleSummaryDto[] | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!hasLivePaseo) {
      setSchedules(null);
      return;
    }
    const controller = new AbortController();
    let stop = false;
    api.request<{ hosts: HostSchedulesDto[] }>("/api/schedules", { signal: controller.signal }).then((payload) => {
      if (!stop) setSchedules(payload.hosts.flatMap((host) => host.schedules));
    }).catch(() => {
      if (!stop) setSchedules(null);
    });
    return () => {
      stop = true;
      controller.abort();
    };
  }, [hasLivePaseo, revision]);

  if (!hasLivePaseo || schedules === null) return null;
  const active = schedules.filter((item) => item.status === "active");
  return (
    <section className="band" aria-labelledby="band-schedules-h">
      <h2 id="band-schedules-h" className="visually-hidden">{t("quietSchedules")}</h2>
      <Disclosure
        className="schedule-digest"
        open={open}
        onOpenChange={setOpen}
        summary={(
          <span className="schedule-digest-summary">
            <i className="dot success" aria-hidden="true" />
            <span>{active.length > 0 ? t("scheduleDigestSummary", active.length) : t("scheduleDigestEmpty")}</span>
          </span>
        )}
        meta={t("quietSchedules")}
      >
        <div className="schedule-digest-list">
          {active.map((item) => (
            <div key={`${item.connectionId}:${item.id}`} className="schedule-digest-row">
              <span>{item.name?.trim() || item.prompt.trim().slice(0, 48) || item.id}</span>
              <span className="meta">{item.nextRunAt ? formatWhen(item.nextRunAt, language) : t("scheduleUnscheduled")}</span>
            </div>
          ))}
          <div className="schedule-digest-actions">
            <Button type="button" size="sm" variant="outline" onClick={onOpenSchedules}>{t("openSchedules")}</Button>
          </div>
        </div>
      </Disclosure>
    </section>
  );
}
