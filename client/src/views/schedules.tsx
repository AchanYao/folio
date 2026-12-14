import { notify } from "@/components/ui/feedback";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ConnectionDto, HostSchedulesDto, ProjectDto, ScheduleDetailDto, ScheduleImportedTaskDto, ScheduleRunDto, ScheduleRunTaskPreviewDto, ScheduleRunTaskResultDto, ScheduleSummaryDto, ScheduleTargetDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { locateModel, modelChoices, type ModelCatalog } from "@/lib/model-catalog";
import { formatWhen } from "@/lib/format";
import { errorText, taskStatusLabel } from "@/lib/labels";
import { display, message, wrapMessage, type DisplayText, type MessageKey } from "@/lib/messages";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { projectOptionText } from "@/lib/project-label";

type Catalog = ModelCatalog & {
  projects?: CatalogProject[];
  workspaces?: Array<{ id?: string; cwd: string; title?: string | null }>;
};

type Draft = {
  connectionId: string;
  targetKind: "new-agent" | "agent";
  agentId: string;
  manualAgentId: string;
  agentQuery: string;
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  provider: string;
  modeId: string;
  thinkingOptionId: string;
  cwd: string;
  isolation: "" | "local" | "worktree";
  archiveOnFinish: boolean;
  maxRuns: string;
  expiresAt: string;
  runOnCreate: boolean;
};

type Selection = { connectionId: string; id: string };

type EditorState = { mode: "create" } | { mode: "edit"; target: ScheduleSummaryDto };

type ConfirmTarget = {
  action: "delete" | "run-once";
  connectionId: string;
  connectionName: string;
  scheduleId: string;
  scheduleName: string;
};

const SCHEDULE_STATUS_KEY = { active: "scheduleStatusActive", paused: "scheduleStatusPaused", completed: "completed" } as const satisfies Record<ScheduleSummaryDto["status"], MessageKey>;
const RUN_STATUS_KEY = { running: "running", succeeded: "scheduleRunSucceeded", failed: "failed" } as const satisfies Record<ScheduleRunDto["status"], MessageKey>;
const AGENT_STATUS_KEY = { initializing: "starting", idle: "hostSessionIdle", running: "running", error: "scheduleAgentError", closed: "closed", unknown: "scheduleAgentUnknown" } as const satisfies Record<string, MessageKey>;

type ImportDialog = {
  connectionId: string;
  scheduleId: string;
  runId: string;
  phase: "loading" | "ready" | "error";
  error: DisplayText | null;
  preview: ScheduleRunTaskPreviewDto | null;
  projectId: string;
  title: string;
};

export function Schedules({ connections, projects = [], onOpenTask }: { connections: ConnectionDto[]; projects?: ProjectDto[]; onOpenTask?: (id: string) => void }) {
  const language = useLanguage();
  const t = useTranslator();
  const [hosts, setHosts] = useState<HostSchedulesDto[]>([]);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Selection | null>(null);
  const [detail, setDetail] = useState<ScheduleDetailDto | null>(null);
  const [logBundle, setLogBundle] = useState<{ key: string; runs: ScheduleRunDto[] } | null>(null);
  const [listPhase, setListPhase] = useState<"loading" | "ready" | "error">("loading");
  const [detailPhase, setDetailPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [logsPhase, setLogsPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [detailError, setDetailError] = useState<DisplayText | null>(null);
  const [logsError, setLogsError] = useState<DisplayText | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [refreshError, setRefreshError] = useState<DisplayText | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [confirm, setConfirm] = useState<ConfirmTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState<ImportDialog | null>(null);
  const selectedRef = useRef(selected);
  const selectionVersion = useRef(0);
  const detailSeq = useRef(0);
  const logsSeq = useRef(0);
  const importSeq = useRef(0);
  const importTrigger = useRef<HTMLButtonElement | null>(null);
  selectedRef.current = selected;

  const schedules = useMemo(() => hosts.flatMap((host) => host.schedules), [hosts]);
  const problems = hosts.filter((host) => !host.online);
  const current = schedules.find((item) => item.connectionId === selected?.connectionId && item.id === selected.id) ?? null;
  const detailMatches = detail && selected && detail.connectionId === selected.connectionId && detail.id === selected.id ? detail : null;
  const view = detailMatches ?? current;
  const targetView = view ? describedTarget(view, connections, t) : null;
  const logKey = selected ? `${selected.connectionId}:${selected.id}` : "";
  const logsMatch = logBundle && logBundle.key === logKey ? logBundle.runs : null;

  async function load(preferred?: Selection | null) {
    const seen = selectionVersion.current;
    const query = filter ? `?connectionId=${encodeURIComponent(filter)}` : "";
    const payload = await api.request<{ hosts: HostSchedulesDto[] }>(`/api/schedules${query}`);
    setHosts(payload.hosts);
    setListPhase("ready");
    if (selectionVersion.current !== seen) return payload.hosts;
    const visible = payload.hosts.flatMap((host) => host.schedules);
    const wanted = preferred === undefined ? selectedRef.current : preferred;
    const keep = wanted && visible.some((item) => item.connectionId === wanted.connectionId && item.id === wanted.id) ? wanted : null;
    setSelected((prev) => {
      if (!keep) return null;
      if (prev && prev.connectionId === keep.connectionId && prev.id === keep.id) return prev;
      return { connectionId: keep.connectionId, id: keep.id };
    });
    if (!keep) {
      setDetail(null);
      setLogBundle(null);
      setConfirm(null);
      setDetailPhase("idle");
      setLogsPhase("idle");
    }
    return payload.hosts;
  }

  function refreshDetail(target: Selection) {
    const detailTicket = ++detailSeq.current;
    const logsTicket = ++logsSeq.current;
    const key = `${target.connectionId}:${target.id}`;
    setDetail(null);
    setLogBundle(null);
    setDetailPhase("loading");
    setLogsPhase("loading");
    setDetailError(null);
    setLogsError(null);
    void api.request<{ schedule: ScheduleDetailDto }>(`/api/connections/${target.connectionId}/schedules/${target.id}`).then((payload) => {
      if (detailTicket !== detailSeq.current) return;
      setDetail(payload.schedule);
      setDetailPhase("ready");
    }).catch((err: unknown) => {
      if (detailTicket !== detailSeq.current) return;
      setDetailPhase("error");
      setDetailError(errorText(err));
    });
    void api.request<{ runs: ScheduleRunDto[] }>(`/api/connections/${target.connectionId}/schedules/${target.id}/logs`).then((payload) => {
      if (logsTicket !== logsSeq.current) return;
      setLogBundle({ key, runs: payload.runs });
      setLogsPhase("ready");
    }).catch((err: unknown) => {
      if (logsTicket !== logsSeq.current) return;
      setLogsPhase("error");
      setLogsError(errorText(err));
    });
  }

  useEffect(() => {
    let stop = false;
    setListPhase("loading");
    load(selectedRef.current).catch((err: unknown) => {
      if (stop) return;
      setListPhase("error");
      setError(errorText(err));
    });
    return () => {
      stop = true;
    };
  }, [filter]);

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      setLogBundle(null);
      setDetailPhase("idle");
      setLogsPhase("idle");
      return;
    }
    refreshDetail(selected);
  }, [selected]);

  function choose(item: ScheduleSummaryDto) {
    if (selected?.connectionId === item.connectionId && selected.id === item.id) return;
    selectionVersion.current += 1;
    setConfirm(null);
    setEditor(null);
    setDetail(null);
    setLogBundle(null);
    setDetailError(null);
    setLogsError(null);
    setDetailPhase("loading");
    setLogsPhase("loading");
    setSelected({ connectionId: item.connectionId, id: item.id });
  }

  async function commit(write: () => Promise<void>, success: DisplayText, refresh: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setRefreshError(null);

    try {
      await write();
    } catch (err) {
      setError(errorText(err));
      return;
    } finally {
      setBusy(false);
    }
    notify(success);
    try {
      await refresh();
    } catch (err) {
      setRefreshError(wrapMessage("scheduleRefreshFailed", errorText(err)));
    }
  }

  async function refreshAfterWrite(target: Selection | null) {
    await load(target);
    const active = selectedRef.current;
    if (target && active && active.connectionId === target.connectionId && active.id === target.id) {
      refreshDetail(target);
    }
  }

  function ask(action: ConfirmTarget["action"]) {
    if (!view) return;
    setConfirm({
      action,
      connectionId: view.connectionId,
      connectionName: view.connectionName,
      scheduleId: view.id,
      scheduleName: scheduleTitle(view),
    });
  }

  async function openImport(run: ScheduleRunDto) {
    if (!selected) return;
    const seq = ++importSeq.current;
    const target = { connectionId: selected.connectionId, scheduleId: selected.id, runId: run.id };
    setImporting({ ...target, phase: "loading", error: null, preview: null, projectId: "", title: "" });
    try {
      const headers = new Headers();
      if (api.csrf) headers.set("x-desk-csrf", api.csrf);
      const preview = await api.request<ScheduleRunTaskPreviewDto>(
        `/api/connections/${target.connectionId}/schedules/${target.scheduleId}/runs/${target.runId}/task-preview`,
        { headers },
      );
      if (importSeq.current !== seq) return;
      setImporting({ ...target, phase: "ready", error: null, preview, projectId: "", title: preview.draft.title });
    } catch (err) {
      if (importSeq.current !== seq) return;
      setImporting({ ...target, phase: "error", error: errorText(err), preview: null, projectId: "", title: "" });
    }
  }

  async function confirmImport() {
    if (!importing?.preview || importing.preview.existingTask || !importing.preview.previewToken || !importing.projectId || importing.title.trim().length === 0) return;
    const current = importing;
    const previewToken = importing.preview.previewToken;
    setBusy(true);
    try {
      const result = await api.request<ScheduleRunTaskResultDto>(
        `/api/connections/${current.connectionId}/schedules/${current.scheduleId}/runs/${current.runId}/task`,
        { method: "POST", body: JSON.stringify({ projectId: current.projectId, title: current.title, previewToken }) },
      );
      rememberImport(current, result.task);
      if (result.deduplicated) notify(message("scheduleImportDeduplicated", result.task.projectName));
      importSeq.current += 1;
      setImporting(null);
      onOpenTask?.(result.task.id);
    } catch (err) {
      setImporting((item) => item && item.runId === current.runId ? { ...item, error: errorText(err) } : item);
    } finally {
      setBusy(false);
    }
  }

  function rememberImport(current: ImportDialog, task: ScheduleRunTaskResultDto["task"]) {
    const importedTask: ScheduleImportedTaskDto = {
      id: task.id,
      title: task.title,
      projectId: task.projectId,
      projectName: task.projectName,
      status: task.status,
      workflowState: task.workflowState,
    };
    setLogBundle((bundle) => {
      if (!bundle || bundle.key !== `${current.connectionId}:${current.scheduleId}`) return bundle;
      return { ...bundle, runs: bundle.runs.map((item) => item.id === current.runId ? { ...item, importedTask } : item) };
    });
  }

  function closeImport() {
    importSeq.current += 1;
    setImporting(null);
  }

  return (
    <div className="page-wrap wide">
      <div className="page-head">
        <div>
          <h2>{t("schedules")}</h2>
        </div>
        <div className="detail-actions">
          <Button type="button" variant="outline" onClick={() => void load().catch((err: unknown) => { setListPhase("error"); setError(errorText(err)); })}>{t("shareRefresh")}</Button>
          <Button type="button" onClick={() => setEditor({ mode: "create" })}>{t("scheduleNew")}</Button>
        </div>
      </div>
      <div className="toolbar">
        <label className="field">
          <span className="field-label">{t("setupProposalHost")}</span>
          <select aria-label={t("scheduleFilterHosts")} value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="">{t("scheduleAllHosts")}</option>
            {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      </div>
      {problems.length > 0 ? (
        <div className="note bad" role="status">
          {problems.map((host) => <p key={host.connectionId}>{t("scheduleHostLine", host.connectionName, host.error || t("scheduleListUnreadable"))}</p>)}
        </div>
      ) : null}
      {refreshError ? <p className="note bad" role="status">{display(refreshError, language)}</p> : null}
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div className="master">
        <div className="stack" aria-busy={listPhase === "loading"}>
          {listPhase === "loading" && schedules.length === 0 ? <p className="empty">{t("scheduleLoading")}</p> : null}
          {listPhase === "error" && schedules.length === 0 ? <p className="empty">{t("scheduleListFailed")}</p> : null}
          {listPhase === "ready" && schedules.length === 0 ? (
            <p className="empty">{problems.length > 0 ? t("scheduleEmptyOffline") : t("scheduleEmpty")}</p>
          ) : null}
          {schedules.map((item) => (
            <button
              key={`${item.connectionId}:${item.id}`}
              type="button"
              className="agent-card"
              data-schedule-id={item.id}
              data-connection-id={item.connectionId}
              data-active={selected?.id === item.id && selected.connectionId === item.connectionId ? "true" : "false"}
              onClick={() => choose(item)}
            >
              <strong>{scheduleTitle(item)}</strong>
              <span className="chips">
                <span className="chip">{item.connectionName}</span>
                <span className="chip" data-kind={item.status}>{t(SCHEDULE_STATUS_KEY[item.status])}</span>
                <span className="chip">{scheduleTargetChip(item, connections, t)}</span>
              </span>
              <span className="muted">{t("scheduleNextChip", cadenceText(item, t), item.nextRunAt ? formatWhen(item.nextRunAt, language) : t("scheduleUnscheduled"))}</span>
            </button>
          ))}
        </div>
        <article className="detail detail-page" aria-busy={detailPhase === "loading"}>
          {view ? (
            <>
              <div className="host-card-head">
                <div>
                  <h2>{scheduleTitle(view)}</h2>
                  <span className="chips">
                    <span className="chip" data-kind={view.status}>{t(SCHEDULE_STATUS_KEY[view.status])}</span>
                    <span className="chip">{view.connectionName}</span>
                  </span>
                  {detailPhase === "loading" && !detailMatches ? <p className="muted">{t("scheduleLoadingDetail")}</p> : null}
                  {detailPhase === "error" ? <p className="note bad">{t("scheduleDetailFailed")}{detailError ? ` ${display(detailError, language)}` : null}</p> : null}
                </div>
                <div className="detail-actions">
                  {view.status === "paused" ? (
                    <Button type="button" variant="outline" disabled={busy} onClick={() => void commit(async () => {
                      await api.request(`/api/connections/${view.connectionId}/schedules/${view.id}/resume`, { method: "POST", body: "{}" });
                    }, message("scheduleResumed"), () => refreshAfterWrite(selected))}>{t("scheduleResume")}</Button>
                  ) : (
                    <Button type="button" variant="outline" disabled={busy || view.status === "completed"} onClick={() => void commit(async () => {
                      await api.request(`/api/connections/${view.connectionId}/schedules/${view.id}/pause`, { method: "POST", body: "{}" });
                    }, message("schedulePaused"), () => refreshAfterWrite(selected))}>{t("schedulePause")}</Button>
                  )}
                  <Button type="button" variant="outline" disabled={busy} onClick={() => ask("run-once")}>{t("scheduleRunNow")}</Button>
                  <Button type="button" variant="outline" disabled={busy} onClick={() => { if (view) setEditor({ mode: "edit", target: view }); }}>{t("edit")}</Button>
                  <Button type="button" variant="quiet-danger" size="sm" disabled={busy} onClick={() => ask("delete")}>{t("delete")}</Button>
                </div>
              </div>
              <section className="section">
                <h3>{t("scheduleConfig")}</h3>
                <div className="kv">
                  <span>Prompt</span><span className="break">{view.prompt}</span>
                  <span>Cron</span><span>{cadenceText(view, t)}</span>
                  <span>{t("scheduleTarget")}</span><span className="break">{targetView?.text}</span>
                  <span>{t("scheduleCap")}</span><span>{t("scheduleLimitLine", view.maxRuns ?? t("unlimited"), view.expiresAt ? formatWhen(view.expiresAt, language) : t("scheduleNone"))}</span>
                  <span>{t("scheduleNextRun")}</span><span>{view.nextRunAt ? formatWhen(view.nextRunAt, language) : t("scheduleUnscheduled")}</span>
                  <span>{t("scheduleLastRun")}</span><span>{view.lastRunAt ? formatWhen(view.lastRunAt, language) : t("scheduleNotRun")}</span>
                </div>
                {view.target.type === "new-agent" && view.target.config.mcpServers ? (
                  <div>
                    <p className="muted">{t("scheduleMcpRedacted")}</p>
                    {Object.entries(view.target.config.mcpServers).map(([name, server]) => (
                      <p key={name} className="break"><strong>{name}</strong> · {Object.keys(server).join(t("scheduleFieldJoiner")) || t("scheduleNoFields")}</p>
                    ))}
                  </div>
                ) : null}
              </section>
              {targetView?.missing ? <p className="note">{t("scheduleAgentMissing")}</p> : null}
              <section className="section">
                <div className="host-card-head">
                  <h3>{t("scheduleLogs")}</h3>
                  <Button type="button" size="sm" variant="outline" disabled={!selected} onClick={() => { if (selected) refreshDetail(selected); }}>{t("scheduleRefreshLogs")}</Button>
                </div>
                {logsPhase === "loading" ? <p className="muted">{t("scheduleLoadingLogs")}</p> : null}
                {logsPhase === "error" ? <p className="note bad">{t("scheduleLogsFailed")}{logsError ? ` ${display(logsError, language)}` : null}</p> : null}
                {logsPhase === "ready" && logsMatch?.length === 0 ? <p className="muted">{t("scheduleNoLogs")}</p> : null}
                {logsPhase === "ready" && logsMatch ? logsMatch.map((run) => (
                  <article key={run.id} className="run-card">
                    <span className="chips">
                      <span className="chip" data-kind={run.status}>{t(RUN_STATUS_KEY[run.status])}</span>
                      <span className="muted">{formatWhen(run.startedAt, language)} → {run.endedAt ? formatWhen(run.endedAt, language) : t("scheduleNotEnded")}</span>
                    </span>
                    <p className="muted">{t("scheduleTriggered", formatWhen(run.scheduledFor, language), run.agentId || t("scheduleNone"))}</p>
                    {run.output ? <details><summary>{t("usageOutput")}</summary><pre className="break">{run.output}</pre></details> : null}
                    {run.error ? <details><summary>{t("scheduleRunError")}</summary><pre className="break">{run.error}</pre></details> : null}
                    {run.importedTask ? (
                      <div className="detail-actions">
                        <span className="muted">{t("scheduleImportedTask", taskStatusLabel(run.importedTask.status, language), run.importedTask.projectName)}</span>
                        <Button type="button" size="sm" variant="outline" onClick={() => onOpenTask?.(run.importedTask?.id ?? "")}>{t("openTask")}</Button>
                      </div>
                    ) : run.status === "succeeded" && run.output?.trim() ? (
                      <div className="detail-actions">
                        <Button type="button" size="sm" onClick={(event) => { importTrigger.current = event.currentTarget; void openImport(run); }}>{t("scheduleConvert")}</Button>
                      </div>
                    ) : null}
                  </article>
                )) : null}
              </section>
            </>
          ) : <p className="empty">{listPhase === "loading" ? t("scheduleLoading") : t("schedulePickOne")}</p>}
        </article>
      </div>
      {editor ? (
        <ScheduleForm
          key={editor.mode === "edit" ? `${editor.target.connectionId}:${editor.target.id}` : "create"}
          mode={editor.mode}
          connections={connections}
          target={editor.mode === "edit" ? editor.target : null}
          onClose={() => setEditor(null)}
          onSaved={async (connectionId, id) => {
            setEditor(null);
            notify(message("scheduleSaved"));
            setError(null);
            setRefreshError(null);
            const same = selectedRef.current?.connectionId === connectionId && selectedRef.current.id === id;
            if (!same) {
              selectionVersion.current += 1;
              setConfirm(null);
              setDetail(null);
              setLogBundle(null);
              setSelected({ connectionId, id });
            }
            try {
              await load({ connectionId, id });
              if (same) refreshDetail({ connectionId, id });
            } catch (err) {
              setRefreshError(wrapMessage("scheduleRefreshFailed", errorText(err)));
            }
          }}
        />
      ) : null}
      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }} title={confirm?.action === "delete" ? t("scheduleDeleteTitle") : t("scheduleRunNow")} description={confirm?.action === "delete"
        ? t("scheduleDeleteDescription")
        : t("scheduleRunDescription")}>
        {confirm ? (
          <div className="form-grid">
            <p data-confirm-host>{t("scheduleConfirmHost", confirm.connectionName)}</p>
            <p data-confirm-schedule>{t("scheduleConfirmSchedule", confirm.scheduleName, confirm.scheduleId)}</p>
            <div className="detail-actions">
              <Button type="button" variant="outline" onClick={() => setConfirm(null)}>{t("cancel")}</Button>
              <Button type="button" variant={confirm.action === "delete" ? "danger" : "default"} disabled={busy} onClick={() => {
                const target = confirm;
                void commit(async () => {
                  if (target.action === "delete") {
                    await api.request(`/api/connections/${target.connectionId}/schedules/${target.scheduleId}`, { method: "DELETE" });
                    return;
                  }
                  await api.request(`/api/connections/${target.connectionId}/schedules/${target.scheduleId}/run-once`, { method: "POST", body: "{}" });
                }, message(target.action === "delete" ? "scheduleDeleted" : "scheduleRunTriggered"), async () => {
                  setConfirm(null);
                  if (target.action === "delete") {
                    if (selectedRef.current?.connectionId === target.connectionId && selectedRef.current.id === target.scheduleId) {
                      selectionVersion.current += 1;
                      setSelected(null);
                    }
                    await load(null);
                    return;
                  }
                  await refreshAfterWrite({ connectionId: target.connectionId, id: target.scheduleId });
                });
              }}>{confirm.action === "delete" ? t("confirmCommentDeletion") : t("scheduleConfirmRun")}</Button>
            </div>
          </div>
        ) : null}
      </Dialog>
      <Dialog
        open={importing !== null}
        onOpenChange={(open) => { if (!open && !busy) closeImport(); }}
        onCloseAutoFocus={(event) => {
          const trigger = importTrigger.current;
          if (!trigger) return;
          event.preventDefault();
          trigger.focus();
        }}
        className="import-dialog"
        title={t("scheduleConvert")}
        description={t("scheduleImportDescription")}
      >
        {importing ? (
          <div className="form-grid">
            {importing.phase === "loading" ? <p className="muted">{t("scheduleImportLoading")}</p> : null}
            {importing.error ? <p className="note bad" role="status">{display(importing.error, language)}</p> : null}
            {importing.preview ? <ImportPreview importing={importing} projects={projects} busy={busy} onProject={(projectId) => setImporting((item) => item ? { ...item, projectId } : item)} onTitle={(title) => setImporting((item) => item ? { ...item, title } : item)} onCancel={closeImport} onConfirm={() => void confirmImport()} onOpen={() => { const id = importing.preview?.existingTask?.id; closeImport(); if (id) onOpenTask?.(id); }} /> : importing.phase === "error" ? (
              <div className="detail-actions">
                <Button type="button" variant="outline" onClick={closeImport}>{t("cancel")}</Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}

function ImportPreview({
  importing,
  projects,
  busy,
  onProject,
  onTitle,
  onCancel,
  onConfirm,
  onOpen,
}: {
  importing: ImportDialog;
  projects: ProjectDto[];
  busy: boolean;
  onProject: (projectId: string) => void;
  onTitle: (title: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
  onOpen: () => void;
}) {
  const preview = importing.preview;
  const t = useTranslator();
  if (!preview) return null;
  const existing = preview.existingTask;
  return (
    <>
      <p className="import-source">{t("scheduleImportHost", preview.source.connectionName, preview.source.connectionId)}</p>
      <p className="import-source">{t("scheduleImportSchedule", preview.source.scheduleName || t("scheduleUntitled"), preview.source.scheduleId)}</p>
      <p className="import-source">{t("scheduleImportRun", preview.source.runId)}</p>
      {existing ? <p className="note" role="status">{t("scheduleImportExists", existing.title, existing.projectName)}</p> : (
        <>
          <label className="field">
            <span className="field-label">{t("project")}</span>
            <select aria-label={t("scheduleSelectProject")} value={importing.projectId} onChange={(event) => onProject(event.target.value)}>
              <option value="">{t("scheduleChooseProject")}</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{projectOptionText(project.name, project.isDefault, t("defaultProjectMark"))}</option>)}
            </select>
          </label>
          {projects.length === 0 ? <p className="note">{t("scheduleNoProjects")}</p> : null}
          <label className="field">
            <span className="field-label">{t("title")}</span>
            <input aria-label={t("scheduleTaskTitle")} value={importing.title} onChange={(event) => onTitle(event.target.value)} />
          </label>
          <p className="muted">{t("scheduleImportNoAutoStart")}</p>
        </>
      )}
      {busy ? <p className="note" role="status">{t("scheduleImportCreating")}</p> : null}
      {preview.truncation.truncated ? (
        <p className="note" role="status">{t("scheduleImportTruncated", preview.truncation.originalOutputLength, preview.truncation.savedOutputLength)}</p>
      ) : null}
      <pre className="import-preview">{preview.draft.description}</pre>
      <div className="detail-actions">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t("cancel")}</Button>
        {existing ? <Button type="button" onClick={onOpen}>{t("openTask")}</Button> : (
          <Button type="button" disabled={busy || importing.projectId === "" || importing.title.trim().length === 0 || !preview.previewToken} onClick={onConfirm}>{t("scheduleConfirmCreate")}</Button>
        )}
      </div>
    </>
  );
}

function ScheduleForm({
  mode,
  connections,
  target,
  onClose,
  onSaved,
}: {
  mode: "create" | "edit";
  connections: ConnectionDto[];
  target: ScheduleSummaryDto | null;
  onClose: () => void;
  onSaved: (connectionId: string, id: string) => Promise<void>;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const online = connections.filter((item) => item.connection === "connected" || item.freshness === "live");
  const lockedHost = mode === "edit" ? connections.find((item) => item.id === target?.connectionId) : undefined;
  const choices = lockedHost ? [lockedHost] : online;
  const promptRedacted = mode === "edit" && Boolean(target && (target.promptRedacted || promptHasPlaceholder(target.prompt)));
  const [draft, setDraft] = useState(() => {
    const seeded = blankDraft(choices[0]?.id ?? "", mode, mode === "edit" ? target : null);
    return promptRedacted ? { ...seeded, prompt: "" } : seeded;
  });
  const [initial] = useState(() => blankDraft(choices[0]?.id ?? "", mode, mode === "edit" ? target : null));
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [catalogError, setCatalogError] = useState<DisplayText | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [saving, setSaving] = useState(false);
  const catalogTicket = useRef(0);
  const projects = catalogProjects(catalog ?? {});
  const located = locateModel(catalog, draft.provider);
  const modelOptions = modelChoices(catalog);
  const agentLocked = mode === "edit" && target != null && (target.target.type === "agent" || !target.target.config.model);
  const existingAgent = mode === "create" && draft.targetKind === "agent";
  const hideNewAgentFields = agentLocked || existingAgent;
  const selectedHost = connections.find((item) => item.id === draft.connectionId);
  const liveSnapshot = selectedHost?.freshness === "live";
  const liveAgents = liveSnapshot ? selectableAgents(selectedHost) : [];
  const agentChoices = liveAgents.filter((agent) => agentMatches(agent, draft.agentQuery));
  const pickedAgent = liveAgents.find((agent) => agent.id === draft.agentId) ?? null;
  const typedAgentId = draft.manualAgentId.trim();
  const effectiveAgentId = typedAgentId || (liveSnapshot ? draft.agentId.trim() : "");
  const boundAgent = mode === "edit" && target?.target.type === "agent" ? describedTarget(target, connections, t) : null;

  useEffect(() => {
    if (!draft.connectionId) return;
    const ticket = ++catalogTicket.current;
    let stop = false;
    api.request<Catalog>(`/api/connections/${draft.connectionId}/catalog`).then((payload) => {
      if (stop || ticket !== catalogTicket.current) return;
      setCatalog(payload);
      setCatalogError(null);
    }).catch((err: unknown) => {
      if (stop || ticket !== catalogTicket.current) return;
      setCatalogError(errorText(err));
    });
    return () => {
      stop = true;
    };
  }, [draft.connectionId]);

  function changeConnection(connectionId: string) {
    catalogTicket.current += 1;
    setCatalog(null);
    setCatalogError(null);
    setDraft({ ...draft, connectionId, provider: "", modeId: "", thinkingOptionId: "", cwd: "", agentId: "", manualAgentId: "", agentQuery: "" });
  }

  function setProvider(provider: string) {
    setDraft(sanitize(catalog, { ...draft, provider }));
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const runsError = maxRunsError(draft.maxRuns);
    if (runsError) {
      setError(runsError);
      return;
    }
    if (promptRedacted && promptHasPlaceholder(draft.prompt)) {
      setError(message("schedulePromptRedacted"));
      return;
    }
    if (existingAgent && effectiveAgentId === "") {
      setError(message(liveSnapshot ? "scheduleNeedAgent" : "scheduleNeedAgentId"));
      return;
    }
    const body = mode === "edit" ? editPatch(initial, draft, agentLocked, promptRedacted) : createBody(draft, effectiveAgentId);
    setSaving(true);
    try {
      if (mode === "edit") {
        if (!target) {
          setError(message("scheduleMissingEdit"));
          return;
        }
        const saved = await api.request<{ schedule: ScheduleSummaryDto }>(`/api/connections/${target.connectionId}/schedules/${target.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await onSaved(saved.schedule.connectionId, saved.schedule.id);
        return;
      }
      if (!draft.connectionId) {
        setError(message("scheduleNeedHost"));
        return;
      }
      const saved = await api.request<{ schedule: ScheduleSummaryDto }>(`/api/connections/${draft.connectionId}/schedules`, { method: "POST", body: JSON.stringify(body) });
      await onSaved(saved.schedule.connectionId, saved.schedule.id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={mode === "edit" ? t("scheduleEditTitle") : t("scheduleCreateTitle")} description={mode === "edit"
      ? t("scheduleEditDescription")
      : existingAgent
        ? t("scheduleExistingAgentDescription")
        : t("scheduleNewAgentDescription")}>
      <form className="form-grid" onSubmit={(event) => void save(event)}>
        <Field label={t("setupProposalHost")} required>
          <select aria-label={t("scheduleTargetHost")} value={draft.connectionId} disabled={mode === "edit"} onChange={(event) => changeConnection(event.target.value)}>
            <option value="">{t("scheduleChooseOnlineHost")}</option>
            {choices.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
        {catalogError ? <p className="note bad">{display(catalogError, language)}</p> : null}
        {mode === "create" ? (
          <Field label={t("scheduleTarget")} required>
            <select aria-label={t("scheduleTargetKind")} value={draft.targetKind} onChange={(event) => setDraft({ ...draft, targetKind: event.target.value === "agent" ? "agent" : "new-agent" })}>
              <option value="new-agent">{t("scheduleNewAgent")}</option>
              <option value="agent">{t("scheduleExistingAgent")}</option>
            </select>
          </Field>
        ) : null}
        {agentLocked && target ? (
          <p className="note">
            {target.target.type === "agent" ? t("scheduleLockedAgent") : t("scheduleLockedModel")}
          </p>
        ) : null}
        {boundAgent ? <p className="note">{boundAgent.missing ? t("scheduleCurrentSessionMissing", boundAgent.text) : t("scheduleCurrentSession", boundAgent.text)}</p> : null}
        {existingAgent ? (
          <>
            {liveSnapshot ? (
              <>
                <Field label={t("scheduleFilterSessions")}>
                  <input aria-label={t("scheduleFilterSessions")} value={draft.agentQuery} onChange={(event) => setDraft({ ...draft, agentQuery: event.target.value })} />
                </Field>
                <div className="schedule-agent-list" role="listbox" aria-label={t("scheduleExistingSessions")}>
                  {agentChoices.map((agent) => (
                    <button
                      key={agent.id}
                      type="button"
                      role="option"
                      className="schedule-agent-option"
                      data-agent-id={agent.id}
                      aria-selected={typedAgentId === "" && draft.agentId === agent.id}
                      onClick={() => setDraft({ ...draft, agentId: agent.id })}
                    >
                      <strong>{agent.title || agent.id.slice(0, 8)}</strong>
                      <span>{agent.model || t("scheduleModelUnspecified")}</span>
                      <span>{agent.cwd || t("scheduleCwdUnspecified")}</span>
                      <span>{agentStatusText(agent.status, t)}</span>
                    </button>
                  ))}
                </div>
                {agentChoices.length === 0 ? <p className="muted">{t("scheduleNoSelectableSessions")}</p> : null}
              </>
            ) : <p className="note">{t("scheduleStaleSnapshot")}</p>}
            <Field label={t("scheduleSessionId")} hint={liveSnapshot ? t("scheduleSessionHintLive") : t("scheduleSessionHintManual")}>
              <input aria-label={t("scheduleSessionId")} value={draft.manualAgentId} onChange={(event) => setDraft({ ...draft, manualAgentId: event.target.value })} />
            </Field>
            {effectiveAgentId ? (
              <p className="note" data-effective-target={effectiveAgentId}>
                {typedAgentId
                  ? t("scheduleSubmitTypedAgent", typedAgentId)
                  : pickedAgent
                    ? t("scheduleSelectedAgent", pickedAgent.title || t("scheduleUntitledSession"), pickedAgent.cwd || t("scheduleCwdUnspecified"), agentStatusText(pickedAgent.status, t))
                    : t("scheduleSelectedAgentId", effectiveAgentId)}
              </p>
            ) : null}
          </>
        ) : null}
        <Field label={t("name")}><input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
        {promptRedacted ? (
          <>
            <Field label={t("scheduleOriginalPrompt")}>
              <textarea aria-label={t("scheduleOriginalPrompt")} readOnly rows={4} value={initial.prompt} />
            </Field>
            <Field label={t("scheduleReplacePrompt")}>
              <textarea aria-label={t("scheduleReplacePromptLabel")} value={draft.prompt} rows={4} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
            </Field>
          </>
        ) : (
          <Field label={t("schedulePrompt")} required={mode === "create"}>
            <textarea value={draft.prompt} rows={4} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
          </Field>
        )}
        <Field label={t("scheduleCron")} required hint={t("scheduleCronHint")}>
          <input value={draft.cron} placeholder="0 9 * * *" onChange={(event) => setDraft({ ...draft, cron: event.target.value })} />
        </Field>
        <Field label={t("scheduleTimezone")} hint={mode === "edit" ? t("scheduleTimezoneEditHint") : t("scheduleTimezoneCreateHint")}>
          <input value={draft.timezone} placeholder={mode === "create" ? "Asia/Shanghai" : ""} onChange={(event) => setDraft({ ...draft, timezone: event.target.value })} />
        </Field>
        {hideNewAgentFields ? null : (
          <>
            <Field label={t("modelSwitchModel")} required hint={draft.provider.startsWith("omp/") || draft.provider === "omp" ? t("scheduleOmpModeHint") : undefined}>
              {modelOptions.length > 0 ? (
                <select aria-label={t("modelSwitchModel")} value={draft.provider} onChange={(event) => setProvider(event.target.value)}>
                  <option value="">{t("scheduleChooseModel")}</option>
                  {modelOptions.map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              ) : (
                <input aria-label={t("modelSwitchModel")} value={draft.provider} placeholder="omp/viate/grok-4.7" onChange={(event) => setProvider(event.target.value)} />
              )}
            </Field>
            <Field label={t("scheduleMode")}>
              {located.provider ? (
                <select aria-label={t("scheduleMode")} value={draft.modeId} onChange={(event) => setDraft({ ...draft, modeId: event.target.value })}>
                  <option value="">{t("defaultProjectBadge")}</option>
                  {located.provider.modes.map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
                </select>
              ) : <input aria-label={t("scheduleMode")} value={draft.modeId} onChange={(event) => setDraft({ ...draft, modeId: event.target.value })} />}
            </Field>
            <Field label={t("scheduleThinking")}>
              {located.model ? (
                <select aria-label={t("scheduleThinking")} value={draft.thinkingOptionId} onChange={(event) => setDraft({ ...draft, thinkingOptionId: event.target.value })}>
                  <option value="">{t("defaultProjectBadge")}</option>
                  {(located.model.thinkingOptions ?? []).map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
                </select>
              ) : <input aria-label={t("scheduleThinking")} value={draft.thinkingOptionId} onChange={(event) => setDraft({ ...draft, thinkingOptionId: event.target.value })} />}
            </Field>
            <Field label={t("scheduleWorkingDirectory")} required>
              <select aria-label={t("scheduleRegisteredProjects")} value={projects.some((item) => item.rootPath === draft.cwd) ? draft.cwd : ""} onChange={(event) => setDraft({ ...draft, cwd: event.target.value })}>
                <option value="">{t("schedulePickProjectPath")}</option>
                {projects.map((item) => <option key={item.id} value={item.rootPath}>{item.name}</option>)}
              </select>
              <input aria-label={t("scheduleWorkingDirectory")} value={draft.cwd} onChange={(event) => setDraft({ ...draft, cwd: event.target.value })} />
            </Field>
          </>
        )}
        <details>
          <summary>{t("scheduleAdvanced")}</summary>
          <div className="form-grid">
            {hideNewAgentFields ? null : (
              <>
                <Field label={t("scheduleIsolation")}>
                  <select value={draft.isolation} onChange={(event) => setDraft({ ...draft, isolation: event.target.value as Draft["isolation"] })}>
                    <option value="">{t("defaultProjectBadge")}</option>
                    <option value="local">local</option>
                    <option value="worktree">worktree</option>
                  </select>
                </Field>
                <label className="tiny"><input type="checkbox" checked={draft.archiveOnFinish} onChange={(event) => setDraft({ ...draft, archiveOnFinish: event.target.checked })} /> {t("scheduleArchiveOnFinish")}</label>
              </>
            )}
            <Field label={t("scheduleMaxRuns")}><input value={draft.maxRuns} inputMode="numeric" onChange={(event) => setDraft({ ...draft, maxRuns: event.target.value })} /></Field>
            <Field label={t("scheduleExpires")} hint={t("scheduleExpiresHint")}><input value={draft.expiresAt} onChange={(event) => setDraft({ ...draft, expiresAt: event.target.value })} /></Field>
            {mode === "create" ? <label className="tiny"><input type="checkbox" checked={draft.runOnCreate} onChange={(event) => setDraft({ ...draft, runOnCreate: event.target.checked })} /> {t("scheduleRunOnCreate")}</label> : null}
          </div>
        </details>
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="detail-actions">
          <Button type="button" variant="outline" onClick={onClose}>{t("cancel")}</Button>
          <Button type="submit" disabled={saving}>{saving ? t("saving") : t("save")}</Button>
        </div>
      </form>
    </Dialog>
  );
}

function createBody(draft: Draft, agentId: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
    prompt: draft.prompt,
    cadence: {
      type: "cron",
      expression: draft.cron.trim(),
      ...(draft.timezone.trim() ? { timezone: draft.timezone.trim() } : {}),
    },
    ...(draft.maxRuns === "" ? {} : { maxRuns: Number(draft.maxRuns) }),
    ...(draft.expiresAt.trim() ? { expiresAt: draft.expiresAt.trim() } : {}),
    runOnCreate: draft.runOnCreate,
  };
  if (draft.targetKind === "agent") {
    body.target = { type: "agent", agentId };
    return body;
  }
  body.provider = draft.provider.trim();
  body.cwd = draft.cwd.trim();
  if (draft.modeId) body.modeId = draft.modeId;
  if (draft.thinkingOptionId) body.thinkingOptionId = draft.thinkingOptionId;
  if (draft.isolation) body.isolation = draft.isolation;
  body.archiveOnFinish = draft.archiveOnFinish;
  return body;
}

function editPatch(initial: Draft, draft: Draft, agentLocked: boolean, promptRedacted: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const name = draft.name.trim();
  if (name !== initial.name.trim()) body.name = name === "" ? null : name;
  if (promptRedacted) {
    if (draft.prompt.trim() !== "") body.prompt = draft.prompt;
  } else if (draft.prompt !== initial.prompt) body.prompt = draft.prompt;
  if (draft.cron.trim() !== initial.cron.trim() || draft.timezone.trim() !== initial.timezone.trim()) {
    body.cadence = {
      type: "cron",
      expression: draft.cron.trim(),
      ...(draft.timezone.trim() ? { timezone: draft.timezone.trim() } : {}),
    };
  }
  if (draft.maxRuns !== initial.maxRuns) body.maxRuns = draft.maxRuns === "" ? null : Number(draft.maxRuns);
  if (draft.expiresAt.trim() !== initial.expiresAt.trim()) body.expiresAt = draft.expiresAt.trim() === "" ? null : draft.expiresAt.trim();
  if (agentLocked) return body;
  if (draft.provider.trim() !== initial.provider.trim()) body.provider = draft.provider.trim();
  if (draft.cwd.trim() !== initial.cwd.trim()) body.cwd = draft.cwd.trim();
  if (draft.modeId !== initial.modeId) body.modeId = draft.modeId.trim() === "" ? null : draft.modeId.trim();
  if (draft.thinkingOptionId !== initial.thinkingOptionId) body.thinkingOptionId = draft.thinkingOptionId.trim() === "" ? null : draft.thinkingOptionId.trim();
  if (draft.isolation !== initial.isolation && draft.isolation) body.isolation = draft.isolation;
  if (draft.archiveOnFinish !== initial.archiveOnFinish) body.archiveOnFinish = draft.archiveOnFinish;
  return body;
}

function promptHasPlaceholder(value: string): boolean {
  return /\[redacted\]|%5Bredacted%5D/i.test(value);
}

function maxRunsError(value: string): DisplayText | null {
  if (value === "") return null;
  if (!/^[1-9]\d*$/.test(value)) return message("scheduleMaxRunsInteger");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) return message("scheduleMaxRunsRange");
  return null;
}

function blankDraft(connectionId: string, mode: "create" | "edit", current: ScheduleSummaryDto | null): Draft {
  if (mode === "create" || !current) {
    return {
      connectionId,
      targetKind: "new-agent",
      agentId: "",
      manualAgentId: "",
      agentQuery: "",
      name: "",
      prompt: "",
      cron: "",
      timezone: "Asia/Shanghai",
      provider: "",
      modeId: "",
      thinkingOptionId: "",
      cwd: "",
      isolation: "",
      archiveOnFinish: false,
      maxRuns: "",
      expiresAt: "",
      runOnCreate: false,
    };
  }
  const target = current?.target.type === "new-agent" ? current.target.config : null;
  const zone = current?.cadence.type === "cron" ? current.cadence.timezone ?? "" : "";
  return {
    connectionId: current.connectionId,
    targetKind: current.target.type === "agent" ? "agent" : "new-agent",
    agentId: current.target.type === "agent" ? current.target.agentId : "",
    manualAgentId: "",
    agentQuery: "",
    name: current?.name ?? "",
    prompt: current?.prompt ?? "",
    cron: current?.cadence.type === "cron" ? current.cadence.expression : "",
    timezone: zone,
    provider: target ? (target.model ? `${target.provider}/${target.model}` : target.provider) : "",
    modeId: target?.modeId ?? "",
    thinkingOptionId: target?.thinkingOptionId ?? "",
    cwd: target?.cwd ?? "",
    isolation: target?.isolation ?? "",
    archiveOnFinish: target?.archiveOnFinish ?? false,
    maxRuns: current?.maxRuns ? String(current.maxRuns) : "",
    expiresAt: current?.expiresAt ?? "",
    runOnCreate: false,
  };
}

function scheduleTitle(schedule: ScheduleSummaryDto): string {
  return schedule.name?.trim() || schedule.prompt.split("\n")[0] || schedule.id;
}

function cadenceText(schedule: ScheduleSummaryDto, t: Translator): string {
  if (schedule.cadence.type === "every") return t("scheduleEvery", schedule.cadence.everyMs);
  return schedule.cadence.timezone ? `${schedule.cadence.expression} ${schedule.cadence.timezone}` : schedule.cadence.expression;
}

function targetText(target: ScheduleTargetDto, t: Translator): string {
  if (target.type === "agent") return t("scheduleExistingAgentLine", target.agentId);
  const config = target.config;
  const model = config.model ? `${config.provider}/${config.model}` : config.provider;
  return t("scheduleNewSessionLine", model, config.modeId || t("defaultProjectBadge"), config.thinkingOptionId || t("defaultProjectBadge"), config.cwd, config.isolation || t("scheduleDefaultIsolation"), config.archiveOnFinish ? t("migrationOn") : t("migrationOff"));
}

function agentStatusText(status: string, t: Translator): string {
  const key = AGENT_STATUS_KEY[status as keyof typeof AGENT_STATUS_KEY];
  return key ? t(key) : status;
}

function describedTarget(schedule: ScheduleSummaryDto, connections: ConnectionDto[], t: Translator): { text: string; missing: boolean } {
  if (schedule.target.type !== "agent") return { text: targetText(schedule.target, t), missing: false };
  const agentId = schedule.target.agentId;
  const connection = connections.find((item) => item.id === schedule.connectionId);
  if (connection?.freshness !== "live") return { text: t("scheduleExistingAgentLine", agentId), missing: false };
  const match = (connection.agents ?? []).find((agent) => agent.id === agentId && !agent.archivedAt);
  if (!match) return { text: t("scheduleExistingAgentLine", agentId), missing: true };
  const parts = [match.title || t("scheduleUntitledSession"), agentId, match.model, match.cwd, agentStatusText(match.status, t)].filter((part) => part);
  return { text: t("scheduleExistingAgentLine", parts.join(" · ")), missing: false };
}

function scheduleTargetChip(schedule: ScheduleSummaryDto, connections: ConnectionDto[], t: Translator): string {
  if (schedule.target.type !== "agent") return t("scheduleNewSessionChip");
  const target = schedule.target;
  const connection = connections.find((item) => item.id === schedule.connectionId);
  const match = connection?.freshness === "live"
    ? (connection.agents ?? []).find((agent) => agent.id === target.agentId && agent.archivedAt == null && agent.title)
    : undefined;
  if (match?.title) return t("scheduleExistingSessionChip", match.title);
  const agentId = target.agentId;
  return t("scheduleExistingSessionChip", agentId.length > 8 ? agentId.slice(0, 8) : agentId);
}

function selectableAgents(connection: ConnectionDto | undefined): ConnectionDto["agents"] {
  if (!connection) return [];
  return (connection.agents ?? [])
    .filter((agent) => agent.archivedAt == null && !(agent.status === "closed" && agent.resumable !== true))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function agentMatches(agent: ConnectionDto["agents"][number], query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [agent.title, agent.id, agent.model, agent.cwd, agent.provider].some((value) => value?.toLowerCase().includes(needle));
}

function sanitize(catalog: Catalog | null, draft: Draft): Draft {
  const located = locateModel(catalog, draft.provider);
  if (!located.provider || !located.model) return draft;
  const modes = new Set(located.provider.modes.map((item) => item.id));
  const thinking = new Set((located.model.thinkingOptions ?? []).map((item) => item.id));
  return {
    ...draft,
    modeId: draft.modeId && modes.has(draft.modeId) ? draft.modeId : "",
    thinkingOptionId: draft.thinkingOptionId && thinking.has(draft.thinkingOptionId) ? draft.thinkingOptionId : "",
  };
}
