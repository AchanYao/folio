import { lazy, Suspense, type ReactNode, type RefObject } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import type { TaskStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import { notify } from "@/components/ui/feedback";
import type { useWorkspaceToolsController } from "@/features/workspace-tools/use-workspace-tools-controller";
import { message } from "@/lib/messages";
import { AttachmentLightbox, type LightboxOpenRequest } from "./attachment-lightbox";
import { AttachSessionDialog } from "./attach-session";
import { CloseTaskDialog } from "./close-task";
import { HtmlPreviewDialog } from "./html-preview-dialog";
import { ShareLinksDialog, type useShareLinks } from "./share-links";
import type { TaskDetailSnapshot } from "./types";

const LazyWorkspaceToolsOverlay = lazy(() => import("@/features/workspace-tools/workspace-tools-overlay"));

export type DetailAttachTarget =
  | TaskStageDto
  | { templateId: string; worktreeEnabled: boolean | null; worktreeBase: string | null };

export function DetailModals({
  data,
  closed,
  connections,
  templates,
  projectDefaultTemplateId,
  closeDraft,
  closePending,
  closeRef,
  backRef,
  attachTarget,
  lightbox,
  htmlPreviewId,
  authRequired,
  share,
  workspaceTools,
  leaveDialog,
  onCloseCancel,
  onCloseConfirm,
  onAttachTargetChange,
  onLightboxChange,
  onHtmlPreviewClose,
  onStorageSwitched,
  onJumpToComment,
  onRefresh,
  onChanged,
}: {
  data: TaskDetailSnapshot;
  closed: boolean;
  connections: ConnectionDto[];
  templates: WorkflowTemplateDto[];
  projectDefaultTemplateId: string | null;
  closeDraft: { task: TaskDto; preview?: TaskDetailSnapshot["closePreview"] } | null;
  closePending: boolean;
  closeRef: RefObject<HTMLButtonElement | null>;
  backRef: RefObject<HTMLButtonElement | null>;
  attachTarget: DetailAttachTarget | null;
  lightbox: LightboxOpenRequest | null;
  htmlPreviewId: string | null;
  authRequired: boolean;
  share: ReturnType<typeof useShareLinks>;
  workspaceTools?: ReturnType<typeof useWorkspaceToolsController>;
  leaveDialog: ReactNode;
  onCloseCancel: () => void;
  onCloseConfirm: (reason: string) => void;
  onAttachTargetChange: (next: DetailAttachTarget | null) => void;
  onLightboxChange: (next: LightboxOpenRequest | null | ((current: LightboxOpenRequest | null) => LightboxOpenRequest | null)) => void;
  onHtmlPreviewClose: () => void;
  onStorageSwitched: (attachmentId: string) => void;
  onJumpToComment: (commentId: string) => void;
  onRefresh: () => void;
  onChanged: () => void;
}) {
  const { task } = data;
  const htmlAttachment = htmlPreviewId ? data.attachments.find((item) => item.id === htmlPreviewId) ?? null : null;

  return (
    <>
      {closeDraft ? (
        <CloseTaskDialog
          task={closeDraft.task}
          preview={closeDraft.preview}
          pending={closePending}
          onCancel={onCloseCancel}
          onConfirm={onCloseConfirm}
          onFocusReturn={() => (closeRef.current ?? backRef.current)?.focus()}
        />
      ) : null}
      {attachTarget ? (
        <AttachSessionDialog
          open
          connections={connections}
          onOpenChange={(next) => { if (!next) onAttachTargetChange(null); }}
          preset={"templateId" in attachTarget
            ? {
                mode: "idle",
                task,
                templates,
                projectDefaultTemplateId,
                selectedTemplateId: attachTarget.templateId,
                worktree: { worktreeEnabled: attachTarget.worktreeEnabled, worktreeBase: attachTarget.worktreeBase },
              }
            : { mode: "stage", task, stage: attachTarget, stages: data.stages }}
          onDone={() => {
            notify(message("attachDone"));
            onAttachTargetChange(null);
            onRefresh();
            onChanged();
          }}
        />
      ) : null}
      {lightbox ? (
        <AttachmentLightbox
          request={lightbox}
          taskId={task.id}
          attachment={data.attachments.find((item) => item.id === lightbox.attachmentId) ?? null}
          attachments={data.attachments}
          comments={data.comments}
          stages={data.stages}
          runs={data.runs}
          currentStageId={task.currentStageId}
          commentStageIds={data.commentStageIds}
          readOnly={closed}
          onClose={() => onLightboxChange(null)}
          onSelectAttachment={(attachmentId) => onLightboxChange((current) => (
            current
              ? { ...current, attachmentId, focusCommentId: null, focusAnnotationId: null }
              : current
          ))}
          onJumpToComment={onJumpToComment}
          onCreated={(created) => {
            onChanged();
            onRefresh();
            if (created?.id) onJumpToComment(created.id);
          }}
        />
      ) : null}
      {htmlAttachment ? (
        <HtmlPreviewDialog
          taskId={task.id}
          attachment={htmlAttachment}
          onClose={onHtmlPreviewClose}
          onStorageSwitched={onStorageSwitched}
        />
      ) : null}
      {authRequired ? <ShareLinksDialog share={share} /> : null}
      {workspaceTools?.open && workspaceTools.stageRunId ? (
        <Suspense fallback={null}>
          <LazyWorkspaceToolsOverlay
            taskId={task.id}
            stageRunId={workspaceTools.stageRunId}
            connectionName={workspaceTools.connectionName}
            initialTab={workspaceTools.initialTab}
            openRequest={workspaceTools.openRequest}
            cachedStatus={workspaceTools.cachedStatus}
            supportsTerminal={workspaceTools.supportsTerminal}
            demo={workspaceTools.demo}
            workspaceUrl={workspaceTools.workspaceUrl}
            onStatusLoaded={workspaceTools.handleStatusLoaded}
            onClose={workspaceTools.closeOverlay}
          />
        </Suspense>
      ) : null}
      {leaveDialog}
    </>
  );
}
