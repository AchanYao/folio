import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, SlidersHorizontal, X } from "lucide-react";
import type { AgentUsageDto, ModelCatalogProvider, PaseoAgentProfileSummary } from "@shared/dto/connection";
import type { ProviderSwitchInputDto } from "@shared/dto/workspace-controls";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useTranslator } from "@/lib/language";
import { saveComposerPreference } from "./composer-prefs";
import { computeCacheHitRate, computeContextPercent, contextPercentTone } from "./ctx-indicator";

export type ModelConfigState = {
  provider: string;
  modelId: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  profileId?: string | null;
};

function shortModelLabel(modelId: string | null | undefined, provider: string): string {
  const raw = (modelId?.trim() || provider || "—").split("/").at(-1) ?? "";
  return raw.length > 18 ? `${raw.slice(0, 17)}…` : raw || "—";
}

export function ModelConfigPopover({
  connectionId,
  readOnly = false,
  disabled = false,
  current,
  providers,
  profiles = [],
  providerSwitchingSupported = false,
  stagedProviderSwitch = null,
  usage,
  workspaceLabel = null,
  onOpenWorkspace,
  onApplyInPlace,
  onStageProviderSwitch,
}: {
  connectionId: string | null;
  readOnly?: boolean;
  disabled?: boolean;
  current: ModelConfigState;
  providers: ModelCatalogProvider[];
  profiles?: PaseoAgentProfileSummary[];
  providerSwitchingSupported?: boolean;
  stagedProviderSwitch?: ProviderSwitchInputDto | null;
  usage?: AgentUsageDto | null;
  workspaceLabel?: string | null;
  onOpenWorkspace?: () => void;
  onApplyInPlace?: (next: ModelConfigState) => Promise<void>;
  onStageProviderSwitch?: (next: ProviderSwitchInputDto | null) => void;
}) {
  const t = useTranslator();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [remember, setRemember] = useState(true);
  const [draft, setDraft] = useState<ModelConfigState>(current);
  const popId = useId();
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setDraft({
        provider: current.provider,
        modelId: current.modelId,
        modeId: current.modeId,
        thinkingOptionId: current.thinkingOptionId,
        profileId: current.profileId,
      });
    }
  }, [open, current.provider, current.modelId, current.modeId, current.thinkingOptionId, current.profileId]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const activeProvider = useMemo(
    () => providers.find((item) => item.id === draft.provider) ?? providers[0] ?? null,
    [providers, draft.provider],
  );
  const activeModel = useMemo(
    () => activeProvider?.models.find((item) => item.id === draft.modelId) ?? activeProvider?.models[0] ?? null,
    [activeProvider, draft.modelId],
  );
  const thinkingOptions = activeModel?.thinkingOptions ?? [];
  const modes = activeProvider?.modes ?? [];
  const isCrossProvider = Boolean(current.provider && draft.provider && draft.provider !== current.provider);
  const availableProfiles = useMemo(
    () => (!providerSwitchingSupported && current.provider
      ? profiles.filter((item) => item.provider === current.provider)
      : profiles),
    [profiles, providerSwitchingSupported, current.provider],
  );

  const effectiveProvider = stagedProviderSwitch?.provider ?? current.provider;
  const effectiveModel = stagedProviderSwitch?.model ?? current.modelId;
  const effectiveEffort = stagedProviderSwitch?.thinkingOptionId ?? current.thinkingOptionId;
  const effectiveMode = stagedProviderSwitch?.modeId ?? current.modeId;

  const fullParts = [shortModelLabel(effectiveModel, effectiveProvider)];
  if (effectiveEffort) fullParts.push(effectiveEffort);
  if (effectiveMode) fullParts.push(effectiveMode);
  const fullLabel = fullParts.join(" · ");
  const shortParts = [shortModelLabel(effectiveModel, effectiveProvider)];
  if (effectiveEffort) shortParts.push(effectiveEffort);
  const shortLabel = shortParts.join(" · ");

  const ctxPercent = computeContextPercent(usage);
  const ctxTone = contextPercentTone(ctxPercent);
  const ctxCacheHit = computeCacheHitRate(usage);
  const formatTokens = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString() : "—");
  const foldedCtxCard = (
    <div className="ws-pop-ctx-block">
      <div className="ws-pop-ctx-head">
        <strong>{t("ctrlCtxTitle")}</strong>
        <span className="ws-ctx-pct-val" data-tone={ctxTone}>
          {ctxPercent === null ? t("ctrlCtxMissing") : `${ctxPercent}%`}
        </span>
      </div>
      <div className="ws-ctx-bar" aria-hidden="true">
        <div className="ws-ctx-bar-fill" data-tone={ctxTone} style={{ width: `${ctxPercent ?? 0}%` }} />
      </div>
      <dl className="ws-ctx-grid">
        <dt>{t("ctrlCtxUsedMax")}</dt>
        <dd className="tabular-nums">
          {usage?.contextWindowMaxTokens && usage.contextWindowMaxTokens > 0
            ? `${formatTokens(usage.contextWindowUsedTokens)} / ${formatTokens(usage.contextWindowMaxTokens)}`
            : t("ctrlCtxMissing")}
        </dd>
        <dt>{t("ctrlCtxCacheHit")}</dt>
        <dd className="tabular-nums">{ctxCacheHit ?? t("ctrlCtxMissing")}</dd>
      </dl>
    </div>
  );

  function selectProfile(profileId: string) {
    if (!profileId) {
      setDraft((prev) => ({ ...prev, profileId: null }));
      return;
    }
    const found = availableProfiles.find((item) => item.id === profileId);
    if (!found) return;
    if (!providerSwitchingSupported && current.provider && found.provider !== current.provider) return;
    setDraft({
      provider: found.provider,
      modelId: found.model,
      modeId: found.modeId,
      thinkingOptionId: found.thinkingOptionId,
      profileId: found.id,
    });
  }

  function selectProvider(nextProviderId: string) {
    if (!providerSwitchingSupported && current.provider && nextProviderId !== current.provider) return;
    const providerObj = providers.find((item) => item.id === nextProviderId);
    const defaultModel = providerObj?.models.find((m) => m.isDefault) ?? providerObj?.models[0] ?? null;
    const defaultMode = providerObj?.modes[0]?.id ?? null;
    setDraft({
      provider: nextProviderId,
      modelId: defaultModel?.id ?? null,
      modeId: defaultMode,
      thinkingOptionId: null,
      profileId: null,
    });
  }

  async function apply() {
    if (readOnly || saving) return;
    if (isCrossProvider) {
      if (!providerSwitchingSupported) return;
      if (remember) {
        saveComposerPreference(connectionId, {
          provider: draft.provider,
          modelId: draft.modelId,
          modeId: draft.modeId,
          thinkingOptionId: draft.thinkingOptionId,
          profileId: draft.profileId ?? null,
        });
      }
      onStageProviderSwitch?.({
        provider: draft.provider,
        model: draft.modelId,
        modeId: draft.modeId,
        thinkingOptionId: draft.thinkingOptionId,
      });
      setOpen(false);
      return;
    }
    onStageProviderSwitch?.(null);
    if (!onApplyInPlace) {
      if (remember) {
        saveComposerPreference(connectionId, {
          provider: draft.provider,
          modelId: draft.modelId,
          modeId: draft.modeId,
          thinkingOptionId: draft.thinkingOptionId,
          profileId: draft.profileId ?? null,
        });
      }
      setOpen(false);
      return;
    }
    setSaving(true);
    try {
      await onApplyInPlace(draft);
      if (remember) {
        saveComposerPreference(connectionId, {
          provider: draft.provider,
          modelId: draft.modelId,
          modeId: draft.modeId,
          thinkingOptionId: draft.thinkingOptionId,
          profileId: draft.profileId ?? null,
        });
      }
      setOpen(false);
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setSaving(false);
    }
  }

  if (readOnly) {
    return (
      <div className="ws-ctrl-anchor">
        <button
          ref={btnRef}
          type="button"
          className="ws-model-capsule ws-model-readonly"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={popId}
          title={t("ctrlModelConfigReadOnly")}
          onClick={() => setOpen((currentOpen) => !currentOpen)}
        >
          {ctxTone !== "neutral" ? <i className={`dot ${ctxTone} ws-model-ctx-dot`} aria-hidden="true" /> : null}
          <SlidersHorizontal size={13} className="ws-model-slider-ico" aria-hidden="true" />
          <span className="ws-model-full">{fullLabel}</span>
          <span className="ws-model-short" aria-hidden="true">{shortLabel}</span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
        {open ? (
          <div id={popId} ref={popRef} className="ws-ctrl-popover ws-model-popover" role="dialog" aria-label={t("ctrlModelConfigTitle")}>
            {foldedCtxCard}
            <div className="ws-pop-head">
              <strong>{t("ctrlModelConfigTitle")}</strong>
              <button type="button" className="ws-icon-close" aria-label={t("cancel")} onClick={() => setOpen(false)}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p className="meta">
              {t("voiceReadOnlyModelSummary", effectiveProvider || "—", effectiveModel || "—")}
            </p>
            <p className="meta">
              {t("voiceReadOnlyModelDetail", effectiveEffort || t("ctrlEffortDefault"), effectiveMode || t("ctrlEffortDefault"))}
            </p>
            {workspaceLabel ? (
              <div className="ws-pop-ws-row">
                <span className="meta">{t("sheetWorkspacePopoverLabel", workspaceLabel)}</span>
                {onOpenWorkspace ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => { setOpen(false); onOpenWorkspace(); }}
                  >
                    {t("sheetWorkspaceOpenAction")}
                  </Button>
                ) : null}
              </div>
            ) : null}
            <p className="meta">{t("ctrlModelConfigReadOnly")}</p>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="ws-ctrl-anchor">
      <button
        ref={btnRef}
        type="button"
        className="ws-model-capsule"
        data-staged={stagedProviderSwitch ? "true" : undefined}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={popId}
        title={t("ctrlModelConfigTitle")}
        onClick={() => setOpen((currentOpen) => !currentOpen)}
      >
        {ctxTone !== "neutral" ? <i className={`dot ${ctxTone} ws-model-ctx-dot`} aria-hidden="true" /> : null}
        <SlidersHorizontal size={13} className="ws-model-slider-ico" aria-hidden="true" />
        <span className="ws-model-full">{fullLabel}</span>
        <span className="ws-model-short" aria-hidden="true">{shortLabel}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open ? (
        <div id={popId} ref={popRef} className="ws-ctrl-popover ws-model-popover" role="dialog" aria-label={t("ctrlModelConfigTitle")}>
          {foldedCtxCard}
          <div className="ws-pop-head">
            <strong>{t("ctrlModelConfigTitle")}</strong>
            <button type="button" className="ws-icon-close" aria-label={t("cancel")} onClick={() => setOpen(false)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          {availableProfiles.length > 0 ? (
            <label className="ws-pop-field">
              <span className="meta">{t("ctrlProfileLabel")}</span>
              <Select size="sm" value={draft.profileId ?? ""} onChange={(e) => selectProfile(e.target.value)}>
                <option value="">{t("ctrlProfileNone")}</option>
                {availableProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.name}</option>
                ))}
              </Select>
            </label>
          ) : null}
          <div className="ws-pop-grid-2">
            <label className="ws-pop-field">
              <span className="meta">{t("ctrlProviderLabel")}</span>
              <Select
                size="sm"
                value={draft.provider}
                onChange={(e) => selectProvider(e.target.value)}
              >
                {providers.map((provider) => (
                  <option
                    key={provider.id}
                    value={provider.id}
                    disabled={!providerSwitchingSupported && Boolean(current.provider) && provider.id !== current.provider}
                  >
                    {provider.label}
                  </option>
                ))}
              </Select>
            </label>
            <label className="ws-pop-field">
              <span className="meta">{t("ctrlModelLabel")}</span>
              <Select
                size="sm"
                value={draft.modelId ?? ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, modelId: e.target.value || null, profileId: null }))}
              >
                {(activeProvider?.models ?? []).map((model) => (
                  <option key={model.id} value={model.id}>{model.label}</option>
                ))}
              </Select>
            </label>
          </div>
          <div className="ws-pop-grid-2">
            <label className="ws-pop-field">
              <span className="meta">{t("ctrlEffortLabel")}</span>
              <Select
                size="sm"
                value={draft.thinkingOptionId ?? ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, thinkingOptionId: e.target.value || null, profileId: null }))}
              >
                <option value="">{t("ctrlEffortDefault")}</option>
                {thinkingOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </Select>
            </label>
            <label className="ws-pop-field">
              <span className="meta">{t("ctrlModeLabel")}</span>
              <Select
                size="sm"
                value={draft.modeId ?? ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, modeId: e.target.value || null, profileId: null }))}
              >
                {modes.length === 0 ? <option value="">{t("ctrlEffortDefault")}</option> : null}
                {modes.map((mode) => (
                  <option key={mode.id} value={mode.id}>{mode.label}</option>
                ))}
              </Select>
            </label>
          </div>
          <div className="ws-pop-foot">
            <label className="ws-check-inline">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span>{t("ctrlRememberDefault")}</span>
            </label>
            <Button type="button" size="sm" disabled={saving} onClick={() => void apply()}>
              {t("ctrlApplyConfig")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
