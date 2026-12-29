import {
  OUTBOUND_WEBHOOK_ACTIVE_QUEUE_LIMIT,
  OUTBOUND_WEBHOOK_MAX_COUNT,
  OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
  type OutboundWebhookDeliveryDto,
  type OutboundWebhookEnvelopeV1,
  type OutboundWebhookEventType,
  type OutboundWebhookListResponseDto,
  type OutboundWebhookSaveResponseDto,
} from "@shared/dto/outbound-webhooks.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import {
  createOutboundWebhookSender,
  type OutboundWebhookLookup,
  type OutboundWebhookSecurityPolicy,
  type OutboundWebhookSender,
} from "../outbound-webhook-sender.js";
import type { ConnectionSecrets } from "../secrets.js";
import type { FolioStore } from "../store/index.js";
import type { OutboundWebhookDeliveryRow, OutboundWebhookRow } from "../store/outbound-webhooks.js";
import {
  buildOutboundEventEnvelope,
  generateSigningSecret,
  parseExpectedVersion,
  parseOptionalSigningSecret,
  parseRotateSecret,
  parseStoredEventTypes,
  parseWebhookEventTypes,
  parseWebhookName,
  parseWebhookProjectId,
  parseWebhookUrl,
  presentDelivery,
  presentOutboundWebhook,
  sanitizeErrorSummary,
  VALID_OUTBOUND_EVENT_SET,
} from "./outbound-webhooks-payload.js";
import { redactEventPayload } from "../store/task-events.js";

export const OUTBOUND_WEBHOOK_CURSOR_SETTING = "outbound_webhook_last_enqueued_seq";

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;

export type OutboundWebhookDispatcherOptions = {
  store: FolioStore;
  secrets: ConnectionSecrets;
  demo: boolean;
  policy: OutboundWebhookSecurityPolicy;
  knownSecrets?: () => readonly string[];
  sender?: OutboundWebhookSender;
  lookup?: OutboundWebhookLookup;
  timeoutMs?: number;
  leaseMs?: number;
  retryDelaysMs?: readonly number[];
  maxConcurrency?: number;
  activeQueueLimit?: number;
  now?: () => Date;
};

export class OutboundWebhookDispatcher {
  private readonly store: FolioStore;
  private readonly secrets: ConnectionSecrets;
  private readonly demo: boolean;
  private readonly policy: OutboundWebhookSecurityPolicy;
  private readonly selfPorts: number[];
  private readonly knownSecrets: () => readonly string[];
  private readonly sender: OutboundWebhookSender;
  private readonly leaseMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly maxConcurrency: number;
  private readonly activeQueueLimit: number;
  private readonly clock: () => Date;

  private readonly activeWebhookIds = new Set<string>();
  private readonly inFlightControllers = new Set<AbortController>();
  private readonly inFlightTasks = new Set<Promise<void>>();
  private readonly inFlightTestTasks = new Set<Promise<void>>();
  private roundRobinCursor: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeCommit: (() => void) | null = null;
  private closing = false;
  private started = false;

  constructor(options: OutboundWebhookDispatcherOptions) {
    this.store = options.store;
    this.secrets = options.secrets;
    this.demo = options.demo;
    this.selfPorts = [...options.policy.selfPorts];
    this.policy = { ...options.policy, selfPorts: this.selfPorts };
    this.knownSecrets = options.knownSecrets ?? (() => this.secrets.allValues());
    this.sender = options.sender ?? createOutboundWebhookSender({
      policy: this.policy,
      lookup: options.lookup,
      timeoutMs: options.timeoutMs,
    });
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    this.activeQueueLimit = options.activeQueueLimit ?? OUTBOUND_WEBHOOK_ACTIVE_QUEUE_LIMIT;
    this.clock = options.now ?? (() => new Date());

    this.ensureCursorInitialized();
    if (!this.demo) {
      this.unsubscribeCommit = this.store.onCommit((batch) => {
        if (this.closing) return;
        if (batch.events.some((event) => VALID_OUTBOUND_EVENT_SET.has(event.type))) {
          this.enqueuePendingEvents();
          this.pump();
        }
      });
    }
  }

  start(): void {
    if (this.closing || this.started) return;
    this.started = true;
    this.ensureCursorInitialized();
    if (this.demo) return;
    this.enqueuePendingEvents();
    this.pump();
    this.armTimer();
  }

  registerSelfPort(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    if (!this.selfPorts.includes(port)) {
      this.selfPorts.push(port);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    this.unsubscribeCommit?.();
    this.unsubscribeCommit = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const controller of this.inFlightControllers) {
      controller.abort();
    }
    await Promise.allSettled([...this.inFlightTasks, ...this.inFlightTestTasks]);
  }

  /** Flushes pending enqueue and waits for currently due deliveries (for tests). */
  async drainOnce(): Promise<void> {
    if (this.demo || this.closing) return;
    this.enqueuePendingEvents();
    this.pump();
    await Promise.allSettled([...this.inFlightTasks]);
  }

  listWebhooks(): OutboundWebhookListResponseDto {
    const rows = this.store.outboundWebhooks.listWebhooks();
    const projectIds = rows.map((row) => row.project_id).filter((id): id is string => id !== null);
    const existingProjects = this.store.outboundWebhooks.existingProjectIds(projectIds);
    const latest = this.store.outboundWebhooks.getLatestDeliveryByWebhookIds(rows.map((row) => row.id));
    return {
      webhooks: rows.map((row) =>
        presentOutboundWebhook(
          row,
          existingProjects,
          latest.get(row.id) ?? null,
          this.secrets.hasOutboundWebhookSecret(row.id),
        ),
      ),
      demoBlocked: this.demo,
      allowedOriginsCount: this.policy.allowedOrigins.length,
    };
  }

  listDeliveries(webhookId: string, limit: number): OutboundWebhookDeliveryDto[] {
    const existing = this.store.outboundWebhooks.getWebhook(webhookId);
    if (!existing) throw httpError(404, "not_found", "outbound_webhook.not_found");
    return this.store.outboundWebhooks.listDeliveries(webhookId, limit).map(presentDelivery);
  }

  createWebhook(body: Record<string, unknown>): OutboundWebhookSaveResponseDto {
    if (Object.hasOwn(body, "enabled")) {
      throw httpError(400, "bad_field", "outbound_webhook.enabled_unsupported");
    }
    const name = parseWebhookName(body.name);
    const validatedUrl = parseWebhookUrl(body.url, this.policy);
    const eventTypes = parseWebhookEventTypes(body.eventTypes);
    const projectId = parseWebhookProjectId(body.projectId, this.store);
    const signingSecret = parseOptionalSigningSecret(body.signingSecret) ?? generateSigningSecret();
    const nowIso = this.clock().toISOString();
    const id = newId("whk");

    let created: OutboundWebhookRow;
    let wroteSecrets = false;
    try {
      created = this.store.transaction(() => {
        if (this.store.outboundWebhooks.countWebhooks() >= OUTBOUND_WEBHOOK_MAX_COUNT) {
          throw httpError(400, "webhook_limit", "outbound_webhook.limit");
        }
        const maxSeq = this.store.workflow.maxTaskEventSeq();
        const row: OutboundWebhookRow = {
          id,
          name,
          url_origin: validatedUrl.urlOrigin,
          has_url_path_or_query: validatedUrl.hasUrlPathOrQuery ? 1 : 0,
          event_types_json: JSON.stringify(eventTypes),
          project_id: projectId,
          activated_after_seq: maxSeq,
          config_generation: 1,
          version: 0,
          dropped_count: 0,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.store.outboundWebhooks.insertWebhook(row);
        this.secrets.setOutboundWebhook(id, { url: validatedUrl.url, signingSecret });
        wroteSecrets = true;
        return row;
      });
    } catch (error) {
      if (wroteSecrets) {
        try {
          this.secrets.deleteOutboundWebhook(id);
        } catch {
          /* preserve original error */
        }
      }
      throw error;
    }

    const existingProjects = projectId ? new Set([projectId]) : new Set<string>();
    return {
      webhook: presentOutboundWebhook(created, existingProjects, null, true),
      signingSecret,
    };
  }

  updateWebhook(id: string, body: Record<string, unknown>): OutboundWebhookSaveResponseDto {
    if (Object.hasOwn(body, "enabled")) {
      throw httpError(400, "bad_field", "outbound_webhook.enabled_unsupported");
    }
    const version = parseExpectedVersion(body.version);
    const rotateSecret = parseRotateSecret(body.rotateSecret);
    const explicitSecret = body.signingSecret === undefined || body.signingSecret === ""
      ? undefined
      : parseOptionalSigningSecret(body.signingSecret);
    const nextName = body.name !== undefined ? parseWebhookName(body.name) : undefined;
    const nextUrl = body.url !== undefined && body.url !== "" ? parseWebhookUrl(body.url, this.policy) : undefined;
    const nextEvents = body.eventTypes !== undefined ? parseWebhookEventTypes(body.eventTypes) : undefined;
    const hasProjectField = Object.hasOwn(body, "projectId");
    const nowIso = this.clock().toISOString();

    let nextSecret: string | undefined;
    if (explicitSecret !== undefined) {
      nextSecret = explicitSecret;
    } else if (rotateSecret) {
      nextSecret = generateSigningSecret();
    }
    const previousUrl = this.secrets.getOutboundWebhookUrl(id);
    const previousSecret = this.secrets.getOutboundWebhookSigningSecret(id);
    let wroteSecrets = false;
    let updatedRow: OutboundWebhookRow | null = null;

    try {
      this.store.transaction(() => {
        const current = this.store.outboundWebhooks.getWebhook(id);
        if (!current) throw httpError(404, "not_found", "outbound_webhook.not_found");
        if (current.version !== version) throw httpError(409, "conflict", "outbound_webhook.conflict");

        let resolvedProjectId = current.project_id;
        let projectChanged = false;
        if (hasProjectField) {
          const rawProjectId = body.projectId;
          if (rawProjectId === null || rawProjectId === "") {
            resolvedProjectId = null;
            projectChanged = current.project_id !== null;
          } else if (typeof rawProjectId === "string") {
            const trimmed = rawProjectId.trim();
            if (!trimmed) {
              resolvedProjectId = null;
              projectChanged = current.project_id !== null;
            } else if (trimmed === current.project_id) {
              resolvedProjectId = current.project_id;
              projectChanged = false;
            } else {
              if (!this.store.tasks.getProject(trimmed)) {
                throw httpError(400, "bad_field", "outbound_webhook.project_missing");
              }
              resolvedProjectId = trimmed;
              projectChanged = true;
            }
          } else {
            throw httpError(400, "bad_field", "outbound_webhook.project_missing");
          }
        }

        const urlChanged = nextUrl !== undefined;
        const bumpGeneration = urlChanged || projectChanged;
        const activatedAfterSeq = projectChanged
          ? this.store.workflow.maxTaskEventSeq()
          : current.activated_after_seq;

        const status = this.store.outboundWebhooks.updateWebhookOptimistic(
          id,
          version,
          {
            name: nextName ?? current.name,
            url_origin: nextUrl ? nextUrl.urlOrigin : current.url_origin,
            has_url_path_or_query: nextUrl ? (nextUrl.hasUrlPathOrQuery ? 1 : 0) : current.has_url_path_or_query,
            event_types_json: nextEvents ? JSON.stringify(nextEvents) : current.event_types_json,
            project_id: resolvedProjectId,
            activated_after_seq: activatedAfterSeq,
            updated_at: nowIso,
          },
          {
            bumpGeneration,
            cancelReason: projectChanged ? "Project scope changed" : "Target URL changed",
          },
        );
        if (status === "not_found") throw httpError(404, "not_found", "outbound_webhook.not_found");
        if (status === "conflict") throw httpError(409, "conflict", "outbound_webhook.conflict");
        if (nextUrl || nextSecret !== undefined) {
          this.secrets.setOutboundWebhook(id, {
            ...(nextUrl ? { url: nextUrl.url } : {}),
            ...(nextSecret !== undefined ? { signingSecret: nextSecret } : {}),
          });
          wroteSecrets = true;
        }
        updatedRow = this.store.outboundWebhooks.getWebhook(id);
      });
    } catch (error) {
      if (wroteSecrets) {
        try {
          this.secrets.setOutboundWebhook(id, {
            url: previousUrl ?? null,
            signingSecret: previousSecret ?? null,
          });
        } catch {
          /* preserve original error */
        }
      }
      throw error;
    }

    if (!updatedRow) throw httpError(404, "not_found", "outbound_webhook.not_found");
    const row = updatedRow as OutboundWebhookRow;
    const existingProjects = row.project_id
      ? this.store.outboundWebhooks.existingProjectIds([row.project_id])
      : new Set<string>();
    const latest = this.store.outboundWebhooks.getLatestDeliveryByWebhookIds([row.id]).get(row.id) ?? null;
    return {
      webhook: presentOutboundWebhook(row, existingProjects, latest, this.secrets.hasOutboundWebhookSecret(row.id)),
      ...(nextSecret !== undefined ? { signingSecret: nextSecret } : {}),
    };
  }

  deleteWebhook(id: string): void {
    const previousUrl = this.secrets.getOutboundWebhookUrl(id);
    const previousSecret = this.secrets.getOutboundWebhookSigningSecret(id);
    let deletedSecrets = false;
    try {
      this.store.transaction(() => {
        const deleted = this.store.outboundWebhooks.deleteWebhook(id);
        if (!deleted) throw httpError(404, "not_found", "outbound_webhook.not_found");
        this.secrets.deleteOutboundWebhook(id);
        deletedSecrets = true;
      });
    } catch (error) {
      if (deletedSecrets && (previousUrl || previousSecret)) {
        try {
          this.secrets.setOutboundWebhook(id, {
            url: previousUrl ?? null,
            signingSecret: previousSecret ?? null,
          });
        } catch {
          /* preserve original error */
        }
      }
      throw error;
    }
  }

  async sendTestDelivery(id: string): Promise<OutboundWebhookDeliveryDto> {
    if (this.demo) {
      throw httpError(403, "demo_outbound_disabled", "outbound_webhook.demo_disabled");
    }
    const sub = this.store.outboundWebhooks.getWebhook(id);
    if (!sub) throw httpError(404, "not_found", "outbound_webhook.not_found");

    const now = this.clock();
    const nowIso = now.toISOString();
    const deliveryId = newId("whd");
    const envelope: OutboundWebhookEnvelopeV1 = {
      schemaVersion: 1,
      deliveryId,
      eventId: null,
      eventSeq: null,
      eventType: OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
      occurredAt: nowIso,
      subscription: { id: sub.id, name: sub.name },
      task: null,
      data: { test: true },
      summary: "Test webhook delivery from Folio",
    };
    const payloadJson = JSON.stringify(redactEventPayload(envelope as unknown as Record<string, unknown>, this.knownSecrets()));

    const url = this.secrets.getOutboundWebhookUrl(sub.id);
    if (!url) {
      return presentDelivery(this.store.outboundWebhooks.insertCompletedTestDelivery({
        id: deliveryId, webhookId: sub.id, configGeneration: sub.config_generation,
        status: "failed", attemptCount: 1, responseStatus: null, durationMs: 0,
        errorSummary: "missing_url", payloadJson, nowIso,
      }));
    }
    const signingSecret = this.secrets.getOutboundWebhookSigningSecret(sub.id);
    if (!signingSecret) {
      return presentDelivery(this.store.outboundWebhooks.insertCompletedTestDelivery({
        id: deliveryId, webhookId: sub.id, configGeneration: sub.config_generation,
        status: "failed", attemptCount: 1, responseStatus: null, durationMs: 0,
        errorSummary: "missing_secret", payloadJson, nowIso,
      }));
    }

    const controller = new AbortController();
    this.inFlightControllers.add(controller);
    const runTest = async (): Promise<OutboundWebhookDeliveryDto> => {
      try {
        const result = await this.sender({
          url,
          signingSecret,
          eventType: OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
          deliveryId,
          timestampSeconds: Math.floor(now.getTime() / 1000),
          bodyBytes: Buffer.from(payloadJson, "utf8"),
          signal: controller.signal,
        });
        const finishIso = this.clock().toISOString();
        const errorSummary = result.ok ? null : sanitizeErrorSummary(result.errorSummary, this.knownSecrets());
        if (this.closing) {
          return {
            id: deliveryId,
            webhookId: sub.id,
            eventSeq: null,
            eventId: null,
            eventType: OUTBOUND_WEBHOOK_TEST_EVENT_TYPE,
            taskId: null,
            status: result.ok ? "delivered" : "failed",
            attemptCount: 1,
            maxAttempts: 1,
            nextAttemptAt: null,
            lastAttemptAt: finishIso,
            responseStatus: result.status,
            durationMs: result.durationMs,
            errorSummary,
            createdAt: finishIso,
            updatedAt: finishIso,
          };
        }
        const saved = this.store.transaction(() => {
          const current = this.store.outboundWebhooks.getWebhook(sub.id);
          if (!current) throw httpError(404, "not_found", "outbound_webhook.not_found");
          return this.store.outboundWebhooks.insertCompletedTestDelivery({
            id: deliveryId,
            webhookId: sub.id,
            configGeneration: current.config_generation,
            status: result.ok ? "delivered" : "failed",
            attemptCount: 1,
            responseStatus: result.status,
            durationMs: result.durationMs,
            errorSummary,
            payloadJson,
            nowIso: finishIso,
          });
        });
        return presentDelivery(saved);
      } finally {
        this.inFlightControllers.delete(controller);
      }
    };
    const tracked = runTest();
    const drainToken = tracked.then(() => undefined, () => undefined);
    this.inFlightTestTasks.add(drainToken);
    try {
      return await tracked;
    } finally {
      this.inFlightTestTasks.delete(drainToken);
    }
  }

  enqueuePendingEvents(): number {
    if (this.demo || this.closing) return 0;
    let totalEnqueued = 0;
    while (true) {
      const batch = this.store.transaction(() => {
        const cursor = this.readOrInitCursorInTx();
        const page = this.store.workflow.listTaskEvents({ afterSeq: cursor, limit: 200 });
        if (page.events.length === 0) return { count: 0, hasMore: false };
        const webhooks = this.store.outboundWebhooks.listWebhooks();
        const projectIds = webhooks.map((row) => row.project_id).filter((id): id is string => id !== null);
        const existingProjects = this.store.outboundWebhooks.existingProjectIds(projectIds);
        const nowIso = this.clock().toISOString();
        const secrets = this.knownSecrets();
        let enqueued = 0;

        for (const event of page.events) {
          if (!VALID_OUTBOUND_EVENT_SET.has(event.type)) continue;
          const eventType = event.type as OutboundWebhookEventType;
          for (const sub of webhooks) {
            if (event.seq <= sub.activated_after_seq) continue;
            if (!parseStoredEventTypes(sub.event_types_json).includes(eventType)) continue;
            if (sub.project_id !== null && (!existingProjects.has(sub.project_id) || event.projectId !== sub.project_id)) {
              continue;
            }
            const deliveryId = newId("whd");
            const envelope = buildOutboundEventEnvelope(this.store, deliveryId, sub, event, eventType, secrets);
            const outcome = this.store.outboundWebhooks.enqueueEventDelivery({
              deliveryId,
              webhookId: sub.id,
              configGeneration: sub.config_generation,
              eventSeq: event.seq,
              eventId: event.id,
              eventType,
              taskId: event.taskId,
              payloadJson: JSON.stringify(envelope),
              nowIso,
              activeLimit: this.activeQueueLimit,
            });
            if (outcome.enqueued) enqueued += 1;
          }
        }
        this.store.settings.setSetting(OUTBOUND_WEBHOOK_CURSOR_SETTING, String(page.nextAfterSeq));
        return { count: enqueued, hasMore: page.hasMore };
      });
      totalEnqueued += batch.count;
      if (!batch.hasMore) break;
    }
    return totalEnqueued;
  }

  pump(): void {
    if (this.demo || this.closing) return;
    const available = this.maxConcurrency - this.inFlightTasks.size;
    if (available <= 0) return;

    const now = this.clock();
    const nowIso = now.toISOString();
    const leaseUntilIso = new Date(now.getTime() + this.leaseMs).toISOString();
    const { claimed, lastWebhookId } = this.store.transaction(() =>
      this.store.outboundWebhooks.claimDueDeliveries({
        nowIso,
        leaseUntilIso,
        limit: available,
        excludeWebhookIds: this.activeWebhookIds,
        roundRobinAfterWebhookId: this.roundRobinCursor,
      }),
    );
    this.roundRobinCursor = lastWebhookId;
    for (const delivery of claimed) {
      this.launchDelivery(delivery);
    }
    this.armTimer();
  }

  private launchDelivery(delivery: OutboundWebhookDeliveryRow): void {
    this.activeWebhookIds.add(delivery.webhook_id);
    const controller = new AbortController();
    this.inFlightControllers.add(controller);

    const run = async (): Promise<void> => {
      try {
        await this.executeClaimedDelivery(delivery, controller.signal);
      } catch (error: unknown) {
        console.error("[folio] outbound webhook", error instanceof Error ? error.name : "error");
      } finally {
        this.activeWebhookIds.delete(delivery.webhook_id);
        this.inFlightControllers.delete(controller);
        this.inFlightTasks.delete(task);
        if (!this.closing) this.pump();
      }
    };
    const task = run();
    this.inFlightTasks.add(task);
  }

  private async executeClaimedDelivery(delivery: OutboundWebhookDeliveryRow, signal: AbortSignal): Promise<void> {
    if (this.closing) return;
    const sub = this.store.outboundWebhooks.getWebhook(delivery.webhook_id);
    if (!sub) return;
    const attemptNow = this.clock();
    const attemptIso = attemptNow.toISOString();

    if (sub.config_generation !== delivery.config_generation) {
      this.store.transaction(() => {
        this.store.outboundWebhooks.finishDelivery({
          id: delivery.id, webhookId: delivery.webhook_id, status: "canceled",
          attemptCount: delivery.attempt_count, nextAttemptAt: null, lastAttemptAt: delivery.last_attempt_at,
          responseStatus: null, durationMs: null, errorSummary: "Configuration updated", nowIso: attemptIso,
        });
      });
      return;
    }

    if (this.demo) {
      this.store.transaction(() => {
        this.store.outboundWebhooks.finishDelivery({
          id: delivery.id, webhookId: delivery.webhook_id, status: "failed",
          attemptCount: delivery.attempt_count, nextAttemptAt: null, lastAttemptAt: attemptIso,
          responseStatus: null, durationMs: 0, errorSummary: "demo_outbound_disabled", nowIso: attemptIso,
        });
      });
      return;
    }

    const url = this.secrets.getOutboundWebhookUrl(sub.id);
    const signingSecret = this.secrets.getOutboundWebhookSigningSecret(sub.id);
    if (!url || !signingSecret) {
      this.store.transaction(() => {
        this.store.outboundWebhooks.finishDelivery({
          id: delivery.id, webhookId: delivery.webhook_id, status: "failed",
          attemptCount: delivery.attempt_count + 1, nextAttemptAt: null, lastAttemptAt: attemptIso,
          responseStatus: null, durationMs: 0, errorSummary: !url ? "missing_url" : "missing_secret", nowIso: attemptIso,
        });
      });
      return;
    }

    const result = await this.sender({
      url,
      signingSecret,
      eventType: delivery.event_type,
      deliveryId: delivery.id,
      timestampSeconds: Math.floor(attemptNow.getTime() / 1000),
      bodyBytes: Buffer.from(delivery.payload_json, "utf8"),
      signal,
    });
    if (this.closing && result.abortedByShutdown) return;

    const finishNow = this.clock();
    const finishIso = finishNow.toISOString();
    this.store.transaction(() => {
      const currentSub = this.store.outboundWebhooks.getWebhook(delivery.webhook_id);
      if (!currentSub) return;
      const attemptCount = delivery.attempt_count + 1;
      if (result.ok) {
        this.store.outboundWebhooks.finishDelivery({
          id: delivery.id, webhookId: delivery.webhook_id, status: "delivered",
          attemptCount, nextAttemptAt: null, lastAttemptAt: finishIso,
          responseStatus: result.status, durationMs: result.durationMs, errorSummary: null, nowIso: finishIso,
        });
        return;
      }
      if (currentSub.config_generation !== delivery.config_generation) {
        this.store.outboundWebhooks.finishDelivery({
          id: delivery.id, webhookId: delivery.webhook_id, status: "canceled",
          attemptCount, nextAttemptAt: null, lastAttemptAt: finishIso,
          responseStatus: result.status, durationMs: result.durationMs, errorSummary: "Configuration updated", nowIso: finishIso,
        });
        return;
      }
      const errorSummary = sanitizeErrorSummary(result.errorSummary, this.knownSecrets());
      if (result.retryable && attemptCount < delivery.max_attempts) {
        const delayMs = this.retryDelaysMs[attemptCount - 1] ?? this.retryDelaysMs.at(-1) ?? 120_000;
        this.store.outboundWebhooks.finishDelivery({
          id: delivery.id, webhookId: delivery.webhook_id, status: "retrying",
          attemptCount, nextAttemptAt: new Date(finishNow.getTime() + delayMs).toISOString(),
          lastAttemptAt: finishIso, responseStatus: result.status, durationMs: result.durationMs,
          errorSummary, nowIso: finishIso,
        });
        return;
      }
      this.store.outboundWebhooks.finishDelivery({
        id: delivery.id, webhookId: delivery.webhook_id, status: "failed",
        attemptCount, nextAttemptAt: null, lastAttemptAt: finishIso,
        responseStatus: result.status, durationMs: result.durationMs, errorSummary, nowIso: finishIso,
      });
    });
  }

  private armTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.closing || this.demo || !this.store.isOpen()) return;
    const now = this.clock();
    const nextAt = this.store.outboundWebhooks.nextDueDeliveryAt(now.toISOString());
    if (!nextAt) return;
    const nextMs = Date.parse(nextAt);
    const delayMs = Number.isFinite(nextMs) ? Math.max(50, Math.min(60_000, nextMs - now.getTime())) : 1_000;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closing || !this.store.isOpen()) return;
      try {
        this.pump();
      } catch (error: unknown) {
        console.error("[folio] outbound webhook pump", error instanceof Error ? error.name : "error");
      }
    }, delayMs);
    this.timer.unref?.();
  }

  private ensureCursorInitialized(): void {
    this.store.transaction(() => {
      this.readOrInitCursorInTx();
    });
  }

  private readOrInitCursorInTx(): number {
    const raw = this.store.settings.getSetting(OUTBOUND_WEBHOOK_CURSOR_SETTING);
    if (raw !== null && /^\d+$/.test(raw)) return Number(raw);
    const maxSeq = this.store.workflow.maxTaskEventSeq();
    this.store.settings.setSetting(OUTBOUND_WEBHOOK_CURSOR_SETTING, String(maxSeq));
    return maxSeq;
  }
}
