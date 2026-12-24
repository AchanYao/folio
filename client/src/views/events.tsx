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
import { EVENT_SOURCE_PRESETS, InboundIngestForm } from "@/features/events/inbound-ingest-form";
import {
  blankRule,
  fromRule,
  GithubEventGuide,
  InboundRuleCard,
  rulePayload,
  type RuleDraft,
} from "@/features/events/inbound-rule-editor";
import { OutboundWebhooksPanel } from "@/features/events/outbound-webhooks";

const PRESETS: readonly string[] = EVENT_SOURCE_PRESETS;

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
                {draft.sourceType === "github" ? <GithubEventGuide /> : null}
                {draft.rules.map((rule) => (
                  <InboundRuleCard
                    key={rule.key}
                    rule={rule}
                    projects={projects}
                    templates={templates}
                    onChange={(patch) => updateRule(setDraft, rule.key, patch)}
                    onDelete={() => setDraft((current) => ({ ...current, rules: current.rules.filter((item) => item.key !== rule.key) }))}
                  />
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
          <InboundIngestForm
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

function hookUrl(id: string): string {
  return `${window.location.origin}/api/hooks/events/${id}`;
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

function updateRule(setDraft: (value: SourceDraft | ((current: SourceDraft) => SourceDraft)) => void, key: string, patch: Partial<RuleDraft>) {
  setDraft((current) => ({ ...current, rules: current.rules.map((rule) => rule.key === key ? { ...rule, ...patch } : rule) }));
}
