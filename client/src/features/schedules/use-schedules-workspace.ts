import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { HostSchedulesDto, ScheduleDetailDto, ScheduleImportedTaskDto, ScheduleRunDto, ScheduleRunTaskPreviewDto, ScheduleRunTaskResultDto, ScheduleSummaryDto } from "@shared/dto/schedules";
import { notify } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { message, wrapMessage, type DisplayText } from "@/lib/messages";
import { describedTarget, scheduleTitle, type ConfirmTarget, type EditorState, type ImportDialog, type Selection } from "./schedule-model";

export function useSchedulesWorkspace({ connections, onOpenTask }: { connections: ConnectionDto[]; onOpenTask?: (id: string) => void }) {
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

  const load = useCallback(async (preferred?: Selection | null) => {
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
  }, [filter]);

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
  }, [load]);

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
  async function handleSaved(connectionId: string, id: string) {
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
  }

  return {
    language, t, load, setListPhase, setError, error, refreshError, filter, setFilter, problems, listPhase, schedules, selected, choose,
    editor, setEditor, handleSaved, view, detailPhase, detailMatches, detailError, logsPhase, logsError, logsMatch, busy, commit, refreshAfterWrite,
    ask, targetView, importTrigger, openImport, onOpenTask, confirm, setConfirm, selectedRef, importing, closeImport, setImporting, confirmImport,
    refreshDetail, selectionVersion, setSelected,
  };
}

export type SchedulesWorkspace = ReturnType<typeof useSchedulesWorkspace>;
