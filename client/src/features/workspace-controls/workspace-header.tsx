import { useEffect, useId, useRef, useState } from "react";
import { AudioLines, ChevronDown, ExternalLink, MoreHorizontal, Plus } from "lucide-react";
import type { ConnectionDto, ModelCatalogProvider } from "@shared/dto/connection";
import type { HostControlFeaturesDto, ManagedTaskSummaryDto, WorkspaceAgentItemDto, WorkspaceSummaryDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useTranslator } from "@/lib/language";
import { message } from "@/lib/messages";
import { fetchHostWorkspaces, inspectWorkspaceRecoveryApi, restoreWorkspaceApi, undoWorkspaceArchiveApi } from "./api";
import { ArchiveWorkspaceDialog, NewWorkspaceAgentDialog, RenameWorkspaceDialog } from "./workspace-modals";

function agentDotTone(agent: WorkspaceAgentItemDto): "primary" | "warning" | "danger" | "neutral" {
  if (agent.archivedAt) return "neutral";
  if (agent.pendingPermissions.length > 0 || agent.status === "error") return "danger";
  if (agent.status === "running" || agent.status === "initializing") return "primary";
  return "neutral";
}

export function WorkspaceHeader({
  mode,
  connectionId,
  connectionName,
  workspace,
  agents,
  activeAgentId,
  managedTaskOwner,
  hostFeatures,
  providers,
  onSelectWorkspace,
  onSelectAgent,
  onRefresh,
  onNewAgentCreated,
}: {
  mode: "free" | "task";
  connectionId: string;
  connectionName: string;
  workspace: { id: string; name: string; title: string | null; branch: string | null; archivedAt?: string | null; paseoUrl?: string | null };
  agents: WorkspaceAgentItemDto[];
  activeAgentId: string | null;
  managedTaskOwner: ManagedTaskSummaryDto | null;
  hostFeatures: HostControlFeaturesDto;
  providers: ModelCatalogProvider[];
  onSelectWorkspace: (connectionId: string, workspaceId: string) => void;
  onSelectAgent: (agentId: string) => void;
  onRefresh: () => void;
  onNewAgentCreated?: (agentId: string) => void;
}) {
  const t = useTranslator();
  const [openMenu, setOpenMenu] = useState<"ws" | "agent" | "more" | null>(null);
  const [siblingWorkspaces, setSiblingWorkspaces] = useState<WorkspaceSummaryDto[]>([]);
  const [renameOpen, setRenameOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  const [lazyProviders, setLazyProviders] = useState<ModelCatalogProvider[]>([]);
  const barRef = useRef<HTMLDivElement | null>(null);
  const wsPopId = useId();
  const agentPopId = useId();
  const morePopId = useId();

  useEffect(() => {
    if (!openMenu) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && barRef.current?.contains(event.target)) return;
      setOpenMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpenMenu(null);
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [openMenu]);

  useEffect(() => {
    if (openMenu !== "ws") return;
    let cancelled = false;
    void fetchHostWorkspaces(connectionId, undefined, 24)
      .then((res) => { if (!cancelled) setSiblingWorkspaces(res.workspaces); })
      .catch(() => { if (!cancelled) setSiblingWorkspaces([]); });
    return () => { cancelled = true; };
  }, [openMenu, connectionId]);

  // B7: Lazy-load top-level /catalog when + New Agent opens and parent did not supply providers.
  useEffect(() => {
    if (!newAgentOpen || providers.length > 0) return;
    let cancelled = false;
    void api.request<ConnectionDto["modelCatalog"]>(`/api/connections/${encodeURIComponent(connectionId)}/catalog`)
      .then((res) => {
        if (!cancelled && res && Array.isArray(res.providers)) setLazyProviders(res.providers);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [newAgentOpen, connectionId, providers.length]);

  const effectiveProviders = providers.length > 0 ? providers : lazyProviders;
  const activeAgent = agents.find((a) => a.id === activeAgentId) ?? agents[0] ?? null;
  const archiveBlockedByTask = mode === "task" || managedTaskOwner !== null;
  const wsDisplayName = workspace.title || workspace.name;
  const showRealtimeVoiceEntry = mode === "free" && hostFeatures.realtimeVoice === true;
  const realtimeVoiceUrl = activeAgent?.paseoUrl ?? workspace.paseoUrl ?? null;

  async function undoArchive() {
    setOpenMenu(null);
    try {
      await undoWorkspaceArchiveApi(connectionId, workspace.id);
      notify(message("wsUndoArchiveSuccess"));
      onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    }
  }

  async function restoreWs() {
    setOpenMenu(null);
    try {
      const inspection = await inspectWorkspaceRecoveryApi(connectionId, workspace.id);
      if (inspection.kind !== "recoverable") {
        notify(message("wsRecoveryUnavailable"));
        return;
      }
      await restoreWorkspaceApi(connectionId, workspace.id);
      notify(message("wsRestoreSuccess"));
      onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    }
  }

  return (
    <>
      <div ref={barRef} className="ws-header-strip" role="region" aria-label={t("wsSwitcherLabel")}>
        <div className="ws-header-left">
          <div className="ws-ctrl-anchor">
            <button
              type="button"
              className="ws-pill-select"
              aria-haspopup="listbox"
              aria-expanded={openMenu === "ws"}
              aria-controls={wsPopId}
              onClick={() => setOpenMenu((cur) => (cur === "ws" ? null : "ws"))}
            >
              <i className={`dot ${workspace.archivedAt ? "neutral" : agents.some((a) => a.status === "running" || a.status === "initializing") ? "primary" : "neutral"}`} aria-hidden="true" />
              <span className="truncate">{connectionName} · {wsDisplayName}</span>
              {workspace.branch ? <span className="meta mono hide-mob">{workspace.branch}</span> : null}
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            {openMenu === "ws" ? (
              <div id={wsPopId} className="ws-ctrl-popover ws-header-popover" role="listbox">
                {siblingWorkspaces.length === 0 ? (
                  <p className="meta ws-completion-empty">{t("entryNoExistingWorkspaces")}</p>
                ) : siblingWorkspaces.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={item.id === workspace.id}
                    className="ws-menu-item"
                    onClick={() => {
                      setOpenMenu(null);
                      onSelectWorkspace(connectionId, item.id);
                    }}
                  >
                    <span className="ws-menu-row-head">
                      <strong className="truncate">{item.title || item.name}</strong>
                      {item.branch ? <span className="meta mono">{item.branch}</span> : null}
                    </span>
                    <span className="meta">{t("workspaceAgentCount", item.agentCount)}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="ws-ctrl-anchor">
            <button
              type="button"
              className="ws-pill-select ws-agent-select"
              aria-haspopup="listbox"
              aria-expanded={openMenu === "agent"}
              aria-controls={agentPopId}
              onClick={() => setOpenMenu((cur) => (cur === "agent" ? null : "agent"))}
            >
              <i className={`dot ${activeAgent ? agentDotTone(activeAgent) : "neutral"}`} aria-hidden="true" />
              <span className="truncate">
                {activeAgent ? (activeAgent.title || activeAgent.id) : t("wsAgentSwitcherLabel")}
                {agents.length > 0 ? ` (${agents.length})` : ""}
              </span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            {openMenu === "agent" ? (
              <div id={agentPopId} className="ws-ctrl-popover ws-header-popover" role="listbox">
                {agents.length === 0 ? (
                  <p className="meta ws-completion-empty">{t("wsEmptyAgents")}</p>
                ) : agents.map((agent) => (
                  <button
                    key={agent.id}
                    type="button"
                    role="option"
                    aria-selected={agent.id === activeAgent?.id}
                    className="ws-menu-item"
                    onClick={() => {
                      setOpenMenu(null);
                      onSelectAgent(agent.id);
                    }}
                  >
                    <span className="ws-menu-row-head">
                      <i className={`dot ${agentDotTone(agent)}`} aria-hidden="true" />
                      <strong className="truncate">{agent.title || agent.id}</strong>
                      {agent.archivedAt ? <Badge tone="neutral">{t("workspaceStatusArchived")}</Badge> : null}
                      {agent.managedTask ? <Badge tone="primary">{t("workspaceBadgeManaged")}</Badge> : null}
                    </span>
                    <span className="meta mono">{agent.model || agent.provider}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <div className="ws-header-right">
          <Button type="button" size="sm" variant="outline" onClick={() => setNewAgentOpen(true)}>
            <Plus size={13} aria-hidden="true" />
            <span className="hide-mob">{t("wsNewAgentButton")}</span>
          </Button>
          <div className="ws-ctrl-anchor">
            <button
              type="button"
              className="ws-more-btn"
              aria-label={t("wsMoreActionsLabel")}
              aria-haspopup="menu"
              aria-expanded={openMenu === "more"}
              aria-controls={morePopId}
              onClick={() => setOpenMenu((cur) => (cur === "more" ? null : "more"))}
            >
              <MoreHorizontal size={15} aria-hidden="true" />
            </button>
            {openMenu === "more" ? (
              <div id={morePopId} className="ws-ctrl-popover ws-header-popover ws-more-popover" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="ws-menu-item"
                  onClick={() => { setOpenMenu(null); setRenameOpen(true); }}
                >
                  <strong>{t("wsRenameAction")}</strong>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ws-menu-item"
                  disabled={archiveBlockedByTask}
                  title={archiveBlockedByTask ? t("wsArchiveManagedHint") : undefined}
                  onClick={() => { setOpenMenu(null); setArchiveOpen(true); }}
                >
                  <strong>{t("wsArchiveAction")}</strong>
                  {archiveBlockedByTask ? <span className="meta">{t("wsArchiveManagedHint")}</span> : null}
                </button>
                {hostFeatures.workspaceArchiveUndo && workspace.archivedAt ? (
                  <button type="button" role="menuitem" className="ws-menu-item" onClick={() => void undoArchive()}>
                    <strong>{t("wsUndoArchiveAction")}</strong>
                  </button>
                ) : null}
                {hostFeatures.workspaceRecovery && workspace.archivedAt ? (
                  <button type="button" role="menuitem" className="ws-menu-item" onClick={() => void restoreWs()}>
                    <strong>{t("wsRestoreAction")}</strong>
                  </button>
                ) : null}
                {showRealtimeVoiceEntry ? (
                  <>
                    <div className="ws-menu-divider" role="separator" />
                    {realtimeVoiceUrl ? (
                      <a
                        role="menuitem"
                        className="ws-menu-item ws-realtime-voice-item"
                        href={realtimeVoiceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => setOpenMenu(null)}
                      >
                        <span className="ws-menu-row-head">
                          <AudioLines size={14} aria-hidden="true" />
                          <strong>{t("voiceRealtimeOpenInPaseo")}</strong>
                          <ExternalLink size={12} className="ws-ext-icon" aria-hidden="true" />
                        </span>
                        <span className="meta">{t("voiceRealtimeDesc")}</span>
                      </a>
                    ) : (
                      <div role="menuitem" aria-disabled="true" className="ws-menu-item ws-realtime-voice-item">
                        <span className="ws-menu-row-head">
                          <AudioLines size={14} aria-hidden="true" />
                          <strong>{t("voiceRealtimeOnlyPaseo")}</strong>
                        </span>
                        <span className="meta">{t("voiceRealtimeNoUrlDesc")}</span>
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <RenameWorkspaceDialog
        open={renameOpen}
        connectionId={connectionId}
        workspaceId={workspace.id}
        initialTitle={wsDisplayName}
        onOpenChange={setRenameOpen}
        onRenamed={() => { notify(message("wsRenameSaved")); onRefresh(); }}
      />
      <ArchiveWorkspaceDialog
        open={archiveOpen}
        connectionId={connectionId}
        workspaceId={workspace.id}
        onOpenChange={setArchiveOpen}
        onArchived={(status) => {
          notify(message(status === "archived" ? "wsArchiveSuccess" : "wsArchiveUnknown"));
          onRefresh();
        }}
      />
      <NewWorkspaceAgentDialog
        open={newAgentOpen}
        connectionId={connectionId}
        workspaceId={workspace.id}
        providers={effectiveProviders}
        onOpenChange={setNewAgentOpen}
        onCreated={(agentId, unknown) => {
          if (unknown) {
            notify(message("wsNewAgentUnknown"));
            onRefresh();
            return;
          }
          notify(message("wsNewAgentCreated"));
          if (agentId && onNewAgentCreated) onNewAgentCreated(agentId);
          else onRefresh();
        }}
      />
    </>
  );
}
