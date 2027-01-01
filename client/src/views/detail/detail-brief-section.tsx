import type { ConnectionDto } from "@shared/dto/connection";
import { boardReviewRoundKey } from "@/features/board/review-queue";
import { inboxItemFingerprint } from "@/lib/inbox-session";
import { display, message, type DisplayText } from "@/lib/messages";
import type { LightboxOpenRequest } from "./attachment-lightbox";
import type { DetailView } from "./detail-view";
import { ReviewBriefPanel, type BriefReceiptBanner } from "./review-brief-panel";
import type { DetailPayload, InboxDetailBridge } from "./types";

export function computeGateFlags(data: DetailPayload, view: DetailView) {
  const { task, closed } = view;
  const activeBrief = !closed && data.activeBrief ? data.activeBrief : null;
  const hasFault = view.paseoUnreachable
    || view.permissionPending
    || Boolean(data.permissionContext)
    || view.timeoutActive
    || Boolean(view.run?.unreconciled)
    || Boolean(data.stageWait)
    || Boolean(data.resourceResume)
    || task.workflowState === "failed"
    || task.workflowState === "waiting_dependencies"
    || task.workflowState === "waiting_slot"
    || task.status === "blocked"
    || Boolean(view.stop && (view.stop.kind === "execution_error" || view.stop.kind === "runtime_interrupted" || view.stop.kind === "permission"));
  const agentActivelyRunning = Boolean(
    view.run
    && view.run.status === "running"
    && task.workflowState === "running"
    && !hasFault
    && !view.stop,
  );
  const revisionNeedsDecisionPanel = Boolean(
    activeBrief?.status === "revision_requested"
    && (!agentActivelyRunning || task.workflowState === "awaiting_delivery" || Boolean(view.stop)),
  );
  const replaceDecisionWithBrief = Boolean(
    activeBrief
    && (activeBrief.status === "pending_review" || activeBrief.status === "revision_requested")
    && !hasFault
    && !revisionNeedsDecisionPanel,
  );
  return { activeBrief, hasFault, agentActivelyRunning, replaceDecisionWithBrief };
}

export function supportsTaskWorkspaceFiles(data: DetailPayload | null, connections: readonly ConnectionDto[]): boolean {
  const activeRun = data?.task.currentRunId ? data.runs.find((run) => run.id === data.task.currentRunId) ?? null : null;
  const isWebhook = activeRun?.driverType === "webhook";
  const conn = activeRun?.connectionId ? connections.find((c) => c.id === activeRun.connectionId) ?? null : null;
  return !isWebhook && (activeRun?.capabilities
    ? activeRun.capabilities.workspaceFiles === true
    : conn
      ? conn.driverType !== "webhook" && conn.capabilities?.workspaceFiles !== false
      : true);
}

export function supportsTaskWorkspaceTerminal(data: DetailPayload | null, connections: readonly ConnectionDto[]): boolean {
  const activeRun = data?.task.currentRunId ? data.runs.find((run) => run.id === data.task.currentRunId) ?? null : null;
  const isWebhook = activeRun?.driverType === "webhook";
  const conn = activeRun?.connectionId ? connections.find((c) => c.id === activeRun.connectionId) ?? null : null;
  return !isWebhook && (activeRun?.capabilities
    ? activeRun.capabilities.terminal === true
    : conn
      ? conn.driverType !== "webhook" && conn.capabilities?.terminal !== false
      : true);
}

export function DetailActiveBriefHost({
  data,
  view,
  visit,
  inbox,
  disabled,
  agentActivelyRunning,
  annotationStatsByAttachment,
  goneAttachmentIds,
  isCurrentVisit,
  refreshDetail,
  settleQueueAction,
  onDirtyChange,
  onReceipt,
  onConflictBanner,
  onStorageSwitched,
  onOpenLightbox,
  onOpenHtmlPreview,
  onLocateAttachment,
  onChanged,
}: {
  data: DetailPayload;
  view: DetailView;
  visit: number;
  inbox: InboxDetailBridge | null;
  disabled: boolean;
  agentActivelyRunning: boolean;
  annotationStatsByAttachment: ReadonlyMap<string, { total: number; open: number }>;
  goneAttachmentIds: ReadonlySet<string>;
  isCurrentVisit: (taskId: string, visit: number) => boolean;
  refreshDetail: (showError: boolean, options?: { fromAction?: boolean }) => Promise<DetailPayload | null>;
  settleQueueAction: (
    action: string,
    ok: boolean,
    conflict: boolean,
    actedId: string,
    actedTitle: string,
    prevStageId: string | null,
    refreshed: DetailPayload | null,
    captured?: { actedFingerprint?: string; actedRoundKey?: string },
    expectedTaskId?: string,
    expectedVisit?: number,
  ) => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  onReceipt: (next: BriefReceiptBanner | null) => void;
  onConflictBanner: (next: { taskId: string; text: DisplayText } | null) => void;
  onStorageSwitched: (id: string) => void;
  onOpenLightbox: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview: (attachmentId: string) => void;
  onLocateAttachment: (id: string) => void;
  onChanged: () => void;
}) {
  const activeBrief = !view.closed && data.activeBrief ? data.activeBrief : null;
  if (!activeBrief) return null;
  const { task, stages } = view;
  return (
    <ReviewBriefPanel
      key={activeBrief.id}
      task={task}
      stages={stages}
      brief={activeBrief}
      disabled={disabled}
      agentActivelyRunning={agentActivelyRunning}
      onDirtyChange={onDirtyChange}
      onReceipt={onReceipt}
      onConflict={async (errDisplay) => {
        const expectedTaskId = task.id;
        const expectedVisit = visit;
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        const prevStageId = task.currentStageId ?? null;
        const captured = {
          actedFingerprint: inbox?.item ? inboxItemFingerprint(inbox.item) : undefined,
          actedRoundKey: boardReviewRoundKey(data),
        };
        const refreshed = await refreshDetail(false, { fromAction: true });
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        const next = message(refreshed ? "stateReloaded" : "stateReloadFailed");
        onReceipt(null);
        onConflictBanner({
          taskId: expectedTaskId,
          text: {
            "zh-CN": `${display(errDisplay, "zh-CN")} ${next["zh-CN"]}`,
            en: `${display(errDisplay, "en")} ${next.en}`,
          },
        });
        await settleQueueAction("approve", false, true, expectedTaskId, task.title, prevStageId, refreshed, captured, expectedTaskId, expectedVisit);
      }}
      onRefresh={async () => (isCurrentVisit(task.id, visit) ? Boolean(await refreshDetail(false)) : false)}
      annotationStatsByAttachment={annotationStatsByAttachment}
      goneAttachmentIds={goneAttachmentIds}
      onStorageSwitched={onStorageSwitched}
      onOpenLightbox={onOpenLightbox}
      onOpenHtmlPreview={onOpenHtmlPreview}
      onLocateAttachment={onLocateAttachment}
      onActionSettled={async (briefAction, completedStage) => {
        const expectedTaskId = task.id;
        const expectedVisit = visit;
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        onConflictBanner(null);
        const prevStageId = task.currentStageId ?? null;
        const captured = {
          actedFingerprint: inbox?.item ? inboxItemFingerprint(inbox.item) : undefined,
          actedRoundKey: boardReviewRoundKey(data),
        };
        const shouldSettleQueue = briefAction === "reject" || (briefAction === "approve" && completedStage);
        const refreshed = await refreshDetail(false, { fromAction: shouldSettleQueue });
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        onChanged();
        if (shouldSettleQueue) {
          await settleQueueAction(briefAction, true, false, expectedTaskId, task.title, prevStageId, refreshed, captured, expectedTaskId, expectedVisit);
        }
      }}
    />
  );
}
