import { copyText, notify } from "@/components/ui/feedback";
import { useId, useMemo, useState, type FormEvent, type RefObject } from "react";
import type { TokenDto } from "@shared/dto/common";
import {
  TOKEN_EXPIRY_MAX_MS,
  TOKEN_EXPIRY_MIN_MS,
  TOKEN_EXPIRY_PRESET_MS,
  TOKEN_PERMISSION_IMPLIES,
  TOKEN_PERMISSION_MODULES,
  TOKEN_PERMISSIONS,
  TOKEN_PRESET_IDS,
  TOKEN_PRESETS,
  deriveTokenStatus,
  isHighRiskPermission,
  isTokenExpiringSoon,
  lockedImpliedBy,
  matchTokenPreset,
  normalizeTokenPermissions,
  type TokenExpiryPreset,
  type TokenPermission,
  type TokenPermissionModuleId,
  type TokenPresetId,
} from "@shared/token-permissions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { ConstraintField, Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { message, type MessageKey } from "@/lib/messages";

const DAY_MS = 24 * 60 * 60 * 1000;

const PRIVILEGE_PERMS = new Set<TokenPermission>(["tasks:delete", "session_watches:write", "config:write", "setup_history:read"]);
const READONLY_PERMS = new Set<TokenPermission>(["tasks:read", "events:read", "config:read"]);

const MODULE_LABELS: Record<TokenPermissionModuleId, MessageKey> = {
  tasks: "tokenModTasks",
  workflow: "tokenModWorkflow",
  approvals: "tokenModApprovals",
  events: "tokenModEvents",
  config: "tokenModConfig",
};

const PRESET_LABELS: Record<TokenPresetId, { label: MessageKey; desc: MessageKey }> = {
  readonly: { label: "tokenPresetReadonly", desc: "tokenPresetReadonlyDesc" },
  worker: { label: "tokenPresetWorker", desc: "tokenPresetWorkerDesc" },
  paseo_plugin: { label: "tokenPresetPaseoPlugin", desc: "tokenPresetPaseoPluginDesc" },
  full_admin: { label: "tokenPresetFullAdmin", desc: "tokenPresetFullAdminDesc" },
};

const PERMISSION_COPY: Record<TokenPermission, { label: MessageKey; desc: MessageKey; note?: MessageKey }> = {
  "tasks:read": { label: "tokenPermTasksRead", desc: "tokenPermTasksReadDesc" },
  "tasks:write": { label: "tokenPermTasksWrite", desc: "tokenPermTasksWriteDesc" },
  "tasks:delete": { label: "tokenPermTasksDelete", desc: "tokenPermTasksDeleteDesc" },
  "session_watches:write": { label: "tokenPermSessionWatchesWrite", desc: "tokenPermSessionWatchesWriteDesc", note: "tokenPermSessionWatchesWriteNote" },
  "workflow:write": { label: "tokenPermWorkflowWrite", desc: "tokenPermWorkflowWriteDesc" },
  "workflow:approve_human": { label: "tokenPermWorkflowApproveHuman", desc: "tokenPermWorkflowApproveHumanDesc" },
  "briefs:decide": { label: "tokenPermBriefsDecide", desc: "tokenPermBriefsDecideDesc" },
  "tasks:accept": { label: "tokenPermTasksAccept", desc: "tokenPermTasksAcceptDesc", note: "tokenPermTasksAcceptNote" },
  "events:read": { label: "tokenPermEventsRead", desc: "tokenPermEventsReadDesc" },
  "events:ingest": { label: "tokenPermEventsIngest", desc: "tokenPermEventsIngestDesc" },
  "config:read": { label: "tokenPermConfigRead", desc: "tokenPermConfigReadDesc" },
  "config:write": { label: "tokenPermConfigWrite", desc: "tokenPermConfigWriteDesc" },
  "setup_history:read": { label: "tokenPermSetupHistoryRead", desc: "tokenPermSetupHistoryReadDesc" },
};

type ExpirySelectValue = TokenExpiryPreset | "custom";

export type IssuedTokenResult = {
  token: TokenDto;
  secret: string;
};

type IssuePayload = {
  name: string;
  permissions: TokenPermission[];
  expiresPreset?: TokenExpiryPreset;
  expiresAt?: string;
};

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatLocalDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${formatLocalDate(iso)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function toLocalDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseLocalDateEndOfDay(dateStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const local = new Date(year, month - 1, day, 23, 59, 0, 0);
  if (local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== day) return null;
  return local;
}

const CLOCK_BUFFER_MS = 2 * 60_000;

function addLocalDays(base: Date, deltaDays: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + deltaDays);
}

export function customDateBounds(now: number): { min: string; max: string; defaultDate: string } {
  const minThreshold = now + TOKEN_EXPIRY_MIN_MS + CLOCK_BUFFER_MS;
  const maxThreshold = now + TOKEN_EXPIRY_MAX_MS - CLOCK_BUFFER_MS;
  const today = new Date(now);
  let minDate = addLocalDays(today, 1);
  while (parseLocalDateEndOfDay(toLocalDateInput(minDate))!.getTime() < minThreshold) {
    minDate = addLocalDays(minDate, 1);
  }
  let maxDate = addLocalDays(today, 365);
  while (parseLocalDateEndOfDay(toLocalDateInput(maxDate))!.getTime() > maxThreshold) {
    maxDate = addLocalDays(maxDate, -1);
  }
  const defaultCandidate = addLocalDays(today, 30);
  const minStr = toLocalDateInput(minDate);
  const maxStr = toLocalDateInput(maxDate);
  const defaultStr = toLocalDateInput(defaultCandidate);
  const defaultDate = defaultStr < minStr ? minStr : defaultStr > maxStr ? maxStr : defaultStr;
  return { min: minStr, max: maxStr, defaultDate };
}

export function resolveCustomExpiryIso(dateStr: string, now: number): string | null {
  const endOfDay = parseLocalDateEndOfDay(dateStr);
  if (!endOfDay) return null;
  const delta = endOfDay.getTime() - now;
  if (delta < TOKEN_EXPIRY_MIN_MS || delta > TOKEN_EXPIRY_MAX_MS) return null;
  return endOfDay.toISOString();
}

export function effectiveTokenPermissions(token: TokenDto): TokenPermission[] {
  if (token.permissions == null && token.scope === "admin") return [...TOKEN_PERMISSIONS];
  return normalizeTokenPermissions(token.permissions ?? []);
}

export function effectiveTokenStatus(token: TokenDto, now = Date.now()) {
  return deriveTokenStatus({ revokedAt: token.revokedAt, expiresAt: token.expiresAt ?? null }, now);
}

export function TokensPanel({
  tokens,
  busy,
  creating,
  fineGrainedSupported,
  sessionWatchesSupported = true,
  onCancelCreate,
  onIssued,
  onRun,
}: {
  tokens: TokenDto[];
  busy: boolean;
  creating: boolean;
  fineGrainedSupported: boolean;
  sessionWatchesSupported?: boolean;
  onCancelCreate: () => void;
  onIssued: (issued: IssuedTokenResult) => void;
  onRun: (action: () => Promise<void>) => Promise<void>;
}) {
  const t = useTranslator();
  const now = Date.now();
  const visibleTokens = tokens.filter((token) => effectiveTokenStatus(token, now) !== "revoked");
  const activeCount = visibleTokens.filter((token) => effectiveTokenStatus(token, now) === "active").length;
  const expiredCount = visibleTokens.length - activeCount;

  return (
    <div className="stack token-panel-stack">
      {creating ? (
        <TokenCreateForm
          busy={busy}
          fineGrainedSupported={fineGrainedSupported}
          sessionWatchesSupported={sessionWatchesSupported}
          onCancel={onCancelCreate}
          onIssue={(payload) => onRun(async () => {
            const issued = await api.request<IssuedTokenResult>("/api/tokens", {
              method: "POST",
              body: JSON.stringify(payload),
            });
            onIssued(issued);
          })}
        />
      ) : null}

      <section className="panel stack token-list-panel">
        <div className="token-list-head">
          <h3>{t("tokenListTitle")}</h3>
          <span className="tiny num">
            {expiredCount > 0
              ? t("tokenListCountsMixed", activeCount, expiredCount)
              : t("tokenListCountsActiveOnly", activeCount)}
          </span>
        </div>
        {visibleTokens.length === 0 ? (
          <p className="muted">{t("noTokens")}</p>
        ) : (
          <div className="token-list">
            {visibleTokens.map((token) => (
              <TokenListRow
                key={token.id}
                token={token}
                now={now}
                busy={busy}
                onRevoke={() => onRun(async () => {
                  const expired = effectiveTokenStatus(token, Date.now()) === "expired";
                  await api.request(`/api/tokens/${token.id}`, { method: "DELETE" });
                  notify(message(expired ? "tokenRemoved" : "tokenRevoked"));
                })}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function TokenCreateForm({
  busy,
  fineGrainedSupported,
  sessionWatchesSupported,
  onCancel,
  onIssue,
}: {
  busy: boolean;
  fineGrainedSupported: boolean;
  sessionWatchesSupported: boolean;
  onCancel: () => void;
  onIssue: (payload: IssuePayload) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const id = useId();
  const [nameDraft, setNameDraft] = useState<string>();
  const name = nameDraft ?? t("tokenDefaultName");
  const [selected, setSelected] = useState<TokenPermission[]>(() => [...TOKEN_PRESETS.readonly]);
  const [expiryMode, setExpiryMode] = useState<ExpirySelectValue>("30d");
  const [nowRef, setNowRef] = useState(() => Date.now());
  const bounds = useMemo(() => customDateBounds(nowRef), [nowRef]);
  const [customDate, setCustomDate] = useState<string>(() => bounds.defaultDate);

  const visibleModules = useMemo(
    () => TOKEN_PERMISSION_MODULES.map((mod) => ({
      ...mod,
      permissions: sessionWatchesSupported ? mod.permissions : mod.permissions.filter((p) => p !== "session_watches:write"),
    })),
    [sessionWatchesSupported],
  );
  const availableCount = sessionWatchesSupported ? TOKEN_PERMISSIONS.length : TOKEN_PERMISSIONS.length - 1;
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const matchedPreset = useMemo(() => {
    if (sessionWatchesSupported) return matchTokenPreset(selected);
    const normalized = normalizeTokenPermissions(selected);
    for (const presetId of TOKEN_PRESET_IDS) {
      const preset = TOKEN_PRESETS[presetId].filter((perm) => perm !== "session_watches:write");
      if (preset.length === normalized.length && preset.every((perm, idx) => normalized[idx] === perm)) {
        return presetId;
      }
    }
    return null;
  }, [selected, sessionWatchesSupported]);
  const customExpiryIso = useMemo(
    () => (expiryMode === "custom" ? resolveCustomExpiryIso(customDate, nowRef) : null),
    [expiryMode, customDate, nowRef],
  );

  const previewExpiryText = useMemo(() => {
    if (expiryMode === "never" || expiryMode === "custom") return null;
    const target = new Date(nowRef + TOKEN_EXPIRY_PRESET_MS[expiryMode]).toISOString();
    return formatLocalDateTime(target);
  }, [expiryMode, nowRef]);

  const riskBanner = useMemo(() => {
    if (selected.length === 0) {
      return { tone: "danger" as const, role: "alert" as const, text: t("tokenRiskNone") };
    }
    const highRisk = selected.filter(isHighRiskPermission);
    const hasPrivilege = selected.some((perm) => PRIVILEGE_PERMS.has(perm));
    const listText = highRisk.map((perm) => t(PERMISSION_COPY[perm].label)).join(language === "zh-CN" ? "、" : ", ");
    if (hasPrivilege) {
      return {
        tone: "danger" as const,
        role: "status" as const,
        text: t(expiryMode === "never" ? "tokenRiskPrivilegeNever" : "tokenRiskPrivilege", highRisk.length, listText),
      };
    }
    if (highRisk.length > 0) {
      return {
        tone: "warning" as const,
        role: "status" as const,
        text: t(expiryMode === "never" ? "tokenRiskApprovalNever" : "tokenRiskApproval", highRisk.length, listText),
      };
    }
    const readonlyOnly = selected.every((perm) => READONLY_PERMS.has(perm));
    return {
      tone: "neutral" as const,
      role: "status" as const,
      text: t(readonlyOnly ? "tokenRiskReadonly" : "tokenRiskStandard", selected.length),
    };
  }, [selected, expiryMode, t, language]);

  function applyPreset(presetId: TokenPresetId) {
    const preset = TOKEN_PRESETS[presetId];
    setSelected(sessionWatchesSupported ? [...preset] : preset.filter((perm) => perm !== "session_watches:write"));
  }

  function togglePermission(permission: TokenPermission) {
    const lockedBy = lockedImpliedBy(selectedSet, permission);
    if (lockedBy) return;
    if (selectedSet.has(permission)) {
      setSelected((current) => current.filter((item) => item !== permission));
      return;
    }
    const implied = TOKEN_PERMISSION_IMPLIES[permission] ?? [];
    setSelected((current) => normalizeTokenPermissions([...current, permission, ...implied]));
  }

  const canSubmit = !busy
    && fineGrainedSupported
    && name.trim().length > 0
    && selected.length > 0
    && (expiryMode !== "custom" || customExpiryIso !== null);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    let verifiedCustomIso: string | null = null;
    if (expiryMode === "custom") {
      const submitNow = Date.now();
      verifiedCustomIso = resolveCustomExpiryIso(customDate, submitNow);
      if (verifiedCustomIso === null) {
        setNowRef(submitNow);
        return;
      }
    }
    const payload: IssuePayload = {
      name,
      permissions: normalizeTokenPermissions(selected),
      ...(expiryMode === "custom"
        ? { expiresAt: verifiedCustomIso! }
        : { expiresPreset: expiryMode }),
    };
    onIssue(payload);
  }

  const presetDescription = selected.length === 0
    ? t("tokenPresetEmptyDesc")
    : matchedPreset
      ? t(PRESET_LABELS[matchedPreset].desc)
      : t("tokenPresetCustomDesc");

  return (
    <section className="panel stack token-form-panel">
      <div className="token-form-head">
        <div>
          <h3>{t("tokenFormTitle")}</h3>
          <p className="tiny">{t("tokenFormSubtitle")}</p>
        </div>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{t("cancel")}</Button>
      </div>
      {!fineGrainedSupported ? (
        <p className="note bad" role="alert">{t("tokenFineGrainedUnsupported")}</p>
      ) : null}
      <form className="form-grid token-create-form" onSubmit={handleSubmit}>
        <fieldset className="form-grid token-form-fieldset" disabled={busy} aria-describedby={`${id}-risk`}>
          <div className={expiryMode === "custom" ? "token-form-top-grid has-custom-date" : "token-form-top-grid"}>
            <ConstraintField label={t("tokenName")} hint={t("tokenNameHint")}>
              <input
                type="text"
                autoFocus
                required
                maxLength={40}
                value={name}
                onChange={(event) => setNameDraft(event.target.value)}
              />
            </ConstraintField>
            <div className="token-expiry-field">
              <Field label={t("tokenExpiry")}>
                <Select
                  aria-label={t("tokenExpiry")}
                  value={expiryMode}
                  onChange={(event) => {
                    const nextMode = event.target.value as ExpirySelectValue;
                    setExpiryMode(nextMode);
                    if (nextMode === "custom") {
                      const freshNow = Date.now();
                      setNowRef(freshNow);
                      const freshBounds = customDateBounds(freshNow);
                      if (customDate < freshBounds.min || customDate > freshBounds.max) {
                        setCustomDate(freshBounds.defaultDate);
                      }
                    }
                  }}
                >
                  <option value="7d">{t("tokenExpiryPreset7d")}</option>
                  <option value="30d">{t("tokenExpiryPreset30d")}</option>
                  <option value="90d">{t("tokenExpiryPreset90d")}</option>
                  <option value="365d">{t("tokenExpiryPreset365d")}</option>
                  <option value="custom">{t("tokenExpiryPresetCustom")}</option>
                  <option value="never">{t("tokenExpiryPresetNever")}</option>
                </Select>
              </Field>
              {expiryMode === "never" ? (
                <p className="token-never-warn">{t("tokenExpiryNeverWarning")}</p>
              ) : expiryMode === "custom" ? (
                <p className="tiny">{t("tokenExpiryCustomHint")}</p>
              ) : previewExpiryText ? (
                <p className="tiny num">{t("tokenExpiryLocalHint", previewExpiryText)}</p>
              ) : null}
            </div>
            {expiryMode === "custom" ? (
              <div className="token-custom-date">
                <ConstraintField label={t("tokenExpiryDateLabel")} hint={t("tokenExpiryDateRangeHint")}>
                  <input
                    type="date"
                    required
                    min={bounds.min}
                    max={bounds.max}
                    value={customDate}
                    onChange={(event) => setCustomDate(event.target.value)}
                  />
                </ConstraintField>
                {customExpiryIso === null ? (
                  <p className="tiny token-field-error" role="alert">{t("tokenExpiryDateInvalid")}</p>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="token-matrix-section">
            <div className="token-matrix-head">
              <span className="token-matrix-label">{t("tokenPresetSectionLabel")}</span>
              <div className="token-matrix-count">
                {matchedPreset === null && selected.length > 0 ? (
                  <Badge tone="neutral">{t("tokenCustomBadge")}</Badge>
                ) : null}
                <span className="tiny num">{t("tokenSelectedCount", selected.length, availableCount)}</span>
              </div>
            </div>
            <div className="seg token-preset-seg" role="group" aria-label={t("tokenPresetSectionLabel")}>
              {TOKEN_PRESET_IDS.map((presetId) => (
                <button
                  key={presetId}
                  type="button"
                  aria-pressed={matchedPreset === presetId}
                  data-active={matchedPreset === presetId ? "1" : "0"}
                  onClick={() => applyPreset(presetId)}
                >
                  {t(PRESET_LABELS[presetId].label)}
                </button>
              ))}
            </div>
            <p className="tiny token-preset-desc">{presetDescription}</p>

            <div className="token-perm-matrix">
              {visibleModules.map((mod) => {
                const modSelected = mod.permissions.filter((perm) => selectedSet.has(perm)).length;
                return (
                  <div key={mod.id} className="token-perm-group">
                    <div className="token-perm-group-head">
                      <span>{t(MODULE_LABELS[mod.id])}</span>
                      <span className="tiny num">{modSelected} / {mod.permissions.length}</span>
                    </div>
                    {mod.permissions.map((perm) => {
                      const checked = selectedSet.has(perm);
                      const lockedBy = lockedImpliedBy(selectedSet, perm);
                      const copy = PERMISSION_COPY[perm];
                      const highRisk = isHighRiskPermission(perm);
                      return (
                        <label
                          key={perm}
                          className="token-perm-row"
                          data-checked={checked ? "1" : "0"}
                          data-locked={lockedBy ? "1" : "0"}
                        >
                          <div className="token-perm-primary">
                            <input
                              type="checkbox"
                              value={perm}
                              checked={checked}
                              aria-disabled={lockedBy ? "true" : undefined}
                              onChange={() => togglePermission(perm)}
                            />
                            <div className="token-perm-name-col">
                              <div className="token-perm-title-line">
                                <span className="token-perm-title">{t(copy.label)}</span>
                                <code className="mono token-perm-id">{perm}</code>
                                {highRisk ? <Badge tone="warning">{t("tokenHighRisk")}</Badge> : null}
                              </div>
                              {lockedBy ? (
                                <div className="token-perm-implied-line">
                                  <Badge tone="primary">{t("tokenAutoIncluded")}</Badge>
                                  <span className="tiny">{t("tokenAutoIncludedBy", lockedBy)}</span>
                                </div>
                              ) : null}
                            </div>
                          </div>
                          <div className="token-perm-desc-col">
                            <span className="tiny">{t(copy.desc)}</span>
                            {copy.note ? <span className="tiny token-perm-extra-note">{t(copy.note)}</span> : null}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>

          <div
            id={`${id}-risk`}
            className="token-risk-banner"
            data-tone={riskBanner.tone}
            role={riskBanner.role}
          >
            {riskBanner.text}
          </div>

          <div className="form-actions">
            <Button type="submit" disabled={!canSubmit}>{t("issueToken")}</Button>
            <Button type="button" variant="ghost" onClick={onCancel}>{t("cancel")}</Button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

function TokenListRow({
  token,
  now,
  busy,
  onRevoke,
}: {
  token: TokenDto;
  now: number;
  busy: boolean;
  onRevoke: () => void;
}) {
  const t = useTranslator();
  const status = effectiveTokenStatus(token, now);
  const expired = status === "expired";
  const expiringSoon = !expired && isTokenExpiringSoon(token.expiresAt, now);
  const permissions = effectiveTokenPermissions(token);
  const matchedPreset = matchTokenPreset(permissions);
  const highRiskCount = permissions.filter(isHighRiskPermission).length;
  const coveredModules = TOKEN_PERMISSION_MODULES.filter((mod) =>
    mod.permissions.some((perm) => permissions.includes(perm)),
  );
  const summaryLabel = matchedPreset
    ? `${t(PRESET_LABELS[matchedPreset].label)} · ${permissions.length}/${TOKEN_PERMISSIONS.length}`
    : `${t("tokenCustomBadge")} · ${permissions.length}/${TOKEN_PERMISSIONS.length}`;

  let expiryBadge: { tone: "danger" | "warning" | "neutral"; label: string };
  if (expired) {
    expiryBadge = { tone: "danger", label: t("tokenStatusExpired") };
  } else if (expiringSoon && token.expiresAt) {
    const remainingMs = Date.parse(token.expiresAt) - now;
    expiryBadge = {
      tone: "warning",
      label: remainingMs < DAY_MS ? t("tokenStatusExpiringSoon") : t("tokenStatusExpiringDays", Math.ceil(remainingMs / DAY_MS)),
    };
  } else if (token.expiresAt) {
    expiryBadge = { tone: "neutral", label: t("tokenStatusExpiresOn", formatLocalDate(token.expiresAt)) };
  } else {
    expiryBadge = { tone: "neutral", label: t("tokenStatusNeverExpires") };
  }

  return (
    <div className="token-row" data-expired={expired ? "1" : "0"}>
      <div className="token-row-top">
        <div className="token-row-head-left">
          <strong className={expired ? "token-row-name is-expired" : "token-row-name"}>{token.name}</strong>
          <span className="mono token-row-prefix">{token.tokenPrefix}…</span>
          <Badge tone={expiryBadge.tone} className="num">{expiryBadge.label}</Badge>
          <Badge tone="neutral" className="num">{summaryLabel}</Badge>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={t(expired ? "removeNamedToken" : "revokeNamedToken", token.name)}
          disabled={busy}
          onClick={onRevoke}
        >
          {t(expired ? "removeToken" : "revokeToken")}
        </Button>
      </div>

      <div className="tiny token-row-meta num">
        <span>{t("tokenMetaCreatedAt", formatLocalDate(token.createdAt))}</span>
        {token.expiresAt ? (
          <span>
            · {expired
              ? t("tokenMetaExpiredAt", formatLocalDate(token.expiresAt))
              : t("tokenMetaExpiresAt", formatLocalDate(token.expiresAt))}
          </span>
        ) : null}
        <span>
          · {highRiskCount > 0 ? t("tokenMetaHighRisk", highRiskCount) : t("tokenMetaNoHighRisk")}
        </span>
      </div>

      <Disclosure
        className="token-row-disclosure"
        summary={t("tokenGrantedDetails")}
        meta={t("tokenModulesCovered", coveredModules.length)}
      >
        <div className="token-detail-modules">
          {coveredModules.map((mod) => {
            const granted = mod.permissions.filter((perm) => permissions.includes(perm));
            return (
              <div key={mod.id} className="token-detail-module-row">
                <span className="token-detail-module-name">{t(MODULE_LABELS[mod.id])}</span>
                <div className="token-detail-perm-grid">
                  {granted.map((perm) => (
                    <div key={perm} className="token-detail-perm-item">
                      <span>{t(PERMISSION_COPY[perm].label)}</span>
                      <code className="mono">{perm}</code>
                      {isHighRiskPermission(perm) ? <Badge tone="warning">{t("tokenHighRisk")}</Badge> : null}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
          <p className="tiny token-detail-immutable">{t("tokenImmutableHint")}</p>
        </div>
      </Disclosure>
    </div>
  );
}

export function TokenSecretDialog({
  issued,
  onClose,
  returnFocusRef,
}: {
  issued: IssuedTokenResult | null;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslator();
  const permissions = issued ? effectiveTokenPermissions(issued.token) : [];
  const matchedPreset = issued ? matchTokenPreset(permissions) : null;
  const highRiskCount = permissions.filter(isHighRiskPermission).length;
  const presetLabel = matchedPreset ? t(PRESET_LABELS[matchedPreset].label) : t("tokenCustomBadge");
  const riskSummary = highRiskCount > 0 ? t("tokenMetaHighRisk", highRiskCount) : t("tokenMetaNoHighRisk");
  const orderedPermissions = TOKEN_PERMISSION_MODULES.flatMap((mod) =>
    mod.permissions.filter((perm) => permissions.includes(perm)),
  );

  return (
    <Dialog
      open={Boolean(issued)}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={t("tokenShownOnce")}
      description={t("tokenSaveHint")}
      className="hosts-dialog token-secret-dialog"
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        returnFocusRef.current?.focus();
      }}
    >
      {issued ? (
        <div className="stack token-secret-body">
          <p className="secret mono">{issued.secret}</p>
          <div className="token-secret-summary">
            <dl className="token-secret-meta">
              <div>
                <dt>{t("tokenName")}</dt>
                <dd><strong>{issued.token.name}</strong></dd>
              </div>
              <div>
                <dt>{t("tokenExpiry")}</dt>
                <dd className="token-secret-expiry-cell">
                  {issued.token.expiresAt ? (
                    <span className="num">{t("tokenDialogExpiresLocal", formatLocalDateTime(issued.token.expiresAt))}</span>
                  ) : (
                    <>
                      <Badge tone="neutral">{t("tokenStatusNeverExpires")}</Badge>
                      <span className="token-never-warn">{t("tokenDialogNeverRemind")}</span>
                    </>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("tokenDialogGranted")}</dt>
                <dd className="num">{t("tokenDialogSummary", presetLabel, permissions.length, riskSummary, TOKEN_PERMISSIONS.length)}</dd>
              </div>
            </dl>
            <div className="token-secret-perms">
              {orderedPermissions.map((perm) => (
                <div key={perm} className="token-secret-perm-item">
                  <span>{t(PERMISSION_COPY[perm].label)}</span>
                  <code className="mono">{perm}</code>
                  {isHighRiskPermission(perm) ? <Badge tone="warning">{t("tokenHighRisk")}</Badge> : null}
                </div>
              ))}
            </div>
          </div>
          <div className="form-actions">
            <Button type="button" onClick={() => { void copyText(issued.secret); }}>{t("tokenCopyButton")}</Button>
            <Button type="button" variant="ghost" onClick={onClose}>{t("closeDialog")}</Button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
