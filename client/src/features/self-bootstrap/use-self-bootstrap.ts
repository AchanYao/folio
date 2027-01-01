import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { resolveProjectExecutionMode } from "@/lib/dispatch-settings";
import { errorText } from "@/lib/labels";
import { useLanguage } from "@/lib/language";
import { message, type DisplayText } from "@/lib/messages";
import type { View } from "@/lib/page-route";
import { useAppearance } from "@/lib/theme";
import {
  buildSelfBootstrapDescription,
  buildSelfBootstrapTitle,
  collectPageContext,
  type PageContextSnapshot,
  type PickedElementDescriptor,
} from "./collector";

export type SelfBootstrapController = {
  open: boolean;
  visible: boolean;
  picking: boolean;
  pageContext: PageContextSnapshot;
  pickedTarget: PickedElementDescriptor | null;
  note: string;
  setNote: (value: string) => void;
  projectId: string;
  setProjectId: (value: string) => void;
  startImmediately: boolean;
  setStartImmediately: (value: boolean) => void;
  canStart: boolean;
  activeProjects: ProjectDto[];
  submitting: boolean;
  error: DisplayText | null;
  createdTaskId: string | null;
  focusSeq: number;
  openSlip: () => void;
  closeSlip: () => void;
  dismissCreatedTask: () => void;
  toggleSlip: () => void;
  startPicking: () => void;
  cancelPicking: () => void;
  handlePick: (descriptor: PickedElementDescriptor) => void;
  clearTarget: () => void;
  submit: () => Promise<void>;
  retryStart: () => Promise<void>;
};

function hasBlockingModal(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(
    '[aria-modal="true"], .dialog-content[role="dialog"], .dialog-overlay, .sc-backdrop, .sc-pane[data-open="true"]',
  ));
}

export function useSelfBootstrap({
  view,
  routeKey = "",
  projects,
  dispatchEnabled,
  externalModalOpen,
  onTaskCreated,
  onOpenTask,
}: {
  view: View;
  routeKey?: string;
  projects: readonly ProjectDto[];
  dispatchEnabled: boolean;
  externalModalOpen: boolean;
  onTaskCreated?: () => void;
  onOpenTask?: (taskId: string) => void;
}): SelfBootstrapController {
  const language = useLanguage();
  const appearance = useAppearance();
  const activeProjects = useMemo(() => projects.filter((project) => !project.archivedAt), [projects]);

  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickedTarget, setPickedTarget] = useState<PickedElementDescriptor | null>(null);
  const [note, setNote] = useState("");
  const [projectId, setProjectId] = useState("");
  const [startImmediately, setStartImmediately] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const [createdTaskId, setCreatedTaskId] = useState<string | null>(null);
  const [focusSeq, setFocusSeq] = useState(0);
  const [viewportTick, setViewportTick] = useState(0);
  const [ariaModalYield, setAriaModalYield] = useState(false);
  const submittingRef = useRef(false);

  const selectedProject = useMemo(
    () => activeProjects.find((project) => project.id === projectId)
      ?? activeProjects.find((project) => project.isDefault)
      ?? activeProjects[0]
      ?? null,
    [activeProjects, projectId],
  );

  useEffect(() => {
    if (!open) return;
    const onResize = () => setViewportTick((value) => value + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  // Observe true modal dialogs (including Radix Dialog without aria-modal) and SideChat overlay (ignores ManagePopover / HostsPopover).
  useEffect(() => {
    if (!open) {
      setAriaModalYield(false);
      return;
    }
    const syncModal = () => {
      const blocked = externalModalOpen || hasBlockingModal();
      setAriaModalYield(blocked);
      if (blocked) setPicking(false);
    };
    syncModal();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(syncModal);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-modal", "role", "class", "data-open"],
    });
    return () => observer.disconnect();
  }, [open, externalModalOpen]);

  const yielded = externalModalOpen || ariaModalYield;
  const visible = open && !yielded;

  const pageContext = useMemo(
    () => {
      void viewportTick;
      void routeKey;
      return collectPageContext({
        view,
        style: appearance.style,
        theme: appearance.theme,
        mode: appearance.mode,
        language,
      });
    },
    [view, routeKey, appearance.style, appearance.theme, appearance.mode, language, viewportTick],
  );

  const canStart = useMemo(() => {
    if (!selectedProject) return false;
    return resolveProjectExecutionMode(selectedProject, dispatchEnabled, selectedProject.defaultTemplateId ?? null).kind !== "unset";
  }, [selectedProject, dispatchEnabled]);

  const openSlip = useCallback(() => {
    setOpen(true);
    setPicking(false);
    setError(null);
    setFocusSeq((value) => value + 1);
  }, []);

  const closeSlip = useCallback(() => {
    setOpen(false);
    setPicking(false);
    setError(null);
    setCreatedTaskId(null);
  }, []);

  const dismissCreatedTask = useCallback(() => {
    setNote("");
    setPickedTarget(null);
    setCreatedTaskId(null);
    setStartImmediately(false);
    setError(null);
    setOpen(false);
  }, []);

  const toggleSlip = useCallback(() => {
    setOpen((wasOpen) => {
      if (wasOpen) {
        setPicking(false);
        setError(null);
        setCreatedTaskId(null);
        return false;
      }
      setPicking(false);
      setError(null);
      setFocusSeq((value) => value + 1);
      return true;
    });
  }, []);

  const startPicking = useCallback(() => {
    setPicking(true);
    setError(null);
  }, []);

  const cancelPicking = useCallback(() => {
    setPicking(false);
    setFocusSeq((value) => value + 1);
  }, []);

  const handlePick = useCallback((descriptor: PickedElementDescriptor) => {
    setPickedTarget(descriptor);
    setPicking(false);
    setFocusSeq((value) => value + 1);
  }, []);

  const clearTarget = useCallback(() => {
    setPickedTarget(null);
  }, []);

  const submit = useCallback(async () => {
    if (submittingRef.current || createdTaskId !== null || !selectedProject) return;
    const trimmed = note.trim();
    if (!trimmed) {
      setError(message("bootstrapNoteRequired"));
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const freshPage = collectPageContext({
        view,
        style: appearance.style,
        theme: appearance.theme,
        mode: appearance.mode,
        language,
      });
      const taskTitle = buildSelfBootstrapTitle(trimmed, freshPage, language);
      const description = buildSelfBootstrapDescription({
        note: trimmed,
        page: freshPage,
        target: pickedTarget,
        language,
      });
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId: selectedProject.id,
          title: taskTitle,
          description,
          ...(selectedProject.defaultTemplateId ? { templateId: selectedProject.defaultTemplateId } : {}),
        }),
      });
      const taskId = created.task.id;

      if (startImmediately && canStart) {
        try {
          await api.request(`/api/tasks/${encodeURIComponent(taskId)}/start`, {
            method: "POST",
            body: JSON.stringify({}),
          });
        } catch (startErr: unknown) {
          setCreatedTaskId(taskId);
          setError(errorText(startErr));
          onTaskCreated?.();
          return;
        }
      }

      setNote("");
      setPickedTarget(null);
      setCreatedTaskId(null);
      setStartImmediately(false);
      setOpen(false);
      onTaskCreated?.();
      notify(message("bootstrapTaskCreated"), onOpenTask ? {
        label: message("bootstrapOpenTask"),
        onClick: () => onOpenTask(taskId),
      } : undefined);
    } catch (err: unknown) {
      setError(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [
    appearance.mode,
    appearance.style,
    appearance.theme,
    canStart,
    createdTaskId,
    language,
    note,
    onOpenTask,
    onTaskCreated,
    pickedTarget,
    selectedProject,
    startImmediately,
    view,
  ]);

  const retryStart = useCallback(async () => {
    if (submittingRef.current || !createdTaskId) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const taskId = createdTaskId;
    try {
      await api.request(`/api/tasks/${encodeURIComponent(taskId)}/start`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setNote("");
      setPickedTarget(null);
      setCreatedTaskId(null);
      setStartImmediately(false);
      setOpen(false);
      onTaskCreated?.();
      notify(message("bootstrapTaskCreated"), onOpenTask ? {
        label: message("bootstrapOpenTask"),
        onClick: () => onOpenTask(taskId),
      } : undefined);
    } catch (err: unknown) {
      setError(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [createdTaskId, onOpenTask, onTaskCreated]);

  return {
    open,
    visible,
    picking: visible && picking,
    pageContext,
    pickedTarget,
    note,
    setNote,
    projectId: selectedProject?.id ?? "",
    setProjectId,
    startImmediately,
    setStartImmediately,
    canStart,
    activeProjects,
    submitting,
    error,
    createdTaskId,
    focusSeq,
    openSlip,
    closeSlip,
    dismissCreatedTask,
    toggleSlip,
    startPicking,
    cancelPicking,
    handlePick,
    clearTarget,
    submit,
    retryStart,
  };
}
