import { Button } from "@/components/ui/button";
import { notify, usePending } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type MessageKey } from "@/lib/messages";
import { displayNameIssue as classifyDisplayName } from "@shared/human-identity";
import { type FormEvent, useEffect, useId, useState } from "react";
import { INBOX_PREFERENCE_EVENT, readInboxAfterAction, writeInboxAfterAction, type InboxAfterAction } from "@/lib/inbox-preference";

function displayNameIssue(value: string): MessageKey | null {
  const issue = classifyDisplayName(value);
  if (issue === "empty") return "displayNameEmpty";
  if (issue === "long") return "displayNameTooLong";
  if (issue === "control") return "displayNameControl";
  return null;
}

export function Settings({ humanName, onSaved, onExpired }: {
  humanName: string;
  onSaved: (name: string) => void;
  onExpired: () => void;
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

  useEffect(() => {
    const sync = () => setAfterAction(readInboxAfterAction());
    window.addEventListener("storage", sync);
    window.addEventListener(INBOX_PREFERENCE_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(INBOX_PREFERENCE_EVENT, sync);
    };
  }, []);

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

  const describedBy = error ? `${hintId} ${errorId}` : hintId;
  return (
    <div className="settings-page">
      <header className="page-head">
        <div>
          <h2>{t("settings")}</h2>
          <p>{t("settingsLead")}</p>
        </div>
      </header>
      <section className="settings-section" aria-labelledby={profileId}>
        <h3 id={profileId}>{t("profileSection")}</h3>
        <form className="form-grid" onSubmit={(event) => { void save(event); }}>
          <div className="field">
            <label className="field-label" htmlFor={nameId}>{t("displayName")}</label>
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
            <span id={hintId} className="field-hint">{t("displayNameHint")}</span>
            {error ? <span id={errorId} className="field-error" role="alert">{error}</span> : null}
          </div>
          <div className="form-actions">
            <Button type="submit" className="settings-save" disabled={op.pending} aria-busy={op.pending || undefined}>
              {op.pending ? t("saving") : t("save")}
            </Button>
          </div>
        </form>
      </section>
      <section className="settings-section" aria-labelledby={inboxId}>
        <h3 id={inboxId}>{t("inboxSection")}</h3>
        <fieldset className="stack">
          <legend className="field-label">{t("inboxAfterAction")}</legend>
          <label className="choice" htmlFor={stayId}>
            <input id={stayId} type="radio" name="inboxAfterAction" value="stay" checked={afterAction === "stay"} onChange={() => chooseAfterAction("stay")} />
            <span><strong>{t("inboxStay")}</strong><span className="field-hint">{t("inboxStayHint")}</span></span>
          </label>
          <label className="choice" htmlFor={nextId}>
            <input id={nextId} type="radio" name="inboxAfterAction" value="auto_next" checked={afterAction === "auto_next"} onChange={() => chooseAfterAction("auto_next")} />
            <span><strong>{t("inboxAutoNext")}</strong><span className="field-hint">{t("inboxAutoNextHint")}</span></span>
          </label>
        </fieldset>
      </section>
    </div>
  );
}
