import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Paperclip, Square } from "lucide-react";
import type { AgentUsageDto, ModelCatalogProvider, PaseoAgentProfileSummary } from "@shared/dto/connection";
import type { ProviderSwitchInputDto } from "@shared/dto/workspace-controls";
import { Button } from "@/components/ui/button";
import { DictationMicButton, DictationOverlayBar } from "@/features/voice/dictation-controls";
import type { DictationController } from "@/features/voice/use-voice-dictation";
import { useTranslator } from "@/lib/language";
import { CtxIndicator } from "./ctx-indicator";
import { ModelConfigPopover, type ModelConfigState } from "./model-config-popover";

export function DailyControlBar({
  connectionId,
  running = false,
  connecting = false,
  disabled = false,
  submitDisabled = false,
  readOnlyConfig = false,
  uploadSupported = true,
  attachmentCount = 0,
  onPickFiles,
  modelConfig,
  providers = [],
  profiles = [],
  providerSwitchingSupported = false,
  stagedProviderSwitch = null,
  onApplyConfig,
  onStageProviderSwitch,
  usage,
  turnBehavior,
  onTurnBehaviorChange,
  onStop,
  stopping = false,
  onSubmitClick,
  submitLabel,
  leadingSlot,
  workspaceChip,
  workspaceLabel,
  onOpenWorkspace,
  dataTarget,
  extraLeft,
  dictation,
}: {
  connectionId: string | null;
  running?: boolean;
  connecting?: boolean;
  disabled?: boolean;
  submitDisabled?: boolean;
  readOnlyConfig?: boolean;
  uploadSupported?: boolean;
  attachmentCount?: number;
  onPickFiles?: (files: File[]) => void;
  modelConfig: ModelConfigState;
  providers?: ModelCatalogProvider[];
  profiles?: PaseoAgentProfileSummary[];
  providerSwitchingSupported?: boolean;
  stagedProviderSwitch?: ProviderSwitchInputDto | null;
  onApplyConfig?: (next: ModelConfigState) => Promise<void>;
  onStageProviderSwitch?: (next: ProviderSwitchInputDto | null) => void;
  usage: AgentUsageDto | null | undefined;
  turnBehavior: "queue" | "steer";
  onTurnBehaviorChange: (next: "queue" | "steer") => void;
  onStop?: () => void;
  stopping?: boolean;
  onSubmitClick?: () => void;
  submitLabel?: string;
  leadingSlot?: ReactNode;
  workspaceChip?: ReactNode;
  workspaceLabel?: string | null;
  onOpenWorkspace?: () => void;
  dataTarget?: "agent" | "note";
  extraLeft?: ReactNode;
  dictation?: DictationController | null;
}) {
  const t = useTranslator();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const modeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modeMenuId = useId();
  const effectiveBehavior: "queue" | "steer" = stagedProviderSwitch ? "queue" : turnBehavior;

  useEffect(() => {
    if (!modeMenuOpen) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (modeMenuRef.current?.contains(target) || modeTriggerRef.current?.contains(target)) return;
      setModeMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setModeMenuOpen(false);
      modeTriggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [modeMenuOpen]);

  if (dictation?.isOverlayOpen) {
    return (
      <div className="ws-daily-bar" role="toolbar" aria-label={t("ctrlModelConfigTitle")}>
        <DictationOverlayBar controller={dictation} />
      </div>
    );
  }

  return (
    <div
      className="ws-daily-bar"
      data-target={dataTarget}
      data-running={running && !connecting ? "true" : undefined}
      role="toolbar"
      aria-label={t("ctrlModelConfigTitle")}
    >
      <div className="ws-daily-left">
        {leadingSlot}
        <ModelConfigPopover
          connectionId={connectionId}
          readOnly={readOnlyConfig}
          disabled={disabled}
          current={modelConfig}
          providers={providers}
          profiles={profiles}
          providerSwitchingSupported={providerSwitchingSupported}
          stagedProviderSwitch={stagedProviderSwitch}
          usage={usage}
          workspaceLabel={workspaceLabel}
          onOpenWorkspace={onOpenWorkspace}
          onApplyInPlace={onApplyConfig}
          onStageProviderSwitch={onStageProviderSwitch}
        />
        {workspaceChip}
        <div className="ws-ctx-inline-slot">
          <CtxIndicator usage={usage} />
        </div>
        {uploadSupported && onPickFiles ? (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                const picked = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (picked.length > 0) onPickFiles(picked);
              }}
            />
            <button
              type="button"
              className="ws-attach-btn"
              disabled={disabled}
              aria-label={t("ctrlAttachLabel")}
              title={t("ctrlAttachLabel")}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={14} aria-hidden="true" />
              <span className="ws-attach-text">{t("ctrlAttachLabel")}</span>
              {attachmentCount > 0 ? <span className="ws-attach-count tabular-nums">{attachmentCount}</span> : null}
            </button>
          </>
        ) : null}
        {extraLeft}
      </div>

      <div className="ws-daily-right">
        {dictation ? <DictationMicButton controller={dictation} disabled={disabled} /> : null}
        {running && !connecting ? (
          <>
            {onStop ? (
              <button
                type="button"
                className="ws-stop-btn"
                disabled={stopping}
                aria-label={t("ctrlStopAgent")}
                title={t("ctrlStopAgent")}
                onClick={onStop}
              >
                <Square size={12} fill="currentColor" aria-hidden="true" />
              </button>
            ) : null}
            <div className="ws-split-send" data-mode={effectiveBehavior}>
              <Button
                type={onSubmitClick ? "button" : "submit"}
                size="sm"
                className="ws-split-main"
                disabled={disabled || submitDisabled}
                onClick={onSubmitClick}
              >
                {effectiveBehavior === "steer" ? t("ctrlSendSteer") : t("ctrlSendQueue")}
              </Button>
              <button
                ref={modeTriggerRef}
                type="button"
                className="ws-split-caret"
                disabled={disabled}
                aria-label={t("ctrlSendModeMenu")}
                aria-haspopup="menu"
                aria-expanded={modeMenuOpen}
                aria-controls={modeMenuId}
                onClick={() => setModeMenuOpen((open) => !open)}
              >
                <ChevronDown size={13} aria-hidden="true" />
              </button>
              {modeMenuOpen ? (
                <div id={modeMenuId} ref={modeMenuRef} className="ws-ctrl-popover ws-mode-menu" role="menu">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={effectiveBehavior === "queue"}
                    className="ws-menu-item"
                    onClick={() => { onTurnBehaviorChange("queue"); setModeMenuOpen(false); }}
                  >
                    <strong>{t("ctrlSendQueue")}</strong>
                    <span className="meta">{t("ctrlSendQueueDesc")}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={effectiveBehavior === "steer"}
                    disabled={Boolean(stagedProviderSwitch)}
                    className="ws-menu-item"
                    onClick={() => { onTurnBehaviorChange("steer"); setModeMenuOpen(false); }}
                  >
                    <strong>{t("ctrlSendSteer")}</strong>
                    <span className="meta">
                      {stagedProviderSwitch ? t("ctrlSendSteerLocked") : t("ctrlSendSteerDesc")}
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <Button
            type={onSubmitClick ? "button" : "submit"}
            size="sm"
            disabled={disabled || submitDisabled || connecting}
            onClick={onSubmitClick}
          >
            {connecting ? t("sheetSendConnecting") : (submitLabel ?? t("sheetSendChat"))}
          </Button>
        )}
      </div>
    </div>
  );
}
