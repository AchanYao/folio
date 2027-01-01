import type { ReactNode, RefObject } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import type { SheetLens } from "@/lib/sheet-lens";
import { ActivityOpenQueue } from "../activity-comment-row";
import type { CommentRow, OpenCommentEntry } from "../comment-timeline-utils";
import { SheetLocalRow, type SheetEntryActions, type SheetResolveRun } from "./sheet-chat-entry";
import type { SheetFeedBlock } from "./sheet-feed";
import { filterSheetBlocksByLens, findStageFolds } from "./sheet-lens-filter";
import { ActiveStageBanner, FoldBody, renderChatBlocks, SheetStageFolds } from "./sheet-timeline";
import type { SheetTimelineController } from "./sheet-types";
import type { SheetRun } from "./stage-chat-types";

type CommentGroup = {
  key: string;
  actorType: CommentRow["actorType"];
  rows: CommentRow[];
};

export function SheetActivityFeed({
  lens,
  selectedStageId,
  stages,
  unified,
  sheetBlocks,
  groups,
  rows,
  openEntries,
  queueOpen,
  hiddenCount,
  activeRun,
  activeStageKind,
  entryActions,
  readingEntryActions,
  feedRef,
  resolveRun,
  renderCommentCard,
  onOpenQueueChange,
  onLocateTarget,
  onLoadEarlier,
  onClearSelectedStage,
}: {
  lens: SheetLens;
  selectedStageId: string | null;
  stages: ReadonlyArray<{ id: string; name: string; position: number }>;
  unified: SheetTimelineController | null;
  sheetBlocks: readonly SheetFeedBlock[] | null;
  groups: readonly CommentGroup[];
  rows: readonly CommentRow[];
  openEntries: OpenCommentEntry[];
  queueOpen: boolean;
  hiddenCount: number;
  activeRun: Pick<SheetRun, "id" | "kind" | "driverType" | "capabilities"> | null;
  activeStageKind: string | null;
  entryActions: SheetEntryActions;
  readingEntryActions: SheetEntryActions;
  feedRef: RefObject<HTMLDivElement | null>;
  resolveRun: SheetResolveRun;
  renderCommentCard: (row: CommentRow, firstInGroup: boolean, lateTarget?: string | null) => ReactNode;
  onOpenQueueChange: (open: boolean) => void;
  onLocateTarget: (commentId: string, itemId?: string | null, inSafeBand?: boolean) => void;
  onLoadEarlier: () => void;
  onClearSelectedStage?: () => void;
}) {
  const t = useTranslator();

  if (unified && lens === "chat" && selectedStageId) {
    const stage = stages.find((item) => item.id === selectedStageId) ?? null;
    const stageFolds = findStageFolds(unified.folds, selectedStageId);
    return (
      <>
        <div className="sheet-stage-view-banner" role="status" data-viewing-stage={selectedStageId}>
          <span className="tiny">
            {stage ? t("sheetViewingStage", stage.position + 1, stage.name) : selectedStageId}
          </span>
          {onClearSelectedStage ? (
            <Button type="button" size="sm" variant="outline" onClick={onClearSelectedStage}>
              <ArrowLeft size={12} aria-hidden="true" />
              <span>{t("sheetBackToCurrentStage")}</span>
            </Button>
          ) : null}
        </div>
        <div ref={feedRef} className="activity sheet-stage-history-feed" role="log" aria-live="polite">
          {stageFolds.length === 0 ? (
            <p className="tiny">{t("sheetStageNoChatYet")}</p>
          ) : (
            stageFolds.map((fold) => (
              <FoldBody
                key={fold.key ?? fold.stageId}
                fold={fold}
                resolveRun={resolveRun}
                entryActions={readingEntryActions}
              />
            ))
          )}
        </div>
      </>
    );
  }

  const activeFold = unified?.folds.find((fold) => fold.status === "active") ?? null;
  const deliveredFolds = unified?.folds.filter((fold) => fold.status === "delivered" || fold.status === "history") ?? [];
  const filteredBlocks = unified && sheetBlocks ? filterSheetBlocksByLens(sheetBlocks, lens) : null;
  const renderFoldComment = (id: string, lateTarget: string | null) => {
    const row = rows.find((entry) => entry.commentId === id);
    return row ? renderCommentCard(row, true, lateTarget) : null;
  };

  return (
    <>
      {unified ? (
        lens === "chat" ? (
          <section className="sheet-folds" aria-label={t("unifiedTimelineTab")}>
            <ActiveStageBanner
              controller={unified}
              fold={activeFold}
              activeRun={activeRun}
              activeStageKind={activeStageKind}
            />
            {unified.hasOlder && activeFold ? (
              <div className="sheet-earlier-row">
                <Button type="button" size="sm" variant="ghost" disabled={unified.loadingEarlier} onClick={unified.loadEarlier}>
                  {unified.loadingEarlier ? t("sheetLoadingEarlier") : t("sheetLoadEarlier")}
                </Button>
              </div>
            ) : null}
          </section>
        ) : (
          <SheetStageFolds
            controller={unified}
            resolveRun={resolveRun}
            activeRun={activeRun}
            activeStageKind={activeStageKind}
            entryActions={readingEntryActions}
            hideProcessChat={lens === "workflow"}
            showActiveBanner={lens === "hybrid"}
            renderComment={renderFoldComment}
          />
        )
      ) : null}
      {lens !== "chat" ? (
        <ActivityOpenQueue
          openEntries={openEntries}
          queueOpen={queueOpen}
          onOpenChange={onOpenQueueChange}
          onLocate={onLocateTarget}
        />
      ) : null}
      <div ref={feedRef} className="activity" role="log" aria-live="polite" aria-relevant="additions" data-lens-feed={lens}>
        {lens !== "chat" && hiddenCount > 0 ? (
          <button type="button" className="linkish inbox-earlier" onClick={onLoadEarlier}>
            {t("inboxLoadEarlier", hiddenCount)}
          </button>
        ) : null}
        {unified && filteredBlocks ? (
          filteredBlocks.length === 0 ? (
            lens === "workflow" && deliveredFolds.length > 0 ? null : (
              <p className="tiny">{t(lens === "workflow" ? "sheetWorkflowNoDelivery" : "noEntriesHereYet")}</p>
            )
          ) : (() => {
            let lastAgentKey: string | null = null;
            return filteredBlocks.map((block) => {
              if (block.kind === "processGroup" || block.kind === "chat") {
                const rendered = renderChatBlocks([block], resolveRun, lastAgentKey, entryActions, "task-sheet");
                lastAgentKey = rendered.lastAgentKey;
                return rendered.nodes[0];
              }
              lastAgentKey = null;
              if (block.kind === "pairedComment") {
                return renderCommentCard(block.row, true, block.item.role === "late" ? block.item.targetRunId : null);
              }
              if (block.kind === "local") {
                return <SheetLocalRow key={block.key} item={block.item} reconciling={unified.reconciling} onReconcile={unified.reconcile} />;
              }
              return (
                <section key={block.key} className="activity-group" data-actor-kind={block.actorType}>
                  {block.rows.map((row, index) => renderCommentCard(row, index === 0))}
                </section>
              );
            });
          })()
        ) : groups.length === 0 ? (
          <p className="tiny">{t("noEntriesHereYet")}</p>
        ) : (
          groups.map((group) => (
            <section key={group.key} className="activity-group" data-actor-kind={group.actorType}>
              {group.rows.map((row, index) => renderCommentCard(row, index === 0))}
            </section>
          ))
        )}
      </div>
    </>
  );
}
