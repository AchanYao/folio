import { type FormEvent, useEffect, useId, useState } from "react";
import type { TaskTypeDto } from "@shared/dto/task";
import { TASK_TYPE_MAX_COUNT, taskTypeNameIssue } from "@shared/task-types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify, usePending } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { taskTypeLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";

function nameIssueKey(value: string): MessageKey | null {
  const issue = taskTypeNameIssue(value);
  if (issue === "empty") return "taskTypesNameEmpty";
  if (issue === "long") return "taskTypesNameTooLong";
  if (issue === "control") return "taskTypesNameControl";
  return null;
}

export function TaskTypesSettingsSection({
  onExpired,
  onChanged,
}: {
  onExpired: () => void;
  onChanged?: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const sectionId = useId();
  const newInputId = useId();
  const newErrorId = useId();
  const hintId = useId();
  const renameInputId = useId();
  const renameErrorId = useId();
  const addOp = usePending();
  const rowOp = usePending();

  const [items, setItems] = useState<TaskTypeDto[] | null>(null);
  const [loadError, setLoadError] = useState<DisplayText | null>(null);
  const [newName, setNewName] = useState("");
  const [newError, setNewError] = useState<DisplayText | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editError, setEditError] = useState<DisplayText | null>(null);
  const [rowError, setRowError] = useState<DisplayText | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    api.request<{ taskTypes: TaskTypeDto[] }>("/api/task-types").then((res) => {
      if (stop) return;
      setItems(res.taskTypes);
      setLoadError(null);
    }).catch((err: unknown) => {
      if (stop) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setLoadError(err instanceof ApiError ? err.displayText : message("taskTypesLoadFailed"));
    });
    return () => { stop = true; };
  }, [onExpired]);

  async function reload() {
    const res = await api.request<{ taskTypes: TaskTypeDto[] }>("/api/task-types");
    setItems(res.taskTypes);
    setLoadError(null);
  }

  async function addType(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const issue = nameIssueKey(newName);
    if (issue) {
      setNewError(message(issue));
      return;
    }
    if (items && items.length >= TASK_TYPE_MAX_COUNT) {
      setNewError(message("taskTypesLimitReached", TASK_TYPE_MAX_COUNT));
      return;
    }
    if (!addOp.begin()) return;
    setNewError(null);
    setRowError(null);
    try {
      const res = await api.request<{ taskType: TaskTypeDto }>("/api/task-types", {
        method: "POST",
        body: JSON.stringify({ name: newName }),
      });
      setItems((current) => [...(current ?? []), res.taskType]);
      setNewName("");
      notify(message("taskTypesCreated"));
      onChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setNewError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    } finally {
      addOp.end();
    }
  }

  function startRename(item: TaskTypeDto) {
    setEditingId(item.id);
    setEditName(taskTypeLabel(item, language));
    setEditError(null);
    setRowError(null);
  }

  async function saveRename(event: FormEvent<HTMLFormElement>, item: TaskTypeDto) {
    event.preventDefault();
    const issue = nameIssueKey(editName);
    if (issue) {
      setEditError(message(issue));
      return;
    }
    if (!rowOp.begin()) return;
    setEditError(null);
    setRowError(null);
    try {
      const res = await api.request<{ taskType: TaskTypeDto }>(`/api/task-types/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: editName }),
      });
      setItems((current) => (current ?? []).map((row) => row.id === item.id ? res.taskType : row));
      setEditingId(null);
      notify(message("taskTypesRenamed"));
      onChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setEditError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    } finally {
      rowOp.end();
    }
  }

  async function toggleEnabled(item: TaskTypeDto) {
    if (!rowOp.begin()) return;
    setTogglingId(item.id);
    setRowError(null);
    try {
      const nextEnabled = !item.enabled;
      const res = await api.request<{ taskType: TaskTypeDto }>(`/api/task-types/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      setItems((current) => (current ?? []).map((row) => row.id === item.id ? res.taskType : row));
      notify(message(nextEnabled ? "taskTypesRestored" : "taskTypesDisabledSaved"));
      onChanged?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setRowError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    } finally {
      setTogglingId(null);
      rowOp.end();
    }
  }

  const count = items?.length ?? 0;
  const atLimit = items !== null && count >= TASK_TYPE_MAX_COUNT;
  const describedBy = newError ? `${hintId} ${newErrorId}` : hintId;

  return (
    <section className="settings-section" id="settings-task-types" aria-labelledby={sectionId}>
      <header className="settings-section-head">
        <h3 id={sectionId}>{t("taskTypesSection")}</h3>
        <p>{t("taskTypesSectionLead")}</p>
      </header>
      <div className="settings-panel">
        <form className="settings-row" onSubmit={(event) => { void addType(event); }}>
          <div className="settings-row-copy">
            <label className="field-label" htmlFor={newInputId}>{t("taskTypesNewLabel")}</label>
            <span id={hintId} className="field-hint">
              {atLimit ? t("taskTypesLimitReached", TASK_TYPE_MAX_COUNT) : t("taskTypesCountSummary", count, TASK_TYPE_MAX_COUNT)}
            </span>
          </div>
          <div className="settings-row-controls">
            <div className="settings-control">
              <input
                id={newInputId}
                name="taskTypeName"
                placeholder={t("taskTypesNewPlaceholder")}
                value={newName}
                disabled={addOp.pending || atLimit}
                aria-invalid={newError ? true : undefined}
                aria-describedby={describedBy}
                onChange={(event) => {
                  setNewName(event.target.value);
                  if (newError) setNewError(null);
                }}
              />
              <Button type="submit" className="settings-save" disabled={addOp.pending || atLimit} aria-busy={addOp.pending || undefined}>
                {addOp.pending ? t("taskTypesAdding") : t("taskTypesAdd")}
              </Button>
            </div>
            {newError ? <span id={newErrorId} className="field-error" role="alert">{display(newError, language)}</span> : null}
          </div>
        </form>
        {loadError ? (
          <div className="settings-row">
            <span className="field-error" role="alert">{display(loadError, language)}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => { void reload(); }}>{t("retry")}</Button>
          </div>
        ) : null}
        {rowError ? (
          <div className="settings-task-type-error">
            <span className="field-error" role="alert">{display(rowError, language)}</span>
          </div>
        ) : null}
        {items && items.length === 0 ? (
          <p className="settings-empty">{t("taskTypesEmpty")}</p>
        ) : (
          <ul className="settings-task-types-list">
            {(items ?? []).map((item) => {
              const isEditing = editingId === item.id;
              const label = taskTypeLabel(item, language);
              return (
                <li key={item.id} className="settings-task-type-row" data-enabled={item.enabled ? "true" : "false"}>
                  {isEditing ? (
                    <form className="settings-task-type-edit" onSubmit={(event) => { void saveRename(event, item); }}>
                      <input
                        id={renameInputId}
                        aria-label={t("taskTypesRename")}
                        value={editName}
                        disabled={rowOp.pending}
                        aria-invalid={editError ? true : undefined}
                        aria-describedby={editError ? renameErrorId : undefined}
                        onChange={(event) => {
                          setEditName(event.target.value);
                          if (editError) setEditError(null);
                        }}
                      />
                      <div className="settings-task-type-actions">
                        <Button type="submit" size="sm" disabled={rowOp.pending}>{rowOp.pending ? t("saving") : t("save")}</Button>
                        <Button type="button" variant="ghost" size="sm" disabled={rowOp.pending} onClick={() => { setEditingId(null); setEditError(null); }}>
                          {t("cancel")}
                        </Button>
                      </div>
                      {editError ? <span id={renameErrorId} className="field-error settings-task-type-edit-error" role="alert">{display(editError, language)}</span> : null}
                    </form>
                  ) : (
                    <>
                      <div className="settings-task-type-info">
                        <span className="settings-task-type-name">{label}</span>
                        {!item.enabled ? <Badge tone="neutral">{t("taskTypesDisabledBadge")}</Badge> : null}
                        <span className="settings-task-type-count">{t("taskTypesUsageCount", item.taskCount ?? 0)}</span>
                      </div>
                      <div className="settings-task-type-actions">
                        <Button type="button" variant="outline" size="sm" disabled={rowOp.pending} onClick={() => startRename(item)}>
                          {t("taskTypesRename")}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={rowOp.pending}
                          aria-busy={togglingId === item.id || undefined}
                          onClick={() => { void toggleEnabled(item); }}
                        >
                          {item.enabled ? t("taskTypesDisable") : t("taskTypesRestore")}
                        </Button>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
