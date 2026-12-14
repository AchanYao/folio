import { notify } from "@/components/ui/feedback";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ConnectionDto, HostSchedulesDto, ProjectDto, ScheduleDetailDto, ScheduleImportedTaskDto, ScheduleRunDto, ScheduleRunTaskPreviewDto, ScheduleRunTaskResultDto, ScheduleSummaryDto, ScheduleTargetDto, TaskStatus } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { locateModel, modelChoices, type ModelCatalog } from "@/lib/model-catalog";
import { formatWhen } from "@/lib/format";
import { explainError } from "@/lib/labels";
import { message, type LocalizedText } from "@/lib/messages";
import { useTranslator } from "@/lib/language";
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

const SCHEDULE_STATUS = { active: "已启用", paused: "已暂停", completed: "已完成" } as const;
const RUN_STATUS = { running: "运行中", succeeded: "已成功", failed: "失败" } as const;

const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "待办",
  in_progress: "进行中",
  blocked: "受阻",
  awaiting_review: "待验收",
  done: "已完成",
  closed: "已关闭",
};

type ImportDialog = {
  connectionId: string;
  scheduleId: string;
  runId: string;
  phase: "loading" | "ready" | "error";
  error: string | null;
  preview: ScheduleRunTaskPreviewDto | null;
  projectId: string;
  title: string;
};

export function Schedules({ connections, projects = [], onOpenTask }: { connections: ConnectionDto[]; projects?: ProjectDto[]; onOpenTask?: (id: string) => void }) {
  const [hosts, setHosts] = useState<HostSchedulesDto[]>([]);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Selection | null>(null);
  const [detail, setDetail] = useState<ScheduleDetailDto | null>(null);
  const [logBundle, setLogBundle] = useState<{ key: string; runs: ScheduleRunDto[] } | null>(null);
  const [listPhase, setListPhase] = useState<"loading" | "ready" | "error">("loading");
  const [detailPhase, setDetailPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [logsPhase, setLogsPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [detailError, setDetailError] = useState<string | null>(null);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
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
  const targetView = view ? describedTarget(view, connections) : null;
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
      setDetailError(explainError(err));
    });
    void api.request<{ runs: ScheduleRunDto[] }>(`/api/connections/${target.connectionId}/schedules/${target.id}/logs`).then((payload) => {
      if (logsTicket !== logsSeq.current) return;
      setLogBundle({ key, runs: payload.runs });
      setLogsPhase("ready");
    }).catch((err: unknown) => {
      if (logsTicket !== logsSeq.current) return;
      setLogsPhase("error");
      setLogsError(explainError(err));
    });
  }

  useEffect(() => {
    let stop = false;
    setListPhase("loading");
    load(selectedRef.current).catch((err: unknown) => {
      if (stop) return;
      setListPhase("error");
      setError(explainError(err));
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

  async function commit(write: () => Promise<void>, success: LocalizedText, refresh: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setRefreshError(null);

    try {
      await write();
    } catch (err) {
      setError(explainError(err));
      return;
    } finally {
      setBusy(false);
    }
    notify(success);
    try {
      await refresh();
    } catch (err) {
      setRefreshError(explainError(err));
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
      setImporting({ ...target, phase: "error", error: explainError(err), preview: null, projectId: "", title: "" });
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
      if (result.deduplicated) notify(`未重复创建。已有待办在项目「${result.task.projectName}」。`);
      importSeq.current += 1;
      setImporting(null);
      onOpenTask?.(result.task.id);
    } catch (err) {
      setImporting((item) => item && item.runId === current.runId ? { ...item, error: explainError(err) } : item);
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
          <h2>定时任务</h2>
        </div>
        <div className="detail-actions">
          <Button type="button" variant="outline" onClick={() => void load().catch((err: unknown) => { setListPhase("error"); setError(explainError(err)); })}>刷新</Button>
          <Button type="button" onClick={() => setEditor({ mode: "create" })}>+ 新建定时任务</Button>
        </div>
      </div>
      <div className="toolbar">
        <label className="field">
          <span className="field-label">宿主机</span>
          <select aria-label="筛选宿主机" value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="">全部宿主机</option>
            {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      </div>
      {problems.length > 0 ? (
        <div className="note bad" role="status">
          {problems.map((host) => <p key={host.connectionId}>{host.connectionName}：{host.error || "未能读取定时任务列表。"}</p>)}
        </div>
      ) : null}
      {refreshError ? <p className="note bad" role="status">刷新失败：{refreshError}</p> : null}
      {error ? <p className="note bad">{error}</p> : null}
      <div className="master">
        <div className="stack" aria-busy={listPhase === "loading"}>
          {listPhase === "loading" && schedules.length === 0 ? <p className="empty">正在读取定时任务…</p> : null}
          {listPhase === "error" && schedules.length === 0 ? <p className="empty">定时任务列表读取失败。可点击「刷新」重试。</p> : null}
          {listPhase === "ready" && schedules.length === 0 ? (
            <p className="empty">{problems.length > 0 ? "暂无可显示的定时任务。上方宿主机未能返回列表，不代表没有定时任务。" : "还没有定时任务。"}</p>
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
                <span className="chip" data-kind={item.status}>{SCHEDULE_STATUS[item.status]}</span>
                <span className="chip">{scheduleTargetChip(item, connections)}</span>
              </span>
              <span className="muted">{cadenceText(item)} · 下次 {item.nextRunAt ? formatWhen(item.nextRunAt) : "未排期"}</span>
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
                    <span className="chip" data-kind={view.status}>{SCHEDULE_STATUS[view.status]}</span>
                    <span className="chip">{view.connectionName}</span>
                  </span>
                  {detailPhase === "loading" && !detailMatches ? <p className="muted">正在读取详情…</p> : null}
                  {detailPhase === "error" ? <p className="note bad">详情读取失败，当前仅显示列表摘要。{detailError ? ` ${detailError}` : null}</p> : null}
                </div>
                <div className="detail-actions">
                  {view.status === "paused" ? (
                    <Button type="button" variant="outline" disabled={busy} onClick={() => void commit(async () => {
                      await api.request(`/api/connections/${view.connectionId}/schedules/${view.id}/resume`, { method: "POST", body: "{}" });
                    }, message("scheduleResumed"), () => refreshAfterWrite(selected))}>恢复</Button>
                  ) : (
                    <Button type="button" variant="outline" disabled={busy || view.status === "completed"} onClick={() => void commit(async () => {
                      await api.request(`/api/connections/${view.connectionId}/schedules/${view.id}/pause`, { method: "POST", body: "{}" });
                    }, message("schedulePaused"), () => refreshAfterWrite(selected))}>暂停</Button>
                  )}
                  <Button type="button" variant="outline" disabled={busy} onClick={() => ask("run-once")}>立即运行</Button>
                  <Button type="button" variant="outline" disabled={busy} onClick={() => { if (view) setEditor({ mode: "edit", target: view }); }}>编辑</Button>
                  <Button type="button" variant="quiet-danger" size="sm" disabled={busy} onClick={() => ask("delete")}>删除</Button>
                </div>
              </div>
              <section className="section">
                <h3>配置</h3>
                <div className="kv">
                  <span>Prompt</span><span className="break">{view.prompt}</span>
                  <span>Cron</span><span>{cadenceText(view)}</span>
                  <span>目标</span><span className="break">{targetView?.text}</span>
                  <span>上限</span><span>{view.maxRuns ?? "不限"} · 过期 {view.expiresAt ? formatWhen(view.expiresAt) : "无"}</span>
                  <span>下次运行</span><span>{view.nextRunAt ? formatWhen(view.nextRunAt) : "未排期"}</span>
                  <span>上次运行</span><span>{view.lastRunAt ? formatWhen(view.lastRunAt) : "尚未运行"}</span>
                </div>
                {view.target.type === "new-agent" && view.target.config.mcpServers ? (
                  <div>
                    <p className="muted">已有 MCP 只展示服务名和键，凭据已在服务端遮蔽。</p>
                    {Object.entries(view.target.config.mcpServers).map(([name, server]) => (
                      <p key={name} className="break"><strong>{name}</strong> · {Object.keys(server).join("、") || "无字段"}</p>
                    ))}
                  </div>
                ) : null}
              </section>
              {targetView?.missing ? <p className="note">当前在线会话列表中未找到该 Agent，可能已归档或已删除</p> : null}
              <section className="section">
                <div className="host-card-head">
                  <h3>运行日志</h3>
                  <Button type="button" size="sm" variant="outline" disabled={!selected} onClick={() => { if (selected) refreshDetail(selected); }}>刷新日志</Button>
                </div>
                {logsPhase === "loading" ? <p className="muted">正在读取运行日志…</p> : null}
                {logsPhase === "error" ? <p className="note bad">运行日志读取失败。可点击「刷新日志」重试。{logsError ? ` ${logsError}` : null}</p> : null}
                {logsPhase === "ready" && logsMatch?.length === 0 ? <p className="muted">暂无运行日志。</p> : null}
                {logsPhase === "ready" && logsMatch ? logsMatch.map((run) => (
                  <article key={run.id} className="run-card">
                    <span className="chips">
                      <span className="chip" data-kind={run.status}>{RUN_STATUS[run.status]}</span>
                      <span className="muted">{formatWhen(run.startedAt)} → {run.endedAt ? formatWhen(run.endedAt) : "未结束"}</span>
                    </span>
                    <p className="muted">触发 {formatWhen(run.scheduledFor)} · Agent {run.agentId || "无"}</p>
                    {run.output ? <details><summary>输出</summary><pre className="break">{run.output}</pre></details> : null}
                    {run.error ? <details><summary>错误</summary><pre className="break">{run.error}</pre></details> : null}
                    {run.importedTask ? (
                      <div className="detail-actions">
                        <span className="muted">已建待办 · {TASK_STATUS_LABEL[run.importedTask.status]} · {run.importedTask.projectName}</span>
                        <Button type="button" size="sm" variant="outline" onClick={() => onOpenTask?.(run.importedTask?.id ?? "")}>打开任务</Button>
                      </div>
                    ) : run.status === "succeeded" && run.output?.trim() ? (
                      <div className="detail-actions">
                        <Button type="button" size="sm" onClick={(event) => { importTrigger.current = event.currentTarget; void openImport(run); }}>转为待办</Button>
                      </div>
                    ) : null}
                  </article>
                )) : null}
              </section>
            </>
          ) : <p className="empty">{listPhase === "loading" ? "正在读取定时任务…" : "选择列表中的定时任务查看配置和运行日志。"}</p>}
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
              setRefreshError(explainError(err));
            }
          }}
        />
      ) : null}
      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }} title={confirm?.action === "delete" ? "删除定时任务" : "立即运行"} description={confirm?.action === "delete"
        ? "将从所选 Paseo 宿主机删除该定时任务，删除后无法恢复。"
        : "将在所选 Paseo 宿主机上立即触发该任务执行一次，不修改定时触发规则。如已设置最大运行次数，本次执行会占用一次；用完后不再定时触发。"}>
        {confirm ? (
          <div className="form-grid">
            <p data-confirm-host>宿主机：{confirm.connectionName}</p>
            <p data-confirm-schedule>定时任务：{confirm.scheduleName}（{confirm.scheduleId}）</p>
            <div className="detail-actions">
              <Button type="button" variant="outline" onClick={() => setConfirm(null)}>取消</Button>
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
              }}>{confirm.action === "delete" ? "确认删除" : "确认运行"}</Button>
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
        title="转为待办"
        description="确认后只在所选项目创建一条未启动待办，不会自动开始，也不会改动定时任务。"
      >
        {importing ? (
          <div className="form-grid">
            {importing.phase === "loading" ? <p className="muted">正在核对这次运行并生成预览…</p> : null}
            {importing.error ? <p className="note bad" role="status">{importing.error}</p> : null}
            {importing.preview ? <ImportPreview importing={importing} projects={projects} busy={busy} onProject={(projectId) => setImporting((item) => item ? { ...item, projectId } : item)} onTitle={(title) => setImporting((item) => item ? { ...item, title } : item)} onCancel={closeImport} onConfirm={() => void confirmImport()} onOpen={() => { const id = importing.preview?.existingTask?.id; closeImport(); if (id) onOpenTask?.(id); }} /> : importing.phase === "error" ? (
              <div className="detail-actions">
                <Button type="button" variant="outline" onClick={closeImport}>取消</Button>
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
      <p className="import-source">宿主机：{preview.source.connectionName}（{preview.source.connectionId}）</p>
      <p className="import-source">定时任务：{preview.source.scheduleName || "未命名"}（{preview.source.scheduleId}）</p>
      <p className="import-source">运行：{preview.source.runId}</p>
      {existing ? <p className="note" role="status">这条运行已经有待办「{existing.title}」，在项目「{existing.projectName}」，不会重复创建。</p> : (
        <>
          <label className="field">
            <span className="field-label">项目</span>
            <select aria-label="选择项目" value={importing.projectId} onChange={(event) => onProject(event.target.value)}>
              <option value="">请选择项目</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{projectOptionText(project.name, project.isDefault, t("defaultProjectMark"))}</option>)}
            </select>
          </label>
          {projects.length === 0 ? <p className="note">还没有项目，无法创建待办。</p> : null}
          <label className="field">
            <span className="field-label">标题</span>
            <input aria-label="待办标题" value={importing.title} onChange={(event) => onTitle(event.target.value)} />
          </label>
          <p className="muted">确认后不会自动启动。</p>
        </>
      )}
      {busy ? <p className="note" role="status">正在创建待办…</p> : null}
      {preview.truncation.truncated ? (
        <p className="note" role="status">输出已截断：原脱敏输出 {preview.truncation.originalOutputLength} 个字符，保留 {preview.truncation.savedOutputLength} 个字符。下方是将保存的全文。</p>
      ) : null}
      <pre className="import-preview">{preview.draft.description}</pre>
      <div className="detail-actions">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>取消</Button>
        {existing ? <Button type="button" onClick={onOpen}>打开任务</Button> : (
          <Button type="button" disabled={busy || importing.projectId === "" || importing.title.trim().length === 0 || !preview.previewToken} onClick={onConfirm}>确认创建</Button>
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
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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
  const boundAgent = mode === "edit" && target?.target.type === "agent" ? describedTarget(target, connections) : null;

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
      setCatalogError(explainError(err));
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
      setError("替换提示词不能包含脱敏占位符 [redacted]");
      return;
    }
    if (existingAgent && effectiveAgentId === "") {
      setError(liveSnapshot ? "请选择或填写一个已有 Agent 会话。" : "当前没有实时会话列表，请填写会话标识。");
      return;
    }
    const body = mode === "edit" ? editPatch(initial, draft, agentLocked, promptRedacted) : createBody(draft, effectiveAgentId);
    setSaving(true);
    try {
      if (mode === "edit") {
        if (!target) {
          setError("缺少要编辑的定时任务。");
          return;
        }
        const saved = await api.request<{ schedule: ScheduleSummaryDto }>(`/api/connections/${target.connectionId}/schedules/${target.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await onSaved(saved.schedule.connectionId, saved.schedule.id);
        return;
      }
      if (!draft.connectionId) {
        setError("请选择一台在线宿主机。");
        return;
      }
      const saved = await api.request<{ schedule: ScheduleSummaryDto }>(`/api/connections/${draft.connectionId}/schedules`, { method: "POST", body: JSON.stringify(body) });
      await onSaved(saved.schedule.connectionId, saved.schedule.id);
    } catch (err) {
      setError(explainError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={mode === "edit" ? "编辑定时任务" : "新建定时任务"} description={mode === "edit"
      ? "修改会直接写入所在 Paseo 宿主机，不会注入 Folio MCP。"
      : existingAgent
        ? "任务会写入所选 Paseo 宿主机。定时触发时会把提示词发往所选已有 Agent 会话，不会注入 Folio MCP。"
        : "任务会写入所选 Paseo 宿主机。定时触发时会在宿主机新建独立 Agent 会话，不会注入 Folio MCP。"}>
      <form className="form-grid" onSubmit={(event) => void save(event)}>
        <Field label="宿主机" required>
          <select aria-label="目标宿主机" value={draft.connectionId} disabled={mode === "edit"} onChange={(event) => changeConnection(event.target.value)}>
            <option value="">选择在线宿主机</option>
            {choices.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
        {catalogError ? <p className="note bad">{catalogError}</p> : null}
        {mode === "create" ? (
          <Field label="目标" required>
            <select aria-label="定时任务目标" value={draft.targetKind} onChange={(event) => setDraft({ ...draft, targetKind: event.target.value === "agent" ? "agent" : "new-agent" })}>
              <option value="new-agent">新建独立 Agent</option>
              <option value="agent">已有 Agent 会话</option>
            </select>
          </Field>
        ) : null}
        {agentLocked && target ? (
          <p className="note">
            {target.target.type === "agent"
              ? "此定时任务指向已有 Agent 会话，仅可修改名称、提示词、Cron 与限制"
              : "此定时任务未在宿主机上设置明确模型，当前表单只修改名称、提示词、Cron 与限制，不改动其原有模型配置。"}
          </p>
        ) : null}
        {boundAgent ? <p className="note">当前会话：{boundAgent.text}{boundAgent.missing ? "。当前在线会话列表中未找到该 Agent，可能已归档或已删除" : ""}</p> : null}
        {existingAgent ? (
          <>
            {liveSnapshot ? (
              <>
                <Field label="筛选会话">
                  <input aria-label="筛选会话" value={draft.agentQuery} onChange={(event) => setDraft({ ...draft, agentQuery: event.target.value })} />
                </Field>
                <div className="schedule-agent-list" role="listbox" aria-label="已有 Agent 会话">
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
                      <span>{agent.model || "未标明模型"}</span>
                      <span>{agent.cwd || "未标明目录"}</span>
                      <span>{AGENT_STATUS_LABEL[agent.status] ?? agent.status}</span>
                    </button>
                  ))}
                </div>
                {agentChoices.length === 0 ? <p className="muted">当前宿主机没有可选的已有会话。可以填写会话标识，保存时由服务端核验。</p> : null}
              </>
            ) : <p className="note">当前宿主机快照不是实时的，缓存会话不会出现在候选里。请填写会话标识，保存时由服务端核验。</p>}
            <Field label="会话标识" hint={liveSnapshot ? "留空则使用上面选中的会话。填写后改用这个标识，并由服务端核验。" : "由服务端按这个标识实时核验。"}>
              <input aria-label="会话标识" value={draft.manualAgentId} onChange={(event) => setDraft({ ...draft, manualAgentId: event.target.value })} />
            </Field>
            {effectiveAgentId ? (
              <p className="note" data-effective-target={effectiveAgentId}>
                {typedAgentId
                  ? `将提交填写的会话标识：${typedAgentId}`
                  : pickedAgent
                    ? `已选会话：${pickedAgent.title || "未命名会话"} · ${pickedAgent.cwd || "未标明目录"} · ${AGENT_STATUS_LABEL[pickedAgent.status] ?? pickedAgent.status}`
                    : `已选会话：${effectiveAgentId}`}
              </p>
            ) : null}
          </>
        ) : null}
        <Field label="名称"><input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
        {promptRedacted ? (
          <>
            <Field label="原提示词">
              <textarea aria-label="原提示词" readOnly rows={4} value={initial.prompt} />
            </Field>
            <Field label="替换提示词（留空则保留原内容）">
              <textarea aria-label="替换提示词" value={draft.prompt} rows={4} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
            </Field>
          </>
        ) : (
          <Field label="提示词 (Prompt)" required={mode === "create"}>
            <textarea value={draft.prompt} rows={4} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
          </Field>
        )}
        <Field label="Cron 表达式" required hint="例如 0 9 * * *，每天 9:00。也支持 @daily。">
          <input value={draft.cron} placeholder="0 9 * * *" onChange={(event) => setDraft({ ...draft, cron: event.target.value })} />
        </Field>
        <Field label="时区" hint={mode === "edit" ? "未修改不会提交。原本没有时区就保持为空。" : "留空则不传。默认建议 Asia/Shanghai。"}>
          <input value={draft.timezone} placeholder={mode === "create" ? "Asia/Shanghai" : ""} onChange={(event) => setDraft({ ...draft, timezone: event.target.value })} />
        </Field>
        {hideNewAgentFields ? null : (
          <>
            <Field label="模型" required hint={draft.provider.startsWith("omp/") || draft.provider === "omp" ? "omp 无人值守定时建议选 full 模式" : undefined}>
              {modelOptions.length > 0 ? (
                <select aria-label="模型" value={draft.provider} onChange={(event) => setProvider(event.target.value)}>
                  <option value="">选择 provider/model</option>
                  {modelOptions.map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
              ) : (
                <input aria-label="模型" value={draft.provider} placeholder="omp/viate/grok-4.7" onChange={(event) => setProvider(event.target.value)} />
              )}
            </Field>
            <Field label="模式">
              {located.provider ? (
                <select aria-label="模式" value={draft.modeId} onChange={(event) => setDraft({ ...draft, modeId: event.target.value })}>
                  <option value="">默认</option>
                  {located.provider.modes.map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
                </select>
              ) : <input aria-label="模式" value={draft.modeId} onChange={(event) => setDraft({ ...draft, modeId: event.target.value })} />}
            </Field>
            <Field label="思考档">
              {located.model ? (
                <select aria-label="思考档" value={draft.thinkingOptionId} onChange={(event) => setDraft({ ...draft, thinkingOptionId: event.target.value })}>
                  <option value="">默认</option>
                  {(located.model.thinkingOptions ?? []).map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
                </select>
              ) : <input aria-label="思考档" value={draft.thinkingOptionId} onChange={(event) => setDraft({ ...draft, thinkingOptionId: event.target.value })} />}
            </Field>
            <Field label="工作目录" required>
              <select aria-label="已注册项目" value={projects.some((item) => item.rootPath === draft.cwd) ? draft.cwd : ""} onChange={(event) => setDraft({ ...draft, cwd: event.target.value })}>
                <option value="">手填或选择项目</option>
                {projects.map((item) => <option key={item.id} value={item.rootPath}>{item.name}</option>)}
              </select>
              <input aria-label="工作目录" value={draft.cwd} onChange={(event) => setDraft({ ...draft, cwd: event.target.value })} />
            </Field>
          </>
        )}
        <details>
          <summary>高级选项</summary>
          <div className="form-grid">
            {hideNewAgentFields ? null : (
              <>
                <Field label="隔离方式">
                  <select value={draft.isolation} onChange={(event) => setDraft({ ...draft, isolation: event.target.value as Draft["isolation"] })}>
                    <option value="">默认</option>
                    <option value="local">local</option>
                    <option value="worktree">worktree</option>
                  </select>
                </Field>
                <label className="tiny"><input type="checkbox" checked={draft.archiveOnFinish} onChange={(event) => setDraft({ ...draft, archiveOnFinish: event.target.checked })} /> 完成后自动归档</label>
              </>
            )}
            <Field label="最大运行次数"><input value={draft.maxRuns} inputMode="numeric" onChange={(event) => setDraft({ ...draft, maxRuns: event.target.value })} /></Field>
            <Field label="过期时间" hint="ISO-8601，例如 2026-12-01T09:00:00+08:00"><input value={draft.expiresAt} onChange={(event) => setDraft({ ...draft, expiresAt: event.target.value })} /></Field>
            {mode === "create" ? <label className="tiny"><input type="checkbox" checked={draft.runOnCreate} onChange={(event) => setDraft({ ...draft, runOnCreate: event.target.checked })} /> 创建后立即运行</label> : null}
          </div>
        </details>
        {error ? <p className="note bad">{error}</p> : null}
        <div className="detail-actions">
          <Button type="button" variant="outline" onClick={onClose}>取消</Button>
          <Button type="submit" disabled={saving}>{saving ? "保存中…" : "保存"}</Button>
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

function maxRunsError(value: string): string | null {
  if (value === "") return null;
  if (!/^[1-9]\d*$/.test(value)) return "最大运行次数必须是正整数";
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
    return "最大运行次数需在 1 到 1000000 之间";
  }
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

function cadenceText(schedule: ScheduleSummaryDto): string {
  if (schedule.cadence.type === "every") return `每 ${schedule.cadence.everyMs} ms`;
  return schedule.cadence.timezone ? `${schedule.cadence.expression} ${schedule.cadence.timezone}` : schedule.cadence.expression;
}

function targetText(target: ScheduleTargetDto): string {
  if (target.type === "agent") return `已有 Agent 会话 · ${target.agentId}`;
  const config = target.config;
  const model = config.model ? `${config.provider}/${config.model}` : config.provider;
  return `新建会话 · ${model} · 模式 ${config.modeId || "默认"} · 思考档 ${config.thinkingOptionId || "默认"} · ${config.cwd} · ${config.isolation || "默认隔离"} · 归档 ${config.archiveOnFinish ? "是" : "否"}`;
}

const AGENT_STATUS_LABEL: Record<string, string> = {
  initializing: "启动中",
  idle: "空闲",
  running: "运行中",
  error: "出错",
  closed: "已关闭",
  unknown: "未知",
};

function describedTarget(schedule: ScheduleSummaryDto, connections: ConnectionDto[]): { text: string; missing: boolean } {
  if (schedule.target.type !== "agent") return { text: targetText(schedule.target), missing: false };
  const agentId = schedule.target.agentId;
  const connection = connections.find((item) => item.id === schedule.connectionId);
  if (connection?.freshness !== "live") return { text: `已有 Agent 会话 · ${agentId}`, missing: false };
  const match = (connection.agents ?? []).find((agent) => agent.id === agentId && !agent.archivedAt);
  if (!match) return { text: `已有 Agent 会话 · ${agentId}`, missing: true };
  const parts = [match.title || "未命名会话", agentId, match.model, match.cwd, AGENT_STATUS_LABEL[match.status] ?? match.status].filter((part) => part);
  return { text: `已有 Agent 会话 · ${parts.join(" · ")}`, missing: false };
}

function scheduleTargetChip(schedule: ScheduleSummaryDto, connections: ConnectionDto[]): string {
  if (schedule.target.type !== "agent") return "新建会话";
  const target = schedule.target;
  const connection = connections.find((item) => item.id === schedule.connectionId);
  const match = connection?.freshness === "live"
    ? (connection.agents ?? []).find((agent) => agent.id === target.agentId && agent.archivedAt == null && agent.title)
    : undefined;
  if (match?.title) return `已有会话 · ${match.title}`;
  const agentId = target.agentId;
  return `已有会话 · ${agentId.length > 8 ? agentId.slice(0, 8) : agentId}`;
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
