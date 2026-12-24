import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import type { MetaDto } from "@shared/dto/common";
import type { ConnectionDto } from "@shared/dto/connection";
import { AboutSection } from "@/features/settings/about-section";
import { DispatchSettingsSection } from "@/features/settings/dispatch-settings";
import { PaseoWorkspaceLabelsSettingsSection } from "@/features/settings/paseo-workspace-labels-settings";
import { TaskTypesSettingsSection } from "@/features/settings/task-types-settings";
import { TimeoutSettingsSection } from "@/features/settings/timeout-settings";
import { ApiError, api } from "@/lib/api";
import { isFreeSessionSettings, type FreeSessionSettings } from "@/lib/free-session-settings";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type MessageKey } from "@/lib/messages";
import { displayNameIssue as classifyDisplayName } from "@shared/human-identity";
import { DEFAULT_PROJECT_ID } from "@shared/default-project";
import type { ProjectDto } from "@shared/dto/task";
import type { SchedulingPolicy } from "@shared/vocab";
import { type FormEvent, useEffect, useId, useState } from "react";
import { INBOX_PREFERENCE_EVENT, readInboxAfterAction, writeInboxAfterAction, type InboxAfterAction } from "@/lib/inbox-preference";

type SchedulingSettings = {
  schedulingPolicy: SchedulingPolicy;
  version: number;
  updatedAt: string | null;
};

function isSchedulingSettings(value: unknown): value is SchedulingSettings {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (record.schedulingPolicy === "continue_current" || record.schedulingPolicy === "earlier_first")
    && typeof record.version === "number"
    && Number.isInteger(record.version)
    && record.version >= 0;
}

function wholeLimit(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value <= 100 ? value : null;
}

function displayNameIssue(value: string): MessageKey | null {
  const issue = classifyDisplayName(value);
  if (issue === "empty") return "displayNameEmpty";
  if (issue === "long") return "displayNameTooLong";
  if (issue === "control") return "displayNameControl";
  return null;
}

export function Settings({ meta, humanName, projects, connections = [], dispatchEnabled = true, onSaved, onProjectsChanged, onTaskTypesChanged, onExpired, onFreeSessionSaved, onDispatchSaved }: {
  meta?: MetaDto;
  humanName: string;
  projects: ProjectDto[];
  connections?: ConnectionDto[];
  dispatchEnabled?: boolean;
  onSaved: (name: string) => void;
  onProjectsChanged: () => void;
  onTaskTypesChanged?: () => void;
  onExpired: () => void;
  onFreeSessionSaved?: (showOnBoard: boolean) => void;
  onDispatchSaved?: (enabled: boolean) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const profileId = useId();
  const nameId = useId();
  const hintId = useId();
  const errorId = useId();
  const inboxId = useId();
  const stayId = useId();
  const nextId = useId();
  const [name, setName] = useState(humanName);
  const [error, setError] = useState<string | null>(null);
  const [afterAction, setAfterAction] = useState<InboxAfterAction>(readInboxAfterAction);
  const op = usePending();
  const ruleOp = usePending();
  const schedulingId = useId();
  const ruleId = useId();
  const ruleHintId = useId();
  const ruleErrorId = useId();
  const [config, setConfig] = useState<SchedulingSettings | null>(null);
  const [rule, setRule] = useState<SchedulingPolicy>("continue_current");
  const [ruleError, setRuleError] = useState<string | null>(null);
  const freeSessionId = useId();
  const showFreeId = useId();
  const showFreeHintId = useId();
  const showFreeErrorId = useId();
  const freeOp = usePending();
  const [freeConfig, setFreeConfig] = useState<FreeSessionSettings | null>(null);
  const [showOnBoard, setShowOnBoard] = useState(false);
  const [freeError, setFreeError] = useState<string | null>(null);
  const [taskTypesVersion, setTaskTypesVersion] = useState(0);

  useEffect(() => {
    const sync = () => setAfterAction(readInboxAfterAction());
    window.addEventListener("storage", sync);
    window.addEventListener(INBOX_PREFERENCE_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(INBOX_PREFERENCE_EVENT, sync);
    };
  }, []);

  useEffect(() => {
    const hash = window.location.hash;
    if (hash !== "#settings-scheduling" && hash !== "#settings-timeout" && hash !== "#settings-task-types" && hash !== "#settings-paseo-workspace-labels" && hash !== "#settings-dispatch") return;
    document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: "nearest" });
  }, []);

  useEffect(() => {
    let stop = false;
    api.request<unknown>("/api/settings/scheduling").then((next) => {
      if (stop) return;
      if (!isSchedulingSettings(next)) {
        setRuleError(t("requestFailed"));
        return;
      }
      setConfig(next);
      setRule(next.schedulingPolicy);
    }).catch((err: unknown) => {
      if (stop) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setRuleError(err instanceof ApiError ? display(err.displayText, language) : t("requestFailed"));
    });
    return () => { stop = true; };
  }, [language, onExpired, t]);

  useEffect(() => {
    let stop = false;
    api.request<unknown>("/api/settings/free-sessions").then((next) => {
      if (stop) return;
      if (!isFreeSessionSettings(next)) {
        setFreeError(t("requestFailed"));
        return;
      }
      setFreeConfig(next);
      setShowOnBoard(next.showOnBoard);
    }).catch((err: unknown) => {
      if (stop) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setFreeError(err instanceof ApiError ? display(err.displayText, language) : t("requestFailed"));
    });
    return () => { stop = true; };
  }, [language, onExpired, t]);

  function chooseAfterAction(value: InboxAfterAction) {
    setAfterAction(value);
    writeInboxAfterAction(value);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const issue = displayNameIssue(name);
    if (issue) {
      setError(t(issue));
      return;
    }
    if (!op.begin()) return;
    setError(null);
    try {
      const saved = await api.request<{ humanName: string }>("/api/profile", {
        method: "PATCH",
        body: JSON.stringify({ name }),
      });
      setName(saved.humanName);
      onSaved(saved.humanName);
      notify(message("displayNameSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof ApiError ? display(err.displayText, language) : t("requestFailed"));
    } finally {
      op.end();
    }
  }

  async function reloadRule() {
    const next = await api.request<unknown>("/api/settings/scheduling");
    if (!isSchedulingSettings(next)) return;
    setConfig(next);
    setRule(next.schedulingPolicy);
  }

  async function saveRule(event: FormEvent) {
    event.preventDefault();
    if (!config || !ruleOp.begin()) return;
    setRuleError(null);
    try {
      const saved = await api.request<unknown>("/api/settings/scheduling", {
        method: "PATCH",
        body: JSON.stringify({ schedulingPolicy: rule, version: config.version }),
      });
      if (!isSchedulingSettings(saved)) {
        setRuleError(t("requestFailed"));
        return;
      }
      setConfig(saved);
      setRule(saved.schedulingPolicy);
      notify(message("schedulingSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setRuleError(err instanceof ApiError ? display(err.displayText, language) : t("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        try { await reloadRule(); } catch { /* the conflict text already asks for a refresh */ }
      }
    } finally {
      ruleOp.end();
    }
  }

  async function reloadFreeSession() {
    const next = await api.request<unknown>("/api/settings/free-sessions");
    if (!isFreeSessionSettings(next)) return;
    setFreeConfig(next);
    setShowOnBoard(next.showOnBoard);
  }

  async function saveFreeSession(event: FormEvent) {
    event.preventDefault();
    if (!freeConfig || !freeOp.begin()) return;
    setFreeError(null);
    try {
      const saved = await api.request<unknown>("/api/settings/free-sessions", {
        method: "PATCH",
        body: JSON.stringify({ showOnBoard, version: freeConfig.version }),
      });
      if (!isFreeSessionSettings(saved)) {
        setFreeError(t("requestFailed"));
        return;
      }
      setFreeConfig(saved);
      setShowOnBoard(saved.showOnBoard);
      onFreeSessionSaved?.(saved.showOnBoard);
      notify(message("freeSessionSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setFreeError(err instanceof ApiError ? display(err.displayText, language) : t("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        try { await reloadFreeSession(); } catch { /* the conflict text already asks for a refresh */ }
      }
    } finally {
      freeOp.end();
    }
  }

  const describedBy = error ? `${hintId} ${errorId}` : hintId;
  const ruleDescribedBy = ruleError ? `${ruleHintId} ${ruleErrorId}` : ruleHintId;
  const freeDescribedBy = freeError ? `${showFreeHintId} ${showFreeErrorId}` : showFreeHintId;
  const activeProjects = projects.filter((project) => !project.archivedAt);
  const archivedProjects = projects.filter((project) => Boolean(project.archivedAt));
  return (
    <div className="settings-page">
      <header className="page-head">
        <div>
          <h2>{t("settings")}</h2>
          <p>{t("settingsLead")}</p>
        </div>
      </header>
      <section className="settings-section" aria-labelledby={profileId}>
        <header className="settings-section-head">
          <h3 id={profileId}>{t("profileSection")}</h3>
          <p>{t("profileSectionLead")}</p>
        </header>
        <form className="settings-panel" onSubmit={(event) => { void save(event); }}>
          <div className="settings-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={nameId}>{t("displayName")}</label>
              <span id={hintId} className="field-hint">{t("displayNameHint")}</span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <input
                  id={nameId}
                  name="displayName"
                  autoComplete="nickname"
                  value={name}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={describedBy}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (error) setError(null);
                  }}
                />
                <Button type="submit" className="settings-save" disabled={op.pending} aria-busy={op.pending || undefined}>
                  {op.pending ? t("saving") : t("save")}
                </Button>
              </div>
              {error ? <span id={errorId} className="field-error" role="alert">{error}</span> : null}
            </div>
          </div>
        </form>
      </section>
      <section className="settings-section" aria-labelledby={inboxId}>
        <header className="settings-section-head">
          <h3 id={inboxId}>{t("inboxSection")}</h3>
          <p>{t("inboxSectionLead")}</p>
        </header>
        <fieldset className="settings-panel">
          <legend className="visually-hidden">{t("inboxAfterAction")}</legend>
          <label className="settings-choice">
            <input id={stayId} type="radio" name="inboxAfterAction" value="stay" checked={afterAction === "stay"} onChange={() => chooseAfterAction("stay")} />
            <span><strong>{t("inboxStay")}</strong><span className="field-hint">{t("inboxStayHint")}</span></span>
          </label>
          <label className="settings-choice">
            <input id={nextId} type="radio" name="inboxAfterAction" value="auto_next" checked={afterAction === "auto_next"} onChange={() => chooseAfterAction("auto_next")} />
            <span><strong>{t("inboxAutoNext")}</strong><span className="field-hint">{t("inboxAutoNextHint")}</span></span>
          </label>
        </fieldset>
      </section>
      <section className="settings-section" id="settings-scheduling" aria-labelledby={schedulingId}>
        <header className="settings-section-head">
          <h3 id={schedulingId}>{t("schedulingSection")}</h3>
          <p>{t("schedulingSectionLead")}</p>
        </header>
        <div className="settings-panel">
          <form onSubmit={(event) => { void saveRule(event); }}>
            <div className="settings-row">
              <div className="settings-row-copy">
                <label className="field-label" htmlFor={ruleId}>{t("schedulingRule")}</label>
                <span id={ruleHintId} className="field-hint">{t("schedulingRuleHint")}</span>
              </div>
              <div className="settings-row-controls">
                <div className="settings-control">
                  <Select
                    id={ruleId}
                    name="schedulingPolicy"
                    value={rule}
                    disabled={!config || ruleOp.pending}
                    aria-describedby={ruleDescribedBy}
                    onChange={(event) => {
                      setRule(event.target.value === "earlier_first" ? "earlier_first" : "continue_current");
                      if (ruleError) setRuleError(null);
                    }}
                  >
                    <option value="continue_current">{t("schedulingContinueCurrent")}</option>
                    <option value="earlier_first">{t("schedulingEarlierFirst")}</option>
                  </Select>
                  <Button type="submit" className="settings-save" disabled={!config || ruleOp.pending} aria-busy={ruleOp.pending || undefined}>
                    {ruleOp.pending ? t("saving") : t("save")}
                  </Button>
                </div>
                {ruleError ? <span id={ruleErrorId} className="field-error" role="alert">{ruleError}</span> : null}
              </div>
            </div>
          </form>
          <div className="settings-limits">
            <div className="settings-limits-head">
              <p className="field-label">{t("concurrencyLimit")}</p>
              <p className="field-hint">{t("concurrencyLimitHint")}</p>
            </div>
            {projects.length === 0 ? <p className="settings-empty">{t("schedulingEmptyProjects")}</p> : (
              <>
                {activeProjects.map((project) => (
                  <ProjectLimitEditor key={project.id} project={project} onSaved={onProjectsChanged} onExpired={onExpired} />
                ))}
                {archivedProjects.length > 0 ? (
                  <Disclosure
                    className="settings-archived-limits"
                    summary={t("archivedProjectsDisclosure", archivedProjects.length)}
                    meta={t("archivedProjectsSettingsMeta")}
                  >
                    {archivedProjects.map((project) => (
                      <ProjectLimitEditor key={project.id} project={project} onSaved={onProjectsChanged} onExpired={onExpired} />
                    ))}
                  </Disclosure>
                ) : null}
              </>
            )}
          </div>
        </div>
      </section>
      <TimeoutSettingsSection onExpired={onExpired} />
      <section className="settings-section" id="settings-free-sessions" aria-labelledby={freeSessionId}>
        <header className="settings-section-head">
          <h3 id={freeSessionId}>{t("freeSessionSection")}</h3>
          <p>{t("freeSessionSectionLead")}</p>
        </header>
        <div className="settings-panel">
          <form onSubmit={(event) => { void saveFreeSession(event); }}>
            <div className="settings-row">
              <div className="settings-row-copy">
                <label className="field-label" htmlFor={showFreeId}>{t("freeSessionShowOnBoard")}</label>
                <span id={showFreeHintId} className="field-hint">{t("freeSessionShowOnBoardHint")}</span>
              </div>
              <div className="settings-row-controls">
                <div className="settings-control">
                  <Select
                    id={showFreeId}
                    name="showOnBoard"
                    value={showOnBoard ? "on" : "off"}
                    disabled={!freeConfig || freeOp.pending}
                    aria-describedby={freeDescribedBy}
                    onChange={(event) => {
                      setShowOnBoard(event.target.value === "on");
                      if (freeError) setFreeError(null);
                    }}
                  >
                    <option value="off">{t("freeSessionOff")}</option>
                    <option value="on">{t("freeSessionOn")}</option>
                  </Select>
                  <Button type="submit" className="settings-save" disabled={!freeConfig || freeOp.pending} aria-busy={freeOp.pending || undefined}>
                    {freeOp.pending ? t("saving") : t("save")}
                  </Button>
                </div>
                {freeError ? <span id={showFreeErrorId} className="field-error" role="alert">{freeError}</span> : null}
              </div>
            </div>
          </form>
        </div>
      </section>
      <TaskTypesSettingsSection
        onExpired={onExpired}
        onChanged={() => {
          setTaskTypesVersion((value) => value + 1);
          onTaskTypesChanged?.();
        }}
      />
      <PaseoWorkspaceLabelsSettingsSection onExpired={onExpired} taskTypesVersion={taskTypesVersion} />
      <DispatchSettingsSection
        connections={connections}
        dispatchEnabled={dispatchEnabled}
        defaultProject={projects.find((item) => item.isDefault) ?? projects.find((item) => item.id === DEFAULT_PROJECT_ID) ?? null}
        onSaved={onDispatchSaved}
        onExpired={onExpired}
      />
      <AboutSection meta={meta} />
    </div>
  );
}

function ProjectLimitEditor({ project, onSaved, onExpired }: {
  project: ProjectDto;
  onSaved: () => void;
  onExpired: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const inputId = useId();
  const errorId = useId();
  const [value, setValue] = useState(String(project.maxConcurrency));
  const [error, setError] = useState<string | null>(null);
  const op = usePending();
  useEffect(() => {
    setValue(String(project.maxConcurrency));
  }, [project.id, project.maxConcurrency, project.version]);
  useEffect(() => {
    setError(null);
  }, [project.id]);

  async function save() {
    const limit = wholeLimit(value);
    if (limit === null) {
      setError(t("schedulingLimitInvalid"));
      return;
    }
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/projects/${project.id}`, {
        method: "PATCH",
        body: JSON.stringify({ maxConcurrency: limit, version: project.version, expectedMaxConcurrency: project.maxConcurrency }),
      });
      notify(message("schedulingLimitSaved"));
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof ApiError ? display(err.displayText, language) : t("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        setValue(String(project.maxConcurrency));
        onSaved();
      }
    } finally {
      op.end();
    }
  }

  return (
    <div className="settings-limit-row">
      <label className="settings-limit-name" htmlFor={inputId}>{project.name}</label>
      <div className="settings-row-controls">
        <div className="settings-control">
          <input
            id={inputId}
            name={`maxConcurrency-${project.id}`}
            type="number"
            inputMode="numeric"
            min={0}
            max={100}
            value={value}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            onChange={(event) => {
              setValue(event.target.value);
              if (error) setError(null);
            }}
          />
          <Button type="button" className="settings-save" disabled={op.pending} aria-busy={op.pending || undefined} onClick={() => { void save(); }}>
            {op.pending ? t("saving") : t("save")}
          </Button>
        </div>
        {error ? <span id={errorId} className="field-error" role="alert">{error}</span> : null}
      </div>
    </div>
  );
}
