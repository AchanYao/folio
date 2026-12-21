import { type FormEvent, useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";
import {
  DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS,
  PASEO_WORKSPACE_LABEL_COLORS,
  isPaseoWorkspaceLabelColor,
  isPaseoWorkspaceLabelSettings,
  normalizeWorkspaceLabelName,
  workspaceLabelNameIssue,
  type PaseoWorkspaceLabelColor,
  type PaseoWorkspaceLabelSettings,
} from "@/lib/paseo-workspace-labels-settings";

type ErrorScope = "source" | "form" | null;

const COLOR_MESSAGE_KEY: Record<PaseoWorkspaceLabelColor, MessageKey> = {
  violet: "paseoLabelColorViolet",
  sky: "paseoLabelColorSky",
  emerald: "paseoLabelColorEmerald",
  orange: "paseoLabelColorOrange",
  pink: "paseoLabelColorPink",
  indigo: "paseoLabelColorIndigo",
  teal: "paseoLabelColorTeal",
  red: "paseoLabelColorRed",
  amber: "paseoLabelColorAmber",
  blue: "paseoLabelColorBlue",
};

function labelNameErrorKey(value: string): MessageKey | null {
  const issue = workspaceLabelNameIssue(value);
  if (issue === "empty") return "paseoWorkspaceLabelsNameEmpty";
  if (issue === "control") return "paseoWorkspaceLabelsNameControl";
  if (issue === "long") return "paseoWorkspaceLabelsNameTooLong";
  return null;
}

function sanitizeSourceNameOnDisable(draftName: string, persistedName: string): string {
  return labelNameErrorKey(draftName) === null ? draftName : persistedName;
}

export function PaseoWorkspaceLabelsSettingsSection({ onExpired }: { onExpired: () => void }) {
  const t = useTranslator();
  const language = useLanguage();
  const sectionId = useId();
  const enabledId = useId();
  const enabledHintId = useId();
  const sourceNameId = useId();
  const sourceColorId = useId();
  const errorId = useId();
  const op = usePending();

  const [config, setConfig] = useState<PaseoWorkspaceLabelSettings | null>(null);
  const [enabled, setEnabled] = useState(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS.enabled);
  const [sourceLabelName, setSourceLabelName] = useState(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS.sourceLabelName);
  const [sourceLabelColor, setSourceLabelColor] = useState<PaseoWorkspaceLabelColor>(DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS.sourceLabelColor);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const [errorScope, setErrorScope] = useState<ErrorScope>(null);

  function clearError() {
    if (error) setError(null);
    if (errorScope) setErrorScope(null);
  }

  function setScopedError(next: DisplayText, scope: Exclude<ErrorScope, null>) {
    setError(next);
    setErrorScope(scope);
  }

  function applyConfig(next: PaseoWorkspaceLabelSettings) {
    setConfig(next);
    setEnabled(next.enabled);
    setSourceLabelName(next.sourceLabelName);
    setSourceLabelColor(next.sourceLabelColor);
  }

  useEffect(() => {
    let stop = false;
    api.request<unknown>("/api/settings/paseo-workspace-labels").then((next) => {
      if (stop) return;
      if (!isPaseoWorkspaceLabelSettings(next)) {
        setScopedError(message("requestFailed"), "form");
        return;
      }
      applyConfig(next);
    }).catch((err: unknown) => {
      if (stop) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setScopedError(err instanceof ApiError ? err.displayText : message("requestFailed"), "form");
    });
    return () => { stop = true; };
  }, [onExpired]);

  async function reloadConfig() {
    const next = await api.request<unknown>("/api/settings/paseo-workspace-labels");
    if (!isPaseoWorkspaceLabelSettings(next)) return;
    applyConfig(next);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!config) return;

    let payloadSourceName = sourceLabelName;
    if (enabled) {
      const sourceIssue = labelNameErrorKey(sourceLabelName);
      if (sourceIssue) {
        setCustomizeOpen(true);
        setScopedError(message(sourceIssue), "source");
        return;
      }
    } else {
      payloadSourceName = sanitizeSourceNameOnDisable(sourceLabelName, config.sourceLabelName);
      if (payloadSourceName !== sourceLabelName) setSourceLabelName(payloadSourceName);
    }

    if (!op.begin()) return;
    clearError();
    try {
      const saved = await api.request<unknown>("/api/settings/paseo-workspace-labels", {
        method: "PATCH",
        body: JSON.stringify({
          enabled,
          sourceLabelName: normalizeWorkspaceLabelName(payloadSourceName),
          sourceLabelColor,
          version: config.version,
        }),
      });
      if (!isPaseoWorkspaceLabelSettings(saved)) {
        setScopedError(message("requestFailed"), "form");
        return;
      }
      applyConfig(saved);
      notify(message("paseoWorkspaceLabelsSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      if (err instanceof ApiError && err.status === 400) {
        setCustomizeOpen(true);
      }
      setScopedError(err instanceof ApiError ? err.displayText : message("requestFailed"), "form");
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

  const controlsDisabled = !config || op.pending;
  const subControlsDisabled = controlsDisabled || !enabled;
  const sourceNameInvalid = Boolean(error) && errorScope === "source";
  const effectiveSourceName = normalizeWorkspaceLabelName(sourceLabelName) || "—";

  return (
    <section className="settings-section" id="settings-paseo-workspace-labels" aria-labelledby={sectionId}>
      <header className="settings-section-head">
        <h3 id={sectionId}>{t("paseoWorkspaceLabelsSection")}</h3>
        <p>{t("paseoWorkspaceLabelsSectionLead")}</p>
      </header>
      <div className="settings-panel">
        <form onSubmit={(event) => { void save(event); }}>
          <div className="settings-row">
            <div className="settings-row-copy">
              <label className="field-label" htmlFor={enabledId}>{t("paseoWorkspaceLabelsEnabled")}</label>
              <span id={enabledHintId} className="field-hint">
                {enabled
                  ? t("paseoWorkspaceLabelsEnabledHint", effectiveSourceName, t(COLOR_MESSAGE_KEY[sourceLabelColor]))
                  : t("paseoWorkspaceLabelsDisabledNotice")}
              </span>
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <Select
                  id={enabledId}
                  name="paseoWorkspaceLabelsEnabled"
                  value={enabled ? "on" : "off"}
                  disabled={controlsDisabled}
                  aria-describedby={enabledHintId}
                  onChange={(event) => {
                    const nextEnabled = event.target.value === "on";
                    setEnabled(nextEnabled);
                    if (!nextEnabled && config) {
                      const nextName = sanitizeSourceNameOnDisable(sourceLabelName, config.sourceLabelName);
                      if (nextName !== sourceLabelName) setSourceLabelName(nextName);
                    }
                    clearError();
                  }}
                >
                  <option value="on">{t("paseoWorkspaceLabelsOn")}</option>
                  <option value="off">{t("paseoWorkspaceLabelsOff")}</option>
                </Select>
              </div>
            </div>
          </div>

          <div className="settings-labels-customize">
            <Disclosure
              summary={t("paseoWorkspaceLabelsCustomize")}
              open={customizeOpen}
              onOpenChange={setCustomizeOpen}
            >
              <div className="settings-labels-customize-body">
                <p className="field-hint">{t("paseoWorkspaceLabelsCustomizeHint")}</p>
                <div className="settings-labels-grid">
                  <div className="settings-labels-field">
                    <label className="field-label" htmlFor={sourceNameId}>{t("paseoWorkspaceLabelsSourceName")}</label>
                    <input
                      id={sourceNameId}
                      name="paseoWorkspaceLabelsSourceName"
                      value={sourceLabelName}
                      disabled={subControlsDisabled}
                      maxLength={80}
                      aria-invalid={sourceNameInvalid || undefined}
                      aria-describedby={sourceNameInvalid ? errorId : undefined}
                      onChange={(event) => {
                        setSourceLabelName(event.target.value);
                        clearError();
                      }}
                    />
                  </div>
                  <div className="settings-labels-field">
                    <label className="field-label" htmlFor={sourceColorId}>{t("paseoWorkspaceLabelsSourceColor")}</label>
                    <Select
                      id={sourceColorId}
                      name="paseoWorkspaceLabelsSourceColor"
                      value={sourceLabelColor}
                      disabled={subControlsDisabled}
                      onChange={(event) => {
                        if (isPaseoWorkspaceLabelColor(event.target.value)) {
                          setSourceLabelColor(event.target.value);
                          clearError();
                        }
                      }}
                    >
                      {PASEO_WORKSPACE_LABEL_COLORS.map((color) => (
                        <option key={color} value={color}>{t(COLOR_MESSAGE_KEY[color])}</option>
                      ))}
                    </Select>
                  </div>
                </div>
              </div>
            </Disclosure>
          </div>

          <div className="settings-row settings-dispatch-actions">
            <div className="settings-row-copy">
              {error ? <span id={errorId} className="field-error" role="alert">{display(error, language)}</span> : null}
            </div>
            <div className="settings-row-controls">
              <div className="settings-control">
                <Button type="submit" className="settings-save" disabled={controlsDisabled} aria-busy={op.pending || undefined}>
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
