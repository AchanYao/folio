import type { RefObject } from "react";
import { ExternalLink, FolderCode } from "lucide-react";
import type { CurrentWorkspaceDto, HistoricalAgentDto } from "@shared/dto/connection";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";

export function WorkspaceUtilityBar({
  workspace,
  historicalAgent,
  historicalCaption,
  timeoutActive,
  canOpenWorkspaceTools,
  showCloseButton,
  closeDisabled,
  closeRef,
  onOpenWorkspaceTools,
  onCloseDraft,
}: {
  workspace: CurrentWorkspaceDto | null;
  historicalAgent: HistoricalAgentDto | null;
  historicalCaption: string;
  timeoutActive: boolean;
  canOpenWorkspaceTools: boolean;
  showCloseButton: boolean;
  closeDisabled: boolean;
  closeRef: RefObject<HTMLButtonElement | null>;
  onOpenWorkspaceTools: () => void;
  onCloseDraft: () => void;
}) {
  const t = useTranslator();
  const hasWorkspace = Boolean(workspace && !timeoutActive);
  const hasHistorical = Boolean(historicalAgent && !workspace && !timeoutActive);
  if (!hasWorkspace && !hasHistorical && !showCloseButton) return null;

  return (
    <div className="rb-utility-bar">
      {hasWorkspace && workspace ? (
        <div className="chips workspace-link">
          {canOpenWorkspaceTools ? (
            <Button type="button" variant="outline" size="sm" onClick={onOpenWorkspaceTools}>
              <FolderCode size={14} aria-hidden="true" />
              <span>{t("wsToolsOpenButton")}</span>
            </Button>
          ) : null}
          <Button variant="outline" size="sm" asChild>
            <a
              href={workspace.url}
              target="_blank"
              rel="noreferrer noopener"
              title={t("openWorkspaceForHost", workspace.connectionName)}
            >
              <ExternalLink size={14} aria-hidden="true" />
              {t("openPaseoWorkspace")}
            </a>
          </Button>
          <span className="tiny workspace-host">{workspace.connectionName}</span>
        </div>
      ) : hasHistorical && historicalAgent ? (
        <div className="chips workspace-link">
          <Button variant="outline" size="sm" asChild>
            <a
              href={historicalAgent.url}
              target="_blank"
              rel="noreferrer noopener"
              title={historicalCaption ? `${historicalCaption} · ${t("openPaseoSession")}` : t("openPaseoSession")}
            >
              <ExternalLink size={14} aria-hidden="true" />
              {t("openPaseoSession")}
            </a>
          </Button>
          <span className="tiny workspace-host">{historicalCaption}</span>
        </div>
      ) : <span />}
      {showCloseButton ? (
        <Button
          ref={closeRef}
          type="button"
          variant="ghost"
          size="sm"
          disabled={closeDisabled}
          onClick={onCloseDraft}
        >
          {t("closeTask")}
        </Button>
      ) : null}
    </div>
  );
}
