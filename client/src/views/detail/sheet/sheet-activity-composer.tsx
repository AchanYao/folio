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
import { useMinWidth } from "@/lib/use-min-width";
import { CommentComposer } from "../comment-composer";
import type { ComposerTray, PendingUploadDraft } from "../comment-composer-extras";
import type { ComposerTarget, ComposerTargetResolution } from "./composer-target";
import {
  ComposerCompatNotice,
  ComposerTargetCapsule,
  ComposerWorkspaceChip,
  workspaceChipLabel,
} from "./composer-target-capsule";
import { MOBILE_SHEET_MAX_WIDTH } from "./mobile-composer-state";
import { SheetUnknownNotice } from "./sheet-timeline";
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
  targetResolution,
  unknownLocked,
  followActive,
  draftExtrasCount,
  activeAgentId,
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
  onToggleTarget,
  onSwitchTarget,
  onOpenWorkspace,
  onOpenWorkspaceTools,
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
  targetResolution: ComposerTargetResolution;
  unknownLocked: boolean;
  followActive: boolean;
  draftExtrasCount: number;
  activeAgentId: string | null;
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
  onToggleTarget: () => void;
  onSwitchTarget: (next: ComposerTarget) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onOpenWorkspaceTools?: () => void;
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
  const isDesktop = useMinWidth(MOBILE_SHEET_MAX_WIDTH + 1);
  if (readOnly) return null;

  const isAgentTarget = Boolean(unified && targetResolution.target === "agent");
  const isConnecting = isAgentTarget && targetResolution.connecting;
  const isRunningAgent = Boolean(isAgentTarget && !isConnecting && runControls.active && runControls.isRunning);

  const placeholder = !unified
    ? undefined
    : isAgentTarget
      ? (isConnecting
          ? t("sheetChatConnectingPlaceholder")
          : isRunningAgent
            ? t("sheetChatRunningPlaceholder")
            : (isDesktop ? t("sheetChatIdlePlaceholder") : t("sheetChatIdleTouchPlaceholder")))
      : (followActive && followRefLabel
          ? t("sheetNoteFollowPlaceholder", followRefLabel)
          : targetResolution.canToggle
            ? t("sheetNoteSwitchablePlaceholder")
            : t("sheetNoteLockedPlaceholder"));

  const submitLabel = !unified
    ? undefined
    : isAgentTarget
      ? (isConnecting ? t("sheetSendConnecting") : t("sheetSendChat"))
      : t("sheetSendNote");

  const workspaceAction = onOpenWorkspaceTools
    ? onOpenWorkspaceTools
    : (onOpenWorkspace && runControls.connectionId && runControls.workspaceId
        ? () => onOpenWorkspace(runControls.connectionId!, runControls.workspaceId!, activeAgentId)
        : undefined);

  const targetCapsuleNode = unified ? (
    <ComposerTargetCapsule resolution={targetResolution} onToggle={onToggleTarget} />
  ) : undefined;

  const compatNoticeNode = unified && isAgentTarget && draftExtrasCount > 0 ? (
    <ComposerCompatNotice
      kind="folio_extras"
      count={draftExtrasCount}
      onSwitch={() => onSwitchTarget("note")}
    />
  ) : unified && !isAgentTarget && targetResolution.canToggle && runControls.attachments.length > 0 ? (
    <ComposerCompatNotice
      kind="agent_attachments"
      count={runControls.attachments.length}
      onSwitch={() => onSwitchTarget("agent")}
    />
  ) : undefined;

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
      eligible={isAgentTarget ? [] : eligible}
      focusTick={focusTick}
      target={unified ? targetResolution.target : undefined}
      targetSlot={targetCapsuleNode}
      compatNoticeSlot={compatNoticeNode}
      placeholder={placeholder}
      submitLabel={submitLabel}
      submitDisabled={unknownLocked || isConnecting}
      hideIntent={isAgentTarget}
      hideTools={isAgentTarget}
      noticeSlot={unified ? <SheetUnknownNotice controller={unified} /> : undefined}
      topSlot={isAgentTarget && runControls.active && (
        runControls.queueItems.length > 0
        || runControls.attachments.length > 0
        || runControls.uploadingCount > 0
        || Boolean(slashMention.trigger)
      ) ? (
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
        activeChat: isAgentTarget,
        connecting: isConnecting,
        running: isRunningAgent,
        stopping: runControls.stopping,
        onStop: isRunningAgent ? () => void runControls.stop() : undefined,
        hasAttachments: Boolean(isAgentTarget && runControls.active && (runControls.attachments.length > 0 || runControls.uploadingCount > 0)),
        hasQueueItems: Boolean(isAgentTarget && runControls.active && runControls.queueItems.length > 0),
        hasUnknownItems: unknownLocked,
        hasError: Boolean(error),
        hasPopoverOpen: Boolean(isAgentTarget && runControls.active && (slashMention.trigger || dictation.isOverlayOpen)),
        onCollapseExtra: () => { slashMention.closeTrigger(); dictation.cancel(); },
      } : undefined}
      controlBarSlot={isAgentTarget && runControls.active && composerPortal ? (
        <DailyControlBar
          connectionId={runControls.connectionId}
          running={runControls.isRunning}
          connecting={isConnecting}
          disabled={pending}
          submitDisabled={unknownLocked || isConnecting}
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
          leadingSlot={targetCapsuleNode}
          workspaceChip={
            <ComposerWorkspaceChip
              workspace={runControls.workspace}
              disabled={pending}
              onClick={workspaceAction}
            />
          }
          workspaceLabel={workspaceChipLabel(runControls.workspace)}
          onOpenWorkspace={workspaceAction}
          dataTarget="agent"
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
