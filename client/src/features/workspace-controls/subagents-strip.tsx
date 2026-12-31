import { useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { SubagentItemDto, SubagentTimelineResponseDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";

function statusTone(status: string): "primary" | "success" | "danger" | "neutral" {
  if (status === "running" || status === "initializing") return "primary";
  if (status === "completed") return "success";
  if (status === "failed" || status === "error") return "danger";
  return "neutral";
}

export function SubagentsStrip({
  subagents,
  onLoadTimeline,
}: {
  subagents: SubagentItemDto[];
  onLoadTimeline: (subagentId: string) => Promise<SubagentTimelineResponseDto>;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [open, setOpen] = useState(false);
  const [inspecting, setInspecting] = useState<SubagentItemDto | null>(null);
  const [timeline, setTimeline] = useState<SubagentTimelineResponseDto | null>(null);
  const [loadingTimeline, setLoadingTimeline] = useState(false);
  const inspectSeqRef = useRef(0);

  // AC5 / INV: Zero subagents -> zero DOM rendered (no placeholder!)
  if (!Array.isArray(subagents) || subagents.length === 0) return null;

  const runningCount = subagents.filter((item) => item.status === "running" || item.status === "initializing").length;
  const doneCount = subagents.filter((item) => item.status === "completed" || item.status === "idle").length;

  async function inspect(item: SubagentItemDto) {
    const seq = ++inspectSeqRef.current;
    setInspecting(item);
    setTimeline(null);
    setLoadingTimeline(true);
    try {
      const result = await onLoadTimeline(item.id);
      if (inspectSeqRef.current !== seq) return;
      setTimeline(result);
    } catch {
      if (inspectSeqRef.current !== seq) return;
      setTimeline({ subagentId: item.id, source: item.source, entries: [], hasOlder: false });
    } finally {
      if (inspectSeqRef.current === seq) setLoadingTimeline(false);
    }
  }

  return (
    <>
      <section className="ws-subagents-strip" data-open={open ? "true" : "false"}>
        <button
          type="button"
          className="ws-subagents-head"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="ws-subagents-head-left">
            <ChevronRight className="ws-subagents-chevron" size={14} aria-hidden="true" />
            <strong>{t("ctrlSubagentsTitle")}</strong>
            {runningCount > 0 ? <Badge tone="primary">{t("ctrlSubagentsRunning", runningCount)}</Badge> : null}
            {doneCount > 0 ? <Badge tone="success">{t("ctrlSubagentsDone", doneCount)}</Badge> : null}
          </span>
          <span className="meta tabular-nums">{t("ctrlSubagentsTotal", subagents.length)}</span>
        </button>
        {open ? (
          <ul className="ws-subagents-list">
            {subagents.map((item) => {
              const isRunning = item.status === "running" || item.status === "initializing";
              const nested = Boolean(item.parentSubagentId);
              return (
                <li key={item.id} className="ws-subagent-row" data-nested={nested ? "true" : undefined}>
                  <span className="ws-subagent-main">
                    <i className={`dot ${statusTone(item.status)}`} aria-hidden="true" />
                    <strong className="truncate">{item.title || item.description || item.id}</strong>
                    <span className="meta mono">{item.model || item.provider}</span>
                    {item.updatedAt ? <span className="meta">{formatWhen(item.updatedAt, language)}</span> : null}
                  </span>
                  <button type="button" className="linkish ws-subagent-inspect" onClick={() => void inspect(item)}>
                    {isRunning ? t("ctrlSubagentsInspect") : t("ctrlSubagentsSummary")}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>
      <Dialog
        open={inspecting !== null}
        onOpenChange={(nextOpen) => { if (!nextOpen) setInspecting(null); }}
        title={inspecting?.title || inspecting?.description || t("ctrlSubagentsTimelineTitle")}
        description={inspecting ? `${inspecting.model || inspecting.provider} · ${inspecting.status}` : undefined}
      >
        <div className="ws-subagent-timeline">
          {loadingTimeline ? (
            <p className="meta">{t("ctrlCompletionLoading")}</p>
          ) : !timeline || timeline.entries.length === 0 ? (
            <p className="meta">{t("ctrlSubagentsTimelineEmpty")}</p>
          ) : (
            timeline.entries.map((entry) => (
              <div key={entry.seq} className="ws-subagent-entry" data-kind={entry.kind}>
                <span className="meta mono">{entry.kind}</span>
                <p className="break">{entry.text}</p>
              </div>
            ))
          )}
        </div>
      </Dialog>
    </>
  );
}
