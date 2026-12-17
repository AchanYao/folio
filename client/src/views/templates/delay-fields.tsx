import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { useLanguage, useTranslator } from "@/lib/language";
import { localDateTimeToIso } from "./local-time";
import { TemplateDocsLink } from "./shared";
import type { LocalTimeIssue, StageDraft } from "./types";

export function DelayFields({ stage, onChange }: { stage: StageDraft; onChange: (patch: Partial<StageDraft>) => void }) {
  const language = useLanguage(), t = useTranslator();
  const [localHint, setLocalHint] = useState<LocalTimeIssue | null>(null);
  const [offsetChoices, setOffsetChoices] = useState<Array<{ offset: string; iso: string }>>([]);
  function clearLocal() {
    setLocalHint(null);
    setOffsetChoices([]);
  }
  return (
    <fieldset className="stage-box">
      <legend>{t("templateDelayLegend")}</legend>
      <label className="tiny"><input type="radio" name={`delay-${stage.key}`} checked={stage.delayMode === "relative"} onChange={() => { clearLocal(); onChange({ delayMode: "relative" }); }} /> {t("templateDelayRelative")}</label>
      {stage.delayMode === "relative" ? (
        <div className="split">
          <Field label={t("templateDelayAmount")} required><input type="number" min={1} value={stage.delayAmount} onChange={(event) => onChange({ delayAmount: event.target.value })} /></Field>
          <Field label={t("templateTimeoutUnit")} required>
            <Select value={stage.delayUnit} onChange={(event) => onChange({ delayUnit: event.target.value as StageDraft["delayUnit"] })}>
              <option value="seconds">{t("templateTimeoutSeconds")}</option>
              <option value="minutes">{t("templateTimeoutMinutes")}</option>
              <option value="hours">{t("templateTimeoutHours")}</option>
              <option value="days">{t("templateTimeoutDays")}</option>
            </Select>
          </Field>
        </div>
      ) : null}
      <label className="tiny"><input type="radio" name={`delay-${stage.key}`} checked={stage.delayMode === "absolute"} onChange={() => { clearLocal(); onChange({ delayMode: "absolute" }); }} /> {t("templateDelayAbsolute")}</label>
      {stage.delayMode === "absolute" ? (
        <>
          <Field label={t("templateWaitUntilIso")} required>
            <input value={stage.waitUntil} onChange={(event) => { clearLocal(); onChange({ waitUntil: event.target.value, waitUntilEdited: true }); }} placeholder="2026-12-01T09:00:45.123+08:00" />
          </Field>
          <Field label={t("templateFillIsoFromLocal")}>
            <input type="datetime-local" step={1} onChange={(event) => {
              const parsed = localDateTimeToIso(event.target.value);
              if (!parsed.ok) {
                setOffsetChoices(parsed.choices ?? []);
                setLocalHint(parsed.error);
                return;
              }
              setOffsetChoices([]);
              onChange({ waitUntil: parsed.iso, waitUntilEdited: true });
              setLocalHint(null);
            }} />
          </Field>
          {localHint ? <p className={offsetChoices.length ? "note" : "note bad"}>
            {t(localHint)} <TemplateDocsLink language={language} section="delay" />
          </p> : null}
          {offsetChoices.length > 0 ? (
            <div className="detail-actions">
              {offsetChoices.map((choice) => (
                <Button key={choice.iso} type="button" size="sm" variant="outline" onClick={() => {
                  onChange({ waitUntil: choice.iso, waitUntilEdited: true });
                  setOffsetChoices([]);
                  setLocalHint(null);
                }}>{choice.offset}</Button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
      <label className="tiny"><input type="radio" name={`delay-${stage.key}`} checked={stage.delayMode === "daily"} onChange={() => { clearLocal(); onChange({ delayMode: "daily" }); }} /> {t("templateDelayDaily")}</label>
      {stage.delayMode === "daily" ? (
        <div className="split">
          <Field label={t("templateDelayTime")} required><input type="time" value={stage.waitUntilTime} onChange={(event) => onChange({ waitUntilTime: event.target.value })} /></Field>
          <Field label={t("templateDelayTimezone")} required><input value={stage.waitTimezone} onChange={(event) => onChange({ waitTimezone: event.target.value })} /></Field>
        </div>
      ) : null}
    </fieldset>
  );
}
