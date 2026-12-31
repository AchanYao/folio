import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ChatEntry } from "@shared/dto/stage-chat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText, taskStatusLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import type { DetailPayload } from "@/views/detail/types";
import { SheetChatEntryRow, type SheetResolveRun } from "@/views/detail/sheet/sheet-chat-entry";
import { useStageChat } from "@/views/detail/sheet/use-stage-chat";
import { useFreeAgentChat } from "@/features/side-chat/use-free-agent-chat";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import type { FactoryCard } from "./swimlanes";

export function ComparePane({
  slot,
  card,
  active,
  visible,
  taskEventNotice = null,
  onOpenTask,
  onOpenWorkspace,
  onExpired,
}: {
  slot: "A" | "B";
  card: FactoryCard;
  active: boolean;
  visible: boolean;
  taskEventNotice?: TaskEventNotice | null;
  onOpenTask: (taskId: string) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onExpired?: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const isTask = card.kind === "task";
  const isFree = card.kind === "free_agent";
  const taskId = isTask ? card.taskId : null;

  const [detail, setDetail] = useState<DetailPayload | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<DisplayText | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const lastEventSeqRef = useRef(0);
  const debounceRef = useRef<number | null>(null);

  useEffect(() => {
    setDetail(null);
    setDetailError(null);
    setLoadingDetail(false);
  }, [taskId]);

  useEffect(() => {
    if (!isTask || !taskId || !active) return;
    const controller = new AbortController();
    setLoadingDetail(true);
    setDetailError(null);
    void api
      .request<DetailPayload>(`/api/tasks/${encodeURIComponent(taskId)}`, { signal: controller.signal })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setDetail(payload);
        setLoadingDetail(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoadingDetail(false);
        if (err instanceof ApiError && err.status === 401) {
          onExpired?.();
          return;
        }
        setDetailError(err instanceof ApiError ? err.displayText : errorText(err));
      });
    return () => controller.abort();
  }, [isTask, taskId, active, reloadTick, onExpired]);

  // A7: Only debounce-refetch managed task compare pane when SSE event matches its taskId.
  useEffect(() => {
    if (!isTask || !taskId || !active || !visible || !taskEventNotice) return;
    if (taskEventNotice.seq === lastEventSeqRef.current) return;
    const matched = taskEventNotice.wildcard || taskEventNotice.taskIds.includes(taskId);
    if (!matched) return;
    lastEventSeqRef.current = taskEventNotice.seq;
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      setReloadTick((v) => v + 1);
    }, 400);
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [isTask, taskId, active, visible, taskEventNotice]);

  const currentRun = useMemo(
    () => (detail ? detail.runs.find((run) => run.id === detail.task.currentRunId) ?? null : null),
    [detail],
  );
  const currentStage = useMemo(
    () => (detail ? detail.stages.find((stage) => stage.id === detail.task.currentStageId) ?? null : null),
    [detail],
  );
  const taskClosed = Boolean(
    detail && (detail.task.status === "closed" || detail.task.status === "done" || detail.task.workflowState === "closed" || detail.task.workflowState === "completed"),
  );
  const taskNonInteractive = Boolean(
    currentStage && (currentStage.kind === "human_only" || currentStage.kind === "delay"),
  ) || currentRun?.driverType === "webhook";

  const stageChat = useStageChat({
    taskId: taskId ?? "__none__",
    runs: isTask && active ? (detail?.runs ?? []) : [],
    stages: isTask && active ? (detail?.stages ?? []) : [],
    comments: isTask && active ? (detail?.comments ?? []) : [],
    currentRunId: isTask && active ? (detail?.task.currentRunId ?? null) : null,
    currentStageId: isTask && active ? (detail?.task.currentStageId ?? null) : null,
    closed: !isTask || !active || taskClosed || taskNonInteractive,
    visible: active && visible && isTask && !taskNonInteractive,
  });

  const freeStreamable = isFree && card.freshness === "live" && card.status !== "closed" && card.execution !== "closed";
  const freeChat = useFreeAgentChat({
    connectionId: isFree ? card.connectionId : null,
    agentId: isFree ? card.agentId : null,
    active: active && isFree,
    visible: active && visible && isFree,
    streamable: freeStreamable,
    readOnly: true,
  });

  const entries: ChatEntry[] = useMemo(() => {
    if (isFree) return freeChat.entries;
    if (isTask) return stageChat.activeItems.map((item) => item.entry);
    return [];
  }, [isFree, isTask, freeChat.entries, stageChat.activeItems]);

  const resolveRun = useCallback<SheetResolveRun>(() => {
    if (isFree) {
      return {
        stageLabel: card.hostName,
        agentTitle: card.title,
        model: card.model,
      };
    }
    return {
      stageLabel: currentStage?.name ?? card.stageName ?? card.projectName,
      agentTitle: currentRun?.paseoAgentTitle || currentStage?.name || card.title,
      model: currentRun?.provider ?? null,
    };
  }, [isFree, card, currentStage, currentRun]);

  const streamStatus = isFree ? freeChat.streamStatus : stageChat.streamStatus;
  const streamTone = streamStatus === "live" ? "success" : streamStatus === "reconnecting" || streamStatus === "connecting" ? "warning" : "neutral";
  const streamLabel = streamStatus === "live"
    ? t("compareLiveStream")
    : streamStatus === "reconnecting"
      ? t("compareReconnecting")
      : streamStatus === "unavailable"
        ? t("compareUnavailable")
        : t("compareSnapshotMode");

  const statusTone = card.kind === "free_agent"
    ? "primary"
    : card.status === "blocked"
      ? "danger"
      : card.status === "awaiting_review"
        ? "warning"
        : "primary";

  const statusText = card.kind === "free_agent"
    ? t("factoryCardFreeSession")
    : taskStatusLabel(card.status, language);

  function openFullSheet() {
    if (card.kind === "task") {
      onOpenTask(card.taskId);
      return;
    }
    if (card.workspaceId && onOpenWorkspace) {
      onOpenWorkspace(card.connectionId, card.workspaceId, card.agentId);
    }
  }

  const canOpenFull = card.kind === "task" || Boolean(card.workspaceId && onOpenWorkspace);
  const metaParts = card.kind === "task"
    ? [card.hostName, card.driverType === "webhook" ? t("driverWebhook") : card.driverType === "paseo" ? t("driverPaseo") : null, card.projectName].filter(Boolean)
    : [card.hostName, t("driverPaseo"), card.branch || card.cwd].filter(Boolean);

  return (
    <section className="cmp-pane" data-compare-slot={slot} aria-label={`${slot} · ${card.title}`}>
      <header className="cmp-pane-head">
        <div className="cmp-pane-top">
          <div className="cmp-pane-meta">
            <Badge tone={statusTone}>{slot} · {statusText}</Badge>
            <span className="tiny cmp-pane-meta-text">{metaParts.join(" · ")}</span>
          </div>
          <div className="cmp-pane-head-actions">
            <Badge tone={streamTone}>{streamLabel}</Badge>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={t("compareRefresh")}
              title={t("compareRefresh")}
              onClick={() => {
                if (isFree) freeChat.retry();
                else {
                  setReloadTick((v) => v + 1);
                  stageChat.retry?.();
                }
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </Button>
            {canOpenFull ? (
              <Button type="button" size="sm" variant="outline" onClick={openFullSheet}>
                {t("compareOpenFullSheet")}
              </Button>
            ) : null}
          </div>
        </div>
        <h3 className="cmp-pane-title break">{card.title}</h3>
        {isTask && detail && detail.stages.length > 0 ? (
          <div className="cmp-stage-strip">
            {detail.stages.map((stage) => (
              <span key={stage.id} className="stage-pill" aria-current={stage.id === detail.task.currentStageId ? "step" : undefined}>
                {stage.position + 1} · {stage.name}
              </span>
            ))}
          </div>
        ) : isFree ? (
          <span className="tiny mono cmp-pane-cwd">{card.cwd}</span>
        ) : null}
      </header>

      <div className="cmp-pane-scroll">
        {detailError ? <p className="note bad">{display(detailError, language)}</p> : null}
        {isTask && currentRun?.driverType === "webhook" ? (
          <p className="tiny cmp-pane-note">{t("compareWebhookNote")}</p>
        ) : isTask && taskNonInteractive ? (
          <p className="tiny cmp-pane-note">{t("compareNonInteractiveNote")}</p>
        ) : null}

        {(isFree ? freeChat.loading : loadingDetail) && entries.length === 0 ? (
          <p className="tiny cmp-pane-note">{t("compareLoading")}</p>
        ) : entries.length > 0 ? (
          <div className="cmp-timeline">
            {entries.map((entry) => (
              <SheetChatEntryRow
                key={`${entry.seq}:${entry.kind}`}
                item={{
                  key: `${entry.seq}`,
                  entry,
                  role: "active",
                  targetRunId: null,
                  windowRunId: null,
                  unprovenReason: null,
                }}
                resolveRun={resolveRun}
                actions={{ readOnly: true }}
              />
            ))}
          </div>
        ) : isTask && detail && detail.comments.length > 0 ? (
          <div className="cmp-timeline">
            {detail.comments.slice(-8).map((comment) => (
              <article key={comment.id} className="cmp-comment-card">
                <header className="cmp-comment-head">
                  <strong>{comment.actorName}</strong>
                  <span className="tiny">{formatWhen(comment.createdAt, language)}</span>
                </header>
                <p className="tl-prose break">{comment.body}</p>
              </article>
            ))}
          </div>
        ) : (
          <p className="tiny cmp-pane-note">{t("compareNoMessages")}</p>
        )}

        <p className="tiny cmp-pane-footer-hint">{t("comparePaneReadOnlyHint")}</p>
      </div>
    </section>
  );
}
