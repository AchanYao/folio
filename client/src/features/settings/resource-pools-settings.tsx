import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Layers, Monitor, Plus } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import {
  poolCapacityForProject,
  type ResourcePoolDto,
  type ResourcePoolScope,
  type ResourcePoolUsageDto,
  type SchedulingSettingsDto,
} from "@shared/resource-pools";
import type { SchedulingPolicy } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";
import { ResourcePoolDialog, type ResourcePoolAutoConfirm, type ResourcePoolDraftPayload } from "./resource-pool-dialog";

type PendingAutoConfirm =
  | { mode: "delete"; pool: ResourcePoolDto; count: number }
  | { mode: "save"; payload: ResourcePoolDraftPayload; poolId: string; poolName: string; count: number };

function parseAutoRemovalConfirmCount(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.status !== 409 || err.code !== "resource_pool_in_use") return null;
  if (!err.message.includes("confirmRemovalIds")) return null;
  const match = err.message.match(/(\d+)/);
  const count = match ? Number(match[1]) : 1;
  return Number.isFinite(count) && count > 0 ? count : 1;
}

const SCOPE_LABEL: Record<ResourcePoolScope, MessageKey> = {
  host: "resourcePoolScopeHost",
  global: "resourcePoolScopeGlobal",
  per_project: "resourcePoolScopePerProject",
  project: "resourcePoolScopeProject",
  workflow: "resourcePoolScopeWorkflow",
};

function isSchedulingSettingsDto(value: unknown): value is SchedulingSettingsDto {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (record.schedulingPolicy === "continue_current" || record.schedulingPolicy === "earlier_first")
    && typeof record.version === "number"
    && Number.isInteger(record.version)
    && record.version >= 0;
}

function normalizeSettings(raw: SchedulingSettingsDto): SchedulingSettingsDto {
  return {
    ...raw,
    resourcePools: Array.isArray(raw.resourcePools) ? raw.resourcePools : [],
    poolUsage: Array.isArray(raw.poolUsage) ? raw.poolUsage : [],
    mergedHostAliases: Array.isArray(raw.mergedHostAliases) ? raw.mergedHostAliases : [],
  };
}

function scopeSubHintKey(scope: ResourcePoolScope): MessageKey {
  if (scope === "host") return "resourcePoolScopeHintHost";
  if (scope === "project" || scope === "workflow") return "resourcePoolScopeHintAuto";
  return "resourcePoolScopeHintClaim";
}

export function ResourcePoolsSettingsSection({
  projects,
  connections,
  templates,
  onExpired,
}: {
  projects: ProjectDto[];
  connections: ConnectionDto[];
  templates: WorkflowTemplateDto[];
  onExpired: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const schedulingId = useId();
  const ruleId = useId();
  const ruleHintId = useId();
  const ruleErrorId = useId();

  const ruleOp = usePending();
  const poolOp = usePending();

  const [config, setConfig] = useState<SchedulingSettingsDto | null>(null);
  const [rule, setRule] = useState<SchedulingPolicy>("continue_current");
  const savedPolicyRef = useRef<SchedulingPolicy | null>(null);
  const ruleRef = useRef<SchedulingPolicy>("continue_current");
  ruleRef.current = rule;
  const [ruleError, setRuleError] = useState<DisplayText | null>(null);
  const [loadError, setLoadError] = useState<DisplayText | null>(null);
  const [selectedPartitionByPool, setSelectedPartitionByPool] = useState<Record<string, string>>({});
  const [dialogState, setDialogState] = useState<{ open: boolean; pool: ResourcePoolDto | null }>({ open: false, pool: null });
  const [dialogError, setDialogError] = useState<DisplayText | null>(null);
  const [pendingAutoConfirm, setPendingAutoConfirm] = useState<PendingAutoConfirm | null>(null);

  const activeProjects = useMemo(() => projects.filter((item) => !item.archivedAt), [projects]);
  const archivedProjects = useMemo(() => projects.filter((item) => Boolean(item.archivedAt)), [projects]);
  const sortedProjects = useMemo(() => [...activeProjects, ...archivedProjects], [activeProjects, archivedProjects]);

  const connectionNameById = useMemo(() => new Map(connections.map((item) => [item.id, item.name])), [connections]);
  const projectNameById = useMemo(() => new Map(projects.map((item) => [item.id, item.archivedAt ? t("resourcePoolArchivedSuffix", item.name) : item.name])), [projects, t]);
  const templateNameById = useMemo(() => new Map(templates.map((item) => [item.id, item.name])), [templates]);

  const applyConfig = useCallback((normalized: SchedulingSettingsDto, forceSyncRule = false) => {
    const prevSaved = savedPolicyRef.current;
    savedPolicyRef.current = normalized.schedulingPolicy;
    setConfig(normalized);
    if (forceSyncRule || prevSaved === null || ruleRef.current === prevSaved) {
      setRule(normalized.schedulingPolicy);
    }
  }, []);

  const reload = useCallback(async (forceSyncRule = false) => {
    const next = await api.request<unknown>("/api/settings/scheduling");
    if (!isSchedulingSettingsDto(next)) return null;
    const normalized = normalizeSettings(next);
    applyConfig(normalized, forceSyncRule);
    return normalized;
  }, [applyConfig]);

  useEffect(() => {
    let stop = false;
    api.request<unknown>("/api/settings/scheduling").then((next) => {
      if (stop) return;
      if (!isSchedulingSettingsDto(next)) {
        setLoadError(message("requestFailed"));
        return;
      }
      const normalized = normalizeSettings(next);
      applyConfig(normalized, true);
      setLoadError(null);
    }).catch((err: unknown) => {
      if (stop) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setLoadError(err instanceof ApiError ? err.displayText : message("requestFailed"));
    });
    return () => { stop = true; };
  }, [applyConfig, onExpired]);

  async function saveRule(event: FormEvent) {
    event.preventDefault();
    if (!config || !ruleOp.begin()) return;
    setRuleError(null);
    try {
      const saved = await api.request<unknown>("/api/settings/scheduling", {
        method: "PATCH",
        body: JSON.stringify({ schedulingPolicy: rule, version: config.version }),
      });
      if (!isSchedulingSettingsDto(saved)) {
        setRuleError(message("requestFailed"));
        return;
      }
      const normalized = normalizeSettings(saved);
      applyConfig(normalized, true);
      notify(message("schedulingSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setRuleError(err instanceof ApiError ? err.displayText : message("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        try { await reload(true); } catch { /* conflict alert already visible */ }
      }
    } finally {
      ruleOp.end();
    }
  }

  async function savePool(payload: ResourcePoolDraftPayload, confirmRemovalIds?: string[]) {
    if (!config || !poolOp.begin()) return;
    setDialogError(null);
    setPendingAutoConfirm(null);
    if (payload.id && !config.resourcePools.some((item) => item.id === payload.id)) {
      setDialogError(message("resourcePoolDeletedElsewhere"));
      poolOp.end();
      return;
    }
    const nextPools = payload.id
      ? config.resourcePools.map((item) => (item.id === payload.id ? payload : item))
      : [...config.resourcePools, payload];
    try {
      const saved = await api.request<unknown>("/api/settings/scheduling", {
        method: "PATCH",
        body: JSON.stringify({
          schedulingPolicy: config.schedulingPolicy,
          resourcePools: nextPools,
          version: config.version,
          ...(confirmRemovalIds?.length ? { confirmRemovalIds } : {}),
        }),
      });
      if (!isSchedulingSettingsDto(saved)) {
        setDialogError(message("requestFailed"));
        return;
      }
      const normalized = normalizeSettings(saved);
      applyConfig(normalized);
      setPendingAutoConfirm(null);
      setDialogState({ open: false, pool: null });
      notify(message("resourcePoolSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      const confirmCount = payload.id && !confirmRemovalIds?.length ? parseAutoRemovalConfirmCount(err) : null;
      if (confirmCount !== null && payload.id) {
        setPendingAutoConfirm({ mode: "save", payload, poolId: payload.id, poolName: payload.name, count: confirmCount });
      } else if (err instanceof ApiError && err.status === 409 && err.code === "conflict") {
        let deletedElsewhere = false;
        try {
          const refreshed = await reload();
          if (payload.id && refreshed && !refreshed.resourcePools.some((item) => item.id === payload.id)) {
            deletedElsewhere = true;
          }
        } catch { /* ignore reload failure */ }
        setDialogError(message(deletedElsewhere ? "resourcePoolDeletedElsewhere" : "resourcePoolConflictReloaded"));
      } else {
        setDialogError(err instanceof ApiError ? err.displayText : message("requestFailed"));
      }
    } finally {
      poolOp.end();
    }
  }

  async function deletePool(pool: ResourcePoolDto, confirmAuto: boolean) {
    if (!config || !poolOp.begin()) return;
    setDialogError(null);
    if (confirmAuto) setPendingAutoConfirm(null);
    const nextPools = config.resourcePools.filter((item) => item.id !== pool.id);
    try {
      const saved = await api.request<unknown>("/api/settings/scheduling", {
        method: "PATCH",
        body: JSON.stringify({
          schedulingPolicy: config.schedulingPolicy,
          resourcePools: nextPools,
          version: config.version,
          ...(confirmAuto ? { confirmRemovalIds: [pool.id] } : {}),
        }),
      });
      if (!isSchedulingSettingsDto(saved)) {
        setDialogError(message("requestFailed"));
        return;
      }
      const normalized = normalizeSettings(saved);
      applyConfig(normalized);
      setPendingAutoConfirm(null);
      setDialogState({ open: false, pool: null });
      notify(message("resourcePoolDeleted"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      const confirmCount = !confirmAuto ? parseAutoRemovalConfirmCount(err) : null;
      if (confirmCount !== null) {
        setPendingAutoConfirm({ mode: "delete", pool, count: confirmCount });
      } else if (err instanceof ApiError && err.status === 409 && err.code === "conflict") {
        try {
          const refreshed = await reload();
          if (refreshed && !refreshed.resourcePools.some((item) => item.id === pool.id)) {
            setPendingAutoConfirm(null);
            setDialogState({ open: false, pool: null });
            notify(message("resourcePoolDeleted"));
            return;
          }
          if (refreshed) {
            const latestPool = refreshed.resourcePools.find((item) => item.id === pool.id) ?? pool;
            setDialogState((current) => (current.open ? { open: true, pool: latestPool } : current));
          }
        } catch { /* ignore reload failure */ }
        setDialogError(message("resourcePoolConflictReloaded"));
      } else {
        setDialogError(err instanceof ApiError ? err.displayText : message("requestFailed"));
      }
    } finally {
      poolOp.end();
    }
  }

  async function confirmPendingAuto() {
    if (!pendingAutoConfirm) return;
    if (pendingAutoConfirm.mode === "delete") {
      await deletePool(pendingAutoConfirm.pool, true);
    } else {
      await savePool(pendingAutoConfirm.payload, [pendingAutoConfirm.poolId]);
    }
  }

  const pools = config?.resourcePools ?? [];
  const usages = config?.poolUsage ?? [];
  const aliasNotices = useMemo(() => config?.mergedHostAliases ?? [], [config?.mergedHostAliases]);
  const hasOverBudget = usages.some((item) => item.used > item.capacity);
  const ruleDescribedBy = ruleError ? `${ruleHintId} ${ruleErrorId}` : ruleHintId;

  const aliasMergedPoolIds = useMemo(() => {
    const set = new Set<string>();
    for (const notice of aliasNotices) {
      if (notice.mergedPoolIds.length > 1) {
        for (const mergedId of notice.mergedPoolIds) set.add(mergedId);
      }
    }
    return set;
  }, [aliasNotices]);

  const aliasCanonicalByPoolId = useMemo(() => {
    const map = new Map<string, string>();
    for (const notice of aliasNotices) {
      for (const mergedId of notice.mergedPoolIds) {
        if (mergedId !== notice.canonicalPoolId) {
          map.set(mergedId, notice.canonicalPoolId);
        }
      }
    }
    return map;
  }, [aliasNotices]);

  function findUsage(pool: ResourcePoolDto, partitionId: string | null): ResourcePoolUsageDto {
    const match = usages.find((item) => item.poolId === pool.id && item.partitionId === partitionId);
    if (match) return match;
    const canonicalId = aliasCanonicalByPoolId.get(pool.id);
    if (canonicalId) {
      const mergedMatch = usages.find((item) => item.poolId === canonicalId && item.partitionId === partitionId);
      if (mergedMatch) return mergedMatch;
    }
    const cap = partitionId && pool.scope === "per_project" ? poolCapacityForProject(pool, partitionId) : pool.capacity;
    return { poolId: pool.id, partitionId, capacity: cap, used: 0, remaining: cap };
  }

  function targetSubtitle(pool: ResourcePoolDto, selectedProjectId: string | null): string | null {
    if (pool.scope === "host" && pool.targetId) {
      const connName = connectionNameById.get(pool.targetId);
      const parts: string[] = [];
      if (connName && connName !== pool.name) parts.push(connName);
      if (aliasMergedPoolIds.has(pool.id)) parts.push(t("resourcePoolAliasMergedTag"));
      return parts.length > 0 ? parts.join(" · ") : null;
    }
    if (pool.scope === "project" && pool.targetId) {
      return projectNameById.get(pool.targetId) ?? pool.targetId;
    }
    if (pool.scope === "workflow" && pool.targetId) {
      return templateNameById.get(pool.targetId) ?? pool.targetId;
    }
    if (pool.scope === "per_project" && selectedProjectId) {
      const hasOverride = pool.partitionCapacities?.some((entry) => entry.projectId === selectedProjectId);
      if (hasOverride) {
        return t("resourcePoolPerProjectOverrideTag", projectNameById.get(selectedProjectId) ?? selectedProjectId);
      }
    }
    return null;
  }

  return (
    <section className="settings-section" id="settings-scheduling" aria-labelledby={schedulingId}>
      <header className="settings-section-head">
        <h3 id={schedulingId}>{t("schedulingSection")}</h3>
        <p>{t("schedulingSectionLead")}</p>
      </header>

      <div className="settings-panel rp-panel">
        <div className="rp-panel-head">
          <h4>{t("resourcePoolsHeading")}</h4>
          <Button
            type="button"
            size="sm"
            disabled={!config || poolOp.pending}
            onClick={() => {
              setDialogError(null);
              setPendingAutoConfirm(null);
              setDialogState({ open: true, pool: null });
            }}
          >
            <Plus size={14} aria-hidden="true" />
            {t("resourcePoolsAdd")}
          </Button>
        </div>

        {loadError ? <p className="rp-banner note bad" role="alert">{display(loadError, language)}</p> : null}
        {aliasNotices.length > 0 ? (
          <p className="rp-banner rp-banner-info" role="status">
            {t("resourcePoolsAliasMergedNotice", aliasNotices.length)}
          </p>
        ) : null}
        {hasOverBudget ? (
          <p className="rp-banner rp-banner-warn" role="status">
            {t("resourcePoolsOverBudgetNotice")}
          </p>
        ) : null}

        {pools.length === 0 ? (
          <p className="settings-empty">{t("resourcePoolsEmpty")}</p>
        ) : (
          <>
            <div className="rp-table-head" aria-hidden="true">
              <span>{t("resourcePoolsColName")}</span>
              <span>{t("resourcePoolsColScope")}</span>
              <span>{t("resourcePoolsColRelease")}</span>
              <span>{t("resourcePoolsColUsage")}</span>
              <span className="rp-col-right">{t("resourcePoolsColRemaining")}</span>
              <span />
            </div>
            <ul className="rp-list">
              {pools.map((pool) => {
                const defaultProjectId = sortedProjects[0]?.id ?? null;
                const activeProjectId = pool.scope === "per_project"
                  ? (selectedPartitionByPool[pool.id] ?? defaultProjectId)
                  : null;
                const usage = findUsage(pool, activeProjectId);
                const over = usage.used > usage.capacity;
                const ratio = usage.capacity > 0 ? Math.min(100, Math.round((usage.used / usage.capacity) * 100)) : 0;
                const subtitle = targetSubtitle(pool, activeProjectId);
                return (
                  <li key={pool.id} className="rp-row" data-over={over ? "true" : undefined}>
                    <div className="rp-cell-name">
                      <div className="rp-name-line">
                        {pool.scope === "host"
                          ? <Monitor size={15} className="rp-icon" aria-hidden="true" />
                          : <Layers size={15} className="rp-icon" aria-hidden="true" />}
                        <span className="rp-name-text">{pool.name}</span>
                      </div>
                      {subtitle ? <span className="rp-sub">{subtitle}</span> : null}
                      {pool.scope === "per_project" && sortedProjects.length > 0 ? (
                        <div className="rp-partition-picker">
                          <Select
                            size="sm"
                            aria-label={t("resourcePoolPerProjectSelectAria", pool.name)}
                            value={activeProjectId ?? ""}
                            onChange={(event) => {
                              const nextProj = event.target.value;
                              setSelectedPartitionByPool((current) => ({ ...current, [pool.id]: nextProj }));
                            }}
                          >
                            {activeProjects.map((project) => (
                              <option key={project.id} value={project.id}>{project.name}</option>
                            ))}
                            {archivedProjects.length > 0 ? (
                              <optgroup label={t("resourcePoolArchivedProjectsTitle", archivedProjects.length)}>
                                {archivedProjects.map((project) => (
                                  <option key={project.id} value={project.id}>
                                    {t("resourcePoolArchivedSuffix", project.name)}
                                  </option>
                                ))}
                              </optgroup>
                            ) : null}
                          </Select>
                          <span className="rp-sub">{t("resourcePoolPerProjectNote", pool.capacity)}</span>
                        </div>
                      ) : null}
                    </div>

                    <div className="rp-cell-scope">
                      <span className="rp-primary-val">{t(SCOPE_LABEL[pool.scope])}</span>
                      <span className="rp-sub">{t(scopeSubHintKey(pool.scope))}</span>
                    </div>

                    <div className="rp-cell-release">
                      <span className="rp-primary-val">
                        {pool.release === "stage" ? t("resourcePoolReleaseStage") : t("resourcePoolReleaseRun")}
                      </span>
                    </div>

                    <div className="rp-cell-usage">
                      <span className="rp-usage-text tabular-nums">{usage.used} / {usage.capacity}</span>
                      <span className="rp-meter" aria-hidden="true">
                        <span className="rp-meter-fill" data-over={over ? "true" : undefined} style={{ width: `${ratio}%` }} />
                      </span>
                    </div>

                    <div className="rp-cell-rem">
                      <span className="rp-mobile-label">{t("resourcePoolsColRemaining")}</span>
                      {over ? <Badge tone="warning">{t("resourcePoolOverBudgetBadge")}</Badge> : null}
                      <strong className="tabular-nums">{usage.remaining}</strong>
                    </div>

                    <div className="rp-cell-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={poolOp.pending}
                        onClick={() => {
                          setDialogError(null);
                          setPendingAutoConfirm(null);
                          setDialogState({ open: true, pool });
                        }}
                      >
                        {t("edit")}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <p className="rp-legend">{t("resourcePoolsLegend")}</p>
      </div>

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
              {ruleError ? <span id={ruleErrorId} className="field-error" role="alert">{display(ruleError, language)}</span> : null}
            </div>
          </div>
        </form>
      </div>

      <ResourcePoolDialog
        open={dialogState.open}
        pool={dialogState.pool}
        connections={connections}
        projects={projects}
        templates={templates}
        busy={poolOp.pending}
        serverError={dialogError}
        autoConfirm={pendingAutoConfirm ? ({
          mode: pendingAutoConfirm.mode,
          poolName: pendingAutoConfirm.mode === "delete" ? pendingAutoConfirm.pool.name : pendingAutoConfirm.poolName,
          count: pendingAutoConfirm.count,
        } satisfies ResourcePoolAutoConfirm) : null}
        onClearServerError={() => {
          setDialogError(null);
          setPendingAutoConfirm(null);
        }}
        onOpenChange={(next) => {
          if (!next) setPendingAutoConfirm(null);
          setDialogState((current) => ({ ...current, open: next }));
        }}
        onSubmit={savePool}
        onDelete={deletePool}
        onConfirmAuto={confirmPendingAuto}
        onCancelAutoConfirm={() => setPendingAutoConfirm(null)}
      />
    </section>
  );
}
