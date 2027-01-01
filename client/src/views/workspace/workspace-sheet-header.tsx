import { ArrowLeft, MessageSquare, Sparkles } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ResolvedWatchPin, WatchPinsModel } from "@/features/side-chat/watch-pins-store";
import { WatchPinsStrip } from "@/features/side-chat/watch-pins-strip";
import { WorkspaceHeader } from "@/features/workspace-controls/workspace-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import type { useCrystallize } from "@/features/crystallize/use-crystallize";
import type { useWorkspaceChat } from "./use-workspace-chat";

export function WorkspaceSheetHeader({
  isMobile,
  connectionId,
  workspaceId,
  displayTitle,
  wsStatusDotTone,
  isRunning,
  chat,
  catalog,
  crystallize,
  sideChatOpen,
  watchPins,
  resolvedWatchPins,
  onToggleSideChat,
  onBackToDeck,
  onOpenWorkspace,
  onOpenTask,
}: {
  isMobile: boolean;
  connectionId: string;
  workspaceId: string;
  displayTitle: string;
  wsStatusDotTone: "primary" | "warning" | "neutral";
  isRunning: boolean;
  chat: ReturnType<typeof useWorkspaceChat>;
  catalog: ConnectionDto["modelCatalog"];
  crystallize: ReturnType<typeof useCrystallize>;
  sideChatOpen: boolean;
  watchPins: WatchPinsModel | null;
  resolvedWatchPins: ResolvedWatchPin[];
  onToggleSideChat: () => void;
  onBackToDeck: () => void;
  onOpenWorkspace: (connectionId: string, workspaceId: string, agentId?: string | null, mode?: "push" | "replace") => void;
  onOpenTask: (taskId: string) => void;
}) {
  const t = useTranslator();
  const agent = chat.activeAgent;
  const managedOwner = agent?.managedTask ?? null;
  const ws = chat.detail?.workspace;

  return (
    <header className="sheet-fixed-head ws-sheet-head">
      {isMobile ? (
        <div className="ws-mobile-top-row">
          <button
            type="button"
            className="sheet-mobile-icon-btn"
            aria-label={t("wsBackToDeck")}
            title={t("wsBackToDeck")}
            onClick={onBackToDeck}
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
          <div className="ws-mobile-title-wrap">
            <i className={`dot ${wsStatusDotTone}`} aria-hidden="true" />
            <h1 className="ws-mobile-title">{displayTitle}</h1>
            {managedOwner ? (
              <Badge tone="primary">{t("workspaceBadgeManaged")}</Badge>
            ) : chat.archived ? (
              <Badge tone="warning">{t("workspaceStatusArchivedReadOnly")}</Badge>
            ) : null}
          </div>
          {crystallize.canTrigger ? (
            <button
              type="button"
              className="sheet-mobile-icon-btn crystallize-mobile-trigger"
              aria-label={t(crystallize.open ? "crystallizeActionClose" : "crystallizeActionButton")}
              title={t(crystallize.open ? "crystallizeActionClose" : "crystallizeActionButton")}
              aria-pressed={crystallize.open}
              onClick={crystallize.toggleOpen}
            >
              <Sparkles size={17} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="sheet-mobile-icon-btn"
            aria-label={t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}
            title={t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}
            aria-pressed={sideChatOpen}
            onClick={onToggleSideChat}
          >
            <MessageSquare size={17} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <>
          <div className="ws-sheet-topline">
            <Button type="button" variant="ghost" size="sm" onClick={onBackToDeck}>
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{t("wsBackToDeck")}</span>
            </Button>
            <div className="ws-sheet-top-badges">
              {managedOwner ? (
                <Badge tone="primary">{t("workspaceBadgeManaged")}</Badge>
              ) : chat.archived ? (
                <Badge tone="warning">{t("workspaceStatusArchivedReadOnly")}</Badge>
              ) : isRunning ? (
                <Badge tone="primary">{t("workspaceStatusRunning")}</Badge>
              ) : (
                <Badge tone="neutral">{t("workspaceBadgeFree")}</Badge>
              )}
              {crystallize.canTrigger ? (
                <Button type="button" size="sm" variant={crystallize.open ? "default" : "outline"} aria-pressed={crystallize.open} onClick={crystallize.toggleOpen}>
                  <Sparkles size={13} aria-hidden="true" />
                  <span>{t(crystallize.open ? "crystallizeActionClose" : "crystallizeActionButton")}</span>
                </Button>
              ) : null}
              <Button type="button" size="sm" variant="outline" aria-pressed={sideChatOpen} onClick={onToggleSideChat}>
                <MessageSquare size={13} aria-hidden="true" />
                <span>{t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}</span>
              </Button>
            </div>
          </div>
          <div className="ws-sheet-title-row">
            <h1 className="ws-sheet-title break">{displayTitle}</h1>
            {ws?.workspaceDirectory || ws?.branch ? (
              <span className="meta mono ws-sheet-path">
                {[ws.workspaceDirectory, ws.branch].filter(Boolean).join(" · ")}
              </span>
            ) : null}
          </div>
        </>
      )}
      {chat.detail && ws ? (
        <WorkspaceHeader
          mode="free"
          connectionId={connectionId}
          connectionName={chat.detail.connectionName}
          workspace={ws}
          agents={chat.detail.agents}
          activeAgentId={agent?.id ?? null}
          managedTaskOwner={chat.detail.managedTaskOwner}
          hostFeatures={chat.detail.hostFeatures}
          providers={catalog?.providers ?? []}
          onSelectWorkspace={(cid, wid) => onOpenWorkspace(cid, wid, null, "push")}
          onSelectAgent={(aid) => onOpenWorkspace(connectionId, workspaceId, aid, "push")}
          onRefresh={chat.refresh}
          onNewAgentCreated={(aid) => {
            chat.refresh();
            onOpenWorkspace(connectionId, workspaceId, aid, "push");
          }}
        />
      ) : null}
      {watchPins ? (
        <WatchPinsStrip pins={resolvedWatchPins} onOpenTask={onOpenTask} onUnpin={watchPins.unpin} />
      ) : null}
    </header>
  );
}
