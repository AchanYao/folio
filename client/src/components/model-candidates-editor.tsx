import { useState } from "react";
import type { DispatchModelCandidate, ModelCandidate } from "@shared/dto/connection";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import {
  hostedModelChoices,
  hostedModelLabel,
  locateModelInSources,
  modelChoiceKey,
  modelSelectionDefaults,
  sortThinkingOptionsHighToLow,
  type HostedModelChoice,
  type ModelCatalog,
  type ModelCatalogSource,
} from "@/lib/model-catalog";

export const MAX_MODEL_CANDIDATES = 16;

/** Drops blank rows while keeping optional provider options on populated rows. */
export function cleanModelCandidates<T extends ModelCandidate = ModelCandidate>(candidates: T[]): T[] {
  return candidates.flatMap((candidate) => {
    const provider = candidate.provider.trim();
    if (!provider) return [];
    const cleaned: Record<string, unknown> = { provider };
    if (typeof candidate.modeId === "string" && candidate.modeId.trim()) cleaned.modeId = candidate.modeId;
    if (typeof candidate.thinkingOptionId === "string" && candidate.thinkingOptionId.trim()) {
      cleaned.thinkingOptionId = candidate.thinkingOptionId;
    }
    if ("connectionId" in candidate) {
      const connectionId = (candidate as DispatchModelCandidate).connectionId;
      if (typeof connectionId === "string" && connectionId.trim()) cleaned.connectionId = connectionId;
    }
    return [cleaned as T];
  });
}

/** Project defaults never pin a host; the project's own default connection owns them. */
export function cleanProjectModelCandidates(candidates: ModelCandidate[]): ModelCandidate[] {
  return cleanModelCandidates(candidates).map((candidate) => {
    const cleaned: ModelCandidate = { provider: candidate.provider };
    if (typeof candidate.modeId === "string" && candidate.modeId.trim()) cleaned.modeId = candidate.modeId;
    if (typeof candidate.thinkingOptionId === "string" && candidate.thinkingOptionId.trim()) {
      cleaned.thinkingOptionId = candidate.thinkingOptionId;
    }
    return cleaned;
  });
}

function candidateConnectionId(candidate: ModelCandidate): string | null {
  if (!("connectionId" in candidate)) return null;
  const value = (candidate as DispatchModelCandidate).connectionId;
  return typeof value === "string" && value.trim() ? value : null;
}

function candidateSelection(
  candidate: ModelCandidate,
  choices: readonly HostedModelChoice[],
  sources: readonly ModelCatalogSource[],
) {
  const pinned = candidateConnectionId(candidate);
  const choice = choices.find((item) =>
    item.provider === candidate.provider && (pinned ? item.connectionId === pinned : true),
  ) ?? null;
  if (choice) return { key: choice.key, label: choice.label, choice };
  const source = pinned
    ? sources.find((item) => (item.connectionId ?? null) === pinned) ?? null
    : sources.length === 1 ? sources[0] ?? null : null;
  const hostName = source?.hostName?.trim() || source?.connectionId?.trim() || "";
  return {
    key: modelChoiceKey(pinned ?? source?.connectionId ?? null, candidate.provider),
    label: hostedModelLabel(hostName, candidate.provider),
    choice: null,
  };
}

export function ModelCandidatesEditor({
  value,
  onChange,
  sources,
  catalog = null,
  connectionId = null,
  hostName = null,
  onRefresh,
  refreshing = false,
  refreshError = null,
  pinHost = false,
  disabled = false,
}: {
  value: ModelCandidate[];
  onChange: (next: DispatchModelCandidate[]) => void;
  sources?: readonly ModelCatalogSource[];
  catalog?: ModelCatalog | null;
  connectionId?: string | null;
  hostName?: string | null;
  onRefresh?: () => void | Promise<void>;
  refreshing?: boolean;
  refreshError?: DisplayText | null;
  pinHost?: boolean;
  disabled?: boolean;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState<DisplayText | null>(null);
  const effectiveSources: readonly ModelCatalogSource[] = sources ?? (
    catalog !== null || connectionId || hostName ? [{ connectionId, hostName, catalog }] : []
  );
  const choices = hostedModelChoices(effectiveSources);
  const atLimit = value.length >= MAX_MODEL_CANDIDATES;
  const busy = refreshing || localBusy;
  const shownError = refreshError ?? localError;

  function replaceAt(index: number, candidate: DispatchModelCandidate) {
    onChange(value.map((current, itemIndex) => (itemIndex === index ? candidate : current)));
  }

  function changeChoice(index: number, key: string) {
    const current = value[index];
    if (!current) return;
    const choice = choices.find((item) => item.key === key);
    if (!choice) {
      changeProviderText(index, key);
      return;
    }
    const currentConn = candidateConnectionId(current);
    const targetConn = choice.connectionId;
    const keepHost = pinHost || effectiveSources.length > 1 || Boolean(currentConn);
    if (current.provider === choice.provider) {
      const defaults = modelSelectionDefaults(choice.providerMeta, choice.model);
      const sameHost = !currentConn || !targetConn || currentConn === targetConn;
      const next: DispatchModelCandidate = { ...current, provider: choice.provider };
      if (targetConn && keepHost) next.connectionId = targetConn;
      else delete next.connectionId;
      if (!sameHost) {
        const modes = new Set(choice.providerMeta.modes.map((mode) => mode.id));
        const thinking = new Set((choice.model.thinkingOptions ?? []).map((option) => option.id));
        const modeId = current.modeId && modes.has(current.modeId) ? current.modeId : defaults.modeId;
        const thinkingOptionId = current.thinkingOptionId && thinking.has(current.thinkingOptionId)
          ? current.thinkingOptionId : defaults.thinkingOptionId;
        if (modeId) next.modeId = modeId;
        else delete next.modeId;
        if (thinkingOptionId) next.thinkingOptionId = thinkingOptionId;
        else delete next.thinkingOptionId;
      }
      replaceAt(index, next);
      return;
    }
    const defaults = modelSelectionDefaults(choice.providerMeta, choice.model);
    const next: DispatchModelCandidate = { provider: choice.provider };
    if (targetConn && keepHost) next.connectionId = targetConn;
    if (defaults.modeId) next.modeId = defaults.modeId;
    if (defaults.thinkingOptionId) next.thinkingOptionId = defaults.thinkingOptionId;
    replaceAt(index, next);
  }

  function changeProviderText(index: number, provider: string) {
    const current = value[index];
    if (!current || current.provider === provider) return;
    replaceAt(index, { provider });
  }

  function changeMode(index: number, modeId: string) {
    const current = value[index];
    if (!current) return;
    const next: DispatchModelCandidate = { ...current };
    if (modeId) next.modeId = modeId;
    else delete next.modeId;
    replaceAt(index, next);
  }

  function changeThinking(index: number, thinkingOptionId: string) {
    const current = value[index];
    if (!current) return;
    const next: DispatchModelCandidate = { ...current };
    if (thinkingOptionId) next.thinkingOptionId = thinkingOptionId;
    else delete next.thinkingOptionId;
    replaceAt(index, next);
  }

  function move(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= value.length) return;
    const next = [...value];
    const [item] = next.splice(index, 1);
    if (!item) return;
    next.splice(target, 0, item);
    onChange(next);
  }

  function remove(index: number) {
    onChange(value.filter((_, itemIndex) => itemIndex !== index));
  }

  async function refresh() {
    if (!onRefresh || disabled || busy) return;
    setLocalError(null);
    setLocalBusy(true);
    try {
      await onRefresh();
    } catch (err: unknown) {
      setLocalError(errorText(err));
    } finally {
      setLocalBusy(false);
    }
  }

  return (
    <div className="model-candidates">
      {value.length === 0 ? <p className="tiny">{t("modelCandidatesEmpty")}</p> : null}
      {value.map((candidate, index) => {
        const pinned = candidateConnectionId(candidate);
        const selection = candidateSelection(candidate, choices, effectiveSources);
        const located = locateModelInSources(effectiveSources, candidate.provider, pinned);
        const modes = located.provider?.modes ?? [];
        const modeKnown = modes.some((mode) => mode.id === candidate.modeId);
        const thinkingOptions = sortThinkingOptionsHighToLow(located.model?.thinkingOptions ?? []);
        const thinkingKnown = thinkingOptions.some((option) => option.id === candidate.thinkingOptionId);
        const noThinking = Boolean(located.model && thinkingOptions.length === 0 && !candidate.thinkingOptionId);
        return (
          <div className="model-candidate-row" key={index}>
            <Field label={t("modelCandidateN", index + 1)}>
              {choices.length > 0 ? (
                <Select
                  aria-label={t("modelCandidateN", index + 1)}
                  value={candidate.provider ? selection.key : ""}
                  disabled={disabled}
                  onChange={(event) => changeChoice(index, event.target.value)}
                >
                  <option value="">{t("modelCandidateChooseModel")}</option>
                  {candidate.provider && !selection.choice ? (
                    <option value={selection.key}>{selection.label}</option>
                  ) : null}
                  {choices.map((choice) => (
                    <option key={choice.key} value={choice.key}>{choice.label}</option>
                  ))}
                </Select>
              ) : (
                <input
                  aria-label={t("modelCandidateN", index + 1)}
                  value={candidate.provider}
                  placeholder="provider/model"
                  disabled={disabled}
                  onChange={(event) => changeProviderText(index, event.target.value)}
                />
              )}
            </Field>
            <Field label={t("modelCandidateModeN", index + 1)}>
              <Select
                aria-label={t("modelCandidateModeN", index + 1)}
                value={candidate.modeId ?? ""}
                disabled={disabled}
                onChange={(event) => changeMode(index, event.target.value)}
              >
                <option value="">{t("modelCandidateDefaultOption")}</option>
                {candidate.modeId && !modeKnown ? (
                  <option value={candidate.modeId}>{candidate.modeId}</option>
                ) : null}
                {modes.map((mode) => (
                  <option key={mode.id} value={mode.id}>{mode.label || mode.id}</option>
                ))}
              </Select>
            </Field>
            <Field label={t("modelCandidateThinkingN", index + 1)}>
              <Select
                aria-label={t("modelCandidateThinkingN", index + 1)}
                value={candidate.thinkingOptionId ?? ""}
                disabled={disabled || noThinking}
                onChange={(event) => changeThinking(index, event.target.value)}
              >
                {noThinking ? <option value="">{t("modelCandidateNoThinking")}</option> : (
                  <>
                    <option value="">{t("modelCandidateDefaultOption")}</option>
                    {candidate.thinkingOptionId && !thinkingKnown ? (
                      <option value={candidate.thinkingOptionId}>{candidate.thinkingOptionId}</option>
                    ) : null}
                    {thinkingOptions.map((option) => (
                      <option key={option.id} value={option.id}>{option.label || option.id}</option>
                    ))}
                  </>
                )}
              </Select>
            </Field>
            <div className="model-candidate-ops">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t("modelCandidateMoveUp", index + 1)}
                disabled={disabled || index === 0}
                onClick={() => move(index, -1)}
              >
                ↑
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t("modelCandidateMoveDown", index + 1)}
                disabled={disabled || index + 1 >= value.length}
                onClick={() => move(index, 1)}
              >
                ↓
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t("removeModelCandidate", index + 1)}
                disabled={disabled}
                onClick={() => remove(index)}
              >
                ×
              </Button>
            </div>
          </div>
        );
      })}
      {shownError ? <p className="note bad" role="alert">{display(shownError, language)}</p> : null}
      <div className="model-candidates-actions">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || atLimit}
          onClick={() => onChange([...value, { provider: "" }])}
        >
          {t("addModelCandidate")}
        </Button>
        {onRefresh ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || busy}
            aria-busy={busy || undefined}
            onClick={() => void refresh()}
          >
            {busy ? t("modelCandidatesRefreshing") : t("modelCandidatesRefresh")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
