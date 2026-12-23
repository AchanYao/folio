import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { AgentActivityPreviewDto, AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { notify } from "@/components/ui/feedback";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import { buildPromoteDraft, defaultProjectForSession, PROMOTE_TITLE_MAX_LENGTH } from "./promote-session";

export function PromoteSessionDialog({
  connection,
  agent,
  projects,
  activityPreview,
  onClose,
  onPromoted,
}: {
  connection: ConnectionDto;
  agent: AgentViewDto | null;
  projects: readonly ProjectDto[];
  activityPreview?: AgentActivityPreviewDto | null;
  onClose: () => void;
  onPromoted: (taskId: string, openAfter: boolean) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const activeProjects = useMemo(() => projects.filter((project) => !project.archivedAt), [projects]);
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [bindSession, setBindSession] = useState(true);
  const [openAfter, setOpenAfter] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);

  const bindDisabledReason: "stale" | "archived" | null = !agent
    ? null
    : agent.archivedAt !== null
      ? "archived"
      : connection.freshness !== "live" || agent.snapshot !== "live"
        ? "stale"
        : null;
  const canBindLive = agent !== null && bindDisabledReason === null;

  const agentId = agent?.id;
  const draftInputsRef = useRef({ connection, agent, projects: activeProjects, language, activityPreview });
  draftInputsRef.current = { connection, agent, projects: activeProjects, language, activityPreview };

  useEffect(() => {
    const inputs = draftInputsRef.current;
    if (!agentId || !inputs.agent) return;
    const draft = buildPromoteDraft({
      connection: inputs.connection,
      agent: inputs.agent,
      projects: inputs.projects,
      language: inputs.language,
      activityPreview: inputs.activityPreview,
    });
    setProjectId(draft.projectId);
    setTitle(draft.title);
    setDescription(draft.description);
    setBindSession(draft.canBindLive);
    setOpenAfter(false);
    setError(null);
    setSubmitting(false);
    // Reset draft only when opening for a specific agent/connection pair.
  }, [agentId, connection.id]);

  useEffect(() => {
    if (!agent || activeProjects.length === 0) return;
    if (projectId && activeProjects.some((project) => project.id === projectId)) return;
    const fallback = defaultProjectForSession(activeProjects, connection.id, agent.cwd);
    if (fallback) setProjectId(fallback.id);
  }, [agent, connection.id, projectId, activeProjects]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!agent || submitting || !projectId || !title.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId,
          title: title.trim(),
          description: description.trim(),
        }),
      });
      const task = created.task;
      if (bindSession && canBindLive) {
        try {
          await api.request(`/api/tasks/${task.id}/associations`, {
            method: "POST",
            body: JSON.stringify({ connectionId: connection.id, agentId: agent.id }),
          });
          notify(message("promoteSucceeded", task.title));
        } catch (bindErr) {
          const detail = display(errorText(bindErr), language);
          notify(message("promoteSucceededUnbound", task.title, detail));
        }
      } else {
        notify(message("promoteSucceeded", task.title));
      }
      onPromoted(task.id, openAfter);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={agent !== null}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
      title={t("promoteDialogTitle")}
      description={t("promoteDialogDescription")}
      className="hosts-dialog promote-session-dialog"
    >
      {activeProjects.length === 0 ? (
        <div className="stack">
          <p className="note">{t("promoteNoProjects")}</p>
          <div className="form-actions">
            <Button type="button" variant="ghost" onClick={onClose}>{t("closeDialog")}</Button>
          </div>
        </div>
      ) : (
        <form className="form-grid" onSubmit={(event) => { void handleSubmit(event); }}>
          <fieldset className="form-grid" disabled={submitting}>
            {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
            <Field label={t("promoteProject")}>
              <Select
                name="promoteProjectId"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                required
              >
                {activeProjects.map((project) => (
                  <option key={project.id} value={project.id}>{project.name}</option>
                ))}
              </Select>
            </Field>
            <Field label={t("promoteTitle")}>
              <input
                name="promoteTitle"
                required
                maxLength={PROMOTE_TITLE_MAX_LENGTH}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </Field>
            <Field label={t("promoteDescription")}>
              <textarea
                name="promoteDescription"
                rows={6}
                maxLength={10_000}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <label className="tiny choice">
              <input
                type="checkbox"
                checked={canBindLive && bindSession}
                disabled={!canBindLive}
                onChange={(event) => setBindSession(event.target.checked)}
              />
              {t("promoteBindSession")}
            </label>
            {bindDisabledReason === "stale" ? <p className="tiny">{t("promoteBindStaleHint")}</p> : null}
            {bindDisabledReason === "archived" ? <p className="tiny">{t("promoteBindArchivedHint")}</p> : null}
            <label className="tiny choice">
              <input
                type="checkbox"
                checked={openAfter}
                onChange={(event) => setOpenAfter(event.target.checked)}
              />
              {t("promoteOpenAfter")}
            </label>
            <div className="form-actions">
              <Button type="submit" disabled={submitting || !projectId || !title.trim()}>
                {submitting ? t("promoteSubmitting") : t("promoteSubmit")}
              </Button>
              <Button type="button" variant="ghost" disabled={submitting} onClick={onClose}>
                {t("cancel")}
              </Button>
            </div>
          </fieldset>
        </form>
      )}
    </Dialog>
  );
}
