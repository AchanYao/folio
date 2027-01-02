import { copyText, notify, usePending } from "@/components/ui/feedback";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { SUGGESTED_DAEMON_URL, type ExplainedError, type TokenDto } from "@shared/dto/common";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { OnboardingHostBanner } from "@/components/onboarding-banner";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { SessionFleetBoard } from "@/features/hosts/fleet-tree";
import { HostDefaultChatCwdEditor } from "@/features/hosts/host-default-chat-cwd-editor";
import { HostList } from "@/features/hosts/host-list";
import { PermissionProxyToggle } from "@/features/hosts/permission-proxy-toggle";
import { WebhookConnectionDetail, WebhookConnectionForm, WebhookTargetSecret, type WrittenTarget } from "@/features/hosts/webhook-connection";
import { effectiveTokenStatus, TokenSecretDialog, TokensPanel, type IssuedTokenResult } from "@/features/hosts/tokens-panel";
import { api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

type Catalog = {
  providers: Array<{ id: string; label?: string; models: Array<{ id: string; label?: string }> }>;
  workspaces: Array<{ id: string; cwd: string; title: string | null }>;
  projects?: CatalogProject[];
};

type Run = (action: () => Promise<void>) => Promise<void>;

function connectionErrorText(error: ExplainedError): DisplayText {
  const full = ({ message, hint }: { message: string; hint?: string }) => hint ? `${message} ${hint}` : message;
  return error.translations ? { "zh-CN": full(error.translations["zh-CN"]), en: full(error.translations.en) } : full(error);
}

export function Agents({
  connections,
  tokens,
  projects = [],
  fineGrainedTokens = true,
  sessionWatchesSupported = true,
  authRequired = false,
  demo = false,
  hostOrderPending = false,
  hostOrderError = null,
  onClearHostOrderError,
  onReorderConnections,
  onChange,
  onOpenTask,
  onboarding = null,
}: {
  connections: ConnectionDto[];
  tokens: TokenDto[];
  projects?: readonly ProjectDto[];
  fineGrainedTokens?: boolean;
  sessionWatchesSupported?: boolean;
  authRequired?: boolean;
  demo?: boolean;
  hostOrderPending?: boolean;
  hostOrderError?: DisplayText | null;
  onClearHostOrderError?: () => void;
  onReorderConnections?: (connectionIds: string[]) => Promise<{ ok: true } | { ok: false; busy?: boolean; error?: DisplayText }>;
  onChange: () => void;
  onOpenTask?: (taskId: string) => void;
  onboarding?: { connected: boolean; onBack: () => void } | null;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const id = useId();
  const [tab, setTab] = useState<"hosts" | "tokens">("hosts");
  const [adding, setAdding] = useState(false);
  const [addingDriver, setAddingDriver] = useState<"paseo" | "webhook">("paseo");
  const [webhookSecret, setWebhookSecret] = useState<string | null>(null);
  const [selected, setSelected] = useState(connections[0]?.id ?? "");
  const [orderDraft, setOrderDraft] = useState<string[] | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const shownError = error ?? (tab === "hosts" ? hostOrderError : null);
  const [issuedToken, setIssuedToken] = useState<IssuedTokenResult | null>(null);
  const op = usePending();
  const busy = op.pending || hostOrderPending;
  const [creating, setCreating] = useState(false);
  const mainAction = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const mountedRef = useRef(true);
  const orderedConnections = (() => {
    if (!orderDraft) return connections;
    const byId = new Map(connections.map((item) => [item.id, item]));
    const ordered: ConnectionDto[] = [];
    const placed = new Set<string>();
    for (const hostId of orderDraft) {
      const item = byId.get(hostId);
      if (!item || placed.has(hostId)) continue;
      ordered.push(item);
      placed.add(hostId);
    }
    for (const item of connections) {
      if (!placed.has(item.id)) ordered.push(item);
    }
    return ordered;
  })();
  const current = orderedConnections.find((item) => item.id === selected) ?? orderedConnections[0];
  const activeTokensCount = tokens.filter((token) => effectiveTokenStatus(token) === "active").length;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!hostOrderPending) setOrderDraft(null);
  }, [connections, hostOrderPending]);

  useEffect(() => {
    if (!current) return;
    if (selected !== current.id) setSelected(current.id);
  }, [current, selected]);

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
    onClearHostOrderError?.();
  }

  function beginForm(next: boolean) {
    setError(null);
    onClearHostOrderError?.();
    setCreating(next);
  }

  function closeForm() {
    restoreFocus.current = true;
    beginForm(false);
  }

  function changeAdding(next: boolean) {
    setError(null);
    onClearHostOrderError?.();
    if (next) setAddingDriver("paseo");
    setAdding(next);
  }

  async function run(action: () => Promise<void>) {
    if (!op.begin()) return;
    setError(null);
    onClearHostOrderError?.();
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

  async function handleReorder(nextIds: string[]) {
    if (busy || !onReorderConnections) return;
    if (current && selected !== current.id) setSelected(current.id);
    setError(null);
    onClearHostOrderError?.();
    setOrderDraft(nextIds);
    const result = await onReorderConnections(nextIds);
    if (!mountedRef.current) return;
    setOrderDraft(null);
    if (!result.ok && !result.busy && result.error) {
      setError(result.error);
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
        <button type="button" role="tab" id={`${id}-tokens`} aria-controls={`${id}-token-panel`} aria-selected={tab === "tokens"} onClick={() => showTab("tokens")}>{t("tokensTab", activeTokensCount)}</button>
      </div>
      {shownError && !adding ? <p className="note bad" role="alert">{display(shownError, language)}</p> : null}
      {tab === "hosts" ? (
        <div key="hosts" className={current ? "view-entry master" : "view-entry"} role="tabpanel" id={`${id}-host-panel`} aria-labelledby={`${id}-hosts`}>
          {!current ? <div className="panel empty"><p>{t("noHosts")}</p></div> : <>
          <HostList
            connections={orderedConnections}
            selectedId={current.id}
            busy={busy}
            onSelect={setSelected}
            onReorder={(ids) => { void handleReorder(ids); }}
          />
          <section className="panel">
            {current.driverType === "webhook" ? <WebhookConnectionDetail key={current.id} connection={current} busy={busy}
              onRun={run} onDelete={() => setSelected("")} onSecret={setWebhookSecret} error={error} />
              : <ConnectionDetail key={current.id} connection={current} projects={projects} authRequired={authRequired} demo={demo} busy={busy} onRun={run} onDelete={() => setSelected("")} onRefresh={onChange} onOpenTask={onOpenTask} />}
          </section>
          </>}
        </div>
      ) : (
        <div key="tokens" className="view-entry stack" role="tabpanel" id={`${id}-token-panel`} aria-labelledby={`${id}-tokens`}>
          <TokensPanel
            tokens={tokens}
            busy={busy}
            creating={creating}
            fineGrainedSupported={fineGrainedTokens}
            sessionWatchesSupported={sessionWatchesSupported}
            onCancelCreate={closeForm}
            onIssued={(issued) => {
              setCreating(false);
              setIssuedToken(issued);
            }}
            onRun={run}
          />
        </div>
      )}
      <Dialog open={adding} onOpenChange={(next) => { if (!op.pending) changeAdding(next); }} title={t("addHost")} className="hosts-dialog" onCloseAutoFocus={(event) => {
        event.preventDefault();
        mainAction.current?.focus();
      }}>
        {error && <p className="note bad" role="alert">{display(error, language)}</p>}
        <Field label={t("executionDriver")}><Select value={addingDriver} disabled={busy} onChange={(event) => setAddingDriver(event.target.value === "webhook" ? "webhook" : "paseo")}>
          <option value="paseo">Paseo</option><option value="webhook">Webhook</option>
        </Select></Field>
        {addingDriver === "webhook" ? <WebhookConnectionForm disabled={busy} onCancel={() => changeAdding(false)} onSave={(payload) => {
          void run(async () => {
            const created = await api.request<WrittenTarget>("/api/connections", { method: "POST", body: JSON.stringify(payload) });
            setSelected(created.connection.id);
            setAdding(false);
            notify(message("hostAdded"));
            if (created.signingSecret) setWebhookSecret(created.signingSecret);
          });
        }} /> : <ConnectionForm fieldsDisabled={op.pending} submitDisabled={busy} onCancel={() => changeAdding(false)} onCreate={(body) => {
          if (busy) return;
          void run(async () => {
            const { autoConnect, ...payload } = body;
            const created = await api.request<{ connection: ConnectionDto }>("/api/connections", { method: "POST", body: JSON.stringify(payload) });
            setSelected(created.connection.id);
            setAdding(false);
            notify(message("hostAdded"));
            if (autoConnect) {
              await api.request(`/api/connections/${created.connection.id}/watch`, { method: "POST", body: "{}" });
            }
          });
        }} />}
      </Dialog>
      <WebhookTargetSecret secret={webhookSecret} onClose={() => setWebhookSecret(null)} />
      <TokenSecretDialog issued={issuedToken} onClose={() => setIssuedToken(null)} returnFocusRef={mainAction} />
    </div>
  );
}

function FormActions({ submit, submitDisabled = false, onCancel }: { submit: string; submitDisabled?: boolean; onCancel: () => void }) {
  const t = useTranslator();
  return <div className="form-actions">
    <Button type="submit" disabled={submitDisabled}>{submit}</Button>
    <Button type="button" variant="ghost" onClick={onCancel}>{t("cancel")}</Button>
  </div>;
}

function ConnectionForm({
  fieldsDisabled,
  submitDisabled,
  onCancel,
  onCreate,
}: {
  fieldsDisabled: boolean;
  submitDisabled: boolean;
  onCancel: () => void;
  onCreate: (body: { name: string; url: string; password?: string; autoConnect: boolean }) => void;
}) {
  const t = useTranslator();
  const [nameDraft, setNameDraft] = useState<string>();
  const name = nameDraft ?? t("hostDefaultName");
  const [url, setUrl] = useState("");
  const [password, setPassword] = useState("");
  const [autoConnect, setAutoConnect] = useState(true);
  return (
    <form className="form-grid" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      if (submitDisabled) return;
      onCreate({ name, url, password: password || undefined, autoConnect });
    }}>
      <fieldset className="form-grid" disabled={fieldsDisabled}>
        <Field label={t("name")}><input value={name} onChange={(event) => setNameDraft(event.target.value)} /></Field>
        <Field label={t("hostEndpoint")}>
          <textarea value={url} rows={3} onChange={(event) => setUrl(event.target.value)} placeholder={t("hostEndpointExample", SUGGESTED_DAEMON_URL)} />
        </Field>
        <Field label={t("hostPassword")}><input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" /></Field>
        <label className="choice">
          <input type="checkbox" checked={autoConnect} onChange={(event) => setAutoConnect(event.target.checked)} />
          {t("connectAfterAdding")}
        </label>
        <FormActions submit={t("addHost")} submitDisabled={submitDisabled} onCancel={onCancel} />
      </fieldset>
    </form>
  );
}

function ConnectionDetail({
  connection,
  projects,
  authRequired,
  demo,
  busy,
  onRun,
  onDelete,
  onRefresh,
  onOpenTask,
}: {
  connection: ConnectionDto;
  projects: readonly ProjectDto[];
  authRequired: boolean;
  demo: boolean;
  busy: boolean;
  onRun: Run;
  onDelete: () => void;
  onRefresh: () => void;
  onOpenTask?: (taskId: string) => void;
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
      <PermissionProxyToggle connection={connection} authRequired={authRequired} demo={demo} busy={busy} onRefresh={onRefresh} />
      <HostDefaultChatCwdEditor connection={connection} busy={busy} onRefresh={onRefresh} />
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
      <SessionFleetBoard connection={connection} projects={projects} onOpenTask={onOpenTask} onRefresh={onRefresh} />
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
