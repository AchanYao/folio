import { ArrowLeftRight, FileText, GitBranch, Lock } from "lucide-react";
import type { WorkspaceSummaryDto } from "@shared/dto/workspace-controls";
import { useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";
import type { ComposerLockReason, ComposerTargetResolution } from "./composer-target";

const LOCK_REASON_KEYS: Record<ComposerLockReason, MessageKey> = {
  follow: "sheetLockReasonFollow",
  human_only: "sheetLockReasonHuman",
  delay: "sheetLockReasonDelay",
  webhook: "sheetLockReasonWebhook",
  auto_reject_parked: "sheetLockReasonParked",
  closed: "sheetLockReasonClosed",
  stream_unavailable: "sheetLockReasonUnavailable",
  no_active_agent: "sheetLockReasonNoAgent",
};

export function ComposerTargetCapsule({
  resolution,
  onToggle,
}: {
  resolution: ComposerTargetResolution;
  onToggle: () => void;
}) {
  const t = useTranslator();
  const isAgent = resolution.target === "agent";
  const lockReasonText = resolution.lockReason ? t(LOCK_REASON_KEYS[resolution.lockReason]) : null;
  const fullLabel = isAgent
    ? t("sheetTargetAgent")
    : resolution.canToggle
      ? t("sheetTargetNote")
      : t("sheetTargetNoteLocked");
  const shortLabel = isAgent
    ? t("sheetTargetAgentShort")
    : resolution.canToggle
      ? t("sheetTargetNoteShort")
      : t("sheetTargetNoteLockedShort");
  const titleText = resolution.canToggle
    ? t("sheetTargetToggleTitle")
    : lockReasonText
      ? t("sheetTargetLockedTitle", fullLabel, lockReasonText)
      : fullLabel;

  return (
    <>
      <button
        type="button"
        className="sheet-target-capsule"
        data-target={resolution.target}
        data-locked={resolution.canToggle ? undefined : "true"}
        aria-pressed={resolution.canToggle ? isAgent : undefined}
        aria-disabled={resolution.canToggle ? undefined : "true"}
        aria-label={titleText}
        title={titleText}
        onClick={() => {
          if (resolution.canToggle) onToggle();
        }}
      >
        {isAgent ? (
          <span
            className="sheet-target-dot"
            data-state={resolution.connecting ? "connecting" : "live"}
            aria-hidden="true"
          />
        ) : resolution.canToggle ? (
          <FileText size={13} className="sheet-target-ico" aria-hidden="true" />
        ) : (
          <Lock size={12} className="sheet-target-ico" aria-hidden="true" />
        )}
        <span className="sheet-target-full">{fullLabel}</span>
        <span className="sheet-target-short" aria-hidden="true">{shortLabel}</span>
        {resolution.canToggle ? (
          <ArrowLeftRight size={11} className="sheet-target-swap" aria-hidden="true" />
        ) : null}
      </button>
      {!resolution.canToggle && lockReasonText ? (
        <span className="sheet-target-lock-reason">{lockReasonText}</span>
      ) : null}
    </>
  );
}

export function ComposerCompatNotice({
  kind,
  count,
  onSwitch,
}: {
  kind: "folio_extras" | "agent_attachments";
  count: number;
  onSwitch: () => void;
}) {
  const t = useTranslator();
  if (count <= 0) return null;
  const text = kind === "folio_extras"
    ? t("sheetCompatFolioExtras", count)
    : t("sheetCompatAgentAttachments", count);
  const actionLabel = kind === "folio_extras"
    ? t("sheetCompatSwitchToNote")
    : t("sheetCompatSwitchToAgent");
  return (
    <div className="sheet-compat-notice" role="status" data-compat-kind={kind}>
      <span>{text}</span>
      <button type="button" className="sheet-compat-btn" onClick={onSwitch}>
        {actionLabel}
      </button>
    </div>
  );
}

export function workspaceChipLabel(workspace: WorkspaceSummaryDto | null): string | null {
  if (!workspace) return null;
  const label = (workspace.branch || workspace.title || workspace.name || "").trim();
  return label || null;
}

export function ComposerWorkspaceChip({
  workspace,
  disabled = false,
  onClick,
}: {
  workspace: WorkspaceSummaryDto | null;
  disabled?: boolean;
  onClick?: () => void;
}) {
  const t = useTranslator();
  const label = workspaceChipLabel(workspace);
  if (!workspace || !label || !onClick) return null;
  const summary = workspace.connectionName
    ? t("sheetWorkspaceChipTitle", workspace.connectionName, `${workspace.title || workspace.name}${workspace.branch ? ` (${workspace.branch})` : ""}`)
    : label;
  return (
    <button
      type="button"
      className="ws-workspace-chip"
      disabled={disabled}
      aria-label={t("sheetWorkspaceChipOpen", label)}
      title={summary}
      onClick={onClick}
    >
      <GitBranch size={13} aria-hidden="true" />
      <span className="mono">{label}</span>
    </button>
  );
}
