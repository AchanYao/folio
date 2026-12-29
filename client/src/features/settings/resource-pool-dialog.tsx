import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import {
  HOST_POOL_CAPACITY_MIN,
  POOL_CAPACITY_MAX,
  POOL_CAPACITY_MIN,
  POOL_NAME_MAX,
  POOL_NAME_MIN,
  RESOURCE_POOL_SCOPES,
  poolCapacityMinForScope,
  poolNameHasControlChars,
  type ResourcePoolDto,
  type ResourcePoolPartitionCapacity,
  type ResourcePoolRelease,
  type ResourcePoolScope,
} from "@shared/resource-pools";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";

export type ResourcePoolDraftPayload = Omit<ResourcePoolDto, "id"> & { id?: string };

export type ResourcePoolAutoConfirm = {
  mode: "delete" | "save";
  poolName: string;
  count: number;
};

const SCOPE_LABEL: Record<ResourcePoolScope, MessageKey> = {
  host: "resourcePoolScopeHost",
  global: "resourcePoolScopeGlobal",
  per_project: "resourcePoolScopePerProject",
  project: "resourcePoolScopeProject",
  workflow: "resourcePoolScopeWorkflow",
};

const SCOPE_DESC: Record<ResourcePoolScope, MessageKey> = {
  host: "resourcePoolScopeDescHost",
  global: "resourcePoolScopeDescGlobal",
  per_project: "resourcePoolScopeDescPerProject",
  project: "resourcePoolScopeDescProject",
  workflow: "resourcePoolScopeDescWorkflow",
};

function parseWhole(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export function ResourcePoolDialog({
  open,
  pool,
  connections,
  projects,
  templates,
  busy,
  serverError,
  autoConfirm = null,
  onClearServerError,
  onOpenChange,
  onSubmit,
  onDelete,
  onConfirmAuto,
  onCancelAutoConfirm,
}: {
  open: boolean;
  pool: ResourcePoolDto | null;
  connections: ConnectionDto[];
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  busy: boolean;
  serverError: DisplayText | null;
  autoConfirm?: ResourcePoolAutoConfirm | null;
  onClearServerError: () => void;
  onOpenChange: (open: boolean) => void;
  onSubmit: (payload: ResourcePoolDraftPayload) => Promise<void>;
  onDelete?: (pool: ResourcePoolDto, confirmAuto: boolean) => Promise<void>;
  onConfirmAuto?: () => Promise<void>;
  onCancelAutoConfirm?: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const isEdit = Boolean(pool);

  const [name, setName] = useState("");
  const [scope, setScope] = useState<ResourcePoolScope>("host");
  const [targetId, setTargetId] = useState("");
  const [capacity, setCapacity] = useState("6");
  const [release, setRelease] = useState<ResourcePoolRelease>("run");
  const [partitions, setPartitions] = useState<Record<string, string>>({});
  const [localError, setLocalError] = useState<DisplayText | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const defaultConnIdRef = useRef(connections[0]?.id ?? "");
  defaultConnIdRef.current = connections[0]?.id ?? "";
  const initializedKeyRef = useRef<string | null>(null);
  const runBtnRef = useRef<HTMLButtonElement | null>(null);
  const stageBtnRef = useRef<HTMLButtonElement | null>(null);

  const activeProjects = useMemo(() => projects.filter((item) => !item.archivedAt), [projects]);
  const archivedProjects = useMemo(() => projects.filter((item) => Boolean(item.archivedAt)), [projects]);
  const sortedProjects = useMemo(() => [...activeProjects, ...archivedProjects], [activeProjects, archivedProjects]);

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      return;
    }
    const initKey = pool ? `edit:${pool.id}` : "add";
    if (initializedKeyRef.current === initKey) return;
    initializedKeyRef.current = initKey;
    if (pool) {
      setName(pool.name);
      setScope(pool.scope);
      setTargetId(pool.targetId ?? "");
      setCapacity(String(pool.capacity));
      setRelease(pool.scope === "host" ? "run" : pool.release);
      const nextParts: Record<string, string> = {};
      for (const entry of pool.partitionCapacities ?? []) {
        nextParts[entry.projectId] = String(entry.capacity);
      }
      setPartitions(nextParts);
    } else {
      const firstConnId = defaultConnIdRef.current;
      const defaultScope: ResourcePoolScope = firstConnId ? "host" : "global";
      setName("");
      setScope(defaultScope);
      setTargetId(defaultScope === "host" ? firstConnId : "");
      setCapacity(defaultScope === "host" ? "6" : "1");
      setRelease("run");
      setPartitions({});
    }
    setLocalError(null);
    setConfirmDelete(false);
  }, [open, pool]);

  const minCapacity = poolCapacityMinForScope(scope);
  const needsTarget = scope === "host" || scope === "project" || scope === "workflow";
  const activeError = localError ?? serverError;

  function handleScopeChange(nextScope: ResourcePoolScope) {
    setScope(nextScope);
    setLocalError(null);
    onClearServerError();
    if (nextScope === "host") {
      setRelease("run");
      setTargetId(connections[0]?.id ?? "");
      const parsed = parseWhole(capacity);
      if (parsed === null || parsed < HOST_POOL_CAPACITY_MIN) {
        setCapacity("6");
      }
    } else if (nextScope === "project") {
      setTargetId(sortedProjects[0]?.id ?? "");
    } else if (nextScope === "workflow") {
      setTargetId(templates[0]?.id ?? "");
    } else {
      setTargetId("");
    }
  }

  async function handleFormSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setLocalError(null);
    onClearServerError();

    const trimmedName = name.trim();
    if (trimmedName.length < POOL_NAME_MIN || trimmedName.length > POOL_NAME_MAX || poolNameHasControlChars(trimmedName)) {
      setLocalError(message("resourcePoolValidationName"));
      return;
    }
    if (needsTarget && !targetId.trim()) {
      setLocalError(message("resourcePoolValidationTarget"));
      return;
    }
    const parsedCapacity = parseWhole(capacity);
    if (parsedCapacity === null || parsedCapacity < minCapacity || parsedCapacity > POOL_CAPACITY_MAX) {
      setLocalError(message("resourcePoolValidationCapacity", minCapacity, POOL_CAPACITY_MAX));
      return;
    }

    let partitionCapacities: ResourcePoolPartitionCapacity[] | undefined;
    if (scope === "per_project") {
      const list: ResourcePoolPartitionCapacity[] = [];
      for (const project of sortedProjects) {
        const raw = (partitions[project.id] ?? "").trim();
        if (!raw) continue;
        const val = parseWhole(raw);
        if (val === null || val < POOL_CAPACITY_MIN || val > POOL_CAPACITY_MAX) {
          setLocalError(message("resourcePoolValidationPartition"));
          return;
        }
        list.push({ projectId: project.id, capacity: val });
      }
      if (list.length > 0) partitionCapacities = list;
    }

    const effectiveRelease: ResourcePoolRelease = scope === "host" ? "run" : release;
    const payload: ResourcePoolDraftPayload = {
      ...(pool ? { id: pool.id } : {}),
      name: trimmedName,
      scope,
      targetId: needsTarget ? targetId.trim() : null,
      capacity: parsedCapacity,
      release: effectiveRelease,
      ...(partitionCapacities ? { partitionCapacities } : {}),
    };
    await onSubmit(payload);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={isEdit ? t("resourcePoolDialogEditTitle") : t("resourcePoolDialogAddTitle")}
      className="resource-pool-dialog"
    >
      <form className="form-grid" noValidate onSubmit={(event) => { void handleFormSubmit(event); }}>
        <Field label={t("resourcePoolFieldName")} required>
          <input
            name="poolName"
            value={name}
            maxLength={POOL_NAME_MAX}
            placeholder={t("resourcePoolFieldNamePlaceholder")}
            disabled={busy}
            onChange={(event) => {
              setName(event.target.value);
              setLocalError(null);
              onClearServerError();
            }}
          />
        </Field>

        <Field label={t("resourcePoolFieldScope")} hint={t(SCOPE_DESC[scope])}>
          <Select
            name="poolScope"
            value={scope}
            disabled={busy}
            onChange={(event) => handleScopeChange(event.target.value as ResourcePoolScope)}
          >
            {RESOURCE_POOL_SCOPES.map((option) => (
              <option key={option} value={option}>{t(SCOPE_LABEL[option])}</option>
            ))}
          </Select>
        </Field>

        {scope === "host" ? (
          <Field label={t("resourcePoolFieldTargetHost")} required>
            <Select
              name="poolTarget"
              value={targetId}
              disabled={busy}
              onChange={(event) => {
                setTargetId(event.target.value);
                setLocalError(null);
                onClearServerError();
              }}
            >
              <option value="">{t("resourcePoolFieldTargetPlaceholder")}</option>
              {connections.map((conn) => (
                <option key={conn.id} value={conn.id}>{conn.name}</option>
              ))}
            </Select>
          </Field>
        ) : null}

        {scope === "project" ? (
          <>
            <Field label={t("resourcePoolFieldTargetProject")} required>
              <Select
                name="poolTarget"
                value={targetId}
                disabled={busy}
                onChange={(event) => {
                  setTargetId(event.target.value);
                  setLocalError(null);
                  onClearServerError();
                }}
              >
                <option value="">{t("resourcePoolFieldTargetPlaceholder")}</option>
                {activeProjects.map((project) => (
                  <option key={project.id} value={project.id}>{project.name}</option>
                ))}
                {(() => {
                  const selectedArchived = archivedProjects.find((project) => project.id === targetId);
                  return selectedArchived ? (
                    <option key={selectedArchived.id} value={selectedArchived.id}>
                      {t("resourcePoolArchivedSuffix", selectedArchived.name)}
                    </option>
                  ) : null;
                })()}
              </Select>
            </Field>
            {archivedProjects.length > 0 ? (
              <Disclosure
                key={`archived-project:${pool?.id ?? "add"}`}
                className="rp-archived-disclosure"
                defaultOpen={false}
                summary={t("resourcePoolArchivedProjectsTitle", archivedProjects.length)}
              >
                <Select
                  name="poolArchivedProjectTarget"
                  aria-label={t("resourcePoolArchivedProjectsTitle", archivedProjects.length)}
                  value={archivedProjects.some((project) => project.id === targetId) ? targetId : ""}
                  disabled={busy}
                  onChange={(event) => {
                    if (!event.target.value) return;
                    setTargetId(event.target.value);
                    setLocalError(null);
                    onClearServerError();
                  }}
                >
                  <option value="">{t("resourcePoolFieldTargetPlaceholder")}</option>
                  {archivedProjects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {t("resourcePoolArchivedSuffix", project.name)}
                    </option>
                  ))}
                </Select>
              </Disclosure>
            ) : null}
          </>
        ) : null}

        {scope === "workflow" ? (
          <Field label={t("resourcePoolFieldTargetWorkflow")} required>
            <Select
              name="poolTarget"
              value={targetId}
              disabled={busy}
              onChange={(event) => {
                setTargetId(event.target.value);
                setLocalError(null);
                onClearServerError();
              }}
            >
              <option value="">{t("resourcePoolFieldTargetPlaceholder")}</option>
              {templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
              ))}
            </Select>
          </Field>
        ) : null}

        <Field
          label={scope === "per_project" ? t("resourcePoolFieldDefaultCapacity") : t("resourcePoolFieldCapacity")}
          hint={t("resourcePoolFieldCapacityHint", minCapacity, POOL_CAPACITY_MAX)}
          required
        >
          <input
            name="poolCapacity"
            className="tabular-nums"
            type="number"
            inputMode="numeric"
            min={minCapacity}
            max={POOL_CAPACITY_MAX}
            value={capacity}
            disabled={busy}
            onChange={(event) => {
              setCapacity(event.target.value);
              setLocalError(null);
              onClearServerError();
            }}
          />
        </Field>

        {scope === "per_project" && sortedProjects.length > 0 ? (
          <Disclosure
            key={pool?.id ?? "add"}
            className="rp-partitions-disclosure"
            defaultOpen={Boolean(pool?.partitionCapacities?.length)}
            summary={t("resourcePoolPartitionsTitle")}
            meta={t("resourcePoolPartitionsMeta")}
          >
            <div className="rp-partitions-list">
              {activeProjects.map((project) => (
                <div key={project.id} className="rp-partition-row">
                  <label className="rp-partition-name" htmlFor={`rp-part-${project.id}`}>{project.name}</label>
                  <input
                    id={`rp-part-${project.id}`}
                    className="tabular-nums"
                    type="number"
                    inputMode="numeric"
                    min={POOL_CAPACITY_MIN}
                    max={POOL_CAPACITY_MAX}
                    placeholder={t("resourcePoolPartitionsDefaultPlaceholder", capacity || "1")}
                    value={partitions[project.id] ?? ""}
                    disabled={busy}
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setPartitions((current) => ({ ...current, [project.id]: nextValue }));
                      setLocalError(null);
                      onClearServerError();
                    }}
                  />
                </div>
              ))}
              {archivedProjects.length > 0 ? (
                <Disclosure
                  className="rp-archived-disclosure"
                  defaultOpen={false}
                  summary={t("resourcePoolArchivedProjectsTitle", archivedProjects.length)}
                >
                  <div className="rp-partitions-list">
                    {archivedProjects.map((project) => (
                      <div key={project.id} className="rp-partition-row">
                        <label className="rp-partition-name" htmlFor={`rp-part-${project.id}`}>
                          {t("resourcePoolArchivedSuffix", project.name)}
                        </label>
                        <input
                          id={`rp-part-${project.id}`}
                          className="tabular-nums"
                          type="number"
                          inputMode="numeric"
                          min={POOL_CAPACITY_MIN}
                          max={POOL_CAPACITY_MAX}
                          placeholder={t("resourcePoolPartitionsDefaultPlaceholder", capacity || "1")}
                          value={partitions[project.id] ?? ""}
                          disabled={busy}
                          onChange={(event) => {
                            const nextValue = event.target.value;
                            setPartitions((current) => ({ ...current, [project.id]: nextValue }));
                            setLocalError(null);
                            onClearServerError();
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </Disclosure>
              ) : null}
              <p className="field-hint">{t("resourcePoolPartitionsHint")}</p>
            </div>
          </Disclosure>
        ) : null}

        <div className="field">
          <span className="field-label">{t("resourcePoolFieldRelease")}</span>
          {scope === "host" ? (
            <p className="field-hint">{t("resourcePoolHostReleaseLocked")}</p>
          ) : (
            <>
              <div
                className="rp-release-toggle"
                role="radiogroup"
                aria-label={t("resourcePoolFieldRelease")}
                onKeyDown={(event) => {
                  if (busy) return;
                  if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === "ArrowLeft" || event.key === "ArrowUp") {
                    event.preventDefault();
                    const nextRelease: ResourcePoolRelease = release === "run" ? "stage" : "run";
                    setRelease(nextRelease);
                    setLocalError(null);
                    onClearServerError();
                    (nextRelease === "run" ? runBtnRef.current : stageBtnRef.current)?.focus();
                  }
                }}
              >
                <button
                  ref={runBtnRef}
                  type="button"
                  role="radio"
                  aria-checked={release === "run"}
                  tabIndex={release === "run" ? 0 : -1}
                  className="rp-release-btn"
                  disabled={busy}
                  onClick={() => {
                    setRelease("run");
                    setLocalError(null);
                    onClearServerError();
                  }}
                >
                  {t("resourcePoolReleaseRun")}
                </button>
                <button
                  ref={stageBtnRef}
                  type="button"
                  role="radio"
                  aria-checked={release === "stage"}
                  tabIndex={release === "stage" ? 0 : -1}
                  className="rp-release-btn"
                  disabled={busy}
                  onClick={() => {
                    setRelease("stage");
                    setLocalError(null);
                    onClearServerError();
                  }}
                >
                  {t("resourcePoolReleaseStage")}
                </button>
              </div>
              <span className="field-hint">
                {release === "stage" ? t("resourcePoolReleaseStageDesc") : t("resourcePoolReleaseRunDesc")}
              </span>
            </>
          )}
        </div>

        {isEdit ? <p className="rp-lock-hint">{t("resourcePoolIdentityLockedHint")}</p> : null}

        {activeError ? <p className="note bad" role="alert">{display(activeError, language)}</p> : null}

        {autoConfirm && onConfirmAuto ? (
          <div
            className="rp-delete-confirm"
            role="alertdialog"
            aria-label={t(autoConfirm.mode === "delete" ? "resourcePoolDeleteTitle" : "resourcePoolConfirmSaveTitle")}
          >
            <p className="tiny">
              {autoConfirm.mode === "delete"
                ? t("resourcePoolDeleteConfirmAutoBody", autoConfirm.poolName, autoConfirm.count)
                : t("resourcePoolConfirmAutoSaveBody", autoConfirm.poolName, autoConfirm.count)}
            </p>
            <div className="detail-actions">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onCancelAutoConfirm?.()}>
                {t("cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => { void onConfirmAuto(); }}
              >
                {autoConfirm.mode === "delete" ? t("templateConfirmDelete") : t("save")}
              </Button>
            </div>
          </div>
        ) : isEdit && pool && onDelete && confirmDelete ? (
          <div className="rp-delete-confirm" role="region" aria-label={t("resourcePoolDeleteTitle")}>
            <p className="tiny">
              {t("resourcePoolDeleteBody", pool.name)}
            </p>
            <div className="detail-actions">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmDelete(false)}>
                {t("cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => { void onDelete(pool, false); }}
              >
                {t("templateConfirmDelete")}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="rp-dialog-footer">
          <div className="detail-actions">
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {busy ? t("saving") : t("save")}
            </Button>
          </div>
        </div>

        {isEdit && pool && onDelete && !confirmDelete && !autoConfirm ? (
          <div className="rp-dialog-danger">
            <Button
              type="button"
              variant="quiet-danger"
              size="sm"
              disabled={busy}
              onClick={() => {
                setLocalError(null);
                onClearServerError();
                setConfirmDelete(true);
              }}
            >
              {t("resourcePoolDeleteAction")}
            </Button>
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
