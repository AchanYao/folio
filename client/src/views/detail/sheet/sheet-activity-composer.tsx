import type { ComponentProps, Dispatch, FormEvent, RefObject, SetStateAction } from "react";
import { createPortal } from "react-dom";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentEntityRefDto,
  CommentMention,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import type { CommentKind } from "@shared/vocab";
import { AttachmentTray } from "@/features/workspace-controls/attachment-tray";
import { DailyControlBar } from "@/features/workspace-controls/daily-control-bar";
import { QueueTray } from "@/features/workspace-controls/queue-tray";
import { SlashMentionPopover } from "@/features/workspace-controls/slash-mention-popover";
import type { useSlashMention } from "@/features/workspace-controls/use-slash-mention";
import type { useTaskRunControls } from "@/features/workspace-controls/use-task-run-controls";
import type { useComposerDictation } from "@/features/voice/use-voice-dictation";
import { useTranslator } from "@/lib/language";
import type { DisplayText } from "@/lib/messages";
import { CommentComposer } from "../comment-composer";
import type { ComposerTray, PendingUploadDraft } from "../comment-composer-extras";
import { SheetRoutingControls, SheetUnknownNotice } from "./sheet-timeline";
import type { SheetTimelineController } from "./sheet-types";

type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type CommentRun = Pick<StageRunDto, "id" | "taskStageId"> & { attempt?: number };

export function SheetActivityComposer({
  readOnly,
  composerPortal,
  composerContainer,
  composerFormRef,
  textareaRef,
  docked,
  dragging,
  pending,
  body,
  mentions,
  intent,
  followTarget,
  followRefLabel,
  eligible,
  focusTick,
  unified,
  chatOnly,
  doubleWrite,
  unknownLocked,
  recordCrossStage,
  commentOnly,
  followActive,
  error,
  runControls,
  slashMention,
  dictation,
  pendingUploads,
  selectedAttachmentIds,
  selectedArtifactIds,
  selectedRefs,
  tray,
  attachments,
  artifacts,
  acceptanceItems,
  stages,
  archivedStages,
  runs,
  attachmentsById,
  artifactsById,
  onRecordCrossStageChange,
  onCommentOnlyChange,
  onSubmit,
  onDragOver,
  onDragLeave,
  onDrop,
  onPaste,
  onBodyChange,
  onIntentChange,
  onJumpToFollow,
  onCancelFollow,
  onAddFiles,
  onRemovePending,
  onToggleAttachment,
  onToggleArtifact,
  onToggleRef,
  onSetTray,
}: {
  readOnly: boolean;
  composerPortal: boolean;
  composerContainer: HTMLElement | null;
  composerFormRef: RefObject<HTMLFormElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  docked: boolean;
  dragging: boolean;
  pending: boolean;
  body: string;
  mentions: CommentMention[];
  intent: CommentKind;
  followTarget: { commentId: string; itemId: string | null } | null;
  followRefLabel: string | null;
  eligible: CommentStage[];
  focusTick: number;
  unified: SheetTimelineController | null;
  chatOnly: boolean;
  doubleWrite: boolean;
  unknownLocked: boolean;
  recordCrossStage: boolean;
  commentOnly: boolean;
  followActive: boolean;
  error: DisplayText | null;
  runControls: ReturnType<typeof useTaskRunControls>;
  slashMention: ReturnType<typeof useSlashMention>;
  dictation: ReturnType<typeof useComposerDictation>;
  pendingUploads: PendingUploadDraft[];
  selectedAttachmentIds: string[];
  selectedArtifactIds: string[];
  selectedRefs: CommentEntityRefDto[];
  tray: ComposerTray;
  attachments: AttachmentDto[];
  artifacts: ArtifactDto[];
  acceptanceItems: AcceptanceChecklistItemDto[];
  stages: CommentStage[];
  archivedStages: Pick<TaskStageDto, "id" | "name">[];
  runs: CommentRun[];
  attachmentsById: Map<string, AttachmentDto>;
  artifactsById: Map<string, ArtifactDto>;
  onRecordCrossStageChange: (next: boolean) => void;
  onCommentOnlyChange: (next: boolean) => void;
  onSubmit: (event: FormEvent) => void;
  onDragOver: ComponentProps<typeof CommentComposer>["onDragOver"];
  onDragLeave: ComponentProps<typeof CommentComposer>["onDragLeave"];
  onDrop: ComponentProps<typeof CommentComposer>["onDrop"];
  onPaste: ComponentProps<typeof CommentComposer>["onPaste"];
  onBodyChange: (nextBody: string, nextMentions: CommentMention[]) => void;
  onIntentChange: (next: CommentKind) => void;
  onJumpToFollow: () => void;
  onCancelFollow: () => void;
  onAddFiles: (files: File[]) => void;
  onRemovePending: (key: string) => void;
  onToggleAttachment: (id: string) => void;
  onToggleArtifact: (id: string) => void;
  onToggleRef: (ref: CommentEntityRefDto) => void;
  onSetTray: Dispatch<SetStateAction<ComposerTray>>;
}) {
  const t = useTranslator();
  if (readOnly) return null;

  const composerNode = (
    <CommentComposer
      formRef={composerFormRef}
      compact={composerPortal}
      docked={docked}
      dragging={dragging}
      pending={pending}
      body={body}
      mentions={mentions}
      intent={intent}
      followTarget={followTarget}
      followRefLabel={followRefLabel}
      eligible={chatOnly || doubleWrite ? [] : eligible}
      focusTick={focusTick}
      placeholder={unified ? (chatOnly ? t("sheetChatPlaceholder") : t("sheetCommentPlaceholder")) : undefined}
      submitLabel={unified && chatOnly ? t("sheetSendChat") : undefined}
      submitDisabled={unknownLocked}
      hideIntent={chatOnly}
      hideTools={chatOnly}
      routingSlot={unified ? (
        <SheetRoutingControls
          controller={unified}
          recordCrossStage={recordCrossStage}
          commentOnly={commentOnly}
          followActive={followActive}
          onRecordCrossStageChange={onRecordCrossStageChange}
          onCommentOnlyChange={onCommentOnlyChange}
        />
      ) : undefined}
      noticeSlot={unified ? <SheetUnknownNotice controller={unified} /> : undefined}
      topSlot={chatOnly && runControls.active ? (
        <>
          <QueueTray
            items={runControls.queueItems}
            onPromote={(mid) => void runControls.promote(mid)}
            onWithdraw={(mid) => void runControls.withdraw(mid)}
          />
          <AttachmentTray
            items={runControls.attachments}
            uploadingCount={runControls.uploadingCount}
            onRemove={runControls.removeAttachment}
          />
          {slashMention.trigger ? (
            <SlashMentionPopover
              trigger={slashMention.trigger}
              items={slashMention.items}
              selectedIndex={slashMention.selectedIndex}
              loading={slashMention.trigger.kind === "mention" && slashMention.mentionLoading}
              onSelect={slashMention.applyItem}
              onClose={slashMention.closeTrigger}
            />
          ) : null}
        </>
      ) : undefined}
      textareaRef={textareaRef}
      onCaretChange={slashMention.onTextCaretChange}
      onExtraKeyDown={slashMention.handleKeyDown}
      mobileSheet={composerPortal ? {
        activeChat: Boolean(unified && chatOnly),
        running: Boolean(chatOnly && runControls.active && runControls.isRunning),
        stopping: runControls.stopping,
        onStop: chatOnly && runControls.active && runControls.isRunning ? () => void runControls.stop() : undefined,
        hasAttachments: Boolean(chatOnly && runControls.active && (runControls.attachments.length > 0 || runControls.uploadingCount > 0)),
        hasQueueItems: Boolean(chatOnly && runControls.active && runControls.queueItems.length > 0),
        hasUnknownItems: unknownLocked,
        hasError: Boolean(error),
        hasPopoverOpen: Boolean(chatOnly && runControls.active && (slashMention.trigger || dictation.isOverlayOpen)),
        onCollapseExtra: () => { slashMention.closeTrigger(); dictation.cancel(); },
      } : undefined}
      controlBarSlot={chatOnly && runControls.active && composerPortal ? (
        <DailyControlBar
          connectionId={runControls.connectionId}
          running={runControls.isRunning}
          disabled={pending}
          submitDisabled={unknownLocked}
          readOnlyConfig
          uploadSupported={runControls.hostFeatures?.uploadedImageAttachments === true}
          attachmentCount={runControls.attachments.length}
          onPickFiles={(files) => void runControls.uploadFiles(files)}
          modelConfig={runControls.modelConfig}
          usage={runControls.usage}
          turnBehavior={runControls.turnBehavior}
          onTurnBehaviorChange={runControls.setTurnBehavior}
          onStop={() => void runControls.stop()}
          stopping={runControls.stopping}
          dictation={dictation}
        />
      ) : undefined}
      pendingUploads={pendingUploads}
      selectedAttachmentIds={selectedAttachmentIds}
      selectedArtifactIds={selectedArtifactIds}
      selectedRefs={selectedRefs}
      tray={tray}
      attachments={attachments}
      artifacts={artifacts}
      acceptanceItems={acceptanceItems}
      stages={stages}
      archivedStages={archivedStages}
      runs={runs}
      attachmentsById={attachmentsById}
      artifactsById={artifactsById}
      onSubmit={onSubmit}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onPaste={onPaste}
      onBodyChange={onBodyChange}
      onIntentChange={onIntentChange}
      onJumpToFollow={onJumpToFollow}
      onCancelFollow={onCancelFollow}
      onAddFiles={onAddFiles}
      onRemovePending={onRemovePending}
      onToggleAttachment={onToggleAttachment}
      onToggleArtifact={onToggleArtifact}
      onToggleRef={onToggleRef}
      onSetTray={onSetTray}
    />
  );

  if (!composerPortal) return composerNode;
  if (!composerContainer) return null;
  return createPortal(
    <fieldset className="sheet-composer-fieldset" disabled={pending} aria-busy={pending}>
      {composerNode}
    </fieldset>,
    composerContainer,
  );
}
