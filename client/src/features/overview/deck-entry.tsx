import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Folder, GitBranch } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { WorkspaceSummaryDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { useTranslator } from "@/lib/language";
import { errorText } from "@/lib/labels";
import { message, wrapMessage } from "@/lib/messages";
import {
  createHostWorkspaceApi,
  fetchDirectorySuggestionsApi,
  fetchHostWorkspaces,
} from "@/features/workspace-controls/api";
import { loadComposerPreference } from "@/features/workspace-controls/composer-prefs";
import { useMainDockHost } from "@/features/shell/main-dock";
import { createClientMessageId } from "@/views/detail/sheet/stage-chat-receipts";
import { projectDriverState } from "./deck-capabilities";

type EntryTarget =
  | { kind: "project"; projectId: string }
  | { kind: "host"; connectionId: string };

export function DeckEntry({
  projects,
  connections,
  templates,
  onChanged,
  onOpenTask,
  onOpenCreateTask,
  onOpenWorkspace,
}: {
  projects: ProjectDto[];
  connections: ConnectionDto[];
  templates: WorkflowTemplateDto[];
  onChanged: () => void;
  onOpenTask: (id: string) => void;
  onOpenCreateTask: (projectId?: string) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
}) {
  const t = useTranslator();
  const mainDockHost = useMainDockHost();
  const activeProjects = useMemo(() => projects.filter((project) => !project.archivedAt), [projects]);
  const paseoHosts = useMemo(
    () => connections.filter((conn) => (conn.driverType ?? "paseo") === "paseo"),
    [connections],
  );
  const [target, setTarget] = useState<EntryTarget | null>(null);
  const defaultProject = activeProjects.find((p) => p.isDefault) ?? activeProjects[0] ?? null;
  const resolvedTarget: EntryTarget | null = target
    ? (target.kind === "project"
        ? (activeProjects.some((p) => p.id === target.projectId) ? target : defaultProject ? { kind: "project", projectId: defaultProject.id } : null)
        : (paseoHosts.some((h) => h.id === target.connectionId) ? target : defaultProject ? { kind: "project", projectId: defaultProject.id } : null))
    : (defaultProject ? { kind: "project", projectId: defaultProject.id } : paseoHosts[0] ? { kind: "host", connectionId: paseoHosts[0].id } : null);

  const selectedProject = resolvedTarget?.kind === "project"
    ? activeProjects.find((p) => p.id === resolvedTarget.projectId) ?? null
    : null;
  const selectedHost = resolvedTarget?.kind === "host"
    ? paseoHosts.find((h) => h.id === resolvedTarget.connectionId) ?? null
    : null;

  const [worktreeChoice, setWorktreeChoice] = useState<boolean | null>(null);
  const [hostDir, setHostDir] = useState("");
  const [dirSuggestions, setDirSuggestions] = useState<string[]>([]);
  const [hostWorktree, setHostWorktree] = useState(true);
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

  const driverState = projectDriverState(selectedProject, connections, templates);
  const effectiveWorktree = worktreeChoice ?? selectedProject?.worktreeEnabled !== false;
  const hostSupportsWorktree = selectedHost?.capabilities?.worktree === true;

  useEffect(() => {
    setWorktreeChoice(null);
  }, [selectedProject?.id]);

  const selectedHostId = selectedHost?.id ?? null;

  useEffect(() => {
    if (!selectedHostId) return;
    setUnknownKey(null);
    setHostDir("");
    setDirSuggestions([]);
    setBranches([]);
    setBaseBranch("");
    setExistingWorkspaces([]);
    setExistingOpen(false);
    setPendingRequestId(createClientMessageId());
    let cancelled = false;
    void fetchDirectorySuggestionsApi(selectedHostId, { query: "", includeDirectories: true, includeFiles: false, limit: 12 })
      .then((res) => {
        if (cancelled) return;
        const dirs = Array.isArray(res?.directories) ? res.directories : [];
        setDirSuggestions(dirs);
        setHostDir((prev) => (prev ? prev : (dirs[0] ?? "")));
      })
      .catch(() => { if (!cancelled) setDirSuggestions([]); });
    return () => { cancelled = true; };
  }, [selectedHostId]);

  useEffect(() => {
    if (!selectedHostId || !hostSupportsWorktree || !hostWorktree || !hostDir.trim()) {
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
  }, [selectedHostId, hostSupportsWorktree, hostWorktree, hostDir]);

  useEffect(() => {
    if (!existingOpen || !selectedHostId) return;
    let cancelled = false;
    void fetchHostWorkspaces(selectedHostId, undefined, 20)
      .then((res) => { if (!cancelled) setExistingWorkspaces(Array.isArray(res?.workspaces) ? res.workspaces : []); })
      .catch(() => { if (!cancelled) setExistingWorkspaces([]); });
    return () => { cancelled = true; };
  }, [existingOpen, selectedHostId]);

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

  function handleTextChange(value: string) {
    setText(value);
    const match = /^@([^\s]+)\s/.exec(value);
    if (!match) return;
    const needle = match[1]!.toLocaleLowerCase();
    const picked = activeProjects.find((project) => {
      const name = project.name.toLocaleLowerCase();
      return project.id.toLocaleLowerCase() === needle || name === needle || name.replace(/\s+/g, "-") === needle;
    });
    if (picked) {
      setTarget({ kind: "project", projectId: picked.id });
      setText(value.slice(match[0].length));
    }
  }

  async function submit() {
    if (submitting || !resolvedTarget) return;
    const promptText = text.trim();
    if (!promptText) return;

    if (resolvedTarget.kind === "host" && selectedHost) {
      if (!hostDir.trim() || unknownKey) return;
      setSubmitting(true);
      try {
        const pref = loadComposerPreference(selectedHost.id);
        const res = await createHostWorkspaceApi(selectedHost.id, {
          clientRequestId: pendingRequestId,
          mode: hostSupportsWorktree && hostWorktree ? "worktree" : "directory",
          cwd: hostDir.trim(),
          ...(hostSupportsWorktree && hostWorktree && baseBranch ? { baseBranch } : {}),
          agent: {
            ...(pref?.provider ? { provider: pref.provider } : {}),
            ...(pref?.modelId ? { model: pref.modelId } : {}),
            ...(pref?.modeId ? { modeId: pref.modeId } : {}),
            ...(pref?.thinkingOptionId ? { thinkingOptionId: pref.thinkingOptionId } : {}),
            initialPrompt: promptText,
          },
        });
        if (res.status === "created") {
          setText("");
          setPendingRequestId(createClientMessageId());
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
      return;
    }

    if (!selectedProject) return;
    setSubmitting(true);
    try {
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId: selectedProject.id,
          title: promptText,
          description: "",
          acceptanceCriteria: "",
          nextAction: "",
          priority: "none",
          taskTypeId: null,
          worktreeEnabled: driverState.supportsWorktree ? effectiveWorktree : null,
          worktreeBase: null,
        }),
      });
      const taskId = created.task.id;
      setText("");
      onChanged();
      try {
        await api.request(`/api/tasks/${taskId}/start`, { method: "POST", body: "{}" });
      } catch (err) {
        notify(wrapMessage("taskCreatedWithoutStarting", err instanceof ApiError ? err.displayText : errorText(err)));
      }
      onOpenTask(taskId);
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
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

  let hiddenHint: string | null = null;
  if (selectedProject && !driverState.supportsWorktree) {
    if (driverState.driver === "webhook") hiddenHint = t("entryWebhookHint");
    else if (!driverState.connection) hiddenHint = t("entryNoDriverHint");
    else if (selectedProject.worktreeEnabled === false) hiddenHint = t("entryNoWorktreeHint");
    else if (!driverState.templateAllowsWorktree) hiddenHint = t("entryTemplateNoWorktreeHint");
    else hiddenHint = t("entryDriverNoWorktreeHint");
  }

  const anchorLabel = selectedHost
    ? `${selectedHost.name} · ${t("entryHostChipSuffix")}`
    : selectedProject ? `@${selectedProject.name}` : t("driverUnknown");
  const placeholder = selectedHost ? t("entryHostPlaceholder", selectedHost.name) : t("entryPlaceholder");
  const canSubmit = resolvedTarget?.kind === "host"
    ? Boolean(selectedHost && hostDir.trim() && text.trim() && !unknownKey && !submitting)
    : Boolean(selectedProject && text.trim() && !submitting);

  const dock = (
    <div className="entry-dock">
      <div className="entry-box">
        {pickerOpen ? (
          <div ref={pickerRef} id={listboxId} className="entry-popover" role="listbox" aria-label={t("entryProjectPicker")}>
            <div className="pop-section-label">{t("entryGroupProjects")}</div>
            {activeProjects.map((project) => {
              const state = projectDriverState(project, connections, templates);
              const badge = state.driver === "webhook"
                ? t("driverWebhook")
                : state.supportsWorktree ? t("entryWorktreeReady") : t("entryAutoRouteBadge");
              return (
                <button
                  key={project.id}
                  type="button"
                  className="pop-row"
                  role="option"
                  aria-selected={selectedProject?.id === project.id}
                  onClick={() => {
                    setTarget({ kind: "project", projectId: project.id });
                    setPickerOpen(false);
                    pickerButton.current?.focus();
                  }}
                >
                  <span className="entry-project-copy">
                    <strong>{project.name}</strong>
                    <span className="meta">{project.summary || t("noSummary")}</span>
                  </span>
                  <Badge tone={state.supportsWorktree ? "success" : "neutral"}>{badge}</Badge>
                </button>
              );
            })}
            {paseoHosts.length > 0 ? (
              <>
                <div className="pop-section-label entry-pop-divider">{t("entryGroupHosts")}</div>
                {paseoHosts.map((host) => (
                  <button
                    key={host.id}
                    type="button"
                    className="pop-row"
                    role="option"
                    aria-selected={selectedHost?.id === host.id}
                    onClick={() => {
                      setTarget({ kind: "host", connectionId: host.id });
                      setPickerOpen(false);
                      pickerButton.current?.focus();
                    }}
                  >
                    <span className="entry-project-copy">
                      <strong>{host.name}</strong>
                      <span className="meta mono">{host.place}</span>
                    </span>
                    <Badge tone={host.freshness === "live" ? "success" : "neutral"}>
                      {host.freshness === "live" ? t("entryHostOnlineBadge") : t("entryHostOfflineBadge")}
                    </Badge>
                  </button>
                ))}
              </>
            ) : null}
          </div>
        ) : null}

        {existingOpen && selectedHost ? (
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
            disabled={!resolvedTarget || submitting || Boolean(unknownKey)}
            onChange={(event) => handleTextChange(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <Button type="button" size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            {submitting ? t("entryCreating") : selectedHost ? t("entryCreateAndChat") : t("entrySend")}
          </Button>
        </div>

        <div className="entry-foot">
          <div className="entry-chips">
            <button
              ref={pickerButton}
              type="button"
              className={`anchor-chip ${selectedHost || (selectedProject && !selectedProject.isDefault) ? "bound" : ""}`}
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              aria-controls={listboxId}
              disabled={!resolvedTarget}
              onClick={() => setPickerOpen((open) => !open)}
            >
              <span>{anchorLabel}</span>
              <ChevronDown size={11} aria-hidden="true" />
            </button>

            {selectedHost ? (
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
                    onChange={(e) => setHostDir(e.target.value)}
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
            ) : driverState.supportsWorktree ? (
              <button
                type="button"
                className={`anchor-chip ${effectiveWorktree ? "wt-on" : ""}`}
                aria-pressed={effectiveWorktree}
                onClick={() => setWorktreeChoice(!effectiveWorktree)}
              >
                {effectiveWorktree ? t("entryWorktreeOn") : t("entryWorktreeOff")}
              </button>
            ) : hiddenHint ? (
              <span className="meta entry-hint">{hiddenHint}</span>
            ) : null}
          </div>

          {selectedHost ? (
            <Button
              ref={existingBtn}
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setExistingOpen((open) => !open)}
            >
              {t("entryExistingWorkspaces")}
            </Button>
          ) : (
            <Button type="button" size="sm" variant="ghost" disabled={!selectedProject} onClick={() => onOpenCreateTask(selectedProject?.id)}>
              {t("entryFullForm")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
  return mainDockHost ? createPortal(dock, mainDockHost) : dock;
}
