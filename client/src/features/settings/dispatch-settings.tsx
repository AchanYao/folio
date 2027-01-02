import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { BUILTIN_DISPATCH_PROMPT } from "@shared/dispatch-prompt";
import { BUILTIN_CONVERSATIONAL_DISPATCH_PROMPT } from "@shared/conversational-dispatch-prompt";
import type { ConnectionDto, DispatchModelCandidate, ModelCatalogSnapshot } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { cleanModelCandidates, ModelCandidatesEditor } from "@/components/model-candidates-editor";
import { ApiError, api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { isDispatchConfig, type DispatchConfig } from "@/lib/dispatch-settings";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import type { ModelCatalog, ModelCatalogPayload } from "@/lib/model-catalog";

type CatalogEntry = {
  catalog: ModelCatalog | null;
  projects: CatalogProject[];
  loading?: boolean;
  error?: DisplayText;
};

function snapshotCatalog(snapshot: ModelCatalogSnapshot | null): ModelCatalog | null {
  return snapshot
    ? { providers: snapshot.providers, ...(snapshot.profiles ? { profiles: snapshot.profiles } : {}) }
    : null;
}

function payloadCatalog(payload: ModelCatalogPayload): ModelCatalog {
  return { providers: payload.providers ?? [], ...(payload.profiles ? { profiles: payload.profiles } : {}) };
}

function candidatesForHost(candidates: DispatchModelCandidate[], connectionId: string): DispatchModelCandidate[] {
  return candidates.filter((candidate) => !candidate.connectionId || candidate.connectionId === connectionId);
}

export function DispatchSettingsSection({
  connections,
  dispatchEnabled = true,
  defaultProject = null,
  onSaved,
  onExpired,
}: {
  connections: ConnectionDto[];
  dispatchEnabled?: boolean;
  defaultProject?: ProjectDto | null;
  onSaved?: (enabled: boolean) => void;
  onExpired: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const sectionId = useId();
  const enabledId = useId();
  const enabledHintId = useId();
  const hostId = useId();
  const hostHintId = useId();
  const cwdId = useId();
  const cwdHintId = useId();
  const cwdFallbackHintId = useId();
  const modelsHintId = useId();
  const promptId = useId();
  const promptHintId = useId();
  const convPromptId = useId();
  const convPromptHintId = useId();
  const errorId = useId();
  const [config, setConfig] = useState<DispatchConfig | null>(null);
  const [enabled, setEnabled] = useState(dispatchEnabled);
  const [connectionId, setConnectionId] = useState("");
  const [cwd, setCwd] = useState("");
  const [modelCandidates, setModelCandidates] = useState<DispatchModelCandidate[]>([]);
  const [promptTemplate, setPromptTemplate] = useState("");
  const [conversationalPromptTemplate, setConversationalPromptTemplate] = useState("");
  const [error, setError] = useState<DisplayText | null>(null);
  const [catalogs, setCatalogs] = useState<Record<string, CatalogEntry>>({});
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const catalogSeq = useRef(0);
  const op = usePending();
  const configLoaded = config !== null;
  const connectionKey = connections.map((item) => item.id).join("\u001f");

  function applyConfig(next: DispatchConfig) {
    setConfig(next);
    setEnabled(next.enabled);
    setConnectionId(next.connectionId ?? "");
    setCwd(next.cwd);
    setModelCandidates(next.modelCandidates);
    setPromptTemplate(next.promptTemplate);
    setConversationalPromptTemplate(next.conversationalPromptTemplate ?? "");
  }

  useEffect(() => {
    let stop = false;
    api.request<unknown>("/api/settings/dispatch").then((next) => {
      if (stop) return;
      if (!isDispatchConfig(next)) {
        setError(message("requestFailed"));
        return;
      }
      applyConfig(next);
    }).catch((err: unknown) => {
      if (stop) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    });
    return () => { stop = true; };
  }, [onExpired]);

  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;

  useEffect(() => {
    if (!configLoaded) return;
    const ids = connectionId ? [connectionId] : connectionsRef.current.map((item) => item.id);
    if (ids.length === 0) return;
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    setCatalogs((current) => {
      const next = { ...current };
      for (const id of ids) {
        const connection = connectionsRef.current.find((item) => item.id === id) ?? null;
        next[id] = {
          catalog: current[id]?.catalog ?? snapshotCatalog(connection?.modelCatalog ?? null),
          projects: current[id]?.projects ?? [],
          loading: true,
        };
      }
      return next;
    });
    for (const id of ids) {
      const connection = connectionsRef.current.find((item) => item.id === id) ?? null;
      const fallback = snapshotCatalog(connection?.modelCatalog ?? null);
      api.request<ModelCatalogPayload>(`/api/connections/${id}/catalog`).then((payload) => {
        if (ticket !== catalogSeq.current) return;
        setCatalogs((current) => ({
          ...current,
          [id]: {
            catalog: payloadCatalog(payload),
            projects: catalogProjects(payload),
            loading: false,
          },
        }));
      }).catch((err: unknown) => {
        if (ticket !== catalogSeq.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onExpired();
          return;
        }
        setCatalogs((current) => ({
          ...current,
          [id]: {
            catalog: current[id]?.catalog ?? fallback,
            projects: current[id]?.projects ?? [],
            loading: false,
            error: errorText(err),
          },
        }));
      });
    }
  }, [configLoaded, connectionId, catalogAttempt, connectionKey, onExpired]);

  async function reloadConfig() {
    const next = await api.request<unknown>("/api/settings/dispatch");
    if (!isDispatchConfig(next)) return;
    applyConfig(next);
    onSaved?.(next.enabled);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!config || !op.begin()) return;
    setError(null);
    try {
      const cleaned = cleanModelCandidates(modelCandidates);
      const saved = await api.request<unknown>("/api/settings/dispatch", {
        method: "PATCH",
        body: JSON.stringify({
          enabled,
          connectionId: connectionId || null,
          cwd,
          modelCandidates: connectionId ? candidatesForHost(cleaned, connectionId) : cleaned,
          promptTemplate,
          conversationalPromptTemplate,
          version: config.version,
        }),
      });
      if (!isDispatchConfig(saved)) {
        setError(message("requestFailed"));
        return;
      }
      applyConfig(saved);
      onSaved?.(saved.enabled);
      notify(message("dispatchSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof ApiError ? err.displayText : message("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        try {
          await reloadConfig();
        } catch (reloadErr) {
          if (reloadErr instanceof ApiError && reloadErr.status === 401) onExpired();
        }
      }
    } finally {
      op.end();
    }
  }

  const selectedConnection = connections.find((item) => item.id === connectionId) ?? null;
  const catalogFor = (id: string, connection: ConnectionDto | undefined): ModelCatalog | null =>
    catalogs[id]?.catalog ?? snapshotCatalog(connection?.modelCatalog ?? null);
  const sources = connectionId
    ? [{
        connectionId,
        hostName: selectedConnection?.name ?? connectionId,
        catalog: catalogFor(connectionId, selectedConnection ?? undefined),
      }]
    : connections.map((item) => ({
        connectionId: item.id,
        hostName: item.name,
        catalog: catalogFor(item.id, item),
      }));
  const targetIds = connectionId ? [connectionId] : connections.map((item) => item.id);
  const catalogLoading = targetIds.some((id) => Boolean(catalogs[id]?.loading));
  const catalogError = targetIds
    .map((id) => catalogs[id]?.error)
    .find((item): item is DisplayText => Boolean(item)) ?? null;
  const cwdProjects = connectionId ? (catalogs[connectionId]?.projects ?? []) : [];
  const cwdProjectId = cwdProjects.find((item) => item.rootPath === cwd)?.id ?? "";
  const cwdFallbackHint = defaultProject
    ? t("dispatchCwdFallbackHint", defaultProject.name, defaultProject.defaultCwd.trim() || t("dispatchCwdNotConfigured"))
    : t("dispatchCwdFallbackNoProjectHint");
  const cwdDescribedBy = `${cwdHintId} ${cwdFallbackHintId}`;

  return (
    <section className="settings-section" id="settings-dispatch" aria-labelledby={sectionId}>
      <header className="settings-section-head">
        <h3 id={sectionId}>{t("dispatchSection")}</h3>
        <p>{t("dispatchSectionLead")}</p>
      </header>
      <div className="settings-panel">
        <form onSubmit={(event) => { void save(event); }}>
          <div className="settings-row settings-dispatch-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={enabledId}>{t("dispatchEnabled")}</label>
              <span id={enabledHintId} className="field-hint">{t("dispatchEnabledHint")}</span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <Select
                  id={enabledId}
                  name="dispatchEnabled"
                  value={enabled ? "on" : "off"}
                  disabled={!config || op.pending}
                  aria-describedby={enabledHintId}
                  onChange={(event) => {
                    setEnabled(event.target.value === "on");
                    if (error) setError(null);
                  }}
                >
                  <option value="on">{t("dispatchOn")}</option>
                  <option value="off">{t("dispatchOff")}</option>
                </Select>
              </div>
            </div>
          </div>
          <div className="settings-row settings-dispatch-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={hostId}>{t("dispatchDefaultHost")}</label>
              <span id={hostHintId} className="field-hint">{t("dispatchDefaultHostHint")}</span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <Select
                  id={hostId}
                  name="dispatchConnectionId"
                  value={connectionId}
                  disabled={!config || op.pending}
                  aria-describedby={hostHintId}
                  onChange={(event) => {
                    const next = event.target.value;
                    setConnectionId(next);
                    if (next) setModelCandidates((current) => candidatesForHost(current, next));
                    if (error) setError(null);
                  }}
                >
                  <option value="">{t("dispatchAutoDetect")}</option>
                  {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </Select>
              </div>
            </div>
          </div>
          <div className="settings-row settings-dispatch-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={cwdId}>{t("dispatchCwd")}</label>
              <span id={cwdHintId} className="field-hint">{t("dispatchCwdHint")}</span>
              <span id={cwdFallbackHintId} className="field-hint">{cwdFallbackHint}</span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                {connectionId ? (
                  <Select
                    aria-label={t("dispatchCwdProjectSelect")}
                    name="dispatchCwdProject"
                    value={cwdProjectId}
                    disabled={!config || op.pending}
                    onChange={(event) => {
                      const id = event.target.value;
                      if (!id) {
                        if (cwdProjectId && cwd === (cwdProjects.find((item) => item.id === cwdProjectId)?.rootPath ?? "")) {
                          setCwd("");
                          if (error) setError(null);
                        }
                        return;
                      }
                      const project = cwdProjects.find((item) => item.id === id);
                      if (project) {
                        setCwd(project.rootPath);
                        if (error) setError(null);
                      }
                    }}
                  >
                    <option value="">{t("dispatchCwdProjectNone")}</option>
                    {cwdProjects.map((item) => (
                      <option key={item.id} value={item.id}>{item.name} — {item.rootPath}</option>
                    ))}
                  </Select>
                ) : null}
                <input
                  id={cwdId}
                  name="dispatchCwd"
                  value={cwd}
                  disabled={!config || op.pending}
                  aria-describedby={cwdDescribedBy}
                  onChange={(event) => {
                    setCwd(event.target.value);
                    if (error) setError(null);
                  }}
                />
              </div>
            </div>
          </div>
          <div className="settings-row settings-dispatch-row settings-dispatch-models-row">
            <div className="settings-row-copy">
              <span className="field-label">{t("dispatchModels")}</span>
              <span id={modelsHintId} className="field-hint">{t("dispatchModelsHint")}</span>
            </div>
            <div className="settings-row-controls">
              <ModelCandidatesEditor
                value={modelCandidates}
                onChange={(next) => {
                  setModelCandidates(next);
                  if (error) setError(null);
                }}
                sources={sources}
                onRefresh={() => setCatalogAttempt((value) => value + 1)}
                refreshing={catalogLoading}
                refreshError={catalogError}
                pinHost={!connectionId}
                disabled={!config || op.pending}
              />
            </div>
          </div>
          <div className="settings-row settings-dispatch-row settings-dispatch-prompt-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={promptId}>{t("dispatchPrompt")}</label>
              <span id={promptHintId} className="field-hint">{t("dispatchPromptHint")}</span>
            </div>
            <div className="settings-row-controls settings-dispatch-prompt">
              <textarea
                id={promptId}
                name="dispatchPromptTemplate"
                rows={4}
                value={promptTemplate}
                disabled={!config || op.pending}
                aria-describedby={promptHintId}
                onChange={(event) => {
                  setPromptTemplate(event.target.value);
                  if (error) setError(null);
                }}
              />
              <Disclosure className="stage-advanced" summary={t("dispatchBuiltinPreview")}>
                <pre className="dispatch-prompt-preview">{BUILTIN_DISPATCH_PROMPT}</pre>
              </Disclosure>
            </div>
          </div>
          <div className="settings-row settings-dispatch-row settings-dispatch-prompt-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={convPromptId}>{t("dispatchConversationalPrompt")}</label>
              <span id={convPromptHintId} className="field-hint">{t("dispatchConversationalPromptHint")}</span>
            </div>
            <div className="settings-row-controls settings-dispatch-prompt">
              <textarea
                id={convPromptId}
                name="dispatchConversationalPromptTemplate"
                rows={4}
                value={conversationalPromptTemplate}
                disabled={!config || op.pending}
                aria-describedby={convPromptHintId}
                onChange={(event) => {
                  setConversationalPromptTemplate(event.target.value);
                  if (error) setError(null);
                }}
              />
              <Disclosure className="stage-advanced" summary={t("dispatchConversationalBuiltinPreview")}>
                <pre className="dispatch-prompt-preview">{BUILTIN_CONVERSATIONAL_DISPATCH_PROMPT}</pre>
              </Disclosure>
            </div>
          </div>
          <div className="settings-row settings-dispatch-actions">
            <div className="settings-row-copy">
              {error ? <span id={errorId} className="field-error" role="alert">{display(error, language)}</span> : null}
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <Button type="submit" className="settings-save" disabled={!config || op.pending} aria-busy={op.pending || undefined}>
                  {op.pending ? t("saving") : t("save")}
                </Button>
              </div>
            </div>
          </div>
        </form>
      </div>
    </section>
  );
}
