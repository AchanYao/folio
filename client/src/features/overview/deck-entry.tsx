import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { useTranslator } from "@/lib/language";
import { errorText } from "@/lib/labels";
import { wrapMessage } from "@/lib/messages";
import { projectDriverState } from "./deck-capabilities";

export function DeckEntry({
  projects,
  connections,
  templates,
  onChanged,
  onOpenTask,
  onOpenCreateTask,
}: {
  projects: ProjectDto[];
  connections: ConnectionDto[];
  templates: WorkflowTemplateDto[];
  onChanged: () => void;
  onOpenTask: (id: string) => void;
  onOpenCreateTask: (projectId?: string) => void;
}) {
  const t = useTranslator();
  const activeProjects = projects.filter((project) => !project.archivedAt);
  const [projectId, setProjectId] = useState("");
  const selected = activeProjects.find((project) => project.id === projectId)
    ?? activeProjects.find((project) => project.isDefault)
    ?? activeProjects[0]
    ?? null;
  const [worktreeChoice, setWorktreeChoice] = useState<boolean | null>(null);
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const pickerButton = useRef<HTMLButtonElement | null>(null);
  const listboxId = useId();
  const driverState = projectDriverState(selected, connections, templates);
  const effectiveWorktree = worktreeChoice ?? selected?.worktreeEnabled !== false;

  useEffect(() => {
    setWorktreeChoice(null);
  }, [selected?.id]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (pickerRef.current?.contains(target) || pickerButton.current?.contains(target)) return;
      setPickerOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setPickerOpen(false);
      pickerButton.current?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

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
      setProjectId(picked.id);
      setText(value.slice(match[0].length));
    }
  }

  async function submit() {
    if (submitting || !selected) return;
    const title = text.trim();
    if (!title) return;
    setSubmitting(true);
    try {
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId: selected.id,
          title,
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
  if (selected && !driverState.supportsWorktree) {
    if (driverState.driver === "webhook") hiddenHint = t("entryWebhookHint");
    else if (!driverState.connection) hiddenHint = t("entryNoDriverHint");
    else if (selected.worktreeEnabled === false) hiddenHint = t("entryNoWorktreeHint");
    else if (!driverState.templateAllowsWorktree) hiddenHint = t("entryTemplateNoWorktreeHint");
    else hiddenHint = t("entryDriverNoWorktreeHint");
  }

  return (
    <div className="entry-dock">
      <div className="entry-box">
        {pickerOpen ? (
          <div ref={pickerRef} id={listboxId} className="entry-popover" role="listbox" aria-label={t("entryProjectPicker")}>
            <div className="pop-section-label">{t("entryProjectPicker")}</div>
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
                  aria-selected={selected?.id === project.id}
                  onClick={() => { setProjectId(project.id); setPickerOpen(false); pickerButton.current?.focus(); }}
                >
                  <span className="entry-project-copy">
                    <strong>{project.name}</strong>
                    <span className="meta">{project.summary || t("noSummary")}</span>
                  </span>
                  <Badge tone={state.supportsWorktree ? "success" : "neutral"}>{badge}</Badge>
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="entry-row">
          <input
            type="text"
            aria-label={t("entryPlaceholder")}
            placeholder={t("entryPlaceholder")}
            autoComplete="off"
            value={text}
            disabled={!selected || submitting}
            onChange={(event) => handleTextChange(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <Button type="button" size="sm" disabled={!selected || submitting || text.trim().length === 0} onClick={() => void submit()}>
            {submitting ? t("entryCreating") : t("entrySend")}
          </Button>
        </div>
        <div className="entry-foot">
          <div className="entry-chips">
            <button
              ref={pickerButton}
              type="button"
              className={`anchor-chip ${selected && !selected.isDefault ? "bound" : ""}`}
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              aria-controls={listboxId}
              disabled={!selected}
              onClick={() => setPickerOpen((open) => !open)}
            >
              {selected ? `@${selected.name}` : t("driverUnknown")}
            </button>
            {driverState.supportsWorktree ? (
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
          <Button type="button" size="sm" variant="ghost" disabled={!selected} onClick={() => onOpenCreateTask(selected?.id)}>
            {t("entryFullForm")}
          </Button>
        </div>
      </div>
    </div>
  );
}
