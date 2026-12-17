import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { Fragment, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto } from "@shared/dto/task";
import type { SchedulingPolicy } from "@shared/vocab";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { TASK_STATUSES } from "@shared/vocab";
import { Button } from "@/components/ui/button";
import { OnboardingBanner } from "@/components/onboarding-banner";
import { Dialog } from "@/components/ui/dialog";
import { ConstraintField, Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { ApiError, api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { formatWaitDuration, formatWhen } from "@/lib/format";
import { errorText, inboxBadge } from "@/lib/labels";
import { enableNotifications, notificationPermission, notificationsEnabled, type NotificationPermissionState } from "@/lib/notifications";
import { worktreeBasePatch } from "@/lib/worktree-base-patch";
import { sortInbox, type InboxSort } from "@/lib/inbox-session";

const inboxSorts = { priority: "inboxPriority", waiting: "inboxLongestWait", impact: "inboxMostBlocked" } as const;
type InboxListEntry = { item: InboxItemDto; handled: boolean; departed: boolean };
type InboxListView = {
  entries: InboxListEntry[];
  pendingCount: number;
  selectedId: string | null;
  onSelect: (taskId: string) => void;
  onSort: (sort: InboxSort) => void;
  onRefresh: () => void;
};

export function Overview({
  projects,
  templates,
  templatesLoaded = true,
  onEditingChange,
  inbox,
  connections,
  onboarding,
  onOpenTask,
  onOpenProject,
  onOpenStatus,
  onOpenAgents,
  onOpenScheduling,
  onNewProject,
  onProjectDeleted,
  onChanged,
  inboxView = null,
  onOpenInbox,
}: {
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  templatesLoaded?: boolean;
  onEditingChange?: (editing: boolean) => void;
  inbox: InboxItemDto[];
  connections: ConnectionDto[];
  onboarding?: { connected: boolean; onConnect: () => void; onOpen: (taskId: string) => void; onSkip: () => void };
  onOpenTask: (id: string) => void;
  onOpenProject: (id: string) => void;
  onOpenStatus: (status: string) => void;
  onOpenAgents: () => void;
  onOpenScheduling: () => void;
  onNewProject: () => void;
  onProjectDeleted?: (id: string) => void;
  onChanged: () => void;
  inboxView?: InboxListView | null;
  onOpenInbox?: (taskId: string, ordered: InboxItemDto[]) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [sort, setSort] = useState<InboxSort>("priority");
  const [editing, setEditing] = useState<ProjectDto | null>(null);
  const [deleting, setDeleting] = useState<ProjectDto | null>(null);
  const [restoreEditor, setRestoreEditor] = useState<ProjectDto | null>(null);
  const [permission, setPermission] = useState<NotificationPermissionState>(notificationPermission);
  const [notifyEnabled, setNotifyEnabled] = useState(notificationsEnabled);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const editingOpen = editing !== null;
  useEffect(() => {
    if (!editingOpen) return;
    onEditingChange?.(true);
    return () => onEditingChange?.(false);
  }, [editingOpen, onEditingChange]);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const editDeleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const setupTask = usePending();
  const [setupSource, setSetupSource] = useState<"panel" | "guide" | null>(null);
  async function createSetupTask(source: "panel" | "guide") {
    if (!setupTask.begin()) return;
    setSetupSource(source);
    try {
      const result = await api.request<{ task?: { id?: string }; created?: boolean; startError?: { message?: string } }>("/api/setup-task", {
        method: "POST",
        body: JSON.stringify(source === "guide" ? { autoStart: true } : {}),
      });
      const taskId = result.task?.id;
      if (!taskId) {
        notify(message("requestFailed"));
        return;
      }
      if (source === "guide") {
        onChanged();
        if (result.startError) notify(message("taskCreatedWithoutStarting", result.startError.message ?? ""));
        else if (!result.created) notify(message("setupTaskReused"));
        onboarding?.onOpen(taskId);
        return;
      }
      onChanged();
      if (!result.created) notify(message("setupTaskReused"));
      onOpenTask(taskId);
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setSetupSource(null);
      setupTask.end();
    }
  }
  const names = new Map(templates.map((item) => [item.id, item.name]));
  const inProgress = projects.reduce((sum, project) => sum + project.counts.in_progress, 0);
  const awaiting = projects.reduce((sum, project) => sum + project.counts.awaiting_review, 0);
  const liveHosts = connections.filter((item) => item.freshness === "live").length;
  // Stable sort keeps server priority for ties; never mutate the shared inbox.
  const sortedInbox = sortInbox(inbox, sort);
  const entries: InboxListEntry[] = inboxView?.entries ?? sortedInbox.map((item) => ({ item, handled: false, departed: false }));
  const visibleCount = inboxView ? inboxView.entries.length : inbox.length;
  const now = Date.now();
  const notifyOffered = inbox.some((item) => item.reason === "stage_timeout" && item.timeout?.mode === "inbox_and_notify");
  async function askForNotifications() {
    if (notifyBusy) return;
    setNotifyBusy(true);
    try {
      setPermission(await enableNotifications());
      setNotifyEnabled(notificationsEnabled());
    } finally {
      setNotifyBusy(false);
    }
  }
  return (
    <div className="stack page-wrap">
      {onboarding ? (
        <OnboardingBanner
          connected={onboarding.connected}
          pending={setupTask.pending}
          starting={setupSource === "guide"}
          onConnect={onboarding.onConnect}
          onStart={() => void createSetupTask("guide")}
          onSkip={onboarding.onSkip}
        />
      ) : null}
      <section className="panel" id="overview-inbox" aria-labelledby="overview-inbox-heading">
        <header className="inbox-head">
          <div>
            <p className="console-label">{t("workOverview")}</p>
            <div className="chips"><h2 id="overview-inbox-heading" tabIndex={-1}>{t("needsYourAttention")}</h2><span className="chip">{t("items", visibleCount)}</span></div>
          </div>
          {(inboxView ? inboxView.entries.length > 0 : inbox.length > 0) ? (
            <div className="seg" role="group" aria-label={t("inboxSort")}>
              {(Object.keys(inboxSorts) as InboxSort[]).map((value) => (
                <button key={value} type="button" aria-pressed={sort === value} onClick={() => { setSort(value); inboxView?.onSort(value); }}>{t(inboxSorts[value])}</button>
              ))}
            </div>
          ) : null}
          {notifyOffered && notifyEnabled && permission === "granted" ? <span className="tiny">{t("notificationsEnabled")}</span> : notifyOffered && permission !== "unsupported" ? (
            <Button type="button" variant="outline" size="sm" disabled={notifyBusy || permission === "denied"}
              title={t("notificationsHelp")} onClick={() => void askForNotifications()}>
              {permission === "denied" ? t("notificationsBlocked") : t("notificationsEnable")}
            </Button>
          ) : null}
        </header>
        {inboxView && inboxView.pendingCount > 0 ? (
          <div className="inbox-pending" role="status">
            <span>{t("inboxPendingNew", inboxView.pendingCount)}</span>
            <Button type="button" size="sm" variant="outline" onClick={inboxView.onRefresh}>{t("inboxRefreshList")}</Button>
          </div>
        ) : null}
        {entries.length === 0 ? (
          <div className="empty">
            <h2>{t("nothingNeedsYourDecisionRight")}</h2>
          </div>
        ) : (
          <div className="inbox-list">
            {entries.map((entry) => (
              <InboxRow
                key={entry.item.taskId}
                item={entry.item}
                now={now}
                handled={entry.handled}
                departed={entry.departed}
                selected={inboxView?.selectedId === entry.item.taskId}
                onOpenTask={inboxView ? inboxView.onSelect : (id) => (onOpenInbox ? onOpenInbox(id, sortedInbox) : onOpenTask(id))}
              />
            ))}
          </div>
        )}
      </section>
      <div className="metric-row" role="group" aria-label={t("workSummary")}>
        <button type="button" className="metric" data-hot={inbox.length > 0 ? "true" : undefined} onClick={() => document.getElementById("overview-inbox-heading")?.focus()}>
          <span className="metric-value">{inbox.length}</span>
          <span className="metric-label">{t("needsAttention")}</span>
        </button>
        <button type="button" className="metric" onClick={() => onOpenStatus("in_progress")}>
          <span className="metric-value">{inProgress}</span>
          <span className="metric-label">{t("inProgress")}</span>
        </button>
        <button type="button" className="metric" onClick={() => onOpenStatus("awaiting_review")}>
          <span className="metric-value">{awaiting}</span>
          <span className="metric-label">{t("awaitingAcceptance")}</span>
        </button>
        <button type="button" className="metric" onClick={onOpenAgents}>
          <span className="metric-value">{liveHosts}</span>
          <span className="metric-label">{connections.length > 0 ? t("hostsOnline", connections.length) : t("hostsOnlineLabel")}</span>
        </button>
      </div>
      <section className="panel" id="overview-projects">
        <div className="pool-head">
          <h3 id="overview-projects-heading" tabIndex={-1}>{t("project")}</h3>
          <div className="pool-tools">
            <Button type="button" size="sm" variant="outline" onClick={onNewProject}>{t("newProject")}</Button>
            <Button type="button" size="sm" variant="outline" disabled={setupTask.pending} onClick={() => void createSetupTask("panel")}>
              {setupSource === "panel" ? t("creatingSetupTask") : t("createSetupTask")}
            </Button>
          </div>
        </div>
        {projects.length === 0 ? (
          <div className="empty">
            <h2>{t("noProjectsYet")}</h2>
            <p>{t("createAProjectFirstDefine")}</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="project-table">
              <thead>
                <tr>
                  <th>{t("project")}</th>
                  <th>{t("defaultTemplate")}</th>
                  <th>{t("concurrency")}</th>
                  <th>{t("inProgress")}</th>
                  <th>{t("awaitingAcceptance")}</th>
                  <th>{t("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((project) => (
                  <tr key={project.id}>
                    <td>
                      <div className="chips">
                        <button type="button" onClick={() => onOpenProject(project.id)}>{project.name}</button>
                        {project.isDefault ? <span className="chip">{t("defaultProjectBadge")}</span> : null}
                      </div>
                      <div className="tiny">{project.summary || t("noSummary")}</div>
                    </td>
                    <td><span className="project-cell-label">{t("template")} </span>{project.defaultTemplateId ? names.get(project.defaultTemplateId) ?? (templatesLoaded ? t("templateWasDeleted") : t("templateNotLoaded")) : t("notSet")}</td>
                    <td><span className="project-cell-label">{t("concurrency")} </span>{project.maxConcurrency === 0 ? t("unlimited") : project.maxConcurrency}</td>
                    <td><span className="project-cell-label">{t("inProgress")} </span>{project.counts.in_progress}</td>
                    <td><span className="project-cell-label">{t("awaitingAcceptance")} </span>{project.counts.awaiting_review}</td>
                    <td className="row-actions">
                      <div className="detail-actions">
                        <Button type="button" size="sm" variant="outline" onClick={() => setEditing(project)}>{t("edit")}</Button>
                        {project.isDefault ? null : <Button type="button" size="sm" variant="ghost" onClick={(event) => { deleteTriggerRef.current = event.currentTarget; setDeleting(project); }}>{t("delete")}</Button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="panel">
        <div className="pool-head">
          <h3>{t("paseoHosts")}</h3>
          <button type="button" className="linkish" onClick={onOpenAgents}>{t("viewHosts")}</button>
        </div>
        {connections.length === 0 ? (
          <p className="muted">{t("noConnectionsYetUseWebSocket")}</p>
        ) : (
          connections.map((connection) => (
            <div key={connection.id} className="plain-row">
              <div className="chips">
                <strong>{connection.name}</strong>
                <span className="chip" data-kind={connection.freshness === "live" ? "live" : connection.lastError ? "error" : "stale"}>
                  {connection.freshness === "live" ? t("online") : connection.retrying ? t("reconnecting", connection.retryAttempt) : connection.freshness === "stale" ? t("offlineSnapshot") : t("disconnected")}
                </span>
                <span className="chip">{connection.transport === "relay" ? t("relay") : t("local")}</span>
                <span className="tiny">{t("sessions", connection.agents.length)}</span>
              </div>
              <div className="tiny">{connection.overviewText?.[language] ?? connection.lastError?.message ?? connection.place}</div>
            </div>
          ))
        )}
      </section>
      <ProjectEditor
        project={editing}
        templates={templates}
        templatesLoaded={templatesLoaded}
        connections={connections}
        focusDeleteButton={restoreEditor !== null && editing?.id === restoreEditor.id}
        deleteButtonRef={editDeleteTriggerRef}
        onFocusedDelete={() => setRestoreEditor(null)}
        onClose={() => setEditing(null)}
        onSaved={() => { setEditing(null); onChanged(); }}
        onOpenScheduling={onOpenScheduling}
        onRequestDelete={(project, trigger) => {
          deleteTriggerRef.current = trigger;
          setRestoreEditor(project);
          setEditing(null);
          setDeleting(project);
        }}
      />
      <DeleteProjectDialog
        project={deleting}
        triggerRef={deleteTriggerRef}
        reopenEditor={restoreEditor !== null}
        onClose={() => {
          const prev = restoreEditor;
          setDeleting(null);
          if (prev) setEditing(prev);
        }}
        onDeleted={(id) => {
          setRestoreEditor(null);
          setDeleting(null);
          onProjectDeleted?.(id);
          onChanged();
        }}
      />
    </div>
  );
}

function InboxRow({ item, now, onOpenTask, handled = false, departed = false, selected = false }: {
  item: InboxItemDto;
  now: number;
  onOpenTask: (id: string) => void;
  handled?: boolean;
  departed?: boolean;
  selected?: boolean;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const since = item.waitingSince || item.updatedAt;
  const wait = formatWaitDuration(since, language, now);
  const stage = item.stageName?.trim();
  const legacyReviewer = item.waitingActor?.kind === "reviewer";
  const actor = legacyReviewer ? null : item.waitingActor?.label?.trim();
  const detail = legacyReviewer && item.reason === "awaiting_review"
    ? t("detailPlainReview")
    : item.detailByLanguage?.[language] ?? item.detail;
  const stageActor = stage && actor && stage !== actor ? `${stage} · ${actor}` : stage || actor;
  const risk = item.rejectRisk;
  const riskLabel = risk?.level === "hard_limit"
    ? risk.parked && (risk.hardLimit === 0 || risk.count < risk.hardLimit) ? t("inboxSendBackPaused") : t("inboxSendBackLimit", risk.count, risk.hardLimit)
    : risk?.level === "soft_limit" ? t("inboxSendBackRisk", risk.count, risk.hardLimit) : null;
  const previews = item.blockedDependents?.map(({ title }) => title) ?? [];
  const hidden = item.blockedDependentsCount - previews.length;
  const metaItems: { key: string; content: ReactNode }[] = [];
  if (item.projectName) metaItems.push({ key: "project", content: <span className="inbox-meta-item">{item.projectName}</span> });
  if (stageActor) metaItems.push({ key: "stage", content: <span className="inbox-meta-item">{stageActor}</span> });
  if (detail) metaItems.push({ key: "reason", content: <span className="inbox-reason" title={detail}>{detail}</span> });
  if (risk && riskLabel) metaItems.push({ key: "risk", content: <span className="chip" data-kind={risk.level}>{riskLabel}</span> });
  return (
    <button type="button" className="row-link" data-task-id={item.taskId} data-active={selected ? "true" : undefined} data-handled={handled ? "true" : undefined} onClick={() => onOpenTask(item.taskId)}>
      <span className="inbox-row-head">
        <span className="row-title" title={item.title}>{item.title}</span>
        <span className="inbox-row-status">
          <span className="chip" data-kind={item.reason}>{inboxBadge(item, language)}</span>
          {handled ? <span className="chip" data-kind="handled">{t("inboxHandled")}</span> : null}
          {!handled && departed ? <span className="chip" data-kind="handled">{t("inboxNoLongerPending")}</span> : null}
          {wait ? <time className="tiny inbox-wait" dateTime={since} title={formatWhen(since, language, "absolute")}>{wait}</time> : null}
        </span>
      </span>
      {metaItems.length ? (
        <span className="inbox-meta">
          {metaItems.map((entry, index) => (
            <Fragment key={entry.key}>
              {index > 0 ? <span className="inbox-meta-sep" aria-hidden="true">·</span> : null}
              {entry.content}
            </Fragment>
          ))}
        </span>
      ) : null}
      {item.blockedDependentsCount > 0 ? (
        <span className="inbox-impact">
          {previews.length ? t("inboxBlockPreview", t("inboxBlocks", item.blockedDependentsCount), previews.join(t("inboxBlockSeparator"))) : t("inboxBlocks", item.blockedDependentsCount)}
          {hidden > 0 ? <> <span className="tiny">{t("inboxBlockMore", hidden)}</span></> : null}
        </span>
      ) : null}
    </button>
  );
}

function ProjectEditor({
  project,
  templates,
  templatesLoaded,
  connections,
  focusDeleteButton,
  deleteButtonRef,
  onFocusedDelete,
  onClose,
  onSaved,
  onOpenScheduling,
  onRequestDelete,
}: {
  project: ProjectDto | null;
  templates: WorkflowTemplateDto[];
  templatesLoaded: boolean;
  connections: ConnectionDto[];
  focusDeleteButton: boolean;
  deleteButtonRef: { current: HTMLButtonElement | null };
  onFocusedDelete: () => void;
  onClose: () => void;
  onSaved: () => void;
  onOpenScheduling: () => void;
  onRequestDelete: (project: ProjectDto, trigger: HTMLElement) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [error, setError] = useState<DisplayText | null>(null);
  const [templateId, setTemplateId] = useState(project?.defaultTemplateId ?? "");
  const [connectionId, setConnectionId] = useState(project?.defaultConnectionId ?? "");
  const [defaultCwd, setDefaultCwd] = useState(project?.defaultCwd ?? "");
  const [worktreeBase, setWorktreeBase] = useState(project?.worktreeBase ?? "");
  const [worktreeEnabled, setWorktreeEnabled] = useState(project?.worktreeEnabled !== false);
  const [globalRule, setGlobalRule] = useState<SchedulingPolicy | "loading" | "unavailable">("loading");
  const op = usePending();
  const worktreeBaseTouched = useRef(false);
  const worktreeEnabledTouched = useRef(false);
  const [cwdCatalog, setCwdCatalog] = useState<{ connectionId: string; projects: CatalogProject[]; error?: DisplayText }>({ connectionId: "", projects: [] });
  const catalogSeq = useRef(0);
  const keepCwd = useRef(true);
  useEffect(() => {
    setTemplateId(project?.defaultTemplateId ?? "");
  }, [project?.id, project?.defaultTemplateId]);
  useEffect(() => {
    setConnectionId(project?.defaultConnectionId ?? "");
    setDefaultCwd(project?.defaultCwd ?? "");
    setWorktreeBase(project?.worktreeBase ?? "");
    setWorktreeEnabled(project?.worktreeEnabled !== false);
    worktreeBaseTouched.current = false;
    worktreeEnabledTouched.current = false;
    keepCwd.current = true;
  }, [project?.id, project?.defaultConnectionId, project?.defaultCwd, project?.worktreeBase, project?.worktreeEnabled]);
  useEffect(() => {
    if (!project) return;
    let stop = false;
    setGlobalRule("loading");
    api.request<{ schedulingPolicy?: unknown }>("/api/settings/scheduling").then((payload) => {
      if (stop) return;
      setGlobalRule(payload.schedulingPolicy === "earlier_first" ? "earlier_first" : payload.schedulingPolicy === "continue_current" ? "continue_current" : "unavailable");
    }).catch(() => {
      if (!stop) setGlobalRule("unavailable");
    });
    return () => { stop = true; };
  }, [project?.id]);
  useEffect(() => {
    const requested = connectionId;
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    if (keepCwd.current) keepCwd.current = false;
    else setDefaultCwd("");
    if (!requested) {
      setCwdCatalog({ connectionId: "", projects: [] });
      return;
    }
    setCwdCatalog({ connectionId: requested, projects: [] });
    api.request<{ projects?: CatalogProject[]; workspaces?: Array<{ id?: string; cwd: string; title?: string | null }> }>(`/api/connections/${requested}/catalog`).then((payload) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: catalogProjects(payload) });
    }).catch((err: unknown) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: [], error: errorText(err) });
    });
  }, [connectionId]);
  const cwdProjects = cwdCatalog.connectionId === connectionId ? cwdCatalog.projects : [];
  const catalogError = cwdCatalog.connectionId === connectionId ? cwdCatalog.error : undefined;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || !op.begin()) return;
    setError(null);
    const form = new FormData(event.currentTarget);
    const templateId = String(form.get("defaultTemplateId") ?? "");
    const connectionId = String(form.get("defaultConnectionId") ?? "");
    try {
      await api.request(`/api/projects/${project.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: form.get("name"),
          summary: form.get("summary"),
          defaultTemplateId: templateId || null,
          defaultConnectionId: connectionId || null,
          defaultCwd: form.get("defaultCwd"),
          ...worktreeBasePatch(worktreeBaseTouched.current, worktreeBase),
          ...(worktreeEnabledTouched.current ? { worktreeEnabled } : {}),
        }),
      });
      notify(message("projectSaved"));
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }
  return (
    <Dialog
      open={project !== null}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={t("editProject")}
      onOpenAutoFocus={(event) => {
        if (!focusDeleteButton) return;
        event.preventDefault();
        deleteButtonRef.current?.focus();
        onFocusedDelete();
      }}
    >
      {project ? (
        <form className="form-grid" onSubmit={submit}>
          <ConstraintField label={t("name")}><input name="name" required defaultValue={project.name} /></ConstraintField>
          <Field label={t("summary")}><input name="summary" defaultValue={project.summary} /></Field>
          <Field label={t("defaultTemplate")}>
            <Select name="defaultTemplateId" value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
              <option value="">{t("noDefaultTemplate")}</option>
              {templateId && !templates.some((item) => item.id === templateId) ? (
                <option value={templateId}>{templatesLoaded ? t("currentTemplateIsUnavailable") : t("currentTemplateIsNotLoaded")}</option>
              ) : null}
              {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field label={t("defaultPaseoConnection")}>
            <Select name="defaultConnectionId" value={connectionId} onChange={(event) => setConnectionId(event.target.value)}>
              <option value="">{t("noDefaultConnection")}</option>
              {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field label={t("linkAPaseoProject")} hint={t("optional")}>
            <Select aria-label={t("linkAPaseoProject")} value={cwdProjects.find((item) => item.rootPath === defaultCwd)?.id ?? ""} onChange={(event) => {
              const id = event.target.value;
              if (!id) {
                if (cwdProjects.some((item) => item.rootPath === defaultCwd)) setDefaultCwd("");
                return;
              }
              const found = cwdProjects.find((item) => item.id === id);
              if (found) setDefaultCwd(found.rootPath);
            }}>
              <option value="">{t("doNotLink")}</option>
              {cwdProjects.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.rootPath}</option>)}
            </Select>
          </Field>
          <Field label={t("defaultWorkingDirectory")} hint={t("canBeEditedManually")}>
            <input name="defaultCwd" value={defaultCwd} placeholder={t("optionalEachStageCanOverride")} onChange={(event) => setDefaultCwd(event.target.value)} />
          </Field>
          {catalogError ? <p className="note bad">{display(catalogError, language)}</p> : null}
          <label className="tiny"><input type="checkbox" checked={worktreeEnabled} onChange={(event) => {
            worktreeEnabledTouched.current = true;
            setWorktreeEnabled(event.target.checked);
          }} />{t("worktreeEnabledLabel")}</label>
          <WorktreeBaseField connectionId={connectionId} cwd={defaultCwd} value={worktreeBase} onChange={(value) => {
            worktreeBaseTouched.current = true;
            setWorktreeBase(value);
          }} />
          <div className="settings-scheduling-summary">
            <span className="field-label">{t("schedulingSummary")}</span>
            <p className="field-hint">{globalRule === "loading"
              ? t("schedulingSummaryLoading")
              : globalRule === "unavailable"
                ? t("schedulingSummaryUnavailable")
                : t("schedulingSummaryBody", project.maxConcurrency === 0 ? t("unlimited") : project.maxConcurrency, globalRule === "earlier_first" ? t("schedulingEarlierFirst") : t("schedulingContinueCurrent"))}</p>
            <Button type="button" variant="outline" onClick={() => { onClose(); onOpenScheduling(); }}>{t("openSchedulingSettings")}</Button>
          </div>
          {error ? <p className="note bad">{display(error, language)}</p> : null}
          <div className="detail-actions">
            <Button type="submit" disabled={op.pending}>{op.pending ? t("saving") : t("saveProject")}</Button>
            {project.isDefault ? <p className="tiny ml-auto">{t("defaultProjectProtected")}</p> : (
              <Button disabled={op.pending} ref={deleteButtonRef} type="button" variant="quiet-danger" size="sm" className="ml-auto" onClick={(event) => onRequestDelete(project, event.currentTarget)}>{t("deleteProject")}</Button>
            )}
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}

function DeleteProjectDialog({
  project,
  triggerRef,
  reopenEditor,
  onClose,
  onDeleted,
}: {
  project: ProjectDto | null;
  triggerRef: { current: HTMLElement | null };
  reopenEditor: boolean;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deletedRef = useRef(false);
  useEffect(() => {
    if (project) deletedRef.current = false;
    setError(null);
    setBusy(false);
  }, [project?.id]);
  let taskTotal = 0;
  if (project) {
    for (const status of TASK_STATUSES) taskTotal += project.counts[status];
  }
  async function confirmDelete() {
    if (!project) return;
    const targetId = project.id;
    setBusy(true);
    setError(null);
    try {
      await api.request(`/api/projects/${targetId}`, { method: "DELETE" });
      deletedRef.current = true;
      notify(message("projectDeleted"));
      onDeleted(targetId);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={project !== null}
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title={t("deleteProject")}
      description={t("deletingAProjectAlsoDeletes")}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancelRef.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (deletedRef.current) {
          focusProjectSection();
          return;
        }
        if (reopenEditor) return;
        const trigger = triggerRef.current;
        if (trigger?.isConnected) trigger.focus();
        else focusProjectSection();
      }}
    >
      {project ? (
        <div className="stack">
          <p className="note bad">{t("deleteProjectPrompt", project.name, project.id, taskTotal)}</p>
          {error ? <p className="note bad">{display(error, language)}</p> : null}
          <div className="detail-actions">
            <Button type="button" variant="danger" disabled={busy} onClick={() => void confirmDelete()}>
              {busy ? t("deleting") : t("confirmProjectDeletion")}
            </Button>
            <Button ref={cancelRef} type="button" variant="ghost" disabled={busy} onClick={onClose}>{t("cancel")}</Button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}

function focusProjectSection(): void {
  const heading = document.getElementById("overview-projects-heading");
  if (heading instanceof HTMLElement) {
    heading.focus();
    return;
  }
  document.querySelector<HTMLElement>("#overview-projects button")?.focus();
}
