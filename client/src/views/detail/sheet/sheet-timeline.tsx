import type { ReactNode } from "react";
import { Check, Loader2, MessageSquare } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";
import type { ExtensionSurface } from "@/features/plugins/types";
import { SheetChatEntryRow, SheetProcessGroupRow, type SheetEntryActions, type SheetResolveRun } from "./sheet-chat-entry";
import { chatScopeKey, groupChatBlocks, type SheetChatBlock } from "./sheet-feed";
import type { SheetChatItem, SheetFoldEntry, SheetLocalItem, SheetStageFold, SheetTimelineController } from "./sheet-types";
import type { ChatStreamStatus, SheetRun } from "./stage-chat-types";

const UNAVAILABLE_KEYS: Record<string, MessageKey> = {
  offline: "sheetUnavailableOffline",
  archived: "sheetUnavailableArchived",
  run_changed: "sheetUnavailableRunChanged",
  endpoint_changed: "sheetUnavailableEndpoint",
  unsupported: "sheetUnavailableUnsupported",
  binding_mismatch: "sheetUnavailableEndpoint",
  request_failed: "sheetUnavailableRequest",
};

const RECONCILE_KEYS: Record<NonNullable<SheetLocalItem["reconcile"]>, MessageKey> = {
  confirmed_queued: "sheetReconcileQueued",
  confirmed_timeline: "sheetReconcileTimeline",
  not_sent: "sheetReconcileNotSent",
  absent_in_window: "sheetReconcileAbsent",
  conflict: "sheetReconcileConflict",
  unknown: "sheetReconcileUnknown",
  offline: "sheetReconcileOffline",
  endpoint_changed: "sheetReconcileEndpoint",
  target_changed: "sheetReconcileTargetChanged",
  unavailable: "sheetReconcileUnavailable",
};

function foldItemKey(fold: SheetStageFold, entry: SheetFoldEntry): string {
  return `${fold.runId ?? fold.stageId}:${entry.entry.seq}`;
}

function toChatItem(fold: SheetStageFold, item: SheetFoldEntry): SheetChatItem {
  const proof = item.proof;
  if (proof.kind === "run") {
    return { key: foldItemKey(fold, item), entry: item.entry, role: "active", targetRunId: proof.runId, windowRunId: proof.runId, unprovenReason: null };
  }
  if (proof.kind === "late-target") {
    return { key: foldItemKey(fold, item), entry: item.entry, role: "late", targetRunId: proof.runId, windowRunId: proof.windowRunId, unprovenReason: null };
  }
  return { key: foldItemKey(fold, item), entry: item.entry, role: "unproven", targetRunId: null, windowRunId: null, unprovenReason: proof.reason };
}

function StreamDot({ status }: { status: ChatStreamStatus }) {
  const tone = status === "live" ? "success" : status === "reconnecting" || status === "connecting" ? "warning" : "neutral";
  return <i className="sheet-stream-dot" data-tone={tone} aria-hidden="true" />;
}

type BannerRun = Pick<SheetRun, "id" | "kind" | "driverType" | "capabilities">;

export function ActiveStageBanner({
  controller,
  fold,
  activeRun,
  activeStageKind,
}: {
  controller: SheetTimelineController;
  fold: SheetStageFold | null;
  activeRun?: BannerRun | null;
  activeStageKind?: string | null;
}) {
  const t = useTranslator();
  const effectiveKind = activeRun?.kind ?? activeStageKind ?? null;
  const isNonAgentStage = effectiveKind === "human_only" || effectiveKind === "delay";
  const isWebhookRun = !isNonAgentStage && activeRun?.driverType === "webhook";
  let body: ReactNode;
  if (!controller.interactive && !controller.activeRunId) return null;
  if (isNonAgentStage) return null;
  if (!controller.interactive) {
    if (!isWebhookRun) return null;
    body = (
      <span className="sheet-stream-health">
        <StreamDot status="idle" />
        <span>{t("sheetStreamWebhook")}</span>
      </span>
    );
  } else if (!controller.chatRoute || controller.streamStatus === "unavailable") {
    const reasonKey = controller.streamStatus === "unavailable"
      ? UNAVAILABLE_KEYS[controller.streamUnavailableReason ?? ""] ?? "sheetUnavailableRequest"
      : controller.streamStatus === "idle" ? "sheetStreamBindingPending" : "sheetStreamConnecting";
    body = (
      <span className="sheet-stream-health">
        <StreamDot status={controller.streamStatus} />
        <span>{t("sheetStreamUnavailable")} · {t(reasonKey)}</span>
      </span>
    );
  } else {
    const label = controller.streamStatus === "live" ? t("sheetStreamConnected")
      : controller.streamStatus === "reconnecting" ? t("sheetStreamReconnecting")
        : controller.streamStatus === "connecting" ? t("sheetStreamConnecting") : t("sheetStreamIdle");
    body = (
      <span className="sheet-stream-health">
        <StreamDot status={controller.streamStatus} />
        <span>{label}</span>
      </span>
    );
  }
  return (
    <div className="active-stage-banner" data-stream-status={controller.streamStatus} data-stage-id={fold?.stageId}>
      {body}
      {fold && fold.status === "active" ? (
        <span className="sheet-stream-stage tiny">
          {fold.position + 1}·{fold.name}
        </span>
      ) : null}
      {controller.gap ? <span className="tiny sheet-chat-note">{t("sheetGapReconnecting")}</span> : null}
      {controller.resetReason ? (
        <span className="tiny sheet-chat-note">{t("sheetResetNotice", controller.resetReason)}</span>
      ) : null}
      {controller.streamStatus === "unavailable" && controller.retry ? <Button type="button" size="sm" variant="ghost" onClick={controller.retry}>{t("retry")}</Button> : null}
    </div>
  );
}

type RenderFoldComment = (commentId: string, lateTarget: string | null) => ReactNode;

export function renderChatBlocks(
  blocks: readonly SheetChatBlock[],
  resolveRun: SheetResolveRun,
  initialAgentKey: string | null = null,
  actions?: SheetEntryActions,
  surface: ExtensionSurface = "task-sheet",
): { nodes: ReactNode[]; lastAgentKey: string | null } {
  const nodes: ReactNode[] = [];
  let lastAgentKey = initialAgentKey;
  for (const block of blocks) {
    if (block.kind === "processGroup") {
      const scope = chatScopeKey(block);
      if (lastAgentKey !== scope) lastAgentKey = null;
      nodes.push(
        <SheetProcessGroupRow
          key={block.key}
          items={block.items}
          role={block.role}
          targetRunId={block.targetRunId}
          unprovenReason={block.unprovenReason}
          resolveRun={resolveRun}
        />,
      );
      continue;
    }
    const { item } = block;
    if (item.entry.kind === "assistant") {
      const scope = chatScopeKey(item);
      const hideHeader = lastAgentKey === scope;
      lastAgentKey = scope;
      nodes.push(<SheetChatEntryRow key={block.key} item={item} resolveRun={resolveRun} hideHeader={hideHeader} actions={actions} surface={surface} />);
    } else {
      lastAgentKey = null;
      nodes.push(<SheetChatEntryRow key={block.key} item={item} resolveRun={resolveRun} actions={actions} surface={surface} />);
    }
  }
  return { nodes, lastAgentKey };
}

export function FoldBody({ fold, resolveRun, renderComment, entryActions, hideProcessChat = false }: { fold: SheetStageFold; resolveRun: SheetResolveRun; renderComment?: RenderFoldComment; entryActions?: SheetEntryActions; hideProcessChat?: boolean }) {
  const t = useTranslator();
  const visibleEntries = hideProcessChat ? fold.entries.filter((entry) => Boolean(entry.commentId)) : fold.entries;
  return (
    <div className="sheet-fold-body">
      {fold.summary ? (
        <div className={fold.status === "history" ? "milestone-card sheet-fold-milestone" : "milestone-card success sheet-fold-milestone"}>
          <div className="tl-head">
            <span className="tl-author">{fold.status === "history" ? t("sheetEarlierAttempt", fold.attempt) : t("sheetStageDelivered")}</span>
            {fold.status !== "history" ? <Badge tone="success">{t("sheetStageDeliveredBadge")}</Badge> : null}
          </div>
          <p className="tl-prose break">{fold.summary}</p>
        </div>
      ) : null}
      {fold.loading ? (
        <p className="tiny sheet-loading"><Loader2 size={13} aria-hidden="true" />{t("sheetLoadingEarlier")}</p>
      ) : null}
      {fold.unavailableReason ? (
        <p className="tiny sheet-chat-note">{t("sheetFoldUnavailable", fold.unavailableReason)}</p>
      ) : null}
      {fold.loaded && !fold.unavailableReason && visibleEntries.length === 0 && (hideProcessChat || fold.unproven.length === 0) && fold.summary === "" ? (
        <p className="tiny">{t("sheetFoldEmpty")}</p>
      ) : null}
      {visibleEntries.length > 0 ? (
        <div className="timeline-feed sheet-fold-feed">
          {(() => {
            const nodes: ReactNode[] = [];
            let pending: SheetChatItem[] = [];
            let lastAgentKey: string | null = null;
            const flushPending = () => {
              if (pending.length === 0) return;
              const rendered = renderChatBlocks(groupChatBlocks(pending), resolveRun, lastAgentKey, entryActions);
              nodes.push(...rendered.nodes);
              lastAgentKey = rendered.lastAgentKey;
              pending = [];
            };
            for (const entry of visibleEntries) {
              const commentNode = entry.commentId
                ? renderComment?.(entry.commentId, entry.proof.kind === "late-target" ? entry.proof.runId : null)
                : null;
              if (commentNode) {
                flushPending();
                lastAgentKey = null;
                nodes.push(commentNode);
              } else if (!hideProcessChat) {
                pending.push(toChatItem(fold, entry));
              }
            }
            flushPending();
            return nodes;
          })()}
        </div>
      ) : null}
      {!hideProcessChat && fold.unproven.length > 0 ? (
        <div className="sheet-unproven-block" data-unproven="fold">
          <p className="tiny sheet-unproven-title">{t("sheetUnprovenTitle")}</p>
          <div className="timeline-feed">
            {groupChatBlocks(fold.unproven.map((item) => toChatItem(fold, item))).map((block) => (
              block.kind === "processGroup"
                ? <SheetProcessGroupRow key={block.key} items={block.items} role={block.role} targetRunId={block.targetRunId} unprovenReason={block.unprovenReason} resolveRun={resolveRun} />
                : <SheetChatEntryRow key={block.key} item={block.item} resolveRun={resolveRun} actions={entryActions} surface="task-sheet" />
            ))}
          </div>
        </div>
      ) : null}
      {!hideProcessChat && fold.needsEarlier ? (
        <div className="sheet-fold-earlier">
          <p className="tiny sheet-chat-note">{t("sheetFoldNeedsEarlier")}</p>
          <Button type="button" size="sm" variant="outline" disabled={fold.loadingEarlier} onClick={fold.onLoadEarlier}>
            {fold.loadingEarlier ? t("sheetLoadingEarlier") : t("sheetLoadEarlier")}
          </Button>
        </div>
      ) : !hideProcessChat && fold.hasOlder && !fold.sameSession ? (
        <div className="sheet-fold-earlier">
          <Button type="button" size="sm" variant="outline" disabled={fold.loadingEarlier} onClick={fold.onLoadEarlier}>
            {fold.loadingEarlier ? t("sheetLoadingEarlier") : t("sheetLoadEarlier")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function SheetStageFolds({
  controller,
  resolveRun,
  renderComment,
  activeRun,
  activeStageKind,
  entryActions,
  hideProcessChat = false,
  showActiveBanner = true,
}: {
  controller: SheetTimelineController;
  resolveRun: SheetResolveRun;
  renderComment?: RenderFoldComment;
  activeRun?: BannerRun | null;
  activeStageKind?: string | null;
  entryActions?: SheetEntryActions;
  hideProcessChat?: boolean;
  showActiveBanner?: boolean;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const delivered = controller.folds.filter((fold) => fold.status === "delivered" || fold.status === "history");
  const active = controller.folds.find((fold) => fold.status === "active") ?? null;
  return (
    <section className="sheet-folds" aria-label={t("unifiedTimelineTab")}>
      {delivered.map((fold) => (
        <div key={fold.key ?? fold.stageId} className="stage-fold" data-open={fold.expanded ? "true" : "false"} data-stage-id={fold.stageId}>
          <button type="button" className="stage-fold-btn" aria-expanded={fold.expanded} onClick={fold.onExpand}>
            <span className="stage-fold-left">
              {fold.status === "delivered" ? <Check size={14} aria-hidden="true" className="stage-fold-check" /> : null}
              <strong className="stage-fold-title">{fold.position + 1}·{fold.name}</strong>
              {fold.attempt ? <span className="tiny">{t("sheetEarlierAttempt", fold.attempt)}</span> : null}
              {fold.summary ? <span className="tiny stage-fold-summary">{fold.summary}</span> : null}
            </span>
            <span className="stage-fold-right">
              {fold.time ? <span className="tiny">{formatWhen(fold.time, language)}</span> : null}
              <span className="stage-fold-action">{fold.expanded ? t("sheetCollapseStage") : t("sheetExpandStage")}</span>
            </span>
          </button>
          {fold.expanded ? <FoldBody fold={fold} resolveRun={resolveRun} renderComment={renderComment} entryActions={entryActions} hideProcessChat={hideProcessChat} /> : null}
        </div>
      ))}
      {showActiveBanner ? <ActiveStageBanner controller={controller} fold={active} activeRun={activeRun} activeStageKind={activeStageKind} /> : null}
      {!hideProcessChat && controller.hasOlder && active ? (
        <div className="sheet-earlier-row">
          <Button type="button" size="sm" variant="ghost" disabled={controller.loadingEarlier} onClick={controller.loadEarlier}>
            {controller.loadingEarlier ? t("sheetLoadingEarlier") : t("sheetLoadEarlier")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

export function SheetUnknownNotice({ controller }: { controller: SheetTimelineController }) {
  const t = useTranslator();
  if (controller.unknownItems.length === 0) return null;
  return (
    <div className="sheet-unknown-notice" role="status">
      <div className="sheet-unknown-head">
        <Badge tone="warning">{t("sheetLocalUnknown")}</Badge>
        <span className="tiny">{t("sheetUnknownBanner", controller.unknownItems.length)}</span>
      </div>
      <ul className="sheet-unknown-list">
        {controller.unknownItems.map((item) => {
          const snippet = item.text.replace(/\s+/g, " ").trim();
          const short = snippet.length > 70 ? `${snippet.slice(0, 69)}…` : snippet;
          return (
            <li key={item.key} className="sheet-unknown-item">
              <span className="sheet-unknown-text tiny">{short}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={controller.reconciling || !item.runId}
                onClick={() => controller.reconcile(item)}
              >
                {controller.reconciling ? t("sheetReconciling") : t("sheetReconcileNow")}
              </Button>
              {item.reconcile ? <span className="tiny sheet-chat-note">{t(RECONCILE_KEYS[item.reconcile])}</span> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function SheetRoutingControls({
  controller,
  recordCrossStage,
  commentOnly = false,
  followActive = false,
  onRecordCrossStageChange,
  onCommentOnlyChange,
}: {
  controller: SheetTimelineController;
  recordCrossStage: boolean;
  commentOnly?: boolean;
  followActive?: boolean;
  onRecordCrossStageChange: (value: boolean) => void;
  onCommentOnlyChange?: (value: boolean) => void;
}) {
  const t = useTranslator();
  if (!controller.chatRoute || followActive) {
    return (
      <div className="sheet-route-row">
        <span className="tiny sheet-route-label">{t(followActive ? "sheetRouteLabelFollow" : "sheetRouteLabelComment")}</span>
      </div>
    );
  }
  return (
    <div className="sheet-route-row">
      {onCommentOnlyChange ? (
        <Button type="button" size="sm" variant="ghost" className="sheet-comment-only" aria-pressed={commentOnly} aria-label={t("sheetUseComment")} title={t("sheetUseComment")} onClick={() => onCommentOnlyChange(!commentOnly)}>
          <MessageSquare size={16} aria-hidden="true" /><span>{t("sheetUseComment")}</span>
        </Button>
      ) : null}
      {!commentOnly ? <>
      <label className="sheet-route-toggle">
        <input
          type="checkbox"
          checked={recordCrossStage}
          aria-label={t("sheetRecordCrossStage")}
          onChange={(event) => onRecordCrossStageChange(event.target.checked)}
        />
        <span title={t("sheetRecordCrossStage")}>{t("sheetRecordConclusion")}</span>
      </label>
      <span className="tiny sheet-route-label">
        {recordCrossStage ? t("sheetRouteLabelBoth") : t("sheetRouteLabelChat")}
      </span>
      </> : <span className="tiny sheet-route-label">{t("sheetRouteLabelComment")}</span>}
    </div>
  );
}
