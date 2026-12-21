import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ScheduleSummaryDto } from "@shared/dto/schedules";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { catalogProjects } from "@/lib/catalog-projects";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { locateModel, modelChoices, sortThinkingOptionsHighToLow } from "@/lib/model-catalog";
import { display, message, type DisplayText } from "@/lib/messages";
import {
  agentMatches,
  agentStatusText,
  blankDraft,
  createBody,
  describedTarget,
  editPatch,
  maxRunsError,
  promptHasPlaceholder,
  sanitize,
  selectableAgents,
  type Catalog,
  type Draft,
} from "./schedule-model";

export function ScheduleForm({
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
          <Select aria-label={t("scheduleTargetHost")} value={draft.connectionId} disabled={mode === "edit"} onChange={(event) => changeConnection(event.target.value)}>
            <option value="">{t("scheduleChooseOnlineHost")}</option>
            {choices.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </Field>
        {catalogError ? <p className="note bad">{display(catalogError, language)}</p> : null}
        {mode === "create" ? (
          <Field label={t("scheduleTarget")} required>
            <Select aria-label={t("scheduleTargetKind")} value={draft.targetKind} onChange={(event) => setDraft({ ...draft, targetKind: event.target.value === "agent" ? "agent" : "new-agent" })}>
              <option value="new-agent">{t("scheduleNewAgent")}</option>
              <option value="agent">{t("scheduleExistingAgent")}</option>
            </Select>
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
                <Select aria-label={t("modelSwitchModel")} value={draft.provider} onChange={(event) => setProvider(event.target.value)}>
                  <option value="">{t("scheduleChooseModel")}</option>
                  {modelOptions.map((item) => <option key={item} value={item}>{item}</option>)}
                </Select>
              ) : (
                <input aria-label={t("modelSwitchModel")} value={draft.provider} placeholder="omp/viate/grok-4.7" onChange={(event) => setProvider(event.target.value)} />
              )}
            </Field>
            <Field label={t("scheduleMode")}>
              {located.provider ? (
                <Select aria-label={t("scheduleMode")} value={draft.modeId} onChange={(event) => setDraft({ ...draft, modeId: event.target.value })}>
                  <option value="">{t("defaultProjectBadge")}</option>
                  {located.provider.modes.map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
                </Select>
              ) : <input aria-label={t("scheduleMode")} value={draft.modeId} onChange={(event) => setDraft({ ...draft, modeId: event.target.value })} />}
            </Field>
            <Field label={t("scheduleThinking")}>
              {located.model ? (
                <Select aria-label={t("scheduleThinking")} value={draft.thinkingOptionId} onChange={(event) => setDraft({ ...draft, thinkingOptionId: event.target.value })}>
                  <option value="">{t("defaultProjectBadge")}</option>
                  {sortThinkingOptionsHighToLow(located.model.thinkingOptions ?? []).map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
                </Select>
              ) : <input aria-label={t("scheduleThinking")} value={draft.thinkingOptionId} onChange={(event) => setDraft({ ...draft, thinkingOptionId: event.target.value })} />}
            </Field>
            <Field label={t("scheduleWorkingDirectory")} required>
              <Select aria-label={t("scheduleRegisteredProjects")} value={projects.some((item) => item.rootPath === draft.cwd) ? draft.cwd : ""} onChange={(event) => setDraft({ ...draft, cwd: event.target.value })}>
                <option value="">{t("schedulePickProjectPath")}</option>
                {projects.map((item) => <option key={item.id} value={item.rootPath}>{item.name}</option>)}
              </Select>
              <input aria-label={t("scheduleWorkingDirectory")} value={draft.cwd} onChange={(event) => setDraft({ ...draft, cwd: event.target.value })} />
            </Field>
          </>
        )}
        <Disclosure summary={t("scheduleAdvanced")}>
          <div className="form-grid">
            {hideNewAgentFields ? null : (
              <>
                <Field label={t("scheduleIsolation")}>
                  <Select value={draft.isolation} onChange={(event) => setDraft({ ...draft, isolation: event.target.value as Draft["isolation"] })}>
                    <option value="">{t("defaultProjectBadge")}</option>
                    <option value="local">local</option>
                    <option value="worktree">worktree</option>
                  </Select>
                </Field>
                <label className="tiny"><input type="checkbox" checked={draft.archiveOnFinish} onChange={(event) => setDraft({ ...draft, archiveOnFinish: event.target.checked })} /> {t("scheduleArchiveOnFinish")}</label>
              </>
            )}
            <Field label={t("scheduleMaxRuns")}><input value={draft.maxRuns} inputMode="numeric" onChange={(event) => setDraft({ ...draft, maxRuns: event.target.value })} /></Field>
            <Field label={t("scheduleExpires")} hint={t("scheduleExpiresHint")}><input value={draft.expiresAt} onChange={(event) => setDraft({ ...draft, expiresAt: event.target.value })} /></Field>
            {mode === "create" ? <label className="tiny"><input type="checkbox" checked={draft.runOnCreate} onChange={(event) => setDraft({ ...draft, runOnCreate: event.target.checked })} /> {t("scheduleRunOnCreate")}</label> : null}
          </div>
        </Disclosure>
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="detail-actions">
          <Button type="button" variant="outline" onClick={onClose}>{t("cancel")}</Button>
          <Button type="submit" disabled={saving}>{saving ? t("saving") : t("save")}</Button>
        </div>
      </form>
    </Dialog>
  );
}
