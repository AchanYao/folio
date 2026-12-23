import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { EventSourceDto, ExternalEventDto, RoutingRule } from "@shared/dto/events";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { eventsTabFromSearch, eventsTabPath, type EventsTab } from "@/lib/page-route";
import { projectOptionText } from "@/lib/project-label";
import { OutboundWebhooksPanel } from "@/features/events/outbound-webhooks";

const PRESETS = ["generic", "github", "jira", "chat_digest", "ticket"];

type RuleDraft = {
  key: string;
  eventTypes: string[];
  labelsAny: string[];
  titleContains: string;
  priorities: string[];
  payloadRows: PayloadRow[];
  catchAll: boolean;
  action: "create_or_update" | "comment_only" | "ignore";
  projectId: string;
  templateId: string;
  autoStart: "" | "true" | "false";
};

type PayloadRow = { key: string; valueType: "string" | "number" | "boolean"; value: string };

type SourceDraft = {
  id: string | null;
  name: string;
  sourceType: string;
  customType: string;
  enabled: boolean;
  defaultProjectId: string;
  defaultTemplateId: string;
  autoStart: boolean;
  rules: RuleDraft[];
};

type Reveal = { url: string; secret: string | null };

let ruleSeq = 0;

export function Events({
  projects,
  onOpenTask,
  authRequired = true,
  locationSearch,
  onSelectTab,
}: {
  projects: ProjectDto[];
  onOpenTask: (id: string) => void;
  authRequired?: boolean;
  locationSearch?: string;
  onSelectTab?: (tab: EventsTab) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [localTab, setLocalTab] = useState<EventsTab>(() => eventsTabFromSearch(window.location.search));
  const activeTab: EventsTab = locationSearch !== undefined ? eventsTabFromSearch(locationSearch) : localTab;

  useEffect(() => {
    if (locationSearch !== undefined) return;
    const sync = () => setLocalTab(eventsTabFromSearch(window.location.search));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [locationSearch]);

  function switchTab(next: EventsTab) {
    if (next === activeTab) return;
    if (onSelectTab) {
      onSelectTab(next);
      return;
    }
    window.history.pushState(null, "", eventsTabPath(next));
    setLocalTab(next);
  }
  const [sources, setSources] = useState<EventSourceDto[]>([]);
  const [events, setEvents] = useState<ExternalEventDto[]>([]);
  const [templates, setTemplates] = useState<WorkflowTemplateDto[]>([]);
  const [draft, setDraft] = useState<SourceDraft>(blankSource());
  const [error, setError] = useState<DisplayText | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [testing, setTesting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = sources.find((item) => item.id === selectedId) ?? sources[0];
  const op = usePending();

  async function load() {
    const [sourcePayload, eventPayload, templatePayload] = await Promise.all([
      api.request<{ sources: EventSourceDto[] }>("/api/event-sources"),
      api.request<{ events: ExternalEventDto[] }>("/api/events?limit=50"),
      api.request<{ templates: WorkflowTemplateDto[] }>("/api/templates"),
    ]);
    setSources(sourcePayload.sources);
    setEvents(eventPayload.events);
    setTemplates(templatePayload.templates);
  }

  useEffect(() => {
    if (activeTab !== "inbound") return;
    load().catch((err: unknown) => setError(errorText(err)));
  }, [activeTab]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const sourceType = draft.sourceType === "custom" ? draft.customType.trim() : draft.sourceType;
    const body = {
      name: draft.name.trim(),
      sourceType,
      enabled: draft.enabled,
      defaultProjectId: draft.defaultProjectId || null,
      defaultTemplateId: draft.defaultTemplateId || null,
      autoStart: draft.autoStart,
      routingRules: [] as RoutingRule[],
    };
    const routingRules: RoutingRule[] = [];
    for (const rule of draft.rules) {
      const built = rulePayload(rule);
      if ("error" in built) {
        setError(built.error);
        return;
      }
      routingRules.push(built.rule);
    }
    body.routingRules = routingRules;
    if (!op.begin()) return;
    try {
      const saved = draft.id
        ? await api.request<{ source: EventSourceDto; webhookSecret?: string }>(`/api/event-sources/${draft.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await api.request<{ source: EventSourceDto; webhookSecret?: string }>("/api/event-sources", { method: "POST", body: JSON.stringify(body) });
      if (saved.webhookSecret) setReveal({ url: hookUrl(saved.source.id), secret: saved.webhookSecret });
      setSelectedId(saved.source.id);
      setEditing(false);
      if (!saved.webhookSecret) notify(message("eventSourceSaved"));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function regenerate() {
    if (!draft.id) return;
    if (!op.begin()) return;
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const webhookSecret = `whs_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    setError(null);
    try {
      const saved = await api.request<{ source: EventSourceDto; webhookSecret?: string }>(`/api/event-sources/${draft.id}`, {
        method: "PATCH",
        body: JSON.stringify({ webhookSecret }),
      });
      setReveal({ url: hookUrl(saved.source.id), secret: saved.webhookSecret ?? webhookSecret });
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function remove() {
    if (!draft.id) { setDraft(blankSource()); return; }
    if (!window.confirm(t("eventDeleteConfirm", draft.name)) || !op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/event-sources/${draft.id}`, { method: "DELETE" });
      setEditing(false);
      notify(message("eventSourceDeleted"));
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  return (
    <div className="stack page-wrap wide">
      <header className="page-head">
        <div>
          <h2>{t("externalEvents")}</h2>
        </div>
        <div className="seg" role="group" aria-label={t("externalEvents")}>
          <button type="button" aria-pressed={activeTab === "inbound"} onClick={() => switchTab("inbound")}>
            {t("eventTabInbound")}
          </button>
          <button type="button" aria-pressed={activeTab === "outbound"} onClick={() => switchTab("outbound")}>
            {t("eventTabOutbound")}
          </button>
        </div>
      </header>
      {activeTab === "outbound" ? (
        <OutboundWebhooksPanel projects={projects} authRequired={authRequired} onOpenTask={onOpenTask} />
      ) : (
        <>
          {error ? <p className="note bad">{display(error, language)}</p> : null}
          <div className="master">
        <section className="panel">
          <h3>{t("eventSources")}</h3>
          <Button type="button" size="sm" variant="outline" disabled={op.pending} onClick={() => { setDraft(blankSource()); setEditing(true); setError(null); }}>{t("eventNewSource")}</Button>
          {sources.length === 0 ? <p className="tiny">{t("eventNoSources")}</p> : sources.map((source) => (
            <button key={source.id} type="button" className="row-link" disabled={op.pending} data-active={(editing ? draft.id : selected?.id) === source.id} onClick={() => { setSelectedId(source.id); setEditing(false); setError(null); }}>
              <div className="chips">
                <strong>{source.name}</strong>
                <span className="chip" data-kind={source.enabled ? "live" : "stale"}>{source.enabled ? t("eventEnabled") : t("eventDisabled")}</span>
              </div>
              <div className="tiny">{source.sourceType}{t(source.hasWebhookSecret ? "eventSecretSet" : "eventNoSecret")}</div>
            </button>
          ))}
        </section>
        <section className="panel">
          {editing ? <fieldset disabled={op.pending}><form className="form-grid" onSubmit={save}>
            <Field label={t("name")}><input required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
            <Field label={t("eventKind")}>
              <Select value={PRESETS.includes(draft.sourceType) ? draft.sourceType : "custom"} onChange={(event) => setDraft({ ...draft, sourceType: event.target.value, customType: event.target.value === "custom" ? draft.customType : "" })}>
                {PRESETS.map((item) => <option key={item} value={item}>{item}</option>)}
                <option value="custom">{t("eventCustom")}</option>
              </Select>
            </Field>
            {!PRESETS.includes(draft.sourceType) || draft.sourceType === "custom" ? (
              <Field label={t("eventCustomType")}><input value={draft.customType} onChange={(event) => setDraft({ ...draft, customType: event.target.value, sourceType: "custom" })} /></Field>
            ) : null}
            <label className="tiny"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /> {t("eventEnabled")}</label>
            <Field label={t("eventDefaultProject")}>
              <Select value={draft.defaultProjectId} onChange={(event) => setDraft({ ...draft, defaultProjectId: event.target.value })}>
                <option value="">{t("none")}</option>
                {projects
                  .filter((item) => !item.archivedAt || item.id === draft.defaultProjectId)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {projectOptionText(item.name, item.isDefault, t("defaultProjectMark"), Boolean(item.archivedAt), t("archivedProjectMark"))}
                    </option>
                  ))}
              </Select>
            </Field>
            <Field label={t("defaultTemplate")}>
              <Select value={draft.defaultTemplateId} onChange={(event) => setDraft({ ...draft, defaultTemplateId: event.target.value })}>
                <option value="">{t("none")}</option>
                {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </Select>
            </Field>
            <label className="tiny"><input type="checkbox" checked={draft.autoStart} onChange={(event) => setDraft({ ...draft, autoStart: event.target.checked })} /> {t("eventAutoStartOnMatch")}</label>
            <h3>{t("eventRoutingRules")}</h3>
            {draft.rules.map((rule) => (
              <fieldset key={rule.key} className="stage-box">
                <legend>{rule.action}</legend>
                <label className="tiny">
                  <input type="checkbox" checked={rule.catchAll} onChange={(event) => updateRule(setDraft, rule.key, { catchAll: event.target.checked })} />
                  {" "}{t("eventCatchAll")}
                </label>
                {rule.catchAll ? <p className="tiny">{t("eventCatchAllHelp")}</p> : <p className="tiny">{t("eventConditionsHelp")}</p>}
                <TokenList label={t("eventEventTypes")} values={rule.eventTypes} onChange={(eventTypes) => updateRule(setDraft, rule.key, { eventTypes })} />
                <TokenList label={t("eventLabelsAny")} values={rule.labelsAny} onChange={(labelsAny) => updateRule(setDraft, rule.key, { labelsAny })} />
                <Field label={t("eventTitleContains")}><input value={rule.titleContains} onChange={(event) => updateRule(setDraft, rule.key, { titleContains: event.target.value })} /></Field>
                <TokenList label={t("eventPriorities")} values={rule.priorities} onChange={(priorities) => updateRule(setDraft, rule.key, { priorities })} />
                <PayloadEditor rows={rule.payloadRows} onChange={(payloadRows) => updateRule(setDraft, rule.key, { payloadRows })} />
                <Field label={t("eventAction")}>
                  <Select value={rule.action} onChange={(event) => updateRule(setDraft, rule.key, { action: event.target.value as RuleDraft["action"] })}>
                    <option value="create_or_update">{t("eventActionUpsert")}</option>
                    <option value="comment_only">{t("eventActionComment")}</option>
                    <option value="ignore">{t("eventActionIgnore")}</option>
                  </Select>
                </Field>
                <Field label={t("eventTargetProject")}>
                  <Select value={rule.projectId} onChange={(event) => updateRule(setDraft, rule.key, { projectId: event.target.value })}>
                    <option value="">{t("eventUseSourceDefault")}</option>
                    {projects
                      .filter((item) => !item.archivedAt || item.id === rule.projectId)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {projectOptionText(item.name, item.isDefault, t("defaultProjectMark"), Boolean(item.archivedAt), t("archivedProjectMark"))}
                        </option>
                      ))}
                  </Select>
                </Field>
                <Field label={t("eventTargetTemplate")}>
                  <Select value={rule.templateId} onChange={(event) => updateRule(setDraft, rule.key, { templateId: event.target.value })}>
                    <option value="">{t("eventUseSourceDefault")}</option>
                    {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </Select>
                </Field>
                <Field label={t("eventRuleAutoStart")}>
                  <Select value={rule.autoStart} onChange={(event) => updateRule(setDraft, rule.key, { autoStart: event.target.value as RuleDraft["autoStart"] })}>
                    <option value="">{t("eventInheritSource")}</option>
                    <option value="true">{t("eventAutoStartOn")}</option>
                    <option value="false">{t("eventAutoStartOff")}</option>
                  </Select>
                </Field>
                <Button type="button" size="sm" variant="ghost" onClick={() => setDraft((current) => ({ ...current, rules: current.rules.filter((item) => item.key !== rule.key) }))}>{t("eventDeleteRule")}</Button>
              </fieldset>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft((current) => ({ ...current, rules: [...current.rules, blankRule()] }))}>{t("eventAddRule")}</Button>
            <div className="detail-actions">
              <Button type="button" variant="ghost" onClick={() => { setEditing(false); setError(null); }}>{t("cancel")}</Button>
              <Button type="submit">{op.pending ? t("eventWorking") : draft.id ? t("eventSaveSource") : t("eventCreateSource")}</Button>
              <Button type="button" variant="ghost" onClick={() => void remove()}>{draft.id ? t("delete") : t("eventClear")}</Button>
            </div>
            {draft.id && (
              <div className="flex flex-wrap items-center gap-x-2 border-t border-[hsl(var(--border))] pt-2">
                <p className="tiny break min-w-0">Webhook {hookUrl(draft.id)}</p>
                <Button type="button" variant="quiet" size="sm" onClick={() => void regenerate()}>{t("eventRotateSecret")}</Button>
              </div>
            )}
          </form></fieldset> : selected ? <div className="section">
            <div className="pool-head"><strong>{selected.name}</strong><Button type="button" size="sm" variant="outline" onClick={() => { setDraft(fromSource(selected)); setEditing(true); }}>{t("eventEditSource")}</Button></div>
            <dl className="read-values">
              <div><dt>{t("eventSourceType")}</dt><dd>{selected.sourceType}</dd></div>
              <div><dt>{t("eventReceiveState")}</dt><dd>{selected.enabled ? t("eventEnabled") : t("eventDisabled")}</dd></div>
              <div><dt>{t("eventRoutingRules")}</dt><dd>{t("eventRuleCount", selected.routingRules.length)}</dd></div>
              <div><dt>{t("eventAutoStart")}</dt><dd>{selected.autoStart ? t("eventOn") : t("eventOff")}</dd></div>
            </dl>
            <p className="tiny break">Webhook {hookUrl(selected.id)}</p>
          </div> : <p className="muted">{t("eventEmptyDetail")}</p>}
        </section>
      </div>
      <IngestForm
        open={testing}
        sources={sources}
        projects={projects}
        templates={templates}
        onToggle={() => setTesting((value) => !value)}
        onResult={(status, taskId) => {
          notify(taskId ? message("eventDeliveryResultWithTask", status, taskId) : message("eventDeliveryResult", status));
          setTesting(false);
          load().catch((err: unknown) => setError(errorText(err)));
        }}
        onRefreshLog={() => load()}
      />
      <section className="panel">
        <h3>{t("eventAuditLog")}</h3>
        {events.length === 0 ? <p className="tiny">{t("eventNoEvents")}</p> : (
          <div className="table-wrap audit-log">
            <table className="list event-log">
              <thead>
                <tr>
                  <th>{t("eventWhen")}</th>
                  <th>{t("eventOrigin")}</th>
                  <th>{t("eventExternalKey")}</th>
                  <th>{t("eventKind")}</th>
                  <th>{t("title")}</th>
                  <th>{t("eventOutcome")}</th>
                  <th>{t("eventStarted")}</th>
                  <th>{t("eventError")}</th>
                  <th>{t("eventRunSummary")}</th>
                  <th>{t("eventTask")}</th>
                </tr>
              </thead>
              <tbody>
                {events.map((item) => (
                  <tr key={item.id}>
                    <td>{formatWhen(item.createdAt, language)}</td>
                    <td>{item.sourceType}</td>
                    <td className="break">{item.externalKey}</td>
                    <td>{item.eventType}</td>
                    <td className="break">{item.title}</td>
                    <td>{item.status}</td>
                    <td>{item.startStatus ?? "—"}</td>
                    <td className="break">{item.error || "—"}</td>
                    <td className="break">{item.runSummary?.summaryText || "—"}</td>
                    <td>{item.taskId ? <button type="button" className="linkish" onClick={() => { if (item.taskId) onOpenTask(item.taskId); }}>{item.taskId}</button> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Dialog open={reveal !== null} onOpenChange={(open) => { if (!open) setReveal(null); }} title={t("eventSecretOnceTitle")} description={t("eventSecretOnceBody")}>
        {reveal ? (
          <>
            <p className="break"><strong>{t("eventWebhookAddress")}</strong>{reveal.url}</p>
            {reveal.secret ? <p className="secret"><strong>{t("eventWebhookSecret")}</strong>{reveal.secret}</p> : <p className="tiny">{t("eventSecretUnchanged")}</p>}
          </>
        ) : null}
      </Dialog>
        </>
      )}
    </div>
  );
}

function IngestForm({
  open,
  sources,
  projects,
  templates,
  onToggle,
  onResult,
  onRefreshLog,
}: {
  open: boolean;
  sources: EventSourceDto[];
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  onToggle: () => void;
  onResult: (status: string, taskId?: string) => void;
  onRefreshLog: () => Promise<void>;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [error, setError] = useState<DisplayText | null>(null);
  const [dryResult, setDryResult] = useState<string | null>(null);
  const op = usePending();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const dry = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("data-dry") === "1";
    const form = new FormData(event.currentTarget);
    const labels = splitList(String(form.get("labels") ?? ""));
    setError(null);
    const sourceId = String(form.get("sourceId") ?? "");
    const sourceTypeMode = String(form.get("sourceTypeMode") ?? "inherit");
    const customType = String(form.get("customType") ?? "").trim();
    if (sourceTypeMode === "inherit" && !sourceId) {
      setError(message("eventInheritNeedsType"));
      return;
    }
    if (sourceTypeMode === "custom" && !customType) {
      setError(message("eventCustomTypeEmpty"));
      return;
    }
    const payloadText = String(form.get("payload") ?? "").trim();
    let payload: Record<string, unknown> | undefined;
    if (payloadText) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadText);
      } catch {
        setError(message("eventPayloadBadJson"));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError(message("eventPayloadNotObject"));
        return;
      }
      payload = parsed as Record<string, unknown>;
    }
    const autoStartMode = String(form.get("autoStartMode") ?? "");
    const body: Record<string, unknown> = {
      sourceId: sourceId || null,
      externalKey: form.get("externalKey"),
      eventType: form.get("eventType"),
      title: form.get("title"),
      body: form.get("body") ?? "",
      externalUrl: form.get("externalUrl") ?? "",
      labels,
      projectId: form.get("projectId") || null,
      templateId: form.get("templateId") || null,
    };
    if (sourceTypeMode === "custom") body.sourceType = customType;
    else if (sourceTypeMode !== "inherit") body.sourceType = sourceTypeMode;
    if (String(form.get("deliveryId") ?? "").trim()) body.deliveryId = String(form.get("deliveryId")).trim();
    if (String(form.get("priority") ?? "").trim()) body.priority = String(form.get("priority")).trim();
    if (payload) body.payload = payload;
    if (autoStartMode === "true") body.autoStart = true;
    if (autoStartMode === "false") body.autoStart = false;
    if (!op.begin()) return;
    setDryResult(null);
    try {
      if (dry) {
        const result = await api.request<{ summaryText: string }>("/api/events/dry-run", { method: "POST", body: JSON.stringify(body) });
        setDryResult(result.summaryText);
        return;
      }
      const result = await api.request<{ status: string; task: { id: string } | null }>("/api/events/ingest", {
        method: "POST",
        body: JSON.stringify(body),
      });
      onResult(result.status, result.task?.id);
    } catch (err) {
      setError(errorText(err));
      try {
        await onRefreshLog();
      } catch {
        // A failed refresh must not replace the delivery error already shown.
      }
    } finally { op.end(); }
  }
  return (
    <section className="panel">
      <button type="button" className="disclosure" aria-expanded={open} disabled={op.pending} onClick={() => { setError(null); onToggle(); }}>{open ? t("eventHideIngest") : t("eventShowIngest")}</button>
      {open ? (
        <form className="form-grid form-narrow" onSubmit={submit}>
          <Field label={t("eventSourceLabel")}>
            <Select name="sourceId" defaultValue="">
              <option value="">{t("eventNoSourceBinding")}</option>
              {sources.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field label={t("eventSourceType")}>
            <Select name="sourceTypeMode" defaultValue="inherit">
              <option value="inherit">{t("eventInheritType")}</option>
              {PRESETS.map((item) => <option key={item} value={item}>{item}</option>)}
              <option value="custom">{t("eventCustom")}</option>
            </Select>
          </Field>
          <Field label={t("eventCustomTypeHint")}><input name="customType" /></Field>
          <Field label={t("eventExternalKey")}><input name="externalKey" required placeholder="jira:PROJ-1" /></Field>
          <Field label={t("eventDeliveryId")}><input name="deliveryId" placeholder={t("eventDeliveryIdHint")} /></Field>
          <Field label={t("eventEventType")}><input name="eventType" required defaultValue="issue" /></Field>
          <Field label={t("title")}><input name="title" required /></Field>
          <Field label={t("eventBody")}><textarea name="body" /></Field>
          <Field label={t("eventExternalUrl")}><input name="externalUrl" /></Field>
          <Field label={t("eventLabels")}><input name="labels" placeholder="folio, bug" /></Field>
          <Field label={t("eventPriorityOptional")}><input name="priority" /></Field>
          <Field label={t("eventExtraPayload")}><textarea name="payload" placeholder='{"department":"Alpha"}' /></Field>
          <Field label={t("project")}>
            <Select name="projectId" defaultValue="">
              <option value="">{t("eventFromRuleOrSource")}</option>
              {projects.filter((item) => !item.archivedAt).map((item) => <option key={item.id} value={item.id}>{projectOptionText(item.name, item.isDefault, t("defaultProjectMark"))}</option>)}
            </Select>
          </Field>
          <Field label={t("eventTemplate")}>
            <Select name="templateId" defaultValue="">
              <option value="">{t("eventFromRuleOrSource")}</option>
              {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field label={t("eventAutoStart")}>
            <Select name="autoStartMode" defaultValue="">
              <option value="">{t("eventInheritShort")}</option>
              <option value="true">{t("eventOn")}</option>
              <option value="false">{t("eventOff")}</option>
            </Select>
          </Field>
          {error ? <p className="note bad">{display(error, language)}</p> : null}
          {dryResult ? <p className="note" role="status">{dryResult} {t("eventDryRunClean")}</p> : null}
          <div className="detail-actions">
            <Button type="submit" disabled={op.pending}>{op.pending ? t("eventDelivering") : t("eventDeliver")}</Button>
            <Button type="submit" data-dry="1" variant="outline" disabled={op.pending}>{op.pending ? t("eventDryRunWorking") : t("eventDryRun")}</Button>
            <Button type="button" variant="ghost" disabled={op.pending} onClick={onToggle}>{t("cancel")}</Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function hookUrl(id: string): string {
  return `${window.location.origin}/api/hooks/events/${id}`;
}

function splitList(value: string): string[] {
  return value.split(/[,，、]/).map((item) => item.trim()).filter((item) => item.length > 0);
}

function blankRule(): RuleDraft {
  ruleSeq += 1;
  return { key: `rule_${ruleSeq}`, eventTypes: [], labelsAny: [], titleContains: "", priorities: [], payloadRows: [], catchAll: false, action: "create_or_update", projectId: "", templateId: "", autoStart: "" };
}

function blankSource(): SourceDraft {
  return { id: null, name: "", sourceType: "generic", customType: "", enabled: true, defaultProjectId: "", defaultTemplateId: "", autoStart: false, rules: [] };
}

function fromSource(source: EventSourceDto): SourceDraft {
  return {
    id: source.id,
    name: source.name,
    sourceType: PRESETS.includes(source.sourceType) ? source.sourceType : "custom",
    customType: PRESETS.includes(source.sourceType) ? "" : source.sourceType,
    enabled: source.enabled,
    defaultProjectId: source.defaultProjectId ?? "",
    defaultTemplateId: source.defaultTemplateId ?? "",
    autoStart: source.autoStart,
    rules: source.routingRules.map(fromRule),
  };
}

function fromRule(rule: RoutingRule): RuleDraft {
  ruleSeq += 1;
  const match = rule.match;
  const catchAll = !match || !(
    match.eventTypes?.length
    || match.labelsAny?.length
    || match.titleContains
    || match.priorities?.length
    || (match.payloadEquals && Object.keys(match.payloadEquals).length > 0)
  );
  return {
    key: `rule_${ruleSeq}`,
    eventTypes: match?.eventTypes ? [...match.eventTypes] : [],
    labelsAny: match?.labelsAny ? [...match.labelsAny] : [],
    titleContains: match?.titleContains ?? "",
    priorities: match?.priorities ? [...match.priorities] : [],
    payloadRows: payloadRowsFrom(match?.payloadEquals ?? null),
    catchAll,
    action: rule.action ?? "create_or_update",
    projectId: rule.projectId ?? "",
    templateId: rule.templateId ?? "",
    autoStart: rule.autoStart === undefined ? "" : rule.autoStart ? "true" : "false",
  };
}

function rulePayload(rule: RuleDraft): { rule: RoutingRule } | { error: DisplayText } {
  const next: RoutingRule = { action: rule.action };
  if (!rule.catchAll) {
    const match: NonNullable<RoutingRule["match"]> = {};
    const eventTypes = cleanTokens(rule.eventTypes);
    const labelsAny = cleanTokens(rule.labelsAny);
    const priorities = cleanTokens(rule.priorities);
    const payload = payloadRecord(rule.payloadRows);
    if ("error" in payload) return payload;
    if (eventTypes.length) match.eventTypes = eventTypes;
    if (labelsAny.length) match.labelsAny = labelsAny;
    if (rule.titleContains.trim()) match.titleContains = rule.titleContains.trim();
    if (priorities.length) match.priorities = priorities;
    if (payload.value) match.payloadEquals = payload.value;
    if (Object.keys(match).length === 0) return { error: message("eventNoMatch") };
    next.match = match;
  }
  if (rule.projectId) next.projectId = rule.projectId;
  if (rule.templateId) next.templateId = rule.templateId;
  if (rule.autoStart === "true") next.autoStart = true;
  if (rule.autoStart === "false") next.autoStart = false;
  return { rule: next };
}

function updateRule(setDraft: (value: SourceDraft | ((current: SourceDraft) => SourceDraft)) => void, key: string, patch: Partial<RuleDraft>) {
  setDraft((current) => ({ ...current, rules: current.rules.map((rule) => rule.key === key ? { ...rule, ...patch } : rule) }));
}

function cleanTokens(values: string[]): string[] {
  return values.map((item) => item.trim()).filter((item) => item.length > 0);
}

function payloadRowsFrom(record: Record<string, string | number | boolean> | null): PayloadRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({
    key,
    valueType: typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string",
    value: typeof value === "boolean" ? (value ? "true" : "false") : String(value),
  }));
}

function payloadRecord(rows: PayloadRow[]): { value: Record<string, string | number | boolean> | null } | { error: DisplayText } {
  const filled = rows.filter((row) => row.key.trim() !== "" || row.value.trim() !== "");
  if (filled.length === 0) return { value: null };
  const record: Record<string, string | number | boolean> = {};
  const seen = new Set<string>();
  for (const row of filled) {
    const key = row.key.trim();
    if (!key) return { error: message("eventPayloadNeedsKey") };
    if (seen.has(key)) return { error: message("eventPayloadDuplicate", key) };
    seen.add(key);
    if (row.valueType === "number") {
      const trimmed = row.value.trim();
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed) || !Number.isFinite(Number(trimmed))) return { error: message("eventPayloadBadNumber", key) };
      record[key] = Number(trimmed);
    } else if (row.valueType === "boolean") {
      if (row.value !== "true" && row.value !== "false") return { error: message("eventPayloadBadBoolean", key) };
      record[key] = row.value === "true";
    } else {
      record[key] = row.value;
    }
  }
  return { value: record };
}

function TokenList({ label, values, onChange }: { label: string; values: string[]; onChange: (next: string[]) => void }) {
  const t = useTranslator();
  const [draft, setDraft] = useState("");
  return (
    <Field label={label}>
      <div className="stack">
        {values.length > 0 ? (
      <div className="token-editor">
        {values.map((item, index) => (
          <span key={`${index}:${item}`} className="chip">
            {item}
            <button type="button" aria-label={t("eventRemoveToken", label, item)} onClick={() => onChange(values.filter((_, itemIndex) => itemIndex !== index))}>×</button>
          </span>
        ))}
      </div>
        ) : null}
        <div className="inline-add">
        <input aria-label={t("eventNewValue", label)} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key !== "Enter") return;
          event.preventDefault();
          const next = draft.trim();
          if (!next) return;
          onChange([...values, next]);
          setDraft("");
        }} />
        <button type="button" onClick={() => {
          const next = draft.trim();
          if (!next) return;
          onChange([...values, next]);
          setDraft("");
        }}>{t("eventAdd")}</button>
      </div>
      </div>
    </Field>
  );
}

function PayloadEditor({ rows, onChange }: { rows: PayloadRow[]; onChange: (next: PayloadRow[]) => void }) {
  const t = useTranslator();
  function patch(index: number, next: Partial<PayloadRow>) {
    onChange(rows.map((row, itemIndex) => itemIndex === index ? { ...row, ...next } : row));
  }
  return (
    <Field label={t("eventPayloadEquals")}>
      <div className="stack">
        {rows.map((row, index) => (
          <div key={index} className="payload-row">
            <input aria-label={t("eventPayloadKey", index + 1)} value={row.key} onChange={(event) => patch(index, { key: event.target.value })} />
            <Select aria-label={t("eventPayloadType", index + 1)} value={row.valueType} onChange={(event) => {
              const valueType = event.target.value as PayloadRow["valueType"];
              const value = valueType === "boolean" && row.value !== "true" && row.value !== "false" ? "true" : row.value;
              patch(index, { valueType, value });
            }}>
              <option value="string">{t("eventText")}</option>
              <option value="number">{t("eventNumber")}</option>
              <option value="boolean">{t("eventBoolean")}</option>
            </Select>
            {row.valueType === "boolean" ? (
              <Select aria-label={t("eventPayloadValue", index + 1)} value={row.value === "false" ? "false" : "true"} onChange={(event) => patch(index, { value: event.target.value })}>
                <option value="true">true</option>
                <option value="false">false</option>
              </Select>
            ) : (
              <input aria-label={t("eventPayloadValue", index + 1)} value={row.value} onChange={(event) => patch(index, { value: event.target.value })} />
            )}
            <button type="button" aria-label={t("eventRemovePayload", row.key || index + 1)} onClick={() => onChange(rows.filter((_, itemIndex) => itemIndex !== index))}>×</button>
          </div>
        ))}
        <button type="button" onClick={() => onChange([...rows, { key: "", valueType: "string", value: "" }])}>{t("eventAdd")}</button>
      </div>
    </Field>
  );
}
