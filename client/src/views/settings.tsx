import { Button } from "@/components/ui/button";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import type { MetaDto } from "@shared/dto/common";
import type { ConnectionDto } from "@shared/dto/connection";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { AboutSection } from "@/features/settings/about-section";
import { DispatchSettingsSection } from "@/features/settings/dispatch-settings";
import { PaseoWorkspaceLabelsSettingsSection } from "@/features/settings/paseo-workspace-labels-settings";
import { ResourcePoolsSettingsSection } from "@/features/settings/resource-pools-settings";
import { TaskTypesSettingsSection } from "@/features/settings/task-types-settings";
import { TimeoutSettingsSection } from "@/features/settings/timeout-settings";
import { ApiError, api } from "@/lib/api";
import { isFreeSessionSettings, type FreeSessionSettings } from "@/lib/free-session-settings";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";
import { displayNameIssue as classifyDisplayName } from "@shared/human-identity";
import { DEFAULT_PROJECT_ID } from "@shared/default-project";
import type { ProjectDto } from "@shared/dto/task";
import { type FormEvent, useEffect, useId, useState } from "react";
import { INBOX_PREFERENCE_EVENT, readInboxAfterAction, writeInboxAfterAction, type InboxAfterAction } from "@/lib/inbox-preference";

function displayNameIssue(value: string): MessageKey | null {
  const issue = classifyDisplayName(value);
  if (issue === "empty") return "displayNameEmpty";
  if (issue === "long") return "displayNameTooLong";
  if (issue === "control") return "displayNameControl";
  return null;
}

export function Settings({ meta, humanName, projects, connections = [], templates = [], dispatchEnabled = true, onSaved, onTaskTypesChanged, onExpired, onFreeSessionSaved, onDispatchSaved }: {
  meta?: MetaDto;
  humanName: string;
  projects: ProjectDto[];
  connections?: ConnectionDto[];
  templates?: WorkflowTemplateDto[];
  dispatchEnabled?: boolean;
  onSaved: (name: string) => void;
  onProjectsChanged?: () => void;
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
  const [error, setError] = useState<DisplayText | null>(null);
  const [afterAction, setAfterAction] = useState<InboxAfterAction>(readInboxAfterAction);
  const op = usePending();
  const freeSessionId = useId();
  const showFreeId = useId();
  const showFreeHintId = useId();
  const showFreeErrorId = useId();
  const freeOp = usePending();
  const [freeConfig, setFreeConfig] = useState<FreeSessionSettings | null>(null);
  const [showOnBoard, setShowOnBoard] = useState(false);
  const [freeError, setFreeError] = useState<DisplayText | null>(null);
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
    api.request<unknown>("/api/settings/free-sessions").then((next) => {
      if (stop) return;
      if (!isFreeSessionSettings(next)) {
        setFreeError(message("requestFailed"));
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
      setFreeError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    });
    return () => { stop = true; };
  }, [onExpired]);

  function chooseAfterAction(value: InboxAfterAction) {
    setAfterAction(value);
    writeInboxAfterAction(value);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const issue = displayNameIssue(name);
    if (issue) {
      setError(message(issue));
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
      setError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    } finally {
      op.end();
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
        setFreeError(message("requestFailed"));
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
      setFreeError(err instanceof ApiError ? err.displayText : message("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        try { await reloadFreeSession(); } catch { /* the conflict text already asks for a refresh */ }
      }
    } finally {
      freeOp.end();
    }
  }

  const describedBy = error ? `${hintId} ${errorId}` : hintId;
  const freeDescribedBy = freeError ? `${showFreeHintId} ${showFreeErrorId}` : showFreeHintId;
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
              {error ? <span id={errorId} className="field-error" role="alert">{display(error, language)}</span> : null}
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
      <ResourcePoolsSettingsSection
        projects={projects}
        connections={connections}
        templates={templates}
        onExpired={onExpired}
      />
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
                {freeError ? <span id={showFreeErrorId} className="field-error" role="alert">{display(freeError, language)}</span> : null}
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
