import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { Fragment, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { TASK_STATUSES } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { OnboardingBanner } from "@/components/onboarding-banner";
import { Dialog } from "@/components/ui/dialog";
import { ApiError, api } from "@/lib/api";
import { formatWaitDuration, formatWhen } from "@/lib/format";
import { errorText, inboxBadge } from "@/lib/labels";
import { resolveProjectExecutionMode } from "@/lib/dispatch-settings";
import { enableNotifications, notificationPermission, notificationsEnabled, type NotificationPermissionState } from "@/lib/notifications";
import { sortInbox, type InboxSort } from "@/lib/inbox-session";
import { ProjectEditor } from "@/features/overview/project-editor";
import { DeckEntry } from "@/features/overview/deck-entry";
import { RecentSessionsBand } from "@/features/overview/recent-sessions-band";
import { ScheduleDigest } from "@/features/overview/schedule-digest";
import { DeckBandSlot } from "@/features/plugins/slot-hosts";
import { projectDriverState } from "@/features/overview/deck-capabilities";
import { PermissionRequestCard } from "@/features/permissions/permission-request-card";
import type { ProjectedFreeSession } from "@/lib/free-sessions";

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

function statusDot(status: TaskDto["status"]): "primary" | "warning" | "danger" | "neutral" {
  if (status === "in_progress") return "primary";
  if (status === "awaiting_review") return "warning";
  if (status === "blocked") return "danger";
  return "neutral";
}

export function Overview({
  projects,
  templates,
  templatesLoaded = true,
  dispatchEnabled = true,
  onEditingChange,
  inbox,
  activeTasks = [],
  connections,
  onboarding,
  onOpenTask,
  onOpenProject,
  onOpenAgents,
  onOpenScheduling,
  onOpenSchedules,
  onOpenDispatchSettings,
  onOpenTasks,
  onOpenCreateTask,
  onOpenWorkspace,
  onOpenFreeSession,
  includeResumableSessions = false,
  onIncludeResumableSessionsChange,
  onNewProject,
  onProjectDeleted,
  onChanged,
  revision = 0,
  visible = true,
  inboxView = null,
  onOpenInbox,
  deckModeSlot = null,
}: {
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  templatesLoaded?: boolean;
  dispatchEnabled?: boolean;
  onEditingChange?: (editing: boolean) => void;
  inbox: InboxItemDto[];
  activeTasks?: TaskDto[];
  connections: ConnectionDto[];
  onboarding?: { connected: boolean; onConnect: () => void; onOpen: (taskId: string) => void; onSkip: () => void };
  onOpenTask: (id: string) => void;
  onOpenProject: (id: string) => void;
  onOpenStatus?: (status: string) => void;
  onOpenAgents?: () => void;
  onOpenScheduling: () => void;
  onOpenSchedules?: () => void;
  onOpenDispatchSettings?: () => void;
  onOpenTasks?: () => void;
  onOpenCreateTask?: (projectId?: string) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onOpenFreeSession?: (session: ProjectedFreeSession) => void;
  includeResumableSessions?: boolean;
  onIncludeResumableSessionsChange?: (next: boolean) => void;
  onNewProject: () => void;
  onProjectDeleted?: (id: string) => void;
  onChanged: () => void;
  revision?: number;
  visible?: boolean;
  inboxView?: InboxListView | null;
  onOpenInbox?: (taskId: string, ordered: InboxItemDto[]) => void;
  deckModeSlot?: ReactNode;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [sort, setSort] = useState<InboxSort>("priority");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ProjectDto | null>(null);
  const [restoreEditorId, setRestoreEditorId] = useState<string | null>(null);
  const editing = editingId ? projects.find((item) => item.id === editingId) ?? null : null;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const archivingIdRef = useRef<string | null>(null);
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
  const activeProjects = projects.filter((project) => !project.archivedAt);
  const archivedProjects = projects.filter((project) => Boolean(project.archivedAt));
  async function setProjectArchived(target: ProjectDto, archived: boolean) {
    if (archivingIdRef.current !== null) return;
    archivingIdRef.current = target.id;
    setArchivingId(target.id);
    try {
      const { project: saved } = await api.request<{ project: ProjectDto }>(`/api/projects/${target.id}`, {
        method: "PATCH",
        body: JSON.stringify({ version: target.version, archived }),
      });
      onChanged();
      if (archived) {
        notify(message("projectArchivedToast", saved.name), {
          label: message("undo"),
          onClick: () => { void setProjectArchived(saved, false); },
        });
      } else {
        notify(message("projectRestoredToast", saved.name));
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) onChanged();
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      archivingIdRef.current = null;
      setArchivingId(null);
    }
  }
  // Stable sort keeps server priority for ties; never mutate the shared inbox.
  const sortedInbox = sortInbox(inbox, sort);
  const entries: InboxListEntry[] = inboxView?.entries ?? sortedInbox.map((item) => ({ item, handled: false, departed: false }));
  const visibleCount = inboxView ? inboxView.entries.length : inbox.length;
  const now = Date.now();
  const notifyOffered = inbox.some((item) => item.reason === "stage_timeout" && item.timeout?.mode === "inbox_and_notify");
  const activeList = activeTasks.filter((task) => task.status !== "done" && task.status !== "closed");
  const projectNames = new Map(projects.map((project) => [project.id, project]));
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
  function openEntryItem(taskId: string) {
    if (inboxView) inboxView.onSelect(taskId);
    else if (onOpenInbox) onOpenInbox(taskId, sortedInbox);
    else onOpenTask(taskId);
  }
  return (
    <div className="deck-root page-wrap">
      <div className="deck-wrap">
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
        {deckModeSlot ? <div className="deck-mode-bar">{deckModeSlot}</div> : null}
        <section className="band" id="overview-inbox" aria-labelledby="overview-inbox-heading">
          <div className="band-head">
            <div className="band-title-group">
              <h2 id="overview-inbox-heading" tabIndex={-1}>{t("pendingDecisionsQueue")}</h2>
              <span className="meta">{visibleCount}</span>
            </div>
            <div className="band-tools">
              {notifyOffered && notifyEnabled && permission === "granted" ? <span className="tiny">{t("notificationsEnabled")}</span> : notifyOffered && permission !== "unsupported" ? (
                <Button type="button" variant="outline" size="sm" disabled={notifyBusy || permission === "denied"}
                  title={t("notificationsHelp")} onClick={() => void askForNotifications()}>
                  {permission === "denied" ? t("notificationsBlocked") : t("notificationsEnable")}
                </Button>
              ) : null}
              {(inboxView ? inboxView.entries.length > 0 : inbox.length > 0) ? (
                <div className="seg" role="group" aria-label={t("inboxSort")}>
                  {(Object.keys(inboxSorts) as InboxSort[]).map((value) => (
                    <button key={value} type="button" aria-pressed={sort === value} onClick={() => { setSort(value); inboxView?.onSort(value); }}>{t(inboxSorts[value])}</button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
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
            <div className="attention-tray">
              {entries.map((entry) => {
                const danger = entry.item.reason === "permission";
                const selected = inboxView?.selectedId === entry.item.taskId;
                const permCtx = danger ? entry.item.permissionContext ?? null : null;
                return (
                  <article
                    key={entry.item.taskId}
                    className={`attention-card ${danger ? "danger" : ""} ${permCtx ? "attention-card-permission" : ""}`}
                    data-tone={danger ? "danger" : "warning"}
                    data-active={selected ? "true" : undefined}
                  >
                    {permCtx ? (
                      <InboxPermissionCard
                        item={entry.item}
                        now={now}
                        handled={entry.handled}
                        departed={entry.departed}
                        selected={selected}
                        onOpenTask={openEntryItem}
                        onOpenHosts={onOpenAgents}
                        onResolved={onChanged}
                      />
                    ) : (
                      <InboxRow
                        item={entry.item}
                        now={now}
                        handled={entry.handled}
                        departed={entry.departed}
                        selected={selected}
                        onOpenTask={openEntryItem}
                      />
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
        <RecentSessionsBand
          connections={connections}
          revision={revision}
          visible={visible}
          includeResumable={includeResumableSessions}
          onIncludeResumableChange={onIncludeResumableSessionsChange}
          onOpenFreeSession={onOpenFreeSession}
          onOpenWorkspace={onOpenWorkspace}
          onOpenAgents={onOpenAgents}
        />
        <section className="band" aria-labelledby="band-active-h">
          <div className="band-head">
            <div className="band-title-group">
              <h2 id="band-active-h">{t("activeStream")}</h2>
              <span className="meta">{activeList.length}</span>
            </div>
            {onOpenTasks ? <Button type="button" size="sm" variant="ghost" onClick={onOpenTasks}>{t("allTasksBoard")}</Button> : null}
          </div>
          {activeList.length === 0 ? (
            <p className="empty deck-empty">{t("noActiveTasks")}</p>
          ) : (
            <div className="stream-list">
              {activeList.map((task) => {
                const driver = projectDriverState(projectNames.get(task.projectId), connections, templates).driver;
                const stage = task.currentStageName?.trim();
                const position = task.currentStagePosition;
                const total = task.stageCount ?? 0;
                return (
                  <button key={task.id} type="button" className="stream-row" data-task-id={task.id} onClick={() => onOpenTask(task.id)}>
                    <span className="stream-main">
                      <span className="stream-title-row">
                        <i className={`dot ${statusDot(task.status)}`} aria-hidden="true" />
                        <span className="stream-title">{task.title}</span>
                      </span>
                      <span className="stage-wire">
                        <span className="wire-node active">{stage ? (position && total ? t("stageProgress", stage, position, total) : stage) : t("noActiveStage")}</span>
                        <span className="meta">{task.projectName}</span>
                      </span>
                    </span>
                    <span className="stream-right">
                      {driver ? <Badge tone={driver === "paseo" ? "primary" : "neutral"}>{t(driver === "paseo" ? "driverPaseoStream" : "driverWebhookCallback")}</Badge> : null}
                      <span className="meta">{task.currentAgent?.hostName ? `${task.currentAgent.hostName} · ` : ""}{formatWhen(task.updatedAt, language)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
        <section className="band" id="overview-projects" aria-labelledby="overview-projects-heading">
          <div className="band-head">
            <div className="band-title-group">
              <h2 id="overview-projects-heading" tabIndex={-1}>{t("recentProjects")}</h2>
              <span className="meta">{activeProjects.length}</span>
            </div>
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
            <>
              {activeProjects.length === 0 ? (
                <p className="tiny">{t("noActiveProjectsHint")}</p>
              ) : (
                <div className="table-wrap deck-table-wrap">
                  <table className="project-table proj-table">
                    <thead>
                      <tr>
                        <th>{t("project")}</th>
                        <th>{t("defaultExecutionMode")}</th>
                        <th className="num">{t("inProgress")}</th>
                        <th className="num">{t("awaitingAcceptance")}</th>
                        <th className="num">{t("actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeProjects.map((project) => {
                        const mode = resolveProjectExecutionMode(project, dispatchEnabled);
                        const templateName = project.defaultTemplateId
                          ? names.get(project.defaultTemplateId) ?? (templatesLoaded ? t("templateWasDeleted") : t("templateNotLoaded"))
                          : null;
                        const driver = projectDriverState(project, connections, templates).driver;
                        return (
                          <tr key={project.id}>
                            <td>
                              <div className="chips">
                                <button type="button" className="proj-link" onClick={() => onOpenProject(project.id)}>{project.name}</button>
                                {project.isDefault ? <span className="chip">{t("defaultProjectBadge")}</span> : null}
                                {driver ? <Badge tone={driver === "paseo" ? "primary" : "neutral"}>{t(driver === "paseo" ? "driverPaseo" : "driverWebhook")}</Badge> : null}
                              </div>
                              <div className="tiny">{project.summary || t("noSummary")}</div>
                            </td>
                            <td><span className="project-cell-label">{t("executionMode")} </span>{templateName ?? (mode.kind === "dispatch" ? t("executionModeAutoDispatch") : mode.kind === "direct" ? (mode.model ? t("executionModeDirectWithModel", mode.model) : t("executionModeDirect")) : t("notSet"))}</td>
                            <td className="num"><span className="project-cell-label">{t("inProgress")} </span>{project.counts.in_progress}</td>
                            <td className="num"><span className="project-cell-label">{t("awaitingAcceptance")} </span>{project.counts.awaiting_review}</td>
                            <td className="num row-actions">
                              <div className="detail-actions">
                                <Button type="button" size="sm" variant="outline" disabled={archivingId === project.id} onClick={() => setEditingId(project.id)}>{t("edit")}</Button>
                                {project.isDefault ? null : (
                                  <Button type="button" size="sm" variant="ghost" disabled={archivingId !== null} onClick={() => { void setProjectArchived(project, true); }}>
                                    {archivingId === project.id ? t("archiving") : t("archive")}
                                  </Button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {archivedProjects.length > 0 ? (
                <Disclosure
                  className="archived-projects-disclosure"
                  open={archivedOpen}
                  onOpenChange={setArchivedOpen}
                  summary={t("archivedProjectsDisclosure", archivedProjects.length)}
                  meta={archivedOpen ? t("archivedProjectsOpenMeta") : t("archivedProjectsFoldMeta")}
                >
                  <div className="archived-projects-list">
                    {archivedProjects.map((project) => {
                      let taskTotal = 0;
                      for (const status of TASK_STATUSES) taskTotal += project.counts[status];
                      const archivedDate = project.archivedAt ? project.archivedAt.slice(0, 10) : "";
                      return (
                        <div key={project.id} className="archived-project-row">
                          <div className="archived-project-info">
                            <button type="button" className="linkish" onClick={() => onOpenProject(project.id)}>{project.name}</button>
                            {project.counts.in_progress > 0 ? <Badge tone="primary">{t("archivedProjectInProgressBadge", project.counts.in_progress)}</Badge> : null}
                            <span className="archived-project-meta">
                              {t("archivedProjectTaskCount", taskTotal)}
                              {archivedDate ? ` · ${t("archivedProjectArchivedOn", archivedDate)}` : ""}
                            </span>
                          </div>
                          <div className="detail-actions">
                            <Button type="button" size="sm" variant="outline" disabled={archivingId !== null} onClick={() => { void setProjectArchived(project, false); }}>
                              {archivingId === project.id ? t("restoring") : t("restore")}
                            </Button>
                            <Button type="button" size="sm" variant="ghost" disabled={archivingId === project.id} onClick={() => setEditingId(project.id)}>
                              {t("edit")}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </Disclosure>
              ) : null}
            </>
          )}
        </section>
        <ScheduleDigest connections={connections} revision={revision} onOpenSchedules={onOpenSchedules ?? onOpenScheduling} />
        <DeckBandSlot />
      </div>
      <DeckEntry
        projects={projects}
        connections={connections}
        templates={templates}
        onChanged={onChanged}
        onOpenTask={onOpenTask}
        onOpenCreateTask={(projectId) => onOpenCreateTask?.(projectId)}
        onOpenWorkspace={onOpenWorkspace}
      />
      <ProjectEditor
        project={editing}
        templates={templates}
        templatesLoaded={templatesLoaded}
        connections={connections}
        focusDeleteButton={restoreEditorId !== null && editing?.id === restoreEditorId}
        deleteButtonRef={editDeleteTriggerRef}
        onFocusedDelete={() => setRestoreEditorId(null)}
        onClose={() => setEditingId(null)}
        onSaved={() => { setEditingId(null); onChanged(); }}
        onRefresh={onChanged}
        onOpenScheduling={onOpenScheduling}
        onOpenDispatchSettings={onOpenDispatchSettings}
        onRequestDelete={(project, trigger) => {
          deleteTriggerRef.current = trigger;
          setRestoreEditorId(project.id);
          setEditingId(null);
          setDeleting(project);
        }}
      />
      <DeleteProjectDialog
        project={deleting}
        triggerRef={deleteTriggerRef}
        reopenEditor={restoreEditorId !== null}
        onClose={() => {
          const prevId = restoreEditorId;
          setDeleting(null);
          if (prevId) setEditingId(prevId);
        }}
        onDeleted={(id) => {
          setRestoreEditorId(null);
          setDeleting(null);
          onProjectDeleted?.(id);
          onChanged();
        }}
      />
    </div>
  );
}

function InboxPermissionCard({
  item,
  now,
  onOpenTask,
  onOpenHosts,
  onResolved,
  handled = false,
  departed = false,
  selected = false,
}: {
  item: InboxItemDto;
  now: number;
  onOpenTask: (id: string) => void;
  onOpenHosts?: () => void;
  onResolved: () => void;
  handled?: boolean;
  departed?: boolean;
  selected?: boolean;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const since = item.waitingSince || item.updatedAt;
  const wait = formatWaitDuration(since, language, now);
  const permCtx = item.permissionContext!;
  const metaParts = [
    item.projectName,
    item.stageName?.trim() || null,
    permCtx.hostName,
  ].filter((value): value is string => Boolean(value));

  return (
    <div className="inbox-perm-shell" data-task-id={item.taskId} data-active={selected ? "true" : undefined}>
      <div className="inbox-row-head inbox-perm-head">
        <button type="button" className="inbox-perm-title-btn" onClick={() => onOpenTask(item.taskId)}>
          <span className="row-title" title={item.title}>{item.title}</span>
        </button>
        <span className="inbox-row-status">
          <span className="chip" data-kind={item.reason}>{inboxBadge(item, language)}</span>
          {handled ? <span className="chip" data-kind="handled">{t("inboxHandled")}</span> : null}
          {!handled && departed ? <span className="chip" data-kind="handled">{t("inboxNoLongerPending")}</span> : null}
          {wait ? <time className="tiny inbox-wait" dateTime={since} title={formatWhen(since, language, "absolute")}>{wait}</time> : null}
        </span>
      </div>
      <PermissionRequestCard
        taskId={item.taskId}
        context={permCtx}
        variant="deck"
        metaParts={metaParts}
        onOpenHosts={onOpenHosts}
        onResolved={onResolved}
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
  const briefBottomLine = item.briefSummary?.bottomLine?.trim();
  const actor = legacyReviewer || briefBottomLine ? null : item.waitingActor?.label?.trim();
  const detail = briefBottomLine
    ? t("inboxBriefBottomLine", briefBottomLine)
    : legacyReviewer && item.reason === "awaiting_review"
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
      <span className="attention-card-body">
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
      </span>
      <ChevronRight className="attention-chevron" size={16} aria-hidden="true" />
    </button>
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
  const projectId = project?.id;
  useEffect(() => {
    if (projectId) deletedRef.current = false;
    setError(null);
    setBusy(false);
  }, [projectId]);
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
