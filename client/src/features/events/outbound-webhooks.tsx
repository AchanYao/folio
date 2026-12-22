import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  OUTBOUND_WEBHOOK_MAX_COUNT,
  type OutboundWebhookDeliveriesResponseDto,
  type OutboundWebhookDeliveryDto,
  type OutboundWebhookDto,
  type OutboundWebhookListResponseDto,
  type OutboundWebhookSaveResponseDto,
  type OutboundWebhookTestResponseDto,
} from "@shared/dto/outbound-webhooks";
import type { ProjectDto } from "@shared/dto/task";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { copyText, notify, usePending } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import { projectOptionText } from "@/lib/project-label";
import {
  deliveryStatusKey,
  deliveryStatusTone,
  OutboundWebhookDeliveries,
} from "./outbound-webhooks-deliveries";
import {
  blankOutboundDraft,
  draftFromWebhook,
  eventCopyKeys,
  formatMaskedUrl,
  OutboundWebhookForm,
  type OutboundWebhookDraft,
} from "./outbound-webhooks-form";

type SecretReveal = {
  maskedUrl: string;
  secret: string;
};

export function OutboundWebhooksPanel({
  projects,
  authRequired,
  onOpenTask,
}: {
  projects: ProjectDto[];
  authRequired: boolean;
  onOpenTask: (id: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const op = usePending();
  const [webhooks, setWebhooks] = useState<OutboundWebhookDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [demoBlocked, setDemoBlocked] = useState(false);
  const [allowedOriginsCount, setAllowedOriginsCount] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<OutboundWebhookDeliveryDto[]>([]);
  const [loadingDeliveries, setLoadingDeliveries] = useState(false);
  const [editing, setEditing] = useState(false);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [draft, setDraft] = useState<OutboundWebhookDraft>(blankOutboundDraft());
  const [error, setError] = useState<DisplayText | null>(null);
  const [testing, setTesting] = useState(false);
  const [reveal, setReveal] = useState<SecretReveal | null>(null);
  const [confirmAction, setConfirmAction] = useState<"rotate" | "delete" | null>(null);
  const deliveriesReqRef = useRef(0);

  const selected = webhooks.find((item) => item.id === selectedId) ?? webhooks[0] ?? null;

  const loadList = useCallback(async () => {
    const data = await api.request<OutboundWebhookListResponseDto>("/api/outbound-webhooks");
    setWebhooks(data.webhooks);
    setDemoBlocked(data.demoBlocked);
    setAllowedOriginsCount(data.allowedOriginsCount);
    setLoaded(true);
    setLoadFailed(false);
    return data.webhooks;
  }, []);

  const loadDeliveries = useCallback(async (webhookId: string) => {
    const reqId = ++deliveriesReqRef.current;
    setLoadingDeliveries(true);
    try {
      const data = await api.request<OutboundWebhookDeliveriesResponseDto>(
        `/api/outbound-webhooks/${encodeURIComponent(webhookId)}/deliveries?limit=20`,
      );
      if (deliveriesReqRef.current !== reqId) return;
      setDeliveries(data.deliveries);
    } catch (err) {
      if (deliveriesReqRef.current !== reqId) return;
      throw err;
    } finally {
      if (deliveriesReqRef.current === reqId) setLoadingDeliveries(false);
    }
  }, []);

  useEffect(() => {
    loadList().catch((err: unknown) => {
      setLoadFailed(true);
      setError(errorText(err));
    });
  }, [loadList]);

  const selectedWebhookId = selected?.id;

  useEffect(() => {
    if (!selectedWebhookId) {
      deliveriesReqRef.current += 1;
      setDeliveries([]);
      setLoadingDeliveries(false);
      return;
    }
    setDeliveries([]);
    loadDeliveries(selectedWebhookId).catch((err: unknown) => setError(errorText(err)));
  }, [selectedWebhookId, loadDeliveries]);

  function projectLabel(projectId: string | null, projectDeleted: boolean): string {
    if (projectId === null) return t("outboundAllProjects");
    if (projectDeleted) return t("outboundProjectDeletedBadge");
    const found = projects.find((item) => item.id === projectId);
    return found ? projectOptionText(found.name, found.isDefault, t("defaultProjectMark")) : projectId;
  }

  function startCreate() {
    setDraft(blankOutboundDraft());
    setEditing(true);
    setMobileDetail(true);
    setError(null);
  }

  function startEdit(webhook: OutboundWebhookDto) {
    setSelectedId(webhook.id);
    setDraft(draftFromWebhook(webhook));
    setEditing(true);
    setMobileDetail(true);
    setError(null);
  }

  function selectSubscription(webhook: OutboundWebhookDto) {
    setSelectedId(webhook.id);
    setEditing(false);
    setMobileDetail(true);
    setError(null);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (draft.eventTypes.length === 0) {
      setError(message("outboundNeedOneEvent"));
      return;
    }
    if (!op.begin()) return;
    try {
      const isEdit = draft.id !== null;
      const body: Record<string, unknown> = {
        name: draft.name.trim(),
        eventTypes: draft.eventTypes,
        projectId: draft.projectId || null,
      };
      if (isEdit) {
        body.version = draft.version;
        if (draft.url.trim()) body.url = draft.url.trim();
        if (draft.signingSecret.trim()) body.signingSecret = draft.signingSecret.trim();
      } else {
        body.url = draft.url.trim();
        if (draft.signingSecret.trim()) body.signingSecret = draft.signingSecret.trim();
      }
      const previousSelectedId = selected?.id ?? null;
      const saved = isEdit
        ? await api.request<OutboundWebhookSaveResponseDto>(`/api/outbound-webhooks/${encodeURIComponent(draft.id!)}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          })
        : await api.request<OutboundWebhookSaveResponseDto>("/api/outbound-webhooks", {
            method: "POST",
            body: JSON.stringify(body),
          });
      setWebhooks((prev) =>
        isEdit
          ? prev.map((item) => (item.id === saved.webhook.id ? saved.webhook : item))
          : [saved.webhook, ...prev],
      );
      setLoaded(true);
      setSelectedId(saved.webhook.id);
      setEditing(false);
      setMobileDetail(true);
      if (saved.signingSecret) {
        setReveal({ maskedUrl: formatMaskedUrl(saved.webhook), secret: saved.signingSecret });
      } else {
        notify(message("outboundSavedToast"));
      }
      await loadList();
      if (saved.webhook.id === previousSelectedId) {
        await loadDeliveries(saved.webhook.id);
      }
    } catch (err) {
      setError(errorText(err));
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        try {
          const fresh = await loadList();
          if (err.status === 404 || (draft.id && !fresh.some((item) => item.id === draft.id))) {
            setEditing(false);
            setMobileDetail(false);
            setSelectedId(null);
          }
        } catch {
          /* keep original conflict/not-found error */
        }
      }
    } finally {
      op.end();
    }
  }

  async function confirmRotateSecret() {
    if (!draft.id || draft.version === null || !op.begin()) return;
    setError(null);
    try {
      const saved = await api.request<OutboundWebhookSaveResponseDto>(
        `/api/outbound-webhooks/${encodeURIComponent(draft.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ version: draft.version, rotateSecret: true }),
        },
      );
      setConfirmAction(null);
      setDraft(draftFromWebhook(saved.webhook));
      if (saved.signingSecret) {
        setReveal({ maskedUrl: formatMaskedUrl(saved.webhook), secret: saved.signingSecret });
      }
      await loadList();
    } catch (err) {
      setConfirmAction(null);
      setError(errorText(err));
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        try {
          const fresh = await loadList();
          const current = fresh.find((item) => item.id === draft.id);
          if (current) {
            setDraft(draftFromWebhook(current));
          } else {
            setEditing(false);
            setMobileDetail(false);
            setSelectedId(null);
          }
        } catch {
          /* keep original error */
        }
      }
    } finally {
      op.end();
    }
  }

  async function confirmDeleteSubscription() {
    if (!draft.id || !op.begin()) return;
    setError(null);
    const deletingId = draft.id;
    try {
      await api.request(`/api/outbound-webhooks/${encodeURIComponent(deletingId)}`, { method: "DELETE" });
      setConfirmAction(null);
      setWebhooks((prev) => prev.filter((item) => item.id !== deletingId));
      setEditing(false);
      setMobileDetail(false);
      if (selectedId === deletingId) setSelectedId(null);
      notify(message("outboundDeletedToast"));
      await loadList();
    } catch (err) {
      setConfirmAction(null);
      setError(errorText(err));
      if (err instanceof ApiError && err.status === 404) {
        setEditing(false);
        setMobileDetail(false);
        if (selectedId === deletingId) setSelectedId(null);
        void loadList().catch(() => undefined);
      }
    } finally {
      op.end();
    }
  }

  async function sendTest(webhook: OutboundWebhookDto) {
    if (demoBlocked || testing || !op.begin()) return;
    setTesting(true);
    setError(null);
    try {
      const { delivery } = await api.request<OutboundWebhookTestResponseDto>(
        `/api/outbound-webhooks/${encodeURIComponent(webhook.id)}/test`,
        { method: "POST" },
      );
      if (delivery.status === "delivered") {
        notify(message("outboundTestSuccessToast", delivery.responseStatus ?? 200, delivery.durationMs ?? 0));
      } else {
        notify(message("outboundTestFailedToast", delivery.errorSummary || t("outboundStatusFailed")));
      }
      await Promise.all([loadList(), loadDeliveries(webhook.id)]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setTesting(false);
      op.end();
    }
  }

  function listBadge(webhook: OutboundWebhookDto): { tone: "success" | "warning" | "primary" | "danger" | "neutral"; text: string } | null {
    if (webhook.projectDeleted) {
      return { tone: "warning", text: t("outboundProjectDeletedBadge") };
    }
    if (webhook.lastDelivery) {
      return {
        tone: deliveryStatusTone(webhook.lastDelivery.status),
        text: t(deliveryStatusKey(webhook.lastDelivery.status)),
      };
    }
    if (webhook.droppedCount > 0) {
      return { tone: "danger", text: t("outboundStatusFailed") };
    }
    return null;
  }

  const showEmptyWorkspace = loaded && webhooks.length === 0 && !editing;
  const activeDetailId = editing ? draft.id : selected?.id ?? null;

  return (
    <div className="stack outbound-workspace">
      <p className="tiny outbound-subtitle">
        {allowedOriginsCount > 0
          ? t("outboundSubtitleWithAllowlist", allowedOriginsCount)
          : t("outboundSubtitle")}
      </p>

      {!authRequired ? (
        <p className="note" role="status">{t("outboundNoPassphraseWarn")}</p>
      ) : null}
      {demoBlocked ? (
        <p className="note" role="status">{t("outboundDemoBlockedWarn")}</p>
      ) : null}
      {error ? (
        <div className="note bad outbound-error-banner" role="alert">
          <span>{display(error, language)}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={op.pending}
            onClick={() => {
              setError(null);
              void loadList()
                .then((fresh) => {
                  if (editing && draft.id) {
                    const current = fresh.find((item) => item.id === draft.id);
                    if (current) {
                      setDraft(draftFromWebhook(current));
                    } else {
                      setEditing(false);
                      setMobileDetail(false);
                      setSelectedId(null);
                    }
                  }
                })
                .catch((err: unknown) => {
                  setLoadFailed(true);
                  setError(errorText(err));
                });
            }}
          >
            {t("outboundRetryLoad")}
          </Button>
        </div>
      ) : null}

      {!loaded && !editing ? (
        loadFailed ? null : (
          <section className="panel">
            <p className="tiny">{t("outboundLoading")}</p>
          </section>
        )
      ) : showEmptyWorkspace ? (
        <section className="panel">
          <div className="empty">
            <h2>{t("outboundEmptyTitle")}</h2>
            <p>{t("outboundEmptyBody")}</p>
            <Button type="button" onClick={startCreate}>{t("outboundNewSubscription")}</Button>
          </div>
        </section>
      ) : (
        <div className="outbound-shell" data-mobile-detail={mobileDetail ? "1" : "0"}>
          <div className="outbound-mobile-back-bar">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setMobileDetail(false);
                setEditing(false);
                setError(null);
              }}
            >
              {`← ${t("outboundBackToList")}`}
            </Button>
          </div>

          <div className="master outbound-master">
            <section className="panel outbound-list-panel">
              <div className="pool-head">
                <h3 className="num">{t("outboundSubscriptionsCount", webhooks.length, OUTBOUND_WEBHOOK_MAX_COUNT)}</h3>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={op.pending || webhooks.length >= OUTBOUND_WEBHOOK_MAX_COUNT}
                  onClick={startCreate}
                >
                  {t("outboundNewShort")}
                </Button>
              </div>

              {webhooks.map((item) => {
                const badge = listBadge(item);
                const subMeta = item.projectDeleted
                  ? `${t("outboundProjectDeletedListHint")} · ${t("outboundEventCount", item.eventTypes.length)}`
                  : `${projectLabel(item.projectId, item.projectDeleted)} · ${t("outboundEventCount", item.eventTypes.length)}${
                      item.lastDelivery?.status === "retrying"
                        ? ` · ${t("outboundAttemptShort", item.lastDelivery.attemptCount, item.lastDelivery.maxAttempts)}`
                        : item.lastDelivery?.lastAttemptAt
                          ? ` · ${formatWhen(item.lastDelivery.lastAttemptAt, language)}`
                          : ""
                    }`;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="row-link outbound-row"
                    disabled={op.pending}
                    data-active={activeDetailId === item.id}
                    onClick={() => selectSubscription(item)}
                  >
                    <div className="chips">
                      <strong>{item.name}</strong>
                      {badge ? <Badge tone={badge.tone}>{badge.text}</Badge> : null}
                    </div>
                    <div className="tiny mono outbound-url-preview">{formatMaskedUrl(item)}</div>
                    <div className="tiny num">{subMeta}</div>
                  </button>
                );
              })}
            </section>

            <section className="panel outbound-detail-panel">
              {editing ? (
                <OutboundWebhookForm
                  key={draft.id ?? "new"}
                  draft={draft}
                  projects={projects}
                  pending={op.pending}
                  onChange={setDraft}
                  onSubmit={save}
                  onCancel={() => {
                    setEditing(false);
                    setError(null);
                    if (webhooks.length === 0 || draft.id === null) setMobileDetail(false);
                    void loadList().catch(() => undefined);
                  }}
                  onRequestRotate={() => setConfirmAction("rotate")}
                  onRequestDelete={() => setConfirmAction("delete")}
                />
              ) : selected ? (
                <div className="section outbound-readonly-detail">
                  <div className="pool-head">
                    <strong>{selected.name}</strong>
                    <div className="outbound-detail-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={op.pending || testing || demoBlocked}
                        onClick={() => void sendTest(selected)}
                      >
                        {testing
                          ? t("outboundTesting")
                          : demoBlocked
                            ? t("outboundTestDemoDisabled")
                            : t("outboundTestSend")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={op.pending}
                        onClick={() => startEdit(selected)}
                      >
                        {t("outboundEdit")}
                      </Button>
                    </div>
                  </div>

                  {selected.projectDeleted ? (
                    <p className="note" role="status">{t("outboundProjectDeletedNotice")}</p>
                  ) : null}
                  {selected.droppedCount > 0 ? (
                    <p className="note bad" role="status">{t("outboundDroppedNotice", selected.droppedCount)}</p>
                  ) : null}

                  <dl className="read-values outbound-meta-grid">
                    <div>
                      <dt>{t("outboundTargetUrlLabel")}</dt>
                      <dd className="break">
                        <span className="mono">{formatMaskedUrl(selected)}</span>
                        {selected.hasUrlPathOrQuery ? (
                          <span className="tiny outbound-inline-hint">{t("outboundUrlEncryptedHint")}</span>
                        ) : null}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("outboundProjectScopeLabel")}</dt>
                      <dd>{projectLabel(selected.projectId, selected.projectDeleted)}</dd>
                    </div>
                    <div>
                      <dt>{t("outboundSigningCredLabel")}</dt>
                      <dd>{selected.hasSigningSecret ? t("outboundSigningConfigured") : t("outboundSigningMissing")}</dd>
                    </div>
                    <div>
                      <dt>{t("outboundLastDeliveryLabel")}</dt>
                      <dd className="outbound-last-delivery-cell num">
                        {selected.lastDelivery ? (
                          <>
                            <Badge tone={deliveryStatusTone(selected.lastDelivery.status)}>
                              {t(deliveryStatusKey(selected.lastDelivery.status))}
                            </Badge>
                            <span>
                              {selected.lastDelivery.responseStatus !== null
                                ? `HTTP ${selected.lastDelivery.responseStatus}`
                                : selected.lastDelivery.errorSummary || "—"}
                              {selected.lastDelivery.durationMs !== null
                                ? ` · ${selected.lastDelivery.durationMs.toLocaleString("en-US")} ms`
                                : ""}
                              {selected.lastDelivery.lastAttemptAt
                                ? ` · ${formatWhen(selected.lastDelivery.lastAttemptAt, language)}`
                                : ""}
                            </span>
                          </>
                        ) : (
                          <span className="muted">{t("outboundNoDeliveryYet")}</span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  <div className="outbound-subscribed-events">
                    <span className="field-label">{t("outboundSubscribedEvents", selected.eventTypes.length)}</span>
                    <div className="chips">
                      {selected.eventTypes.map((eventType) => (
                        <Badge key={eventType} tone="neutral">
                          <span>{t(eventCopyKeys(eventType).title)}</span>
                          <span className="mono">{` · ${eventType}`}</span>
                        </Badge>
                      ))}
                    </div>
                  </div>

                  <Disclosure
                    summary={t("outboundVerifyGuideTitle")}
                    meta="schemaVersion: 1 · HMAC-SHA256"
                  >
                    <div className="outbound-verify-guide">
                      <p className="tiny">{t("outboundVerifyGuideIntro")}</p>
                      <dl className="outbound-headers-list">
                        <div>
                          <dt className="mono">X-Folio-Event</dt>
                          <dd className="tiny">{t("outboundHeaderEventDesc")}</dd>
                        </div>
                        <div>
                          <dt className="mono">X-Folio-Delivery</dt>
                          <dd className="tiny">{t("outboundHeaderDeliveryDesc")}</dd>
                        </div>
                        <div>
                          <dt className="mono">X-Folio-Timestamp</dt>
                          <dd className="tiny">{t("outboundHeaderTimestampDesc")}</dd>
                        </div>
                        <div>
                          <dt className="mono">X-Folio-Signature-256</dt>
                          <dd className="tiny mono">{t("outboundHeaderSignatureDesc")}</dd>
                        </div>
                      </dl>
                    </div>
                  </Disclosure>
                </div>
              ) : null}
            </section>
          </div>

          {selected && !editing ? (
            <OutboundWebhookDeliveries
              webhookName={selected.name}
              deliveries={deliveries}
              loading={loadingDeliveries}
              onRefresh={() => {
                void loadDeliveries(selected.id).catch((err: unknown) => setError(errorText(err)));
              }}
              onOpenTask={onOpenTask}
            />
          ) : null}
        </div>
      )}

      <Dialog
        open={reveal !== null}
        onOpenChange={(open) => { if (!open) setReveal(null); }}
        title={t("outboundSecretOnceTitle")}
        description={t("outboundSecretOnceBody")}
      >
        {reveal ? (
          <div className="stack">
            <p className="tiny break">
              <span>{t("outboundSecretPreviewLabel")}</span>
              <span className="mono">{reveal.maskedUrl}</span>
            </p>
            <pre className="secret mono">{reveal.secret}</pre>
            <div className="detail-actions">
              <Button type="button" onClick={() => void copyText(reveal.secret)}>
                {t("outboundCopySecret")}
              </Button>
              <Button type="button" variant="outline" onClick={() => setReveal(null)}>
                {t("outboundSecretAck")}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={confirmAction === "rotate"}
        onOpenChange={(open) => { if (!open && !op.pending) setConfirmAction(null); }}
        title={t("outboundRotateConfirmTitle", draft.name)}
        description={t("outboundRotateConfirmBody")}
      >
        <div className="detail-actions">
          <Button type="button" variant="outline" disabled={op.pending} onClick={() => setConfirmAction(null)}>
            {t("cancel")}
          </Button>
          <Button type="button" disabled={op.pending} onClick={() => void confirmRotateSecret()}>
            {op.pending ? t("eventWorking") : t("outboundRotateConfirmAction")}
          </Button>
        </div>
      </Dialog>

      <Dialog
        open={confirmAction === "delete"}
        onOpenChange={(open) => { if (!open && !op.pending) setConfirmAction(null); }}
        title={t("outboundDeleteConfirmTitle", draft.name)}
        description={t("outboundDeleteConfirmBody")}
      >
        <div className="detail-actions">
          <Button type="button" variant="outline" disabled={op.pending} onClick={() => setConfirmAction(null)}>
            {t("cancel")}
          </Button>
          <Button type="button" variant="danger" disabled={op.pending} onClick={() => void confirmDeleteSubscription()}>
            {op.pending ? t("eventWorking") : t("outboundDeleteConfirmAction")}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
