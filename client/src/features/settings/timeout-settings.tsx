import { useEffect, useId, useState, type FormEvent } from "react";
import type { TimeoutPolicyDto } from "@shared/stage-timeout";
import { BUILTIN_TIMEOUT_TRIAGE_PROMPT } from "@shared/timeout-triage-prompt";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import {
  isTimeoutPolicy,
  parseTimeoutPolicyDuration,
  splitTimeoutPolicyDuration,
  type TimeoutDurationUnit,
} from "@/lib/timeout-settings";

export function TimeoutSettingsSection({ onExpired }: { onExpired: () => void }) {
  const t = useTranslator();
  const language = useLanguage();
  const sectionId = useId();
  const defaultTimeoutId = useId();
  const defaultTimeoutHintId = useId();
  const triageEnabledId = useId();
  const triageEnabledHintId = useId();
  const triageBoundaryHintId = useId();
  const promptId = useId();
  const promptHintId = useId();
  const errorId = useId();

  const [config, setConfig] = useState<TimeoutPolicyDto | null>(null);
  const [amount, setAmount] = useState("60");
  const [unit, setUnit] = useState<TimeoutDurationUnit>("minutes");
  const [triageEnabled, setTriageEnabled] = useState(true);
  const [promptTemplate, setPromptTemplate] = useState("");
  const [error, setError] = useState<DisplayText | null>(null);
  const op = usePending();

  function applyConfig(next: TimeoutPolicyDto) {
    setConfig(next);
    const split = splitTimeoutPolicyDuration(next.defaultTimeoutSeconds);
    setAmount(split.amount);
    setUnit(split.unit);
    setTriageEnabled(next.triageEnabled);
    setPromptTemplate(next.triagePromptTemplate);
  }

  useEffect(() => {
    let stop = false;
    api.request<unknown>("/api/settings/timeout").then((next) => {
      if (stop) return;
      if (!isTimeoutPolicy(next)) {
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

  async function reloadConfig() {
    const next = await api.request<unknown>("/api/settings/timeout");
    if (!isTimeoutPolicy(next)) return;
    applyConfig(next);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!config || !op.begin()) return;
    const parsed = parseTimeoutPolicyDuration(amount, unit);
    if (!parsed.ok) {
      setError(message("timeoutDefaultInvalid"));
      op.end();
      return;
    }
    setError(null);
    try {
      const saved = await api.request<unknown>("/api/settings/timeout", {
        method: "PATCH",
        body: JSON.stringify({
          defaultTimeoutSeconds: parsed.seconds,
          triageEnabled,
          triagePromptTemplate: promptTemplate,
          version: config.version,
        }),
      });
      if (!isTimeoutPolicy(saved)) {
        setError(message("requestFailed"));
        return;
      }
      applyConfig(saved);
      notify(message("timeoutSettingsSaved"));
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

  const triageDescribedBy = `${triageEnabledHintId} ${triageBoundaryHintId}`;

  return (
    <section className="settings-section" id="settings-timeout" aria-labelledby={sectionId}>
      <header className="settings-section-head">
        <h3 id={sectionId}>{t("timeoutSection")}</h3>
        <p>{t("timeoutSectionLead")}</p>
      </header>
      <div className="settings-panel">
        <form onSubmit={(event) => { void save(event); }}>
          <div className="settings-row settings-dispatch-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={defaultTimeoutId}>{t("timeoutDefaultLabel")}</label>
              <span id={defaultTimeoutHintId} className="field-hint">{t("timeoutDefaultHint")}</span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control settings-timeout-duration">
                <input
                  id={defaultTimeoutId}
                  name="defaultTimeoutAmount"
                  type="text"
                  inputMode="numeric"
                  className="tabular-nums"
                  placeholder={t("timeoutDefaultPlaceholder")}
                  value={amount}
                  disabled={!config || op.pending}
                  aria-describedby={defaultTimeoutHintId}
                  onChange={(event) => {
                    setAmount(event.target.value);
                    if (error) setError(null);
                  }}
                />
                <Select
                  aria-label={t("templateTimeoutUnit")}
                  name="defaultTimeoutUnit"
                  value={unit}
                  disabled={!config || op.pending || amount.trim() === ""}
                  onChange={(event) => {
                    setUnit(event.target.value as TimeoutDurationUnit);
                    if (error) setError(null);
                  }}
                >
                  <option value="seconds">{t("templateTimeoutSeconds")}</option>
                  <option value="minutes">{t("templateTimeoutMinutes")}</option>
                  <option value="hours">{t("templateTimeoutHours")}</option>
                  <option value="days">{t("templateTimeoutDays")}</option>
                </Select>
              </div>
            </div>
          </div>

          <div className="settings-row settings-dispatch-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={triageEnabledId}>{t("timeoutTriageEnabledLabel")}</label>
              <span id={triageEnabledHintId} className="field-hint">{t("timeoutTriageEnabledHint")}</span>
              <span id={triageBoundaryHintId} className="field-hint">{t("timeoutTriageBoundaryHint")}</span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <Select
                  id={triageEnabledId}
                  name="triageEnabled"
                  value={triageEnabled ? "on" : "off"}
                  disabled={!config || op.pending}
                  aria-describedby={triageDescribedBy}
                  onChange={(event) => {
                    setTriageEnabled(event.target.value === "on");
                    if (error) setError(null);
                  }}
                >
                  <option value="on">{t("timeoutTriageOn")}</option>
                  <option value="off">{t("timeoutTriageOff")}</option>
                </Select>
              </div>
            </div>
          </div>

          <div className="settings-row settings-dispatch-row settings-dispatch-models-row">
            <Disclosure
              className="stage-advanced"
              summary={t("timeoutTriagePromptDisclosure")}
              meta={promptTemplate.trim() ? t("timeoutTriagePromptCustomMeta") : t("timeoutTriagePromptBuiltinMeta")}
            >
              <div className="stack">
                <div className="settings-row-copy">
                  <label className="field-label" htmlFor={promptId}>{t("timeoutTriagePromptLabel")}</label>
                  <span id={promptHintId} className="field-hint">{t("timeoutTriagePromptHint")}</span>
                </div>
                <textarea
                  id={promptId}
                  name="triagePromptTemplate"
                  rows={4}
                  value={promptTemplate}
                  disabled={!config || op.pending}
                  aria-describedby={promptHintId}
                  onChange={(event) => {
                    setPromptTemplate(event.target.value);
                    if (error) setError(null);
                  }}
                />
                <pre className="dispatch-prompt-preview">{BUILTIN_TIMEOUT_TRIAGE_PROMPT}</pre>
              </div>
            </Disclosure>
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
