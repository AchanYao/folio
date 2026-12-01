import { copyText, notify, usePending } from "@/components/ui/feedback";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ExecutionKind } from "@shared/liveness";
import { SUGGESTED_DAEMON_URL, type AgentIdentityDto, type AgentViewDto, type ConnectionDto, type ExplainedError, type TokenDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ConstraintField, Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { LanguageSelect, useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";

type Catalog = {
  providers: Array<{ id: string; label?: string; models: Array<{ id: string; label?: string }> }>;
  workspaces: Array<{ id: string; cwd: string; title: string | null }>;
  projects?: CatalogProject[];
};

type Run = (action: () => Promise<void>) => Promise<void>;

const connectionLabels: Record<ConnectionDto["connection"], MessageKey> = {
  idle: "hostNotConnected", connecting: "hostConnecting", connected: "hostConnected",
  disconnected: "hostDisconnected", disposed: "hostDisposed", error: "hostConnectionFailed",
};

const sessionLabels: Record<ExecutionKind, MessageKey> = {
  none: "hostSessionNoSnapshot", running: "hostSessionRunning", idle: "hostSessionIdle",
  finished_turn: "hostSessionFinished", permission: "hostSessionPermission", error: "hostSessionError",
  closed: "hostSessionClosed", initializing: "hostSessionStarting", unconfirmed: "hostSessionUnconfirmed", unknown: "hostSessionUnknown",
};

function connectionErrorText(error: ExplainedError): DisplayText {
  const full = ({ message, hint }: { message: string; hint?: string }) => hint ? `${message} ${hint}` : message;
  return error.translations ? { "zh-CN": full(error.translations["zh-CN"]), en: full(error.translations.en) } : full(error);
}

export function Agents({
  connections,
  identities,
  tokens,
  onChange,
}: {
  connections: ConnectionDto[];
  identities: AgentIdentityDto[];
  tokens: TokenDto[];
  onChange: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const id = useId();
  const [tab, setTab] = useState<"hosts" | "tokens">("hosts");
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState(connections[0]?.id ?? "");
  const [error, setError] = useState<DisplayText | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const op = usePending();
  const busy = op.pending;
  const [creating, setCreating] = useState<"identity" | "token" | null>(null);
  const mainAction = useRef<HTMLButtonElement>(null);
  const identityAction = useRef<HTMLButtonElement>(null);
  const identitySection = useRef<HTMLDetailsElement>(null);
  const restoreFocus = useRef<"identity" | "token" | null>(null);
  const current = connections.find((item) => item.id === selected) ?? connections[0];
  const liveTokens = tokens.filter((token) => !token.revokedAt);

  useLayoutEffect(() => {
    if (creating || !restoreFocus.current) return;
    (restoreFocus.current === "identity" ? identityAction : mainAction).current?.focus();
    restoreFocus.current = null;
  }, [creating]);

  function showTab(next: typeof tab) {
    if (next === tab) return;
    setTab(next);
    setAdding(false);
    setCreating(null);
    setError(null);
  }

  function beginForm(next: typeof creating) {
    setError(null);
    setCreating(next);
  }

  function closeForm() {
    restoreFocus.current = creating;
    beginForm(null);
  }

  function changeAdding(next: boolean) {
    setError(null);
    setAdding(next);
  }

  async function run(action: () => Promise<void>) {
    if (!op.begin()) return;
    setError(null);
    try {
      await action();
      onChange();
    } catch (err) {
      setError(errorText(err));
      onChange();
    } finally {
      op.end();
    }
  }

  return (
    <div className="stack page-wrap wide hosts-page">
      <header className="page-head">
        <h2>{t("hostsAndTokens")}</h2>
        {tab === "hosts" ? <Button ref={mainAction} type="button" onClick={() => changeAdding(true)}>+ {t("addHost")}</Button>
          : !creating && <Button ref={mainAction} type="button" onClick={() => beginForm("token")}>{t("newToken")}</Button>}
      </header>
      <div className="tabs" role="tablist" aria-label={t("hostsSections")}>
        <button type="button" role="tab" id={`${id}-hosts`} aria-controls={`${id}-host-panel`} aria-selected={tab === "hosts"} onClick={() => showTab("hosts")}>{t("hostsTab", connections.length)}</button>
        <button type="button" role="tab" id={`${id}-tokens`} aria-controls={`${id}-token-panel`} aria-selected={tab === "tokens"} onClick={() => showTab("tokens")}>{t("tokensTab", liveTokens.length)}</button>
      </div>
      {error && !adding ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {tab === "hosts" ? (
        <div className={current ? "master" : undefined} role="tabpanel" id={`${id}-host-panel`} aria-labelledby={`${id}-hosts`}>
          {!current ? <div className="panel empty"><p>{t("noHosts")}</p></div> : <>
          <section className="panel">
            {connections.map((connection) => {
              const active = connection.agents.filter(isActiveSession).length;
              const fresh = connection.freshness === "live" ? "live" : connection.connection === "error" ? "error" : "stale";
              return (
                <button key={connection.id} type="button" className="row-link" data-active={connection.id === current?.id} onClick={() => setSelected(connection.id)}>
                  <div className="chips">
                    <span className="status-dot" data-kind={fresh} aria-hidden="true" />
                    <strong>{connection.name}</strong>
                    <span className="chip">{t(connection.transport === "relay" ? "relay" : "local")}</span>
                    {connection.injectFolioMcp ? null : <span className="chip" data-kind="stale">{t("hostNotInjecting")}</span>}
                    <span className="chip" data-kind={fresh}>{connection.retrying ? t("hostRetryAttempt", connection.retryAttempt) : t(connectionLabels[connection.connection])}</span>
                  </div>
                  <div className="tiny">{display(connection.placeText ?? connection.place, language)}</div>
                  <div className="tiny">{t("hostSessionCounts", active, connection.agents.length)}</div>
                </button>
              );
            })}
          </section>
          <section className="panel">
            <ConnectionDetail key={current.id} connection={current} busy={busy} onRun={run} onDelete={() => setSelected("")} onRefresh={onChange} />
          </section>
          </>}
        </div>
      ) : (
        <div className="stack" role="tabpanel" id={`${id}-token-panel`} aria-labelledby={`${id}-tokens`}>
          <section className="panel stack">
            <div className="tiny">
              <p id={`${id}-scope`}>{t("tokenScopeHint")}</p>
              <p id={`${id}-approval`}>{t("tokenApprovalDefault")}</p>
            </div>
            {creating === "token" && (identities.length ? <TokenForm identities={identities} busy={busy} scopeHint={`${id}-scope`} approvalHint={`${id}-approval`} onCancel={closeForm} onIssue={(body) => run(async () => {
              const issued = await api.request<{ secret: string }>("/api/tokens", { method: "POST", body: JSON.stringify(body) });
              setCreating(null);
              setSecret(issued.secret);
            })} /> : <div className="stack">
              <p>{t("tokenNeedsIdentity")}</p>
              <div className="form-actions">
                <Button type="button" autoFocus onClick={() => {
                  if (identitySection.current) identitySection.current.open = true;
                  beginForm("identity");
                }}>{t("newIdentity")}</Button>
                <Button type="button" variant="ghost" onClick={closeForm}>{t("cancel")}</Button>
              </div>
            </div>)}
            {liveTokens.length === 0 ? <p className="muted">{t("noTokens")}</p> : liveTokens.map((token) => (
              <div key={token.id} className="plain-row token-row">
                <div className="chips">
                  <strong>{token.name}</strong>
                  <span className="chip" data-kind={token.scope === "admin" ? "in_progress" : "live"}>{token.scope}</span>
                  {token.canApproveHumanStages ? <span className="chip" data-kind="awaiting_review">{t("tokenCanApprove")}</span> : null}
                  <span className="mono">{token.tokenPrefix}…</span>
                  <span className="tiny">{formatWhen(token.createdAt, language)}</span>
                </div>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => run(async () => { await api.request(`/api/tokens/${token.id}`, { method: "DELETE" }); notify(message("tokenRevoked")); })}>{t("revokeToken")}</Button>
              </div>
            ))}
          </section>
          <details className="panel identities-panel" ref={identitySection}>
            <summary>{t("legacyIdentities")}</summary>
            {!creating && <Button ref={identityAction} type="button" variant="outline" onClick={() => beginForm("identity")}>{t("newIdentity")}</Button>}
            {creating === "identity" && <IdentityForm busy={busy} onCancel={closeForm} onCreate={(displayName) => run(async () => {
              await api.request("/api/identities", { method: "POST", body: JSON.stringify({ displayName }) });
              closeForm();
              notify(message("identityCreated"));
            })} />}
            {identities.length === 0 ? <p className="muted">{t("noIdentities")}</p> : identities.map((identity) => (
              <div key={identity.id} className="plain-row">
                <strong>{identity.displayName}</strong>
                <span className="mono">{identity.agentKey}</span>
              </div>
            ))}
          </details>
        </div>
      )}
      <Dialog open={adding} onOpenChange={(next) => { if (!busy) changeAdding(next); }} title={t("addHost")} className="hosts-dialog" onCloseAutoFocus={(event) => {
        event.preventDefault();
        mainAction.current?.focus();
      }}>
        <div className="dialog-language"><LanguageSelect /></div>
        {error && <p className="note bad" role="alert">{display(error, language)}</p>}
        <ConnectionForm busy={busy} onCancel={() => changeAdding(false)} onCreate={(body) => run(async () => {
          const { autoConnect, ...payload } = body;
          const created = await api.request<{ connection: ConnectionDto }>("/api/connections", { method: "POST", body: JSON.stringify(payload) });
          setSelected(created.connection.id);
          setAdding(false);
          notify(message("hostAdded"));
          if (autoConnect) {
            await api.request(`/api/connections/${created.connection.id}/watch`, { method: "POST", body: "{}" });
          }
        })} />
      </Dialog>
      <Dialog open={Boolean(secret)} onOpenChange={(open) => { if (!open) setSecret(null); }} title={t("tokenShownOnce")} description={t("tokenSaveHint")} className="hosts-dialog" onCloseAutoFocus={(event) => {
        event.preventDefault();
        mainAction.current?.focus();
      }}>
        <div className="dialog-language"><LanguageSelect /></div>
        <p className="secret">{secret}</p>
        <div className="form-actions">
          <Button type="button" onClick={() => { if (secret) void copyText(secret); }}>{t("copy")}</Button>
          <Button type="button" variant="ghost" onClick={() => setSecret(null)}>{t("closeDialog")}</Button>
        </div>
      </Dialog>
    </div>
  );
}

function TokenForm({
  identities,
  busy,
  scopeHint,
  approvalHint,
  onCancel,
  onIssue,
}: {
  identities: AgentIdentityDto[];
  busy: boolean;
  scopeHint: string;
  approvalHint: string;
  onCancel: () => void;
  onIssue: (body: { agentKey: string; name: string; scope: "task_worker" | "admin"; canApproveHumanStages: boolean }) => void;
}) {
  const t = useTranslator();
  const id = useId();
  const [holder, setHolder] = useState("");
  const agentKey = identities.find((identity) => identity.agentKey === holder)?.agentKey ?? identities[0]?.agentKey ?? "";
  const [nameDraft, setNameDraft] = useState<string>();
  const name = nameDraft ?? t("tokenDefaultName");
  const [scope, setScope] = useState<"task_worker" | "admin">("task_worker");
  const [canApprove, setCanApprove] = useState(false);
  return (
    <form className="form-grid form-narrow" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      onIssue({ agentKey, name, scope, canApproveHumanStages: scope === "admin" && canApprove });
    }}>
      <fieldset className="form-grid" disabled={busy}>
        <div className="split">
          <div className="field">
            <label className="field-label" htmlFor={`${id}-holder`}>{t("tokenIdentity")}</label>
            <select id={`${id}-holder`} autoFocus value={agentKey} onChange={(event) => setHolder(event.target.value)}>
              {identities.map((identity) => <option key={identity.agentKey} value={identity.agentKey}>{identity.displayName}</option>)}
            </select>
          </div>
          <ConstraintField label={t("tokenName")}><input required maxLength={40} value={name} onChange={(event) => setNameDraft(event.target.value)} /></ConstraintField>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${id}-scope`}>{t("tokenScope")}</label>
          <select id={`${id}-scope`} aria-describedby={scopeHint} value={scope} onChange={(event) => setScope(event.target.value as "task_worker" | "admin")}>
            <option value="task_worker">task_worker</option>
            <option value="admin">admin</option>
          </select>
        </div>
        {scope === "admin" ? (
          <label className="choice">
            <input type="checkbox" aria-describedby={approvalHint} checked={canApprove} onChange={(event) => setCanApprove(event.target.checked)} />
            {t("tokenAllowApproval")}
          </label>
        ) : null}
        <FormActions submit={t("issueToken")} onCancel={onCancel} />
      </fieldset>
    </form>
  );
}

function FormActions({ submit, onCancel }: { submit: string; onCancel: () => void }) {
  const t = useTranslator();
  return <div className="form-actions">
    <Button type="submit">{submit}</Button>
    <Button type="button" variant="ghost" onClick={onCancel}>{t("cancel")}</Button>
  </div>;
}

function IdentityForm({ busy, onCancel, onCreate }: { busy: boolean; onCancel: () => void; onCreate: (displayName: string) => void }) {
  const t = useTranslator();
  const [displayName, setDisplayName] = useState("");
  return (
    <form className="form-grid form-narrow" onSubmit={(event: FormEvent) => { event.preventDefault(); onCreate(displayName); }}>
      <fieldset className="form-grid" disabled={busy}>
        <Field label={t("identityName")}><input autoFocus value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></Field>
        <FormActions submit={t("createIdentity")} onCancel={onCancel} />
      </fieldset>
    </form>
  );
}

function ConnectionForm({ busy, onCancel, onCreate }: { busy: boolean; onCancel: () => void; onCreate: (body: { name: string; url: string; password?: string; autoConnect: boolean }) => void }) {
  const t = useTranslator();
  const [nameDraft, setNameDraft] = useState<string>();
  const name = nameDraft ?? t("hostDefaultName");
  const [url, setUrl] = useState("");
  const [password, setPassword] = useState("");
  const [autoConnect, setAutoConnect] = useState(true);
  return (
    <form className="form-grid" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      onCreate({ name, url, password: password || undefined, autoConnect });
    }}>
      <fieldset className="form-grid" disabled={busy}>
        <Field label={t("name")}><input value={name} onChange={(event) => setNameDraft(event.target.value)} /></Field>
        <Field label={t("hostEndpoint")}>
          <textarea value={url} rows={3} onChange={(event) => setUrl(event.target.value)} placeholder={t("hostEndpointExample", SUGGESTED_DAEMON_URL)} />
        </Field>
        <Field label={t("hostPassword")}><input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" /></Field>
        <label className="choice">
          <input type="checkbox" checked={autoConnect} onChange={(event) => setAutoConnect(event.target.checked)} />
          {t("connectAfterAdding")}
        </label>
        <FormActions submit={t("addHost")} onCancel={onCancel} />
      </fieldset>
    </form>
  );
}

function ConnectionDetail({
  connection,
  busy,
  onRun,
  onDelete,
  onRefresh,
}: {
  connection: ConnectionDto;
  busy: boolean;
  onRun: Run;
  onDelete: () => void;
  onRefresh: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [result, setResult] = useState<{ ok: boolean; text: DisplayText } | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [inject, setInject] = useState(connection.injectFolioMcp);
  const [pending, setPending] = useState(false);
  const [toggleError, setToggleError] = useState<DisplayText | null>(null);
  const catalogTicket = useRef(0);
  useEffect(() => {
    setInject(connection.injectFolioMcp);
  }, [connection.injectFolioMcp]);

  async function toggleInject(next: boolean) {
    const previous = inject;
    setInject(next);
    setPending(true);
    setToggleError(null);
    try {
      const saved = await api.request<{ connection: ConnectionDto }>(`/api/connections/${connection.id}`, {
        method: "PATCH",
        body: JSON.stringify({ injectFolioMcp: next }),
      });
      setInject(saved.connection.injectFolioMcp);
      notify(message("hostInjectSaved"));
      onRefresh();
    } catch (err) {
      setInject(previous);
      setToggleError(errorText(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="stack">
      <div className="host-card-head">
        <div>
          <div className="chips">
            <strong className="host-name">{connection.name}</strong>
            <span className="chip">{t(connection.transport === "relay" ? "relay" : "local")}</span>
            {inject ? null : <span className="chip" data-kind="stale">{t("hostNotInjecting")}</span>}
            <span className="chip" data-kind={connection.freshness === "live" ? "live" : "stale"}>
              {connection.retrying && connection.freshness !== "live" ? t("hostRetryAttempt", connection.retryAttempt)
                : t(connection.freshness === "live" ? "online" : connection.freshness === "stale" ? "hostStale" : "hostNotConnected")}
            </span>
          </div>
          <p className="tiny break">{display(connection.placeText ?? connection.place, language)}</p>
        </div>
        <div className="detail-actions">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onRun(async () => {
            const tested = await api.request<{ ok: true; agentCount: number } | { ok: false; error: ExplainedError }>(`/api/connections/${connection.id}/test`, { method: "POST" });
            setResult({ ok: tested.ok, text: tested.ok ? message("hostTestPassed", tested.agentCount)
              : connectionErrorText(tested.error) });
          })}>{t("hostTest")}</Button>
          {connection.watchEnabled ? (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onRun(() => api.request(`/api/connections/${connection.id}/unwatch`, { method: "POST" }).then(() => notify(message("hostDisconnectRequested"))))}>{t("hostDisconnect")}</Button>
          ) : (
            <Button type="button" disabled={busy} onClick={() => onRun(() => api.request(`/api/connections/${connection.id}/watch`, { method: "POST" }).then(() => notify(message("hostConnectRequested"))))}>{t("hostConnect")}</Button>
          )}
          <Button type="button" variant="outline" disabled={busy} onClick={() => onRun(async () => {
            const ticket = catalogTicket.current + 1;
            catalogTicket.current = ticket;
            const connectionId = connection.id;
            const payload = await api.request<Catalog>(`/api/connections/${connectionId}/catalog`);
            if (ticket !== catalogTicket.current || connection.id !== connectionId) return;
            setCatalog(payload);
          })}>{t("hostFetchCatalog")}</Button>
        </div>
      </div>
      <label className="tiny choice">
        <input
          type="checkbox"
          checked={inject}
          disabled={pending || busy}
          onChange={(event) => { void toggleInject(event.target.checked); }}
        />
        {t("hostInject")}
      </label>
      <p className="tiny">{t("hostInjectHint")}</p>
      {toggleError ? <p className="note bad" role="alert">{display(toggleError, language)}</p> : null}
      {connection.lastError ? <p className="note bad">{display(connectionErrorText(connection.lastError), language)}</p> : null}
      {connection.retrying && connection.nextRetryAt ? (
        <p className="note">{t("hostRetryHint", formatWhen(connection.nextRetryAt, language))}</p>
      ) : null}
      {result ? <p className={result.ok ? "note" : "note bad"} role={result.ok ? "status" : "alert"}>{display(result.text, language)}</p> : null}
      {catalog ? (
        <>
          <div className="section">
            <h3>{t("hostModels")}</h3>
            <ModelGroups providers={catalog.providers} />
          </div>
          <ProjectList projects={catalogProjects(catalog)} />
        </>
      ) : null}
      <SessionBoard agents={connection.agents} />
      <div className="danger-row">
        <p className="tiny">{t("hostDeleteHint")}</p>
        <Button type="button" variant="danger" disabled={busy} onClick={() => onRun(async () => {
          await api.request(`/api/connections/${connection.id}`, { method: "DELETE" });
          notify(message("hostDeleted"));
          onDelete();
        })}>{t("hostDelete")}</Button>
      </div>
    </div>
  );
}

function ModelGroups({ providers }: { providers: Catalog["providers"] }) {
  const t = useTranslator();
  if (providers.length === 0) return <p className="tiny">{t("hostNoModels")}</p>;
  return (
    <div className="model-groups">
      {providers.map((provider) => <ModelGroup key={provider.id} provider={provider} />)}
    </div>
  );
}

function ModelGroup({ provider }: { provider: Catalog["providers"][number] }) {
  const t = useTranslator();
  const [open, setOpen] = useState(false);
  const models = provider.models;
  const shown = open || models.length <= 12 ? models : models.slice(0, 12);
  return (
    <div className="model-group">
      <strong>{provider.label || provider.id}</strong>
      {models.length === 0 ? <p className="tiny">{t("hostNoModels")}</p> : (
        <div className="chip-grid">
          {shown.map((model) => {
            const label = model.label || model.id;
            return <span key={`${provider.id}:${model.id}`} className="chip" title={label}>{label}</span>;
          })}
        </div>
      )}
      {models.length > 12 && !open ? (
        <button type="button" className="linkish" onClick={() => setOpen(true)}>{t("hostAllModels", models.length)}</button>
      ) : null}
    </div>
  );
}

function ProjectList({ projects }: { projects: CatalogProject[] }) {
  const t = useTranslator();
  return (
    <div className="section">
      <h3>{t("hostProjects", projects.length)}</h3>
      {projects.length === 0 ? <p className="tiny">{t("hostNoProjects")}</p> : (
        <div className="path-list">
          {projects.map((project) => (
            <div key={project.id} className="path-row project-line" title={project.rootPath}>
              <span className="project-name">{project.name}</span>
              <span className="mono">{project.rootPath}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function isActiveSession(agent: AgentViewDto): boolean {
  return agent.status !== "closed" && agent.execution !== "closed";
}

function SessionBoard({ agents }: { agents: AgentViewDto[] }) {
  const t = useTranslator();
  const activeCount = agents.filter(isActiveSession).length;
  const [scope, setScope] = useState<"active" | "all">(activeCount > 0 ? "active" : "all");
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const scoped = agents.filter((agent) => scope === "all" || isActiveSession(agent));
  const matched = scoped.filter((agent) => {
    if (!needle) return true;
    return `${agent.title ?? ""} ${agent.cwd} ${agent.model ?? ""}`.toLowerCase().includes(needle);
  }).slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const truncate = activeCount === 0 && scope === "all" && !expanded && needle.length === 0 && matched.length > 8;
  const shown = truncate ? matched.slice(0, 8) : matched;
  return (
    <div className="section">
      <h3>{t("hostSessions")}</h3>
      <div className="toolbar">
        <div className="seg" role="group" aria-label={t("hostSessionScope")}>
          <button type="button" aria-pressed={scope === "active"} onClick={() => setScope("active")}>{t("hostActiveSessions", activeCount)}</button>
          <button type="button" aria-pressed={scope === "all"} onClick={() => setScope("all")}>{t("hostAllSessions", agents.length)}</button>
        </div>
        <input className="session-search" aria-label={t("hostSearchSessions")} placeholder={t("hostSessionSearchHint")} value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      {agents.length === 0 ? <p className="tiny">{t("hostNoSessions")}</p> : null}
      {agents.length > 0 && shown.length === 0 ? <p className="tiny">{t(scope === "active" && needle.length === 0 ? "hostNoActiveSessions" : "hostNoMatchingSessions")}</p> : null}
      {truncate ? <p className="tiny">{t("hostRecentClosedSessions", shown.length)}</p> : null}
      <div className="session-grid">
        {shown.map((agent) => {
          const title = agent.title || agent.id;
          const meta = [agent.provider, agent.model, agent.cwd].filter((item) => item && item.length > 0).join(" · ");
          const execution = t(sessionLabels[agent.execution as ExecutionKind] ?? "hostSessionUnknown");
          const label = agent.snapshot === "stale" && agent.execution !== "unconfirmed" ? t("hostSessionStale", execution) : execution;
          return (
            <article key={agent.id} className="session-card">
              <div className="session-top">
                <strong className="clamp-2" title={title}>{title}</strong>
                <span className="chip" data-kind={agent.snapshot === "live" ? "live" : "stale"}>{label}</span>
              </div>
              <div className="session-meta" title={meta}>{meta}</div>
            </article>
          );
        })}
      </div>
      {truncate ? <button type="button" className="linkish" onClick={() => setExpanded(true)}>{t("hostExpandSessions", matched.length)}</button> : null}
    </div>
  );
}
