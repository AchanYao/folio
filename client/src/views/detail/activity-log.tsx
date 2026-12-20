import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ActivityDto } from "@shared/dto/collaboration";
import { Disclosure } from "@/components/ui/disclosure";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import { activityTone, classifyActivityKind, routinePreviewText, splitDeliveryBody } from "./activity-flow";
import { ActivityMarkdown } from "./activity-markdown";

type ActivitySlot =
  | { key: string; kind: "flow"; item: ActivityDto }
  | { key: string; kind: "flow_fold"; items: ActivityDto[] };

export function ActivityLogSection({ activity }: { activity: ActivityDto[] }) {
  const language = useLanguage();
  const t = useTranslator();
  const [windowSize, setWindowSize] = useState(20);
  const listRef = useRef<HTMLDivElement>(null);
  const earlierAnchor = useRef<{ height: number; top: number } | null>(null);

  const sorted = useMemo(
    () => [...activity].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
    [activity],
  );
  const alertCount = useMemo(
    () => sorted.reduce((count, item) => count + (activityTone(item.kind) !== null ? 1 : 0), 0),
    [sorted],
  );
  const slots = useMemo(() => compactActivity(sorted), [sorted]);
  const hiddenCount = Math.max(0, slots.length - windowSize);
  const visibleSlots = useMemo(
    () => (hiddenCount > 0 ? slots.slice(slots.length - windowSize) : slots),
    [slots, hiddenCount, windowSize],
  );
  const meta = alertCount > 0
    ? t("activityLogCountWithAlerts", sorted.length, alertCount)
    : t("activityLogCount", sorted.length);

  useLayoutEffect(() => {
    const box = listRef.current;
    const anchor = earlierAnchor.current;
    if (!box || !anchor) return;
    earlierAnchor.current = null;
    const port = box.closest<HTMLElement>(".inbox-detail, .content");
    if (port) port.scrollTop = anchor.top + (port.scrollHeight - anchor.height);
  }, [windowSize, slots]);

  function loadEarlier() {
    const box = listRef.current;
    const port = box?.closest<HTMLElement>(".inbox-detail, .content");
    if (port) earlierAnchor.current = { height: port.scrollHeight, top: port.scrollTop };
    setWindowSize((size) => size + 20);
  }

  return (
    <Disclosure
      className="activity-log"
      defaultOpen={false}
      summary={t("activityLogTitle")}
      meta={meta}
    >
      <div ref={listRef} className="activity-log-list">
        {hiddenCount > 0 ? (
          <button type="button" className="linkish inbox-earlier" onClick={loadEarlier}>
            {t("inboxLoadEarlier", hiddenCount)}
          </button>
        ) : null}
        {visibleSlots.length === 0 ? (
          <p className="tiny">{t("activityLogEmpty")}</p>
        ) : visibleSlots.map((slot) => {
          if (slot.kind === "flow_fold") {
            const firstAt = formatWhen(slot.items[0]!.createdAt, language);
            const lastAt = formatWhen(slot.items.at(-1)!.createdAt, language);
            const foldRange = firstAt === lastAt ? firstAt : `${firstAt} – ${lastAt}`;
            const preview = routinePreviewText(slot.items.map((item) => item.body));
            return (
              <Disclosure
                key={slot.key}
                className="activity-flow-fold"
                defaultOpen={false}
                summary={
                  <>
                    <span>{t("flowRoutineFoldCount", slot.items.length)}</span>
                    {preview ? <span className="activity-flow-fold-preview"> · {preview}</span> : null}
                  </>
                }
                meta={foldRange}
              >
                {slot.items.map((item) => (
                  <article key={item.id} className="activity-flow" data-actor-kind={item.actorType} data-routine="true">
                    <div className="tiny comment-meta">{item.actorName} · {t("workflow")} · {formatWhen(item.createdAt, language)}</div>
                    <ActivityMarkdown body={item.body} />
                  </article>
                ))}
              </Disclosure>
            );
          }
          const item = slot.item;
          const tier = classifyActivityKind(item.kind);
          const tone = activityTone(item.kind);
          if (tier === "delivery") {
            const { headline, summary } = splitDeliveryBody(item.body);
            return (
              <article key={slot.key} className="activity-flow" data-actor-kind={item.actorType} data-tone={tone ?? undefined}>
                <div className="tiny comment-meta">{item.actorName} · {t("workflow")} · {formatWhen(item.createdAt, language)}</div>
                {summary === null ? (
                  <ActivityMarkdown body={headline} />
                ) : (
                  <>
                    <p className="activity-flow-headline">{headline}</p>
                    <Disclosure className="activity-flow-delivery" defaultOpen={false} summary={t("flowShowDeliverySummary")}>
                      <ActivityMarkdown body={item.body} />
                    </Disclosure>
                  </>
                )}
              </article>
            );
          }
          return (
            <article key={slot.key} className="activity-flow" data-actor-kind={item.actorType} data-tone={tone ?? undefined}>
              <div className="tiny comment-meta">{item.actorName} · {t("workflow")} · {formatWhen(item.createdAt, language)}</div>
              <ActivityMarkdown body={item.body} />
            </article>
          );
        })}
      </div>
    </Disclosure>
  );
}

function compactActivity(items: readonly ActivityDto[]): ActivitySlot[] {
  const slots: ActivitySlot[] = [];
  for (const item of items) {
    if (classifyActivityKind(item.kind) === "routine") {
      const previous = slots.at(-1);
      if (previous?.kind === "flow_fold") {
        previous.items.push(item);
      } else {
        slots.push({ key: `ff:${item.id}`, kind: "flow_fold", items: [item] });
      }
      continue;
    }
    slots.push({ key: `f:${item.id}`, kind: "flow", item });
  }
  return slots;
}
