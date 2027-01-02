import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Folder, GitBranch } from "lucide-react";
import type { ConnectionDto, ModelCatalogSnapshot } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { WorkspaceSummaryDto } from "@shared/dto/workspace-controls";
import { isDefaultProfileName } from "@shared/conversational-dispatch-prompt";
import { DEFAULT_CHAT_CWD_ALIAS } from "@shared/default-project";
import { highestThinkingOptionId, preferredModeIdFromCatalog } from "@shared/model-thinking";
import { supportsNativeSystemPrompt } from "@shared/system-prompt-support";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { useTranslator } from "@/lib/language";
import { message } from "@/lib/messages";
import {
  createHostWorkspaceApi,
  fetchDirectorySuggestionsApi,
  fetchHostWorkspaces,
} from "@/features/workspace-controls/api";
import { loadComposerPreference } from "@/features/workspace-controls/composer-prefs";
import { useMainDockHost } from "@/features/shell/main-dock";
import { createClientMessageId } from "@/views/detail/sheet/stage-chat-receipts";

export const DECK_SELECTED_HOST_STORAGE_KEY = "folio.deck.selectedHost.v1";

function readStoredHostId(): string | null {
  try {
    const value = window.localStorage.getItem(DECK_SELECTED_HOST_STORAGE_KEY)?.trim();
    return value || null;
  } catch {
    return null;
  }
}

function writeStoredHostId(hostId: string): void {
  try {
    window.localStorage.setItem(DECK_SELECTED_HOST_STORAGE_KEY, hostId);
  } catch {
    /* ignore storage quota or private-mode restrictions */
  }
}

function isHostOnline(host: ConnectionDto | null | undefined): boolean {
  return host?.connection === "connected";
}

function fallbackProviderFromCatalog(catalog: ModelCatalogSnapshot | null | undefined): {
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
} | null {
  if (!catalog) return null;
  const enabledProviders = (catalog.providers ?? []).filter((item) => item.enabled && item.models.length > 0);
  const enabledById = new Map(enabledProviders.map((item) => [item.id.toLowerCase(), item]));
  const pick = (nativeOnly: boolean) => {
    const profiles = (catalog.profiles ?? []).filter((profile) => {
      const id = profile.provider?.trim();
      if (!id) return false;
      if (nativeOnly && !supportsNativeSystemPrompt(id)) return false;
      return enabledProviders.length === 0 || enabledById.has(id.toLowerCase());
    });
    if (profiles.length > 0) {
      const chosen = profiles.find((p) => isDefaultProfileName(p.name)) ?? profiles[0]!;
      const providerEntry = enabledById.get(chosen.provider.trim().toLowerCase());
      const modelEntry = chosen.model
        ? providerEntry?.models.find((m) => m.id === chosen.model)
        : providerEntry?.models.find((m) => m.isDefault) ?? providerEntry?.models[0];
      const model = chosen.model?.trim() || modelEntry?.id;
      const modeId = chosen.modeId?.trim() || preferredModeIdFromCatalog(providerEntry) || undefined;
      const thinkingOptionId = chosen.thinkingOptionId?.trim()
        || highestThinkingOptionId(modelEntry?.thinkingOptions)
        || undefined;
      return {
        provider: chosen.provider.trim(),
        ...(model ? { model } : {}),
        ...(modeId ? { modeId } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };
    }
    const candidates = nativeOnly
      ? enabledProviders.filter((item) => supportsNativeSystemPrompt(item.id))
      : enabledProviders;
    const chosenProvider = candidates[0];
    if (!chosenProvider) return null;
    const chosenModel = chosenProvider.models.find((m) => m.isDefault) ?? chosenProvider.models[0];
    const modeId = preferredModeIdFromCatalog(chosenProvider) || undefined;
    const thinkingOptionId = highestThinkingOptionId(chosenModel?.thinkingOptions) || undefined;
    return {
      provider: chosenProvider.id,
      ...(chosenModel?.id ? { model: chosenModel.id } : {}),
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  };
  return pick(true) ?? pick(false);
}

export function DeckEntry({
  connections,
  onChanged,
  onOpenCreateTask,
  onOpenWorkspace,
}: {
  projects?: ProjectDto[];
  connections: ConnectionDto[];
  templates?: WorkflowTemplateDto[];
  onChanged: () => void;
  onOpenTask?: (id: string) => void;
  onOpenCreateTask: (projectId?: string) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
}) {
  const t = useTranslator();
  const mainDockHost = useMainDockHost();
  const paseoHosts = useMemo(
    () => connections.filter((conn) => (conn.driverType ?? "paseo") === "paseo"),
    [connections],
  );
  const [selectedHostChoice, setSelectedHostChoice] = useState<string | null>(() => readStoredHostId());

  const selectedHost = useMemo<ConnectionDto | null>(() => {
    if (paseoHosts.length === 0) return null;
    if (selectedHostChoice) {
      const remembered = paseoHosts.find((host) => host.id === selectedHostChoice);
      if (remembered) return remembered;
    }
    return paseoHosts.find((host) => isHostOnline(host)) ?? paseoHosts[0] ?? null;
  }, [paseoHosts, selectedHostChoice]);

  const selectedHostId = selectedHost?.id ?? null;
  const selectedHostOnline = isHostOnline(selectedHost);
  const selectedHostDefaultCwd = selectedHost ? (selectedHost.defaultChatCwd?.trim() || DEFAULT_CHAT_CWD_ALIAS) : "";
  const hostSupportsWorktree = selectedHost?.capabilities?.worktree === true;

  const [hostDir, setHostDir] = useState(selectedHostDefaultCwd);
  const [dirTouched, setDirTouched] = useState(false);
  const [dirSuggestions, setDirSuggestions] = useState<string[]>([]);
  const [hostWorktree, setHostWorktree] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [baseBranch, setBaseBranch] = useState("");
  const [existingOpen, setExistingOpen] = useState(false);
  const [existingWorkspaces, setExistingWorkspaces] = useState<WorkspaceSummaryDto[]>([]);
  const [unknownKey, setUnknownKey] = useState<string | null>(null);
  const [pendingRequestId, setPendingRequestId] = useState(() => createClientMessageId());
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const pickerButton = useRef<HTMLButtonElement | null>(null);
  const existingRef = useRef<HTMLDivElement | null>(null);
  const existingBtn = useRef<HTMLButtonElement | null>(null);
  const listboxId = useId();
  const dirListId = useId();

  useEffect(() => {
    if (!selectedHostId) {
      setHostDir("");
      setDirTouched(false);
      setDirSuggestions([]);
      setHostWorktree(false);
      setBranches([]);
      setBaseBranch("");
      setExistingWorkspaces([]);
      setExistingOpen(false);
      setUnknownKey(null);
      return;
    }
    setUnknownKey(null);
    setDirTouched(false);
    setDirSuggestions([]);
    setHostWorktree(false);
    setBranches([]);
    setBaseBranch("");
    setExistingWorkspaces([]);
    setExistingOpen(false);
    setPendingRequestId(createClientMessageId());
  }, [selectedHostId]);

  useEffect(() => {
    if (!dirTouched && selectedHostId) {
      setHostDir(selectedHostDefaultCwd);
    }
  }, [selectedHostId, selectedHostDefaultCwd, dirTouched]);

  useEffect(() => {
    if (!selectedHostId || !selectedHostOnline) {
      setDirSuggestions([]);
      return;
    }
    let cancelled = false;
    void fetchDirectorySuggestionsApi(selectedHostId, { query: "", includeDirectories: true, includeFiles: false, limit: 12 })
      .then((res) => {
        if (cancelled) return;
        const dirs = Array.isArray(res?.directories) ? res.directories : [];
        setDirSuggestions(dirs);
      })
      .catch(() => { if (!cancelled) setDirSuggestions([]); });
    return () => { cancelled = true; };
  }, [selectedHostId, selectedHostOnline]);

  useEffect(() => {
    if (!selectedHostId || !selectedHostOnline || !hostSupportsWorktree || !hostWorktree || !hostDir.trim()) {
      setBranches([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api.request<{ branches?: string[] }>(
        `/api/connections/${encodeURIComponent(selectedHostId)}/branches?cwd=${encodeURIComponent(hostDir.trim())}&limit=20`,
      )
        .then((res) => {
          if (cancelled) return;
          const list = Array.isArray(res?.branches) ? res.branches : [];
          setBranches(list);
          setBaseBranch((prev) => (list.length > 0 && !list.includes(prev) ? list[0]! : prev));
        })
        .catch(() => { if (!cancelled) setBranches([]); });
    }, 180);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [selectedHostId, selectedHostOnline, hostSupportsWorktree, hostWorktree, hostDir]);

  useEffect(() => {
    if (!existingOpen || !selectedHostId || !selectedHostOnline) return;
    let cancelled = false;
    void fetchHostWorkspaces(selectedHostId, undefined, 20)
      .then((res) => { if (!cancelled) setExistingWorkspaces(Array.isArray(res?.workspaces) ? res.workspaces : []); })
      .catch(() => { if (!cancelled) setExistingWorkspaces([]); });
    return () => { cancelled = true; };
  }, [existingOpen, selectedHostId, selectedHostOnline]);

  useEffect(() => {
    if (!pickerOpen && !existingOpen) return;
    const onPointer = (event: PointerEvent) => {
      const node = event.target;
      if (!(node instanceof Node)) return;
      if (pickerOpen && !pickerRef.current?.contains(node) && !pickerButton.current?.contains(node)) {
        setPickerOpen(false);
      }
      if (existingOpen && !existingRef.current?.contains(node) && !existingBtn.current?.contains(node)) {
        setExistingOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const wasExisting = existingOpen;
      setPickerOpen(false);
      setExistingOpen(false);
      if (wasExisting) existingBtn.current?.focus();
      else pickerButton.current?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen, existingOpen]);

  const effectiveCwd = hostDir.trim() || (hostSupportsWorktree && hostWorktree ? "" : selectedHostDefaultCwd);

  async function submit() {
    if (submitting || !selectedHost || !selectedHostOnline) return;
    const promptText = text.trim();
    if (!promptText || !effectiveCwd || unknownKey) return;
    setSubmitting(true);
    try {
      const pref = loadComposerPreference(selectedHost.id);
      const fallback = pref?.provider ? null : fallbackProviderFromCatalog(selectedHost.modelCatalog);
      const provider = pref?.provider || fallback?.provider;
      const model = pref?.provider ? pref.modelId : fallback?.model;
      const modeId = pref?.provider ? pref.modeId : fallback?.modeId;
      const thinkingOptionId = pref?.provider ? pref.thinkingOptionId : fallback?.thinkingOptionId;
      const res = await createHostWorkspaceApi(selectedHost.id, {
        clientRequestId: pendingRequestId,
        mode: hostSupportsWorktree && hostWorktree ? "worktree" : "directory",
        cwd: effectiveCwd,
        intakeMode: "conversational_dispatch",
        ...(hostSupportsWorktree && hostWorktree && baseBranch ? { baseBranch } : {}),
        agent: {
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(modeId ? { modeId } : {}),
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
          initialPrompt: promptText,
        },
      });
      if (res.status === "created") {
        setText("");
        setPendingRequestId(createClientMessageId());
        if (res.conversationalPrompt === "unsupported_provider") {
          notify(message("entryPromptUnsupportedProvider"));
        } else if (res.conversationalPrompt === "disabled") {
          notify(message("entryPromptDisabled"));
        }
        onChanged();
        onOpenWorkspace?.(selectedHost.id, res.workspaceId, res.agentId);
      } else {
        setUnknownKey(res.idempotencyKey);
        notify(message("entryCreateUnknown"));
      }
    } catch (err) {
      if (!(err instanceof ApiError) || err.status === 0 || err.status >= 500) {
        setUnknownKey(`${selectedHost.id}:${pendingRequestId}`);
        notify(message("entryCreateUnknown"));
      } else {
        notify(err.displayText);
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  }

  const unavailableHint = !selectedHost
    ? t("entryNoHostsHint")
    : !selectedHostOnline
      ? t("entryHostOfflineHint", selectedHost.name)
      : null;
  const anchorLabel = selectedHost
    ? `${selectedHost.name} · ${t(selectedHostOnline ? "entryHostOnlineBadge" : "entryHostOfflineBadge")}`
    : t("noHosts");
  const placeholder = selectedHost
    ? t("entryHostPlaceholder", selectedHost.name)
    : t("entryNoHostsHint");
  const canSubmit = Boolean(selectedHost && selectedHostOnline && effectiveCwd && text.trim() && !unknownKey && !submitting);

  const dock = (
    <div className="entry-dock">
      <div className="entry-box">
        {pickerOpen && paseoHosts.length > 0 ? (
          <div ref={pickerRef} id={listboxId} className="entry-popover" role="listbox" aria-label={t("entryHostPicker")}>
            <div className="pop-section-label">{t("entryGroupHosts")}</div>
            {paseoHosts.map((host) => {
              const online = isHostOnline(host);
              return (
                <button
                  key={host.id}
                  type="button"
                  className="pop-row"
                  role="option"
                  aria-selected={selectedHost?.id === host.id}
                  onClick={() => {
                    setSelectedHostChoice(host.id);
                    writeStoredHostId(host.id);
                    setPickerOpen(false);
                    pickerButton.current?.focus();
                  }}
                >
                  <span className="entry-project-copy">
                    <strong>{host.name}</strong>
                    <span className="meta mono">{host.defaultChatCwd?.trim() || DEFAULT_CHAT_CWD_ALIAS}</span>
                  </span>
                  <Badge tone={online ? "success" : "neutral"}>
                    {online ? t("entryHostOnlineBadge") : t("entryHostOfflineBadge")}
                  </Badge>
                </button>
              );
            })}
          </div>
        ) : null}

        {existingOpen && selectedHost && selectedHostOnline ? (
          <div ref={existingRef} className="entry-popover entry-existing-pop" role="listbox" aria-label={t("entryExistingWorkspaces")}>
            <div className="pop-section-label">{t("entryExistingWorkspaces")} · {selectedHost.name}</div>
            {existingWorkspaces.length === 0 ? (
              <p className="meta ws-completion-empty">{t("entryNoExistingWorkspaces")}</p>
            ) : existingWorkspaces.map((ws) => (
              <button
                key={ws.id}
                type="button"
                className="pop-row"
                role="option"
                aria-selected={false}
                onClick={() => {
                  setExistingOpen(false);
                  onOpenWorkspace?.(selectedHost.id, ws.id);
                }}
              >
                <span className="entry-project-copy">
                  <strong>{ws.title || ws.name}</strong>
                  <span className="meta mono">{[ws.branch, t("workspaceAgentCount", ws.agentCount)].filter(Boolean).join(" · ")}</span>
                </span>
                {ws.runningCount > 0 ? <Badge tone="primary">{t("workspaceStatusRunning")}</Badge> : null}
              </button>
            ))}
          </div>
        ) : null}

        {unknownKey && selectedHost ? (
          <div className="ws-cross-provider-banner" role="status">
            <span>{t("entryCreateUnknown")}</span>
            <button type="button" className="linkish" onClick={() => { setUnknownKey(null); setExistingOpen(true); }}>
              {t("entryRefreshWorkspaces")}
            </button>
          </div>
        ) : null}

        <div className="entry-row">
          <input
            type="text"
            aria-label={placeholder}
            placeholder={placeholder}
            autoComplete="off"
            value={text}
            disabled={!selectedHost || !selectedHostOnline || submitting || Boolean(unknownKey)}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <Button type="button" size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            {submitting ? t("entryCreating") : t("entryCreateAndChat")}
          </Button>
        </div>

        <div className="entry-foot">
          <div className="entry-chips">
            <button
              ref={pickerButton}
              type="button"
              className={`anchor-chip ${selectedHost && selectedHostOnline ? "bound" : ""}`}
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              aria-controls={listboxId}
              disabled={paseoHosts.length === 0}
              onClick={() => setPickerOpen((open) => !open)}
            >
              <span>{anchorLabel}</span>
              <ChevronDown size={11} aria-hidden="true" />
            </button>

            {selectedHost && selectedHostOnline ? (
              <>
                <span className="entry-dir-chip">
                  <Folder size={12} aria-hidden="true" />
                  <input
                    type="text"
                    className="entry-dir-input mono"
                    list={dirListId}
                    aria-label={t("entryWorkspaceDirPlaceholder")}
                    placeholder={t("entryWorkspaceDirPlaceholder")}
                    value={hostDir}
                    onChange={(e) => {
                      setDirTouched(true);
                      setHostDir(e.target.value);
                    }}
                  />
                  <datalist id={dirListId}>
                    {dirSuggestions.map((dir) => <option key={dir} value={dir} />)}
                  </datalist>
                </span>
                {hostSupportsWorktree ? (
                  <>
                    <button
                      type="button"
                      className={`anchor-chip ${hostWorktree ? "wt-on" : ""}`}
                      aria-pressed={hostWorktree}
                      onClick={() => setHostWorktree((v) => !v)}
                    >
                      <GitBranch size={11} aria-hidden="true" />
                      <span>{hostWorktree ? t("entryWorktreeOn") : t("entryWorktreeOff")}</span>
                    </button>
                    {hostWorktree && branches.length > 0 ? (
                      <Select
                        size="sm"
                        className="entry-branch-select"
                        aria-label={t("entryBaseBranchLabel")}
                        value={baseBranch}
                        onChange={(e) => setBaseBranch(e.target.value)}
                      >
                        {branches.map((br) => <option key={br} value={br}>{br}</option>)}
                      </Select>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : unavailableHint ? (
              <span className="meta entry-hint" role="status">{unavailableHint}</span>
            ) : null}
          </div>

          <div className="entry-foot-actions">
            {selectedHost ? (
              <Button
                ref={existingBtn}
                type="button"
                size="sm"
                variant="ghost"
                disabled={!selectedHostOnline}
                onClick={() => setExistingOpen((open) => !open)}
              >
                {t("entryExistingWorkspaces")}
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="ghost" onClick={() => onOpenCreateTask()}>
              {t("entryFullForm")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
  return mainDockHost ? createPortal(dock, mainDockHost) : dock;
}
