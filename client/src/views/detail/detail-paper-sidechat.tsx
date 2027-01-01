import { useCallback, useEffect, useRef, useState } from "react";
import { MessageSquare, PanelRight, Pin } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { useMinWidth } from "@/lib/use-min-width";
import { SideChatPane } from "@/features/side-chat/side-chat-pane";
import type { SideChatMainContext } from "@/features/side-chat/side-chat-targets";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import type { ResolvedWatchPin, WatchPinsModel } from "@/features/side-chat/watch-pins-store";
import { WatchPinsStrip } from "@/features/side-chat/watch-pins-strip";

export function useDetailPaperSideChat({
  taskId,
  paper,
  onOpenSideChat,
  onSideChatOpenChange,
}: {
  taskId: string;
  paper: boolean;
  onOpenSideChat?: () => void;
  onSideChatOpenChange?: (open: boolean) => void;
}) {
  const mainScopeKey = `task:${taskId}`;
  const [sideChatOpen, setSideChatOpen] = useState(false);
  const [pendingMainInsert, setPendingMainInsert] = useState<{ text: string; tick: number; scopeKey: string } | null>(null);
  const [pendingSideInsert, setPendingSideInsert] = useState<{ text: string; tick: number; scopeKey: string } | null>(null);
  const insertTickRef = useRef(0);

  // INV-SC-ISOLATION: Reset on task change.
  useEffect(() => {
    setSideChatOpen(false);
    setPendingMainInsert(null);
    setPendingSideInsert(null);
  }, [taskId]);

  useEffect(() => {
    if (!onSideChatOpenChange) return;
    onSideChatOpenChange(paper && sideChatOpen);
    return () => onSideChatOpenChange(false);
  }, [onSideChatOpenChange, paper, sideChatOpen]);

  const handleSendToSideChat = useCallback((rawText: string) => {
    const tick = ++insertTickRef.current;
    onOpenSideChat?.();
    setSideChatOpen(true);
    setPendingSideInsert({ text: rawText, tick, scopeKey: mainScopeKey });
  }, [mainScopeKey, onOpenSideChat]);

  const handleBringFromSideChat = useCallback((quotedText: string) => {
    const tick = ++insertTickRef.current;
    setPendingMainInsert({ text: quotedText, tick, scopeKey: mainScopeKey });
  }, [mainScopeKey]);

  const handleMainInsertConsumed = useCallback((tick: number) => {
    setPendingMainInsert((current) => (current && current.tick === tick ? null : current));
  }, []);

  const handleSideInsertConsumed = useCallback((tick: number) => {
    setPendingSideInsert((current) => (current && current.tick === tick ? null : current));
  }, []);

  return {
    mainScopeKey,
    sideChatOpen,
    setSideChatOpen,
    activeMainInsert: pendingMainInsert && pendingMainInsert.scopeKey === mainScopeKey ? pendingMainInsert : null,
    pendingSideInsert,
    handleSendToSideChat,
    handleBringFromSideChat,
    handleMainInsertConsumed,
    handleSideInsertConsumed,
  };
}

export function DetailPaperActions({
  task,
  closed,
  watchPins,
  dossierOpen = false,
  onToggleDossier,
  sideChatOpen,
  onToggleSideChat,
}: {
  task: TaskDto;
  closed: boolean;
  watchPins: WatchPinsModel | null;
  dossierOpen?: boolean;
  onToggleDossier?: () => void;
  sideChatOpen: boolean;
  onToggleSideChat: () => void;
}) {
  const t = useTranslator();
  const isDesktopPin = useMinWidth(1024);
  const pinnedNow = watchPins ? watchPins.isPinned(task.id) : false;

  return (
    <>
      {isDesktopPin && watchPins && !closed && task.status !== "done" ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-pressed={pinnedNow}
          onClick={() => watchPins.togglePin(task.id)}
        >
          <Pin size={13} aria-hidden="true" />
          <span>{t(pinnedNow ? "watchPinToggleUnpin" : "watchPinTogglePin")}</span>
        </Button>
      ) : null}
      {onToggleDossier ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="paper-dossier-btn"
          aria-label={t(dossierOpen ? "dossierClose" : "dossierToggle")}
          title={t(dossierOpen ? "dossierClose" : "dossierToggle")}
          aria-pressed={dossierOpen}
          data-dossier-toggle="true"
          onClick={onToggleDossier}
        >
          <PanelRight size={13} aria-hidden="true" />
          <span>{t("dossierToggle")}</span>
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="paper-sidechat-btn"
        aria-label={t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}
        title={t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}
        aria-pressed={sideChatOpen}
        onClick={onToggleSideChat}
      >
        <MessageSquare size={13} aria-hidden="true" />
        <span>{t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}</span>
      </Button>
    </>
  );
}

export function DetailWatchPins({
  watchPins,
  resolvedWatchPins,
  onOpenTask,
}: {
  watchPins: WatchPinsModel | null;
  resolvedWatchPins: ResolvedWatchPin[];
  onOpenTask: (taskId: string) => void;
}) {
  if (!watchPins) return null;
  return <WatchPinsStrip pins={resolvedWatchPins} onOpenTask={onOpenTask} onUnpin={watchPins.unpin} />;
}

export function DetailPaperSideChat({
  open,
  mainScopeKey,
  mainContext,
  mainReadOnly,
  connections,
  activeTasks,
  visible,
  taskEventNotice,
  pendingInsert,
  onPendingInsertConsumed,
  onClose,
  onBringToMain,
  onOpenTask,
  onExpired,
}: {
  open: boolean;
  mainScopeKey: string;
  mainContext: SideChatMainContext;
  mainReadOnly: boolean;
  connections: ConnectionDto[];
  activeTasks: TaskDto[];
  visible: boolean;
  taskEventNotice: TaskEventNotice | null;
  pendingInsert: { text: string; tick: number; scopeKey: string } | null;
  onPendingInsertConsumed: (tick: number) => void;
  onClose: () => void;
  onBringToMain: (quotedText: string) => void;
  onOpenTask: (taskId: string) => void;
  onExpired?: () => void;
}) {
  return (
    <SideChatPane
      open={open}
      mainScopeKey={mainScopeKey}
      mainContext={mainContext}
      mainReadOnly={mainReadOnly}
      connections={connections}
      activeTasks={activeTasks}
      visible={visible}
      taskEventNotice={taskEventNotice}
      pendingInsert={pendingInsert}
      onPendingInsertConsumed={onPendingInsertConsumed}
      onClose={onClose}
      onBringToMain={onBringToMain}
      onOpenTask={onOpenTask}
      onExpired={onExpired}
    />
  );
}
