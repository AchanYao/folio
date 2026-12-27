import { useRef } from "react";
import { X, Plus } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import {
  HOST_WEIGHTS,
  POOL_CAPACITY_MAX,
  isClaimablePoolScope,
  poolCapacityForProject,
  type HostWeight,
  type ResourcePoolDto,
  type ResourcePoolScope,
} from "@shared/resource-pools";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText, type MessageKey } from "@/lib/messages";
import { nextKey } from "./draft";
import type { ResourceClaimDraft, StageDraft } from "./types";

const WEIGHT_LABELS: Record<HostWeight, { main: MessageKey; sub: MessageKey }> = {
  0: { main: "stageHostWeightZero", sub: "stageHostWeightZeroSub" },
  1: { main: "stageHostWeightOne", sub: "stageHostWeightOneSub" },
  2: { main: "stageHostWeightTwo", sub: "stageHostWeightTwoSub" },
  3: { main: "stageHostWeightThree", sub: "stageHostWeightThreeSub" },
};

const SCOPE_LABEL: Record<ResourcePoolScope, MessageKey> = {
  host: "resourcePoolScopeHost",
  global: "resourcePoolScopeGlobal",
  per_project: "resourcePoolScopePerProject",
  project: "resourcePoolScopeProject",
  workflow: "resourcePoolScopeWorkflow",
};

export function StageResourceFields({
  stage,
  connections,
  resourcePools,
  resourcePoolsLoaded = true,
  resourcePoolsError = null,
  previewProject,
  templateId,
  onChange,
}: {
  stage: StageDraft;
  connections: ConnectionDto[];
  resourcePools: ResourcePoolDto[];
  resourcePoolsLoaded?: boolean;
  resourcePoolsError?: DisplayText | null;
  previewProject: ProjectDto | null;
  templateId: string | null;
  onChange: (patch: Partial<StageDraft>) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const claimablePools = resourcePools.filter((pool) => isClaimablePoolScope(pool.scope));
  const poolById = new Map(resourcePools.map((pool) => [pool.id, pool]));
  const usedPoolIds = new Set(stage.resourceClaims.map((claim) => claim.poolId).filter(Boolean));
  const availableToAdd = claimablePools.filter((pool) => !usedPoolIds.has(pool.id));

  const effectiveConnectionId = stage.connectionId || previewProject?.defaultConnectionId || "";
  const effectiveHostName = effectiveConnectionId
    ? connections.find((item) => item.id === effectiveConnectionId)?.name ?? null
    : null;
  const matchedHostPool = effectiveConnectionId
    ? resourcePools.find((pool) => pool.scope === "host" && pool.targetId === effectiveConnectionId) ?? null
    : null;

  const autoPools = resourcePools.filter((pool) => {
    if (pool.scope === "project" && previewProject && pool.targetId === previewProject.id) return true;
    if (pool.scope === "workflow" && templateId && pool.targetId === templateId && !stage.allowAgentDispatch) return true;
    return false;
  });

  function updateClaim(key: string, patch: Partial<ResourceClaimDraft>) {
    onChange({
      resourceClaims: stage.resourceClaims.map((claim) => (claim.key === key ? { ...claim, ...patch } : claim)),
    });
  }

  function removeClaim(key: string) {
    onChange({
      resourceClaims: stage.resourceClaims.filter((claim) => claim.key !== key),
    });
  }

  function addClaim() {
    const nextPool = availableToAdd[0];
    onChange({
      resourceClaims: [
        ...stage.resourceClaims,
        { key: nextKey(), poolId: nextPool?.id ?? "", cost: "1" },
      ],
    });
  }

  return (
    <div className="stage-resources-editor">
      <div className="stage-res-block">
        <span className="field-label">{t("stageHostWeightLabel")}</span>
        <div
          className="weight-radio-group"
          role="radiogroup"
          aria-label={t("stageHostWeightLabel")}
          onKeyDown={(event) => {
            const idx = HOST_WEIGHTS.indexOf(stage.hostWeight);
            if (idx < 0) return;
            let nextIdx: number | null = null;
            if (event.key === "ArrowRight" || event.key === "ArrowDown") {
              nextIdx = (idx + 1) % HOST_WEIGHTS.length;
            } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
              nextIdx = (idx - 1 + HOST_WEIGHTS.length) % HOST_WEIGHTS.length;
            } else if (event.key === "Home") {
              nextIdx = 0;
            } else if (event.key === "End") {
              nextIdx = HOST_WEIGHTS.length - 1;
            }
            if (nextIdx !== null) {
              event.preventDefault();
              onChange({ hostWeight: HOST_WEIGHTS[nextIdx]! });
              radioRefs.current[nextIdx]?.focus();
            }
          }}
        >
          {HOST_WEIGHTS.map((weight, index) => {
            const labels = WEIGHT_LABELS[weight];
            const active = stage.hostWeight === weight;
            return (
              <button
                key={weight}
                ref={(el) => { radioRefs.current[index] = el; }}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                className="weight-radio-btn"
                onClick={() => onChange({ hostWeight: weight })}
              >
                <strong className="tabular-nums">{t(labels.main)}</strong>
                <span>{t(labels.sub)}</span>
              </button>
            );
          })}
        </div>
        <p className="field-hint">
          {stage.hostWeight === 0
            ? t("stageHostWeightZeroHint")
            : matchedHostPool || effectiveHostName
              ? t("stageHostWeightHintHost", matchedHostPool?.name ?? effectiveHostName ?? "", stage.hostWeight)
              : t("stageHostWeightHintDefault")}
        </p>
      </div>

      <div className="stage-res-block">
        <div className="stage-res-head">
          <span className="field-label">{t("stageResourceClaimsLabel")}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={availableToAdd.length === 0}
            onClick={addClaim}
          >
            <Plus size={14} aria-hidden="true" />
            {t("stageResourceClaimsAdd")}
          </Button>
        </div>

        {resourcePoolsError ? (
          <p className="note bad" role="alert">
            {t("stageResourcePoolsLoadFailed", display(resourcePoolsError, language))}
          </p>
        ) : null}
        {stage.resourceClaims.length === 0 ? (
          <p className="field-hint">
            {claimablePools.length === 0 ? t("stageResourceClaimsNoneConfigured") : t("stageResourceClaimsEmpty")}
          </p>
        ) : (
          <div className="stage-claims-list">
            <div className="stage-claims-head" aria-hidden="true">
              <span>{t("stageResourceClaimsPoolCol")}</span>
              <span className="stage-claims-head-cost">{t("stageResourceClaimsCostCol")}</span>
              <span />
            </div>
            {stage.resourceClaims.map((claim) => {
              const pool = claim.poolId ? poolById.get(claim.poolId) ?? null : null;
              const effectiveCap = pool
                ? (pool.scope === "per_project" && previewProject ? poolCapacityForProject(pool, previewProject.id) : pool.capacity)
                : null;
              const selectablePools = claimablePools.filter(
                (item) => item.id === claim.poolId || !usedPoolIds.has(item.id),
              );
              return (
                <div key={claim.key} className="stage-claim-item">
                  <div className="stage-claim-row">
                    <Select
                      aria-label={t("stageResourceClaimsPoolCol")}
                      value={claim.poolId}
                      onChange={(event) => updateClaim(claim.key, { poolId: event.target.value })}
                    >
                      {!claim.poolId ? <option value="">{t("resourcePoolFieldTargetPlaceholder")}</option> : null}
                      {claim.poolId && !pool ? (
                        <option value={claim.poolId}>
                          {resourcePoolsLoaded && !resourcePoolsError
                            ? t("stageResourceClaimsPoolMissing", claim.poolId)
                            : t("stageResourceClaimsPoolUnavailable", claim.poolId)}
                        </option>
                      ) : null}
                      {selectablePools.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.name} · {t(SCOPE_LABEL[option.scope])}
                        </option>
                      ))}
                    </Select>
                    <input
                      aria-label={t("stageResourceClaimsCostCol")}
                      className="stage-claim-cost tabular-nums"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={effectiveCap ?? POOL_CAPACITY_MAX}
                      value={claim.cost}
                      onChange={(event) => updateClaim(claim.key, { cost: event.target.value })}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={t("stageResourceClaimsRemove")}
                      onClick={() => removeClaim(claim.key)}
                    >
                      <X size={14} aria-hidden="true" />
                    </Button>
                  </div>
                  {pool && effectiveCap !== null ? (
                    <p className="field-hint tabular-nums">
                      {t(
                        "stageResourceClaimsMeta",
                        t(SCOPE_LABEL[pool.scope]),
                        effectiveCap,
                        pool.release === "stage" ? t("resourcePoolReleaseStage") : t("resourcePoolReleaseRun"),
                      )}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="stage-res-block stage-auto-pools">
        <div className="stage-res-head">
          <span className="field-label">{t("stageAutoPoolsLabel")}</span>
          <span className="tiny">{t("stageAutoPoolsReadOnly")}</span>
        </div>
        {autoPools.length === 0 ? (
          <p className="field-hint">{t("stageAutoPoolsEmpty")}</p>
        ) : (
          <ul className="stage-auto-pool-list">
            {autoPools.map((pool) => (
              <li key={pool.id} className="tiny tabular-nums">
                {t(
                  "stageAutoPoolsRow",
                  pool.name,
                  t(SCOPE_LABEL[pool.scope]),
                  pool.capacity,
                  pool.release === "stage" ? t("resourcePoolReleaseStage") : t("resourcePoolReleaseRun"),
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
