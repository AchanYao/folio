import { useEffect, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { useMinWidth } from "@/lib/use-min-width";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import { ComparePane } from "./compare-pane";
import type { FactoryGroupBy } from "./deck-mode";
import type { FactoryCard } from "./swimlanes";

export function DualCompareView({
  pair,
  groupBy,
  visible,
  taskEventNotice = null,
  onClose,
  onOpenTask,
  onOpenWorkspace,
  onExpired,
}: {
  pair: readonly [FactoryCard, FactoryCard];
  groupBy: FactoryGroupBy;
  visible: boolean;
  taskEventNotice?: TaskEventNotice | null;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onExpired?: () => void;
}) {
  const t = useTranslator();
  const isWide = useMinWidth(1024);
  const [activeTab, setActiveTab] = useState<"A" | "B">("A");

  // Esc returns to Factory Canvas while preserving groupBy (never hijacks open modals or inputs).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const [cardA, cardB] = pair;

  return (
    <div className="fc-compare-root" data-compare-layout={isWide ? "split" : "tabs"}>
      <header className="fc-compare-bar">
        <div className="fc-compare-bar-left">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>{t("compareBackToCanvas")}</span>
          </Button>
          <strong className="fc-compare-heading">{t("compareTitle")}</strong>
          <span className="tiny fc-compare-sub">
            {t(groupBy === "host" ? "compareSubtitleHost" : "compareSubtitleProject")}
          </span>
        </div>
        <div className="fc-compare-bar-right">
          <span className="tiny fc-compare-esc">{t("compareEscHint")}</span>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>{t("compareClose")}</Button>
        </div>
      </header>

      {!isWide ? (
        <div className="fc-compare-tabs">
          <div className="seg" role="tablist" aria-label={t("compareTitle")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "A"}
              aria-pressed={activeTab === "A"}
              onClick={() => setActiveTab("A")}
            >
              {t("compareTabA", cardA.title)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "B"}
              aria-pressed={activeTab === "B"}
              onClick={() => setActiveTab("B")}
            >
              {t("compareTabB", cardB.title)}
            </button>
          </div>
        </div>
      ) : null}

      <div className="fc-compare-grid">
        {isWide || activeTab === "A" ? (
          <ComparePane
            key={cardA.id}
            slot="A"
            card={cardA}
            active={isWide || activeTab === "A"}
            visible={visible}
            taskEventNotice={taskEventNotice}
            onOpenTask={onOpenTask}
            onOpenWorkspace={onOpenWorkspace}
            onExpired={onExpired}
          />
        ) : null}
        {isWide || activeTab === "B" ? (
          <ComparePane
            key={cardB.id}
            slot="B"
            card={cardB}
            active={isWide || activeTab === "B"}
            visible={visible}
            taskEventNotice={taskEventNotice}
            onOpenTask={onOpenTask}
            onOpenWorkspace={onOpenWorkspace}
            onExpired={onExpired}
          />
        ) : null}
      </div>
    </div>
  );
}
