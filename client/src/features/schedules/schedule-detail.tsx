import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { taskStatusLabel } from "@/lib/labels";
import { display, message } from "@/lib/messages";
import { RUN_STATUS_KEY, SCHEDULE_STATUS_KEY, cadenceText, scheduleTitle } from "./schedule-model";
import type { SchedulesWorkspace } from "./use-schedules-workspace";

export function ScheduleDetail({
  language, t, view, detailPhase, detailMatches, detailError, logsPhase, logsError, logsMatch, listPhase, busy, selected,
  commit, refreshAfterWrite, ask, setEditor, targetView, importTrigger, openImport, onOpenTask, refreshDetail,
}: SchedulesWorkspace) {
  return (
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
                  <span>{t("schedulePrompt")}</span><span className="break">{view.prompt}</span>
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
                    {run.output ? <Disclosure summary={t("usageOutput")}><pre className="break">{run.output}</pre></Disclosure> : null}
                    {run.error ? <Disclosure summary={t("scheduleRunError")}><pre className="break">{run.error}</pre></Disclosure> : null}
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
  );
}
