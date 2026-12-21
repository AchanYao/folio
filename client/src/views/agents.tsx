import { copyText, notify, usePending } from "@/components/ui/feedback";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ExecutionKind } from "@shared/liveness";
import { SUGGESTED_DAEMON_URL, type ExplainedError, type TokenDto } from "@shared/dto/common";
import type { AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import { Button } from "@/components/ui/button";
import { OnboardingHostBanner } from "@/components/onboarding-banner";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { ConstraintField, Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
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
  tokens,
  onChange,
  onboarding = null,
}: {
  connections: ConnectionDto[];
  tokens: TokenDto[];
  onChange: () => void;
  onboarding?: { connected: boolean; onBack: () => void } | null;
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
  const [creating, setCreating] = useState(false);
  const mainAction = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const current = connections.find((item) => item.id === selected) ?? connections[0];
  const liveTokens = tokens.filter((token) => !token.revokedAt);

  useLayoutEffect(() => {
    if (creating || !restoreFocus.current) return;
    mainAction.current?.focus();
    restoreFocus.current = false;
  }, [creating]);

  function showTab(next: typeof tab) {
    if (next === tab) return;
    setTab(next);
    setAdding(false);
    setCreating(false);
    setError(null);
  }

  function beginForm(next: boolean) {
    setError(null);
    setCreating(next);
  }

  function closeForm() {
    restoreFocus.current = true;
    beginForm(false);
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
          : !creating && <Button ref={mainAction} type="button" disabled={busy} onClick={() => beginForm(true)}>{t("newToken")}</Button>}
      </header>
      {onboarding ? <OnboardingHostBanner connected={onboarding.connected} onBack={onboarding.onBack} /> : null}
      <div className="tabs" role="tablist" aria-label={t("hostsSections")}>
        <button type="button" role="tab" id={`${id}-hosts`} aria-controls={`${id}-host-panel`} aria-selected={tab === "hosts"} onClick={() => showTab("hosts")}>{t("hostsTab", connections.length)}</button>
        <button type="button" role="tab" id={`${id}-tokens`} aria-controls={`${id}-token-panel`} aria-selected={tab === "tokens"} onClick={() => showTab("tokens")}>{t("tokensTab", liveTokens.length)}</button>
      </div>
      {error && !adding ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {tab === "hosts" ? (
        <div key="hosts" className={current ? "view-entry master" : "view-entry"} role="tabpanel" id={`${id}-host-panel`} aria-labelledby={`${id}-hosts`}>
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
        <div key="tokens" className="view-entry stack" role="tabpanel" id={`${id}-token-panel`} aria-labelledby={`${id}-tokens`}>
          <section className="panel stack">
            {creating ? <TokenForm busy={busy} onCancel={closeForm} onIssue={(name) => run(async () => {
              const issued = await api.request<{ secret: string }>("/api/tokens", { method: "POST", body: JSON.stringify({ name }) });
              setCreating(false);
              setSecret(issued.secret);
            })} /> : null}
            {liveTokens.length === 0 ? <p className="muted">{t("noTokens")}</p> : liveTokens.map((token) => (
              <div key={token.id} className="plain-row token-row">
                <div className="chips">
                  <strong>{token.name}</strong>
                  <span className="mono">{token.tokenPrefix}…</span>
                  <span className="tiny">{formatWhen(token.createdAt, language)}</span>
                </div>
                <Button type="button" size="sm" variant="ghost" aria-label={t("revokeNamedToken", token.name)} disabled={busy} onClick={() => run(async () => { await api.request(`/api/tokens/${token.id}`, { method: "DELETE" }); notify(message("tokenRevoked")); })}>{t("revokeToken")}</Button>
              </div>
            ))}
          </section>
        </div>
      )}
      <Dialog open={adding} onOpenChange={(next) => { if (!busy) changeAdding(next); }} title={t("addHost")} className="hosts-dialog" onCloseAutoFocus={(event) => {
        event.preventDefault();
        mainAction.current?.focus();
      }}>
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
  busy,
  onCancel,
  onIssue,
}: {
  busy: boolean;
  onCancel: () => void;
  onIssue: (name: string) => void;
}) {
  const t = useTranslator();
  const id = useId();
  const [nameDraft, setNameDraft] = useState<string>();
  const name = nameDraft ?? t("tokenDefaultName");
  return (
    <form className="form-grid form-narrow" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      onIssue(name);
    }}>
      <fieldset className="form-grid" disabled={busy} aria-describedby={`${id}-risk`}>
        <p className="note" id={`${id}-risk`}>{t("clientTokenRisk")}</p>
        <ConstraintField label={t("tokenName")}><input autoFocus required maxLength={40} value={name} onChange={(event) => setNameDraft(event.target.value)} /></ConstraintField>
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
  const [live, setLive] = useState<Catalog | null>(null);
  const [liveAt, setLiveAt] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<DisplayText | null>(null);
  const [inject, setInject] = useState(connection.injectFolioMcp);
  const [pending, setPending] = useState(false);
  const [toggleError, setToggleError] = useState<DisplayText | null>(null);
  const [pairingDialog, setPairingDialog] = useState<{ pairingLink: string; hasPassword: boolean } | null>(null);
  const [pairingPending, setPairingPending] = useState(false);
  const [pairingError, setPairingError] = useState<DisplayText | null>(null);
  const injectHintId = useId();
  const catalogTicket = useRef(0);
  const pairingTicket = useRef(0);
  const pairingButtonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const canCopyPairingLink = connection.transport === "relay" && connection.hasRelayKey;
  const saved = connection.modelCatalog;
  const providers = live?.providers ?? saved?.providers ?? null;
  const showingLive = live != null && catalogError == null;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pairingTicket.current += 1;
    };
  }, []);
  useEffect(() => {
    pairingTicket.current += 1;
    setPairingDialog(null);
    setPairingError(null);
    setPairingPending(false);
  }, [connection.id, canCopyPairingLink]);
  useEffect(() => {
    setLive(null);
    setLiveAt(null);
    setCatalogError(null);
  }, [connection.id]);
  useEffect(() => {
    if (connection.modelCatalog) return;
    setLive(null);
    setLiveAt(null);
  }, [connection.modelCatalog]);
  useEffect(() => {
    setInject(connection.injectFolioMcp);
  }, [connection.injectFolioMcp]);

  async function handleCopyPairingLink() {
    if (pairingPending) return;
    const ticket = pairingTicket.current + 1;
    pairingTicket.current = ticket;
    const connectionId = connection.id;
    setPairingPending(true);
    setPairingError(null);
    setPairingDialog(null);
    try {
      const payload = await api.request<{ pairingLink: string; hasPassword: boolean }>(
        `/api/connections/${connectionId}/pairing-link`,
        { method: "POST" },
      );
      if (!mountedRef.current || ticket !== pairingTicket.current) return;
      try {
        if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
        await navigator.clipboard.writeText(payload.pairingLink);
        if (!mountedRef.current || ticket !== pairingTicket.current) return;
        notify(message(payload.hasPassword ? "hostPairingLinkCopiedNoPassword" : "hostPairingLinkCopied"));
      } catch {
        if (!mountedRef.current || ticket !== pairingTicket.current) return;
        setPairingDialog(payload);
      }
    } catch (err) {
      if (!mountedRef.current || ticket !== pairingTicket.current) return;
      setPairingError(errorText(err));
    } finally {
      if (mountedRef.current && ticket === pairingTicket.current) {
        setPairingPending(false);
      }
    }
  }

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
          {canCopyPairingLink ? (
            <Button ref={pairingButtonRef} type="button" variant="outline" disabled={busy || pairingPending} onClick={() => { void handleCopyPairingLink(); }}>
              {t("hostCopyPairingLink")}
            </Button>
          ) : null}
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
            try {
              const payload = await api.request<Catalog>(`/api/connections/${connectionId}/catalog`);
              if (ticket !== catalogTicket.current || connection.id !== connectionId) return;
              setLive(payload);
              setLiveAt(new Date().toISOString());
              setCatalogError(null);
            } catch (err) {
              if (ticket !== catalogTicket.current || connection.id !== connectionId) return;
              setCatalogError(errorText(err));
            }
          })}>{t(saved || live ? "hostRefreshCatalog" : "hostFetchCatalog")}</Button>
        </div>
      </div>
      <label className="tiny choice">
        <input
          type="checkbox"
          checked={inject}
          aria-describedby={!inject ? injectHintId : undefined}
          disabled={pending || busy}
          onChange={(event) => { void toggleInject(event.target.checked); }}
        />
        {t("hostInject")}
      </label>
      {!inject && <p className="tiny" id={injectHintId}>{t("hostInjectHint")}</p>}
      {toggleError ? <p className="note bad" role="alert">{display(toggleError, language)}</p> : null}
      <HostSystemPromptEditor connection={connection} busy={busy} onRefresh={onRefresh} />
      {pairingError ? <p className="note bad" role="alert">{display(pairingError, language)}</p> : null}
      {connection.lastError ? <p className="note bad">{display(connectionErrorText(connection.lastError), language)}</p> : null}
      {connection.retrying && connection.nextRetryAt ? (
        <p className="note">{t("hostRetryHint", formatWhen(connection.nextRetryAt, language))}</p>
      ) : null}
      {result ? <p className={result.ok ? "note" : "note bad"} role={result.ok ? "status" : "alert"}>{display(result.text, language)}</p> : null}
      {catalogError ? <p className="note bad" role="alert">{providers ? <>{t("hostCatalogRefreshFailed")} {display(catalogError, language)}</> : display(catalogError, language)}</p> : null}
      {providers ? (
        <>
          <p className="tiny">{t(showingLive ? "hostCatalogFetched" : "hostCatalogSaved", formatWhen((showingLive ? liveAt : saved?.fetchedAt) ?? "", language))}</p>
          <div className="section">
            <h3>{t("hostModels")}</h3>
            {providers.reduce((sum, provider) => sum + provider.models.length, 0) === 0 ? <p className="tiny">{t("hostCatalogEmpty")}</p> : <ModelGroups providers={providers} />}
          </div>
          {live ? <ProjectList projects={catalogProjects(live)} /> : <p className="tiny">{t("hostProjectsSavedHidden")}</p>}
        </>
      ) : catalogError ? null : <p className="tiny">{t("hostCatalogNotFetched")}</p>}
      <SessionBoard connection={connection} />
      <div className="danger-row">
        <p className="tiny">{t("hostDeleteHint")}</p>
        <Button type="button" variant="danger" disabled={busy} onClick={() => onRun(async () => {
          await api.request(`/api/connections/${connection.id}`, { method: "DELETE" });
          notify(message("hostDeleted"));
          onDelete();
        })}>{t("hostDelete")}</Button>
      </div>
      <Dialog
        open={Boolean(pairingDialog)}
        onOpenChange={(open) => { if (!open) setPairingDialog(null); }}
        title={t("hostPairingLinkDialogTitle")}
        description={t("hostPairingLinkDialogRisk")}
        className="hosts-dialog"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          pairingButtonRef.current?.focus();
        }}
      >
        {pairingDialog?.hasPassword ? <p className="note">{t("hostPairingLinkPasswordExcluded")}</p> : null}
        <p className="secret mono">{pairingDialog?.pairingLink}</p>
        <div className="form-actions">
          <Button type="button" onClick={() => { if (pairingDialog) void copyText(pairingDialog.pairingLink); }}>{t("copy")}</Button>
          <Button type="button" variant="ghost" onClick={() => setPairingDialog(null)}>{t("closeDialog")}</Button>
        </div>
      </Dialog>
    </div>
  );
}

function HostSystemPromptEditor({
  connection,
  busy,
  onRefresh,
}: {
  connection: ConnectionDto;
  busy: boolean;
  onRefresh: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const saved = connection.systemPrompt;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const lastSyncedRef = useRef(saved);
  const ticketRef = useRef(0);
  const mountedRef = useRef(true);
  const dirty = draft !== saved;
  const canSave = draft.trim() !== saved.trim();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ticketRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const previousSynced = lastSyncedRef.current;
    lastSyncedRef.current = saved;
    setDraft((current) => (current === previousSynced ? saved : current));
  }, [saved]);

  async function submitPrompt(nextPrompt: string, successKey: "hostSystemPromptSaved" | "hostSystemPromptCleared") {
    if (saving) return;
    const ticket = ticketRef.current + 1;
    ticketRef.current = ticket;
    setSaving(true);
    setError(null);
    try {
      const response = await api.request<{ connection: ConnectionDto }>(`/api/connections/${connection.id}`, {
        method: "PATCH",
        body: JSON.stringify({ systemPrompt: nextPrompt }),
      });
      if (!mountedRef.current || ticket !== ticketRef.current) return;
      const persisted = response.connection.systemPrompt;
      lastSyncedRef.current = persisted;
      setDraft(persisted);
      notify(message(successKey));
      onRefresh();
    } catch (err) {
      if (!mountedRef.current || ticket !== ticketRef.current) return;
      setError(errorText(err));
    } finally {
      if (mountedRef.current && ticket === ticketRef.current) setSaving(false);
    }
  }

  function handleCancel() {
    lastSyncedRef.current = saved;
    setDraft(saved);
    setError(null);
  }

  return (
    <Disclosure
      className="host-system-prompt"
      open={open}
      onOpenChange={setOpen}
      summary={t("hostSystemPrompt")}
      meta={saved.length > 0 ? t("hostSystemPromptConfigured", saved.length) : t("hostSystemPromptUnset")}
    >
      {open ? (
        <>
          <Field label={t("hostSystemPrompt")} hint={t("hostSystemPromptHint")}>
            <textarea
              rows={6}
              maxLength={20_000}
              value={draft}
              disabled={saving || busy}
              placeholder={t("hostSystemPromptPlaceholder")}
              onChange={(event) => {
                setDraft(event.target.value);
                if (error) setError(null);
              }}
            />
          </Field>
          {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
          <div className="form-actions">
            <Button
              type="button"
              disabled={saving || busy || !canSave}
              onClick={() => {
                void submitPrompt(draft, draft.trim() === "" ? "hostSystemPromptCleared" : "hostSystemPromptSaved");
              }}
            >
              {t("save")}
            </Button>
            {dirty ? (
              <Button type="button" variant="ghost" disabled={saving || busy} onClick={handleCancel}>
                {t("cancel")}
              </Button>
            ) : null}
            {saved.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                disabled={saving || busy}
                onClick={() => { void submitPrompt("", "hostSystemPromptCleared"); }}
              >
                {t("hostSystemPromptClear")}
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
    </Disclosure>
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

function SessionBoard({ connection }: { connection: ConnectionDto }) {
  const t = useTranslator();
  const agents = connection.agents;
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
              {agent.activeStageBinding ? <p className="tiny">{t("linkedStageChip")} · {agent.activeStageBinding.taskTitle} · {agent.activeStageBinding.stageName}</p> : null}
            </article>
          );
        })}
      </div>
      {truncate ? <button type="button" className="linkish" onClick={() => setExpanded(true)}>{t("hostExpandSessions", matched.length)}</button> : null}
    </div>
  );
}
