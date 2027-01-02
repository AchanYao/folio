import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry } from "@shared/dto/stage-chat";
import type { CloseTaskResult, ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { WorkspaceAgentItemDto } from "@shared/dto/workspace-controls";
import { notify } from "@/components/ui/feedback";
import { defaultProjectForSession, PROMOTE_TITLE_MAX_LENGTH } from "@/features/hosts/promote-session";
import { ApiError, api } from "@/lib/api";
import { resolveProjectExecutionMode } from "@/lib/dispatch-settings";
import { errorText } from "@/lib/labels";
import { useLanguage } from "@/lib/language";
import { message, translate, type DisplayText } from "@/lib/messages";
import { buildCrystallizeDescription, evaluateModeAEligibility, type ModeAEligibility } from "./mode-eligibility";

export const CRYSTALLIZE_UNDO_SECONDS = 30;

export type CrystallizeMode = "adopt" | "detach";

export type CrystallizeUndoState = {
  taskId: string;
  taskTitle: string;
  projectName: string;
  mode: CrystallizeMode;
  expectedRunId: string | null;
  associationId: string | null;
  agentId: string;
  remainingSec: number;
  labelSyncWarning: string | null;
  startedModeB: boolean;
};

export type CrystallizePartialRecovery =
  | { kind: "mode_a_unknown"; taskId: string; projectName: string; error: DisplayText }
  | { kind: "mode_b_start_failed"; taskId: string; projectName: string; associationId: string | null; error: DisplayText };

export type CrystallizeAgentNotice = {
  agentId: string;
  taskId: string;
  error: DisplayText;
};

export type CrystallizeController = {
  canTrigger: boolean;
  open: boolean;
  toggleOpen: () => void;
  close: () => void;
  title: string;
  setTitle: (value: string) => void;
  projectId: string;
  setProjectId: (value: string) => void;
  templateId: string;
  setTemplateId: (value: string) => void;
  preferredMode: CrystallizeMode;
  setPreferredMode: (value: CrystallizeMode) => void;
  effectiveMode: CrystallizeMode;
  startImmediately: boolean;
  setStartImmediately: (value: boolean) => void;
  canStartModeB: boolean;
  activeProjects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  eligibility: ModeAEligibility;
  submitting: boolean;
  error: DisplayText | null;
  partialRecovery: CrystallizePartialRecovery | null;
  confirm: () => Promise<void>;
  retryStartModeB: () => Promise<void>;
  undoState: CrystallizeUndoState | null;
  undoing: boolean;
  undoConflict: CrystallizeAgentNotice | null;
  dismissUndoConflict: () => void;
  remoteRunningNotice: CrystallizeAgentNotice | null;
  dismissRemoteRunningNotice: () => void;
  executeUndo: () => Promise<void>;
};

function defaultTitleForAgent(agent: WorkspaceAgentItemDto | null, workspaceTitle: string): string {
  const raw = agent?.title?.trim() || workspaceTitle.trim() || agent?.id || "";
  return raw.length > PROMOTE_TITLE_MAX_LENGTH ? raw.slice(0, PROMOTE_TITLE_MAX_LENGTH) : raw;
}

export function useCrystallize({
  connectionId,
  connectionName,
  workspaceId,
  workspaceTitle,
  workspaceDirectory,
  hostOnline,
  archived,
  agent,
  entries,
  projects,
  templates,
  dispatchEnabled,
  onRefreshChat,
  onTaskChanged,
}: {
  connectionId: string;
  connectionName: string;
  workspaceId: string;
  workspaceTitle: string;
  workspaceDirectory: string | null;
  hostOnline: boolean;
  archived: boolean;
  agent: WorkspaceAgentItemDto | null;
  entries: readonly ChatEntry[];
  projects: readonly ProjectDto[];
  templates: readonly WorkflowTemplateDto[];
  dispatchEnabled: boolean;
  onRefreshChat: () => void;
  onTaskChanged?: () => void;
}): CrystallizeController {
  const language = useLanguage();
  const activeProjects = useMemo(() => projects.filter((project) => !project.archivedAt), [projects]);
  const scopeKey = `${connectionId}:${workspaceId}:${agent?.id ?? ""}`;

  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [preferredMode, setPreferredMode] = useState<CrystallizeMode>("adopt");
  const [startImmediately, setStartImmediately] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const [partialRecovery, setPartialRecovery] = useState<CrystallizePartialRecovery | null>(null);
  const [undoState, setUndoState] = useState<CrystallizeUndoState | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoConflict, setUndoConflict] = useState<CrystallizeAgentNotice | null>(null);
  const [remoteRunningNotice, setRemoteRunningNotice] = useState<CrystallizeAgentNotice | null>(null);

  const submittingRef = useRef(false);
  const undoingRef = useRef(false);
  const scopeGenRef = useRef(0);
  const userPickedTemplateRef = useRef(false);
  const prevScopeRef = useRef(scopeKey);

  // Invalidate in-flight async work on unmount.
  useEffect(() => () => {
    scopeGenRef.current += 1;
    submittingRef.current = false;
    undoingRef.current = false;
  }, []);

  // Reset ephemeral state, invalidate in-flight requests, and cancel timer on session/workspace switch.
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    scopeGenRef.current += 1;
    submittingRef.current = false;
    undoingRef.current = false;
    userPickedTemplateRef.current = false;
    setSubmitting(false);
    setUndoing(false);
    setOpen(false);
    setError(null);
    setPartialRecovery(null);
    setUndoState(null);
    setUndoConflict(null);
    setRemoteRunningNotice(null);
    setStartImmediately(false);
  }, [scopeKey]);

  const undoActive = undoState !== null && !undoing;
  useEffect(() => {
    if (!undoActive) return;
    const interval = window.setInterval(() => {
      setUndoState((current) => {
        if (!current) return null;
        if (current.remainingSec <= 1) return null;
        return { ...current, remainingSec: current.remainingSec - 1 };
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [undoActive]);

  const managedOwner = agent?.managedTask ?? null;
  const convertedOwner = managedOwner ?? agent?.boundTask ?? null;
  const canTrigger = Boolean(
    agent
    && hostOnline
    && !archived
    && convertedOwner === null
    && !agent.labels?.["folio.task_id"]?.trim()
    && activeProjects.length > 0,
  );

  const selectedProject = useMemo(
    () => activeProjects.find((item) => item.id === projectId) ?? activeProjects[0] ?? null,
    [activeProjects, projectId],
  );
  const selectedTemplate = useMemo(
    () => templates.find((item) => item.id === templateId) ?? null,
    [templates, templateId],
  );

  const eligibility = useMemo(
    () => evaluateModeAEligibility({
      connectionId,
      agent,
      project: selectedProject,
      template: selectedTemplate,
    }),
    [connectionId, agent, selectedProject, selectedTemplate],
  );

  const effectiveMode: CrystallizeMode = eligibility.eligible ? preferredMode : "detach";
  const canStartModeB = useMemo(() => {
    if (!selectedProject) return false;
    return resolveProjectExecutionMode(selectedProject, dispatchEnabled, templateId || null).kind !== "unset";
  }, [selectedProject, dispatchEnabled, templateId]);

  const initializeDraft = useCallback(() => {
    const cwd = agent?.cwd || workspaceDirectory || "";
    const defaultProj = defaultProjectForSession(activeProjects, connectionId, cwd);
    const nextProjectId = defaultProj?.id ?? "";
    const nextTemplateId = defaultProj?.defaultTemplateId && templates.some((item) => item.id === defaultProj.defaultTemplateId)
      ? defaultProj.defaultTemplateId
      : templates[0]?.id ?? "";
    userPickedTemplateRef.current = false;
    setProjectId(nextProjectId);
    setTemplateId(nextTemplateId);
    setTitle(defaultTitleForAgent(agent, workspaceTitle));
    setPreferredMode("adopt");
    setStartImmediately(false);
    setError(null);
    setPartialRecovery(null);
  }, [activeProjects, agent, connectionId, templates, workspaceDirectory, workspaceTitle]);

  // Backfill templateId when /api/templates finishes loading after preview bar is already open.
  useEffect(() => {
    if (!open || templateId || userPickedTemplateRef.current || templates.length === 0) return;
    const preferred = selectedProject?.defaultTemplateId && templates.some((item) => item.id === selectedProject.defaultTemplateId)
      ? selectedProject.defaultTemplateId
      : templates[0]?.id ?? "";
    if (preferred) setTemplateId(preferred);
  }, [open, templateId, templates, selectedProject?.defaultTemplateId]);

  const handleProjectChange = useCallback((nextId: string) => {
    setProjectId(nextId);
    userPickedTemplateRef.current = false;
    const proj = activeProjects.find((item) => item.id === nextId);
    if (proj?.defaultTemplateId && templates.some((item) => item.id === proj.defaultTemplateId)) {
      setTemplateId(proj.defaultTemplateId);
    }
    setError(null);
  }, [activeProjects, templates]);

  const handleTemplateChange = useCallback((nextId: string) => {
    userPickedTemplateRef.current = true;
    setTemplateId(nextId);
  }, []);

  const toggleOpen = useCallback(() => {
    setOpen((wasOpen) => {
      if (!wasOpen) initializeDraft();
      return !wasOpen;
    });
  }, [initializeDraft]);

  const close = useCallback(() => {
    setOpen(false);
    setError(null);
  }, []);

  const confirm = useCallback(async () => {
    if (submittingRef.current || partialRecovery !== null || !agent || !selectedProject) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError(message("crystallizeTitleRequired"));
      return;
    }
    const gen = scopeGenRef.current;
    const targetProjectName = selectedProject.name;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    setPartialRecovery(null);
    setUndoConflict(null);
    setRemoteRunningNotice(null);

    const description = buildCrystallizeDescription({
      connectionName,
      agent,
      entries,
      language,
    });

    try {
      if (effectiveMode === "adopt" && eligibility.eligible && selectedTemplate) {
        const created = await api.request<{ task: TaskDto }>("/api/tasks", {
          method: "POST",
          body: JSON.stringify({
            projectId: selectedProject.id,
            title: trimmedTitle,
            description,
            templateId: selectedTemplate.id,
          }),
        });
        const taskId = created.task.id;
        try {
          const attached = await api.request<{
            task: TaskDto;
            run: { id: string };
            labelSync?: { synced: boolean; error?: string };
          }>(`/api/tasks/${encodeURIComponent(taskId)}/attach-session`, {
            method: "POST",
            body: JSON.stringify({
              connectionId,
              agentId: agent.id,
              workspaceId,
              templateId: selectedTemplate.id,
              mode: "adopt",
              worktreeEnabled: eligibility.worktreeEnabled,
            }),
          });
          if (scopeGenRef.current !== gen) return;
          setOpen(false);
          setUndoState({
            taskId: attached.task.id,
            taskTitle: attached.task.title,
            projectName: attached.task.projectName || targetProjectName,
            mode: "adopt",
            expectedRunId: attached.run.id,
            associationId: null,
            agentId: agent.id,
            remainingSec: CRYSTALLIZE_UNDO_SECONDS,
            labelSyncWarning: attached.labelSync?.synced === false
              ? (attached.labelSync.error || translate(language, "crystallizeLabelSyncWarn"))
              : null,
            startedModeB: false,
          });
          onRefreshChat();
          onTaskChanged?.();
        } catch (attachErr: unknown) {
          const confirmedClientReject = attachErr instanceof ApiError
            && attachErr.status >= 400
            && attachErr.status < 500
            && attachErr.status !== 408;
          if (confirmedClientReject) {
            await api.request(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" }).catch(() => undefined);
            if (scopeGenRef.current !== gen) return;
            setError(errorText(attachErr));
          } else {
            if (scopeGenRef.current !== gen) return;
            setPartialRecovery({
              kind: "mode_a_unknown",
              taskId,
              projectName: targetProjectName,
              error: errorText(attachErr),
            });
            onRefreshChat();
            onTaskChanged?.();
          }
        }
        return;
      }

      // Mode B: create independent task (+ best-effort association + optional /start)
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId: selectedProject.id,
          title: trimmedTitle,
          description,
          ...(templateId ? { templateId } : {}),
        }),
      });
      const taskId = created.task.id;
      let associationId: string | null = null;
      try {
        const assoc = await api.request<{ association?: { id: string } }>(`/api/tasks/${encodeURIComponent(taskId)}/associations`, {
          method: "POST",
          body: JSON.stringify({ connectionId, agentId: agent.id }),
        });
        associationId = assoc.association?.id ?? null;
      } catch {
        // Best-effort provenance association; never blocks task creation.
      }

      let expectedRunId: string | null = null;
      let started = false;
      if (startImmediately && canStartModeB) {
        try {
          const startedRes = await api.request<{ task: TaskDto }>(`/api/tasks/${encodeURIComponent(taskId)}/start`, {
            method: "POST",
            body: JSON.stringify({}),
          });
          expectedRunId = startedRes.task.currentRunId ?? null;
          started = true;
        } catch (startErr: unknown) {
          if (scopeGenRef.current !== gen) return;
          setPartialRecovery({
            kind: "mode_b_start_failed",
            taskId,
            projectName: created.task.projectName || targetProjectName,
            associationId,
            error: errorText(startErr),
          });
          onTaskChanged?.();
          return;
        }
      }

      if (scopeGenRef.current !== gen) return;
      setOpen(false);
      setUndoState({
        taskId,
        taskTitle: created.task.title,
        projectName: created.task.projectName || targetProjectName,
        mode: "detach",
        expectedRunId,
        associationId,
        agentId: agent.id,
        remainingSec: CRYSTALLIZE_UNDO_SECONDS,
        labelSyncWarning: null,
        startedModeB: started,
      });
      onTaskChanged?.();
    } catch (err: unknown) {
      if (scopeGenRef.current !== gen) return;
      setError(errorText(err));
    } finally {
      if (scopeGenRef.current === gen) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [
    agent,
    canStartModeB,
    connectionId,
    connectionName,
    effectiveMode,
    eligibility,
    entries,
    language,
    onRefreshChat,
    onTaskChanged,
    partialRecovery,
    selectedProject,
    selectedTemplate,
    startImmediately,
    templateId,
    title,
    workspaceId,
  ]);

  const retryStartModeB = useCallback(async () => {
    if (submittingRef.current || !agent || partialRecovery?.kind !== "mode_b_start_failed") return;
    const gen = scopeGenRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const { taskId, associationId, projectName } = partialRecovery;
    try {
      const startedRes = await api.request<{ task: TaskDto }>(`/api/tasks/${encodeURIComponent(taskId)}/start`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (scopeGenRef.current !== gen) return;
      setPartialRecovery(null);
      setOpen(false);
      setUndoState({
        taskId,
        taskTitle: startedRes.task.title,
        projectName: startedRes.task.projectName || projectName,
        mode: "detach",
        expectedRunId: startedRes.task.currentRunId ?? null,
        associationId,
        agentId: agent.id,
        remainingSec: CRYSTALLIZE_UNDO_SECONDS,
        labelSyncWarning: null,
        startedModeB: true,
      });
      onTaskChanged?.();
    } catch (err: unknown) {
      if (scopeGenRef.current !== gen) return;
      setPartialRecovery({
        kind: "mode_b_start_failed",
        taskId,
        projectName,
        associationId,
        error: errorText(err),
      });
    } finally {
      if (scopeGenRef.current === gen) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [agent, onTaskChanged, partialRecovery]);

  const executeUndo = useCallback(async () => {
    if (undoingRef.current || !undoState) return;
    const gen = scopeGenRef.current;
    undoingRef.current = true;
    setUndoing(true);
    const snapshot = undoState;
    try {
      const closed = await api.request<CloseTaskResult>(`/api/tasks/${encodeURIComponent(snapshot.taskId)}/close`, {
        method: "POST",
        body: JSON.stringify({
          reason: translate(language, "crystallizeUndoCloseReason"),
          expectedRunId: snapshot.expectedRunId,
        }),
      });
      if (snapshot.mode === "detach" && snapshot.associationId) {
        await api.request(
          `/api/tasks/${encodeURIComponent(snapshot.taskId)}/associations/${encodeURIComponent(snapshot.associationId)}`,
          { method: "DELETE" },
        ).catch(() => undefined);
      }
      if (scopeGenRef.current !== gen) return;
      setUndoState(null);
      onRefreshChat();
      onTaskChanged?.();
      if (snapshot.mode === "detach" && closed.remoteNotice?.hadActiveAgent) {
        setRemoteRunningNotice({
          agentId: snapshot.agentId,
          taskId: snapshot.taskId,
          error: message("crystallizeUndoRemoteRunning"),
        });
      } else {
        notify(message("crystallizeUndoDone"));
      }
    } catch (err: unknown) {
      if (scopeGenRef.current !== gen) return;
      if (
        err instanceof ApiError
        && err.status === 409
        && (err.code === "stale_run" || err.code === "already_done" || err.code === "already_closed")
      ) {
        setUndoState(null);
        setUndoConflict({ agentId: snapshot.agentId, taskId: snapshot.taskId, error: message("crystallizeUndoConflict") });
      } else {
        notify(err instanceof ApiError ? err.displayText : errorText(err));
      }
    } finally {
      if (scopeGenRef.current === gen) {
        undoingRef.current = false;
        setUndoing(false);
      }
    }
  }, [language, onRefreshChat, onTaskChanged, undoState]);

  return {
    canTrigger,
    open,
    toggleOpen,
    close,
    title,
    setTitle,
    projectId: selectedProject?.id ?? "",
    setProjectId: handleProjectChange,
    templateId,
    setTemplateId: handleTemplateChange,
    preferredMode,
    setPreferredMode,
    effectiveMode,
    startImmediately,
    setStartImmediately,
    canStartModeB,
    activeProjects,
    templates: [...templates],
    eligibility,
    submitting,
    error,
    partialRecovery,
    confirm,
    retryStartModeB,
    undoState,
    undoing,
    undoConflict,
    dismissUndoConflict: () => setUndoConflict(null),
    remoteRunningNotice,
    dismissRemoteRunningNotice: () => setRemoteRunningNotice(null),
    executeUndo,
  };
}
