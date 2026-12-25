import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/labels";
import { formatWhen } from "@/lib/format";
import { display } from "@/lib/messages";
import { ScheduleDetail } from "@/features/schedules/schedule-detail";
import { ScheduleDialogs } from "@/features/schedules/schedule-dialogs";
import { ScheduleForm } from "@/features/schedules/schedule-form";
import { SCHEDULE_STATUS_KEY, cadenceText, scheduleTargetChip, scheduleTitle } from "@/features/schedules/schedule-model";
import { useSchedulesWorkspace } from "@/features/schedules/use-schedules-workspace";

export function Schedules({ connections, projects = [], onOpenTask }: { connections: ConnectionDto[]; projects?: ProjectDto[]; onOpenTask?: (id: string) => void }) {
  const workspace = useSchedulesWorkspace({ connections, onOpenTask });
  const {
    language, t, load, setListPhase, setError, error, refreshError, filter, setFilter, problems, listPhase, schedules, selected, choose,
    editor, setEditor, handleSaved,
  } = workspace;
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
          <Select aria-label={t("scheduleFilterHosts")} value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="">{t("scheduleAllHosts")}</option>
            {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </label>
      </div>
      {problems.length > 0 ? (
        <div className="note bad" role="status">
          {problems.map((host) => <p key={host.connectionId}>{t("scheduleHostLine", host.connectionName, host.errorByLanguage?.[language] || host.error || t("scheduleListUnreadable"))}</p>)}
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
        <ScheduleDetail {...workspace} />
      </div>
      {editor ? (
        <ScheduleForm
          key={editor.mode === "edit" ? `${editor.target.connectionId}:${editor.target.id}` : "create"}
          mode={editor.mode}
          connections={connections}
          target={editor.mode === "edit" ? editor.target : null}
          onClose={() => setEditor(null)}
          onSaved={handleSaved}
        />
      ) : null}
      <ScheduleDialogs projects={projects} {...workspace} />
    </div>
  );
}
