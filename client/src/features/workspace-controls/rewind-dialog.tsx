import { useEffect, useState } from "react";
import type { AgentCapabilitiesDto } from "@shared/dto/connection";
import type { RewindModeDto } from "@shared/dto/workspace-controls";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useTranslator } from "@/lib/language";

export function supportedRewindModes(capabilities: AgentCapabilitiesDto | null | undefined): RewindModeDto[] {
  const modes: RewindModeDto[] = [];
  if (capabilities?.supportsRewindConversation) modes.push("conversation");
  if (capabilities?.supportsRewindFiles) modes.push("files");
  if (capabilities?.supportsRewindBoth) modes.push("both");
  return modes;
}

export function RewindDialog({
  open,
  modes,
  busy = false,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  modes: RewindModeDto[];
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (mode: RewindModeDto, confirmFiles: boolean) => Promise<void>;
}) {
  const t = useTranslator();
  const [selected, setSelected] = useState<RewindModeDto>(modes[0] ?? "conversation");
  const [confirmedFiles, setConfirmedFiles] = useState(false);

  useEffect(() => {
    if (open) {
      setSelected(modes[0] ?? "conversation");
      setConfirmedFiles(false);
    }
  }, [open, modes]);

  const needsFileConfirm = selected === "files" || selected === "both";
  const canSubmit = !busy && modes.includes(selected) && (!needsFileConfirm || confirmedFiles);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!busy) onOpenChange(next); }}
      title={t("ctrlRewindTitle")}
      description={t("ctrlRewindDesc")}
    >
      <div className="ws-rewind-options" role="radiogroup" aria-label={t("ctrlRewindTitle")}>
        {modes.map((mode) => {
          const danger = mode === "files" || mode === "both";
          const titleKey = mode === "conversation"
            ? "ctrlRewindConversation"
            : mode === "files" ? "ctrlRewindFiles" : "ctrlRewindBoth";
          const descKey = mode === "conversation"
            ? "ctrlRewindConversationDesc"
            : mode === "files" ? "ctrlRewindFilesDesc" : "ctrlRewindBothDesc";
          return (
            <label
              key={mode}
              className="ws-rewind-card"
              data-selected={selected === mode ? "true" : undefined}
              data-danger={danger ? "true" : undefined}
            >
              <input
                type="radio"
                name="ws-rewind-mode"
                value={mode}
                checked={selected === mode}
                onChange={() => { setSelected(mode); setConfirmedFiles(false); }}
              />
              <span className="ws-rewind-copy">
                <strong>{t(titleKey)}</strong>
                <span className="meta">{t(descKey)}</span>
              </span>
            </label>
          );
        })}
      </div>
      {needsFileConfirm ? (
        <label className="ws-rewind-confirm">
          <input
            type="checkbox"
            checked={confirmedFiles}
            onChange={(event) => setConfirmedFiles(event.target.checked)}
          />
          <span>{t("ctrlRewindConfirmFiles")}</span>
        </label>
      ) : null}
      <div className="ws-dialog-actions">
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
          {t("cancel")}
        </Button>
        <Button
          type="button"
          variant={needsFileConfirm ? "danger" : "default"}
          disabled={!canSubmit}
          onClick={() => void onConfirm(selected, confirmedFiles)}
        >
          {t("ctrlRewindSubmit")}
        </Button>
      </div>
    </Dialog>
  );
}
