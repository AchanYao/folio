import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { GripVertical } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { locateModel, sortThinkingOptionsHighToLow } from "@/lib/model-catalog";
import { catalogMismatches } from "./draft";
import type { CandidateDraft, Catalog } from "./types";

export function CandidateRow({
  index,
  count,
  candidate,
  catalog,
  catalogConnectionId,
  cwd,
  choices,
  importing,
  drop,
  dragging,
  onDragStart,
  onProvider,
  onMode,
  onThinking,
  onFast,
  onMove,
  onDelete,
}: {
  index: number;
  count: number;
  candidate: CandidateDraft;
  catalog: Catalog | null;
  catalogConnectionId: string;
  cwd: string;
  choices: string[];
  importing: boolean;
  drop: "before" | "after" | null;
  dragging: boolean;
  onDragStart: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onProvider: (provider: string) => void;
  onMode: (modeId: string) => void;
  onThinking: (thinkingOptionId: string) => void;
  onFast: (fast: boolean | undefined) => void;
  onMove: (delta: number) => void;
  onDelete: () => void;
}) {
  const language = useLanguage(), t = useTranslator();
  const located = locateModel(catalog, candidate.provider);
  const modeKnown = located.provider?.modes.some((mode) => mode.id === candidate.modeId) ?? false;
  const thinkingOptions = sortThinkingOptionsHighToLow(located.model?.thinkingOptions ?? []);
  const thinkingKnown = thinkingOptions.some((option) => option.id === candidate.thinkingOptionId);
  const mismatches = importing ? catalogMismatches(catalog, candidate, language) : [];
  const provider = candidate.provider.trim();
  const fastQuery = catalogConnectionId && provider.indexOf("/") > 0 && provider.slice(provider.indexOf("/") + 1).trim()
    ? `/api/connections/${encodeURIComponent(catalogConnectionId)}/catalog/fast?${new URLSearchParams({ provider, modeId: candidate.modeId, thinkingOptionId: candidate.thinkingOptionId, cwd })}`
    : null;
  const catalogVersion = catalog?.fetchedAt;
  const [fastLookup, setFastLookup] = useState<{ path: string; version?: string; supported: boolean }>();
  useEffect(() => {
    if (!fastQuery) return;
    const request = new AbortController();
    void api.request<{ fast: boolean | null }>(fastQuery, { signal: request.signal }).then(({ fast }) => {
      if (!request.signal.aborted) setFastLookup({ path: fastQuery, version: catalogVersion, supported: fast === true });
    }).catch(() => {
      if (!request.signal.aborted) setFastLookup({ path: fastQuery, version: catalogVersion, supported: false });
    });
    return () => request.abort();
  }, [fastQuery, catalogVersion]);
  const supportsFast = fastLookup?.path === fastQuery && fastLookup.version === catalogVersion && fastLookup.supported;
  return (
    <div className={`candidate-row${drop ? ` is-drop-${drop}` : ""}${dragging ? " is-reorder-source" : ""}`} data-reorder-id={candidate.key} data-reorder-index={index} data-drop={drop ?? undefined}>
      <Field label={t("templateModelN", index + 1)} required>
        {choices.length > 0 ? (
          <Select aria-label={t("templateModelN", index + 1)} value={candidate.provider} onChange={(event) => onProvider(event.target.value)}>
            <option value="">{t("templateChooseModel")}</option>
            {candidate.provider && !choices.includes(candidate.provider) ? <option value={candidate.provider}>{candidate.provider}</option> : null}
            {choices.map((item) => <option key={item} value={item}>{item}</option>)}
          </Select>
        ) : (
          <input aria-label={t("templateModelN", index + 1)} value={candidate.provider} placeholder="omp/viate/grok-4.7" onChange={(event) => onProvider(event.target.value)} />
        )}
      </Field>
      <Field label={t("templateModeColumn")}>
        {located.provider ? (
          <Select aria-label={t("templateModeN", index + 1)} value={candidate.modeId} onChange={(event) => onMode(event.target.value)}>
            <option value="">{t("templateDefaultOption")}</option>
            {candidate.modeId && !modeKnown ? <option value={candidate.modeId}>{candidate.modeId}</option> : null}
            {located.provider.modes.map((mode) => <option key={mode.id} value={mode.id}>{mode.label || mode.id}</option>)}
          </Select>
        ) : (
          <input aria-label={t("templateModeN", index + 1)} value={candidate.modeId} onChange={(event) => onMode(event.target.value)} />
        )}
      </Field>
      <Field label={t("templateThinkingColumn")}>
        {located.model && thinkingOptions.length === 0 && !(importing && candidate.thinkingOptionId) ? (
          <Select aria-label={t("templateThinkingN", index + 1)} disabled value=""><option value="">{t("templateNoThinking")}</option></Select>
        ) : located.model ? (
          <Select aria-label={t("templateThinkingN", index + 1)} value={candidate.thinkingOptionId} onChange={(event) => onThinking(event.target.value)}>
            <option value="">{t("templateDefaultOption")}</option>
            {candidate.thinkingOptionId && !thinkingKnown ? <option value={candidate.thinkingOptionId}>{candidate.thinkingOptionId}</option> : null}
            {thinkingOptions.map((option) => <option key={option.id} value={option.id}>{option.label || option.id}</option>)}
          </Select>
        ) : (
          <input aria-label={t("templateThinkingN", index + 1)} value={candidate.thinkingOptionId} onChange={(event) => onThinking(event.target.value)} />
        )}
      </Field>
      <div className="candidate-ops">
        {count > 1 ? (
          <button type="button" className="reorder-handle" tabIndex={-1} aria-label={t("templateDragModel", index + 1)} onPointerDown={onDragStart}>
            <GripVertical aria-hidden="true" size={16} />
          </button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" aria-label={t("templateMoveModelUp")} disabled={index === 0} onClick={() => onMove(-1)}>↑</Button>
        <Button type="button" size="sm" variant="ghost" aria-label={t("templateMoveModelDown")} disabled={index + 1 >= count} onClick={() => onMove(1)}>↓</Button>
        <Button type="button" size="sm" variant="ghost" aria-label={t("templateDeleteModel")} onClick={onDelete}>×</Button>
      </div>
      {supportsFast || candidate.fast !== undefined ? (
        <div className="candidate-fast">
          <Field label="Fast" hint={supportsFast ? undefined : t("templateFastUnverified")}>
            <Select aria-label={t("templateFastN", index + 1)} value={candidate.fast === undefined ? "" : String(candidate.fast)} onChange={(event) => onFast(event.target.value === "" ? undefined : event.target.value === "true")}>
              <option value="">{t("templateFastInherit")}</option>
              <option value="true" disabled={!supportsFast && candidate.fast !== true}>{t("templateFastOn")}</option>
              <option value="false" disabled={!supportsFast && candidate.fast !== false}>{t("templateFastOff")}</option>
            </Select>
          </Field>
        </div>
      ) : null}
      {mismatches.length ? <p className="template-import-candidate note" role="status">{t("templateCatalogMissing", mismatches.join(language === "en" ? ", " : "、"))}</p> : null}
    </div>
  );
}
