import type Database from "better-sqlite3";
import {
  OUTBOUND_WEBHOOK_ACTIVE_QUEUE_LIMIT,
  OUTBOUND_WEBHOOK_TERMINAL_RETENTION,
  type OutboundWebhookDeliveryStatus,
  type OutboundWebhookEventType,
  type OutboundWebhookPayloadEventType,
} from "@shared/dto/outbound-webhooks.js";
import { newId } from "../crypto.js";

export type OutboundWebhookRow = {
  id: string;
  name: string;
  url_origin: string;
  has_url_path_or_query: number;
  event_types_json: string;
  project_id: string | null;
  activated_after_seq: number;
  config_generation: number;
  version: number;
  dropped_count: number;
  created_at: string;
  updated_at: string;
};

export type OutboundWebhookDeliveryRow = {
  id: string;
  webhook_id: string;
  config_generation: number;
  event_seq: number | null;
  event_id: string | null;
  event_type: OutboundWebhookPayloadEventType;
  task_id: string | null;
  status: OutboundWebhookDeliveryStatus;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string | null;
  lease_until: string | null;
  last_attempt_at: string | null;
  response_status: number | null;
  duration_ms: number | null;
  error_summary: string | null;
  payload_json: string;
  created_at: string;
  updated_at: string;
};

export type InboxNotificationStateRow = {
  task_id: string;
  reason: string;
  run_id: string | null;
  cycle_key: string;
  entered_seq?: number | null;
  updated_at: string;
};

export class OutboundWebhooksStore {
  constructor(private readonly db: Database.Database) {}

  listWebhooks(): OutboundWebhookRow[] {
    return this.db
      .prepare("SELECT * FROM outbound_webhooks ORDER BY created_at ASC, id ASC")
      .all() as OutboundWebhookRow[];
  }

  getWebhook(id: string): OutboundWebhookRow | null {
    return (
      (this.db.prepare("SELECT * FROM outbound_webhooks WHERE id = ?").get(id) as OutboundWebhookRow | undefined)
      ?? null
    );
  }

  countWebhooks(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM outbound_webhooks").get() as { n: number };
    return row.n;
  }

  existingProjectIds(projectIds: readonly string[]): Set<string> {
    if (projectIds.length === 0) return new Set();
    const unique = [...new Set(projectIds)];
    const found = new Set<string>();
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT id FROM projects WHERE id IN (${marks})`)
        .all(...chunk) as Array<{ id: string }>;
      for (const row of rows) found.add(row.id);
    }
    return found;
  }

  insertWebhook(row: OutboundWebhookRow): void {
    this.db
      .prepare(
        `INSERT INTO outbound_webhooks(
          id, name, url_origin, has_url_path_or_query, event_types_json, project_id,
          activated_after_seq, config_generation, version, dropped_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.url_origin,
        row.has_url_path_or_query,
        row.event_types_json,
        row.project_id,
        row.activated_after_seq,
        row.config_generation,
        row.version,
        row.dropped_count,
        row.created_at,
        row.updated_at,
      );
  }

  updateWebhookOptimistic(
    id: string,
    expectedVersion: number,
    patch: {
      name: string;
      url_origin: string;
      has_url_path_or_query: number;
      event_types_json: string;
      project_id: string | null;
      activated_after_seq: number;
      updated_at: string;
    },
    options: { bumpGeneration: boolean; cancelReason?: string },
  ): "ok" | "not_found" | "conflict" {
    const current = this.getWebhook(id);
    if (!current) return "not_found";
    if (current.version !== expectedVersion) return "conflict";
    const nextGeneration = options.bumpGeneration ? current.config_generation + 1 : current.config_generation;
    const info = this.db
      .prepare(
        `UPDATE outbound_webhooks
         SET name = ?, url_origin = ?, has_url_path_or_query = ?, event_types_json = ?,
             project_id = ?, activated_after_seq = ?, config_generation = ?,
             version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        patch.name,
        patch.url_origin,
        patch.has_url_path_or_query,
        patch.event_types_json,
        patch.project_id,
        patch.activated_after_seq,
        nextGeneration,
        patch.updated_at,
        id,
        expectedVersion,
      );
    if (info.changes === 0) return "conflict";
    if (options.bumpGeneration) {
      this.cancelPendingDeliveries(id, options.cancelReason ?? "Configuration updated", patch.updated_at);
    }
    return "ok";
  }

  deleteWebhook(id: string): boolean {
    return this.db.prepare("DELETE FROM outbound_webhooks WHERE id = ?").run(id).changes > 0;
  }

  handleProjectDeleted(projectId: string, nowIso: string): void {
    const rows = this.db
      .prepare("SELECT id FROM outbound_webhooks WHERE project_id = ?")
      .all(projectId) as Array<{ id: string }>;
    if (rows.length === 0) return;
    this.db
      .prepare(
        `UPDATE outbound_webhooks
         SET config_generation = config_generation + 1, version = version + 1, updated_at = ?
         WHERE project_id = ?`,
      )
      .run(nowIso, projectId);
    for (const row of rows) {
      this.cancelPendingDeliveries(row.id, "Project deleted", nowIso);
    }
  }

  cancelPendingDeliveries(webhookId: string, reason: string, nowIso: string): number {
    const info = this.db
      .prepare(
        `UPDATE outbound_webhook_deliveries
         SET status = 'canceled', next_attempt_at = NULL, lease_until = NULL,
             error_summary = ?, updated_at = ?
         WHERE webhook_id = ? AND status IN ('pending', 'retrying')`,
      )
      .run(reason.slice(0, 300), nowIso, webhookId);
    if (info.changes > 0) {
      this.pruneTerminalDeliveries(webhookId);
    }
    return info.changes;
  }

  countActiveDeliveries(webhookId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM outbound_webhook_deliveries
         WHERE webhook_id = ? AND status IN ('pending', 'in_flight', 'retrying')`,
      )
      .get(webhookId) as { n: number };
    return row.n;
  }

  hasDeliveryForEventSeq(webhookId: string, eventSeq: number): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM outbound_webhook_deliveries WHERE webhook_id = ? AND event_seq = ? LIMIT 1")
        .get(webhookId, eventSeq),
    );
  }

  enqueueEventDelivery(input: {
    deliveryId: string;
    webhookId: string;
    configGeneration: number;
    eventSeq: number;
    eventId: string;
    eventType: OutboundWebhookEventType;
    taskId: string | null;
    payloadJson: string;
    nowIso: string;
    maxAttempts?: number;
    activeLimit?: number;
  }): { enqueued: boolean; overflowed: boolean } {
    if (this.hasDeliveryForEventSeq(input.webhookId, input.eventSeq)) {
      return { enqueued: false, overflowed: false };
    }
    const activeLimit = input.activeLimit ?? OUTBOUND_WEBHOOK_ACTIVE_QUEUE_LIMIT;
    if (this.countActiveDeliveries(input.webhookId) >= activeLimit) {
      this.db
        .prepare("UPDATE outbound_webhooks SET dropped_count = dropped_count + 1 WHERE id = ?")
        .run(input.webhookId);
      const info = this.db
        .prepare(
          `INSERT OR IGNORE INTO outbound_webhook_deliveries(
            id, webhook_id, config_generation, event_seq, event_id, event_type, task_id,
            status, attempt_count, max_attempts, next_attempt_at, lease_until, last_attempt_at,
            response_status, duration_ms, error_summary, payload_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', 0, 1, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?)`,
        )
        .run(
          input.deliveryId,
          input.webhookId,
          input.configGeneration,
          input.eventSeq,
          input.eventId,
          input.eventType,
          input.taskId,
          input.nowIso,
          "Delivery queue saturated",
          input.payloadJson,
          input.nowIso,
          input.nowIso,
        );
      if (info.changes > 0) this.pruneTerminalDeliveries(input.webhookId);
      return { enqueued: false, overflowed: true };
    }
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbound_webhook_deliveries(
          id, webhook_id, config_generation, event_seq, event_id, event_type, task_id,
          status, attempt_count, max_attempts, next_attempt_at, lease_until, last_attempt_at,
          response_status, duration_ms, error_summary, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        input.deliveryId,
        input.webhookId,
        input.configGeneration,
        input.eventSeq,
        input.eventId,
        input.eventType,
        input.taskId,
        input.maxAttempts ?? 4,
        input.nowIso,
        input.payloadJson,
        input.nowIso,
        input.nowIso,
      );
    return { enqueued: info.changes > 0, overflowed: false };
  }

  insertCompletedTestDelivery(row: {
    id?: string;
    webhookId: string;
    configGeneration: number;
    status: "delivered" | "failed";
    attemptCount: number;
    responseStatus: number | null;
    durationMs: number | null;
    errorSummary: string | null;
    payloadJson: string;
    nowIso: string;
  }): OutboundWebhookDeliveryRow {
    const id = row.id ?? newId("whd");
    const errorSummary = row.errorSummary ? row.errorSummary.slice(0, 300) : null;
    const inserted: OutboundWebhookDeliveryRow = {
      id,
      webhook_id: row.webhookId,
      config_generation: row.configGeneration,
      event_seq: null,
      event_id: null,
      event_type: "webhook.test",
      task_id: null,
      status: row.status,
      attempt_count: row.attemptCount,
      max_attempts: 1,
      next_attempt_at: null,
      lease_until: null,
      last_attempt_at: row.nowIso,
      response_status: row.responseStatus,
      duration_ms: row.durationMs,
      error_summary: errorSummary,
      payload_json: row.payloadJson,
      created_at: row.nowIso,
      updated_at: row.nowIso,
    };
    this.db
      .prepare(
        `INSERT INTO outbound_webhook_deliveries(
          id, webhook_id, config_generation, event_seq, event_id, event_type, task_id,
          status, attempt_count, max_attempts, next_attempt_at, lease_until, last_attempt_at,
          response_status, duration_ms, error_summary, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, 'webhook.test', NULL, ?, ?, 1, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        inserted.id,
        inserted.webhook_id,
        inserted.config_generation,
        inserted.status,
        inserted.attempt_count,
        inserted.last_attempt_at,
        inserted.response_status,
        inserted.duration_ms,
        inserted.error_summary,
        inserted.payload_json,
        inserted.created_at,
        inserted.updated_at,
      );
    this.pruneTerminalDeliveries(row.webhookId);
    return inserted;
  }

  claimDueDeliveries(input: {
    nowIso: string;
    leaseUntilIso: string;
    limit: number;
    excludeWebhookIds: ReadonlySet<string>;
    roundRobinAfterWebhookId: string | null;
  }): { claimed: OutboundWebhookDeliveryRow[]; lastWebhookId: string | null } {
    if (input.limit <= 0) return { claimed: [], lastWebhookId: input.roundRobinAfterWebhookId };
    const candidateRows = this.db
      .prepare(
        `SELECT DISTINCT d.webhook_id
         FROM outbound_webhook_deliveries d
         WHERE (
           (d.status IN ('pending', 'retrying') AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?))
           OR (d.status = 'in_flight' AND d.lease_until IS NOT NULL AND d.lease_until <= ?)
         )
         AND NOT EXISTS (
           SELECT 1 FROM outbound_webhook_deliveries active
           WHERE active.webhook_id = d.webhook_id
             AND active.status = 'in_flight'
             AND (active.lease_until IS NULL OR active.lease_until > ?)
         )
         ORDER BY d.webhook_id ASC`,
      )
      .all(input.nowIso, input.nowIso, input.nowIso) as Array<{ webhook_id: string }>;

    const eligible = candidateRows
      .map((row) => row.webhook_id)
      .filter((webhookId) => !input.excludeWebhookIds.has(webhookId));
    if (eligible.length === 0) {
      return { claimed: [], lastWebhookId: input.roundRobinAfterWebhookId };
    }

    let ordered = eligible;
    if (input.roundRobinAfterWebhookId) {
      const idx = eligible.findIndex((id) => id > input.roundRobinAfterWebhookId!);
      if (idx > 0) {
        ordered = [...eligible.slice(idx), ...eligible.slice(0, idx)];
      }
    }

    const claimed: OutboundWebhookDeliveryRow[] = [];
    let lastWebhookId = input.roundRobinAfterWebhookId;
    for (const webhookId of ordered) {
      if (claimed.length >= input.limit) break;
      const next = this.db
        .prepare(
          `SELECT * FROM outbound_webhook_deliveries
           WHERE webhook_id = ?
             AND (
               (status IN ('pending', 'retrying') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
               OR (status = 'in_flight' AND lease_until IS NOT NULL AND lease_until <= ?)
             )
           ORDER BY created_at ASC, id ASC
           LIMIT 1`,
        )
        .get(webhookId, input.nowIso, input.nowIso) as OutboundWebhookDeliveryRow | undefined;
      if (!next) continue;
      const info = this.db
        .prepare(
          `UPDATE outbound_webhook_deliveries
           SET status = 'in_flight', lease_until = ?, updated_at = ?
           WHERE id = ? AND (
             status IN ('pending', 'retrying')
             OR (status = 'in_flight' AND lease_until IS NOT NULL AND lease_until <= ?)
           )`,
        )
        .run(input.leaseUntilIso, input.nowIso, next.id, input.nowIso);
      if (info.changes === 1) {
        const updated = this.getDelivery(next.id);
        if (updated) {
          claimed.push(updated);
          lastWebhookId = webhookId;
        }
      }
    }
    return { claimed, lastWebhookId };
  }

  finishDelivery(input: {
    id: string;
    webhookId: string;
    status: "delivered" | "retrying" | "failed" | "canceled";
    attemptCount: number;
    nextAttemptAt: string | null;
    lastAttemptAt: string | null;
    responseStatus: number | null;
    durationMs: number | null;
    errorSummary: string | null;
    nowIso: string;
  }): void {
    this.db
      .prepare(
        `UPDATE outbound_webhook_deliveries
         SET status = ?, attempt_count = ?, next_attempt_at = ?, lease_until = NULL,
             last_attempt_at = ?, response_status = ?, duration_ms = ?, error_summary = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.status,
        input.attemptCount,
        input.nextAttemptAt,
        input.lastAttemptAt,
        input.responseStatus,
        input.durationMs,
        input.errorSummary ? input.errorSummary.slice(0, 300) : null,
        input.nowIso,
        input.id,
      );
    if (input.status === "delivered" || input.status === "failed" || input.status === "canceled") {
      this.pruneTerminalDeliveries(input.webhookId);
    }
  }

  pruneTerminalDeliveries(webhookId: string, keep = OUTBOUND_WEBHOOK_TERMINAL_RETENTION): void {
    this.db
      .prepare(
        `DELETE FROM outbound_webhook_deliveries
         WHERE webhook_id = ?
           AND status IN ('delivered', 'failed', 'canceled')
           AND id NOT IN (
             SELECT id FROM outbound_webhook_deliveries
             WHERE webhook_id = ?
               AND status IN ('delivered', 'failed', 'canceled')
             ORDER BY created_at DESC, id DESC
             LIMIT ?
           )`,
      )
      .run(webhookId, webhookId, keep);
  }

  getDelivery(id: string): OutboundWebhookDeliveryRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM outbound_webhook_deliveries WHERE id = ?")
        .get(id) as OutboundWebhookDeliveryRow | undefined) ?? null
    );
  }

  listDeliveries(webhookId: string, limit: number): OutboundWebhookDeliveryRow[] {
    return this.db
      .prepare(
        `SELECT * FROM outbound_webhook_deliveries
         WHERE webhook_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(webhookId, limit) as OutboundWebhookDeliveryRow[];
  }

  getLatestDeliveryByWebhookIds(webhookIds: readonly string[]): Map<string, OutboundWebhookDeliveryRow> {
    const map = new Map<string, OutboundWebhookDeliveryRow>();
    if (webhookIds.length === 0) return map;
    for (const webhookId of webhookIds) {
      const row = this.db
        .prepare(
          `SELECT * FROM outbound_webhook_deliveries
           WHERE webhook_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
        )
        .get(webhookId) as OutboundWebhookDeliveryRow | undefined;
      if (row) map.set(webhookId, row);
    }
    return map;
  }

  nextDueDeliveryAt(nowIso: string): string | null {
    const row = this.db
      .prepare(
        `SELECT MIN(due_at) AS next_at FROM (
           SELECT d.next_attempt_at AS due_at
           FROM outbound_webhook_deliveries d
           WHERE d.status IN ('pending', 'retrying')
             AND d.next_attempt_at IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM outbound_webhook_deliveries active
               WHERE active.webhook_id = d.webhook_id
                 AND active.status = 'in_flight'
                 AND (active.lease_until IS NULL OR active.lease_until > ?)
             )
           UNION ALL
           SELECT lease_until AS due_at
           FROM outbound_webhook_deliveries
           WHERE status = 'in_flight' AND lease_until IS NOT NULL
         )`,
      )
      .get(nowIso) as { next_at: string | null } | undefined;
    return row?.next_at ?? null;
  }

  // --- inbox_notification_state ---

  getInboxState(taskId: string): InboxNotificationStateRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM inbox_notification_state WHERE task_id = ?")
        .get(taskId) as InboxNotificationStateRow | undefined) ?? null
    );
  }

  listInboxStateTaskIds(): string[] {
    const rows = this.db
      .prepare("SELECT task_id FROM inbox_notification_state")
      .all() as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  upsertInboxState(row: InboxNotificationStateRow): void {
    this.db
      .prepare(
        `INSERT INTO inbox_notification_state(task_id, reason, run_id, cycle_key, entered_seq, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           reason = excluded.reason,
           run_id = excluded.run_id,
           cycle_key = excluded.cycle_key,
           entered_seq = excluded.entered_seq,
           updated_at = excluded.updated_at`,
      )
      .run(row.task_id, row.reason, row.run_id, row.cycle_key, row.entered_seq ?? null, row.updated_at);
  }

  deleteInboxState(taskId: string): void {
    this.db.prepare("DELETE FROM inbox_notification_state WHERE task_id = ?").run(taskId);
  }

  // --- Scoped task dependency lookups for transactional inbox reconciliation ---

  collectDownstreamAndWaiterTaskIds(sourceTaskIds: readonly string[]): string[] {
    if (sourceTaskIds.length === 0) return [];
    const unique = [...new Set(sourceTaskIds)];
    const excluded = new Set(unique);
    const result = new Set<string>();
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(", ");
      const blocked = this.db
        .prepare(`SELECT DISTINCT target_task_id AS id FROM task_links WHERE relation = 'blocks' AND source_task_id IN (${marks})`)
        .all(...chunk) as Array<{ id: string }>;
      const waiters = this.db
        .prepare(
          `SELECT DISTINCT w.task_id AS id
           FROM stage_waits w
           JOIN stage_wait_conditions c ON c.wait_id = w.id
           WHERE w.status = 'active' AND c.target_task_id IN (${marks})`,
        )
        .all(...chunk) as Array<{ id: string }>;
      for (const row of blocked) if (!excluded.has(row.id)) result.add(row.id);
      for (const row of waiters) if (!excluded.has(row.id)) result.add(row.id);
    }
    return [...result];
  }

  listOpenRunTaskIdsForConnection(connectionId: string, agentIds?: readonly string[]): string[] {
    if (agentIds && agentIds.length === 0) return [];
    if (!agentIds) {
      const rows = this.db
        .prepare("SELECT DISTINCT task_id FROM stage_runs WHERE connection_id = ? AND status IN ('starting', 'running')")
        .all(connectionId) as Array<{ task_id: string }>;
      return rows.map((row) => row.task_id);
    }
    const unique = [...new Set(agentIds)];
    const result = new Set<string>();
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const marks = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT DISTINCT task_id FROM stage_runs
           WHERE connection_id = ? AND status IN ('starting', 'running') AND paseo_agent_id IN (${marks})`,
        )
        .all(connectionId, ...chunk) as Array<{ task_id: string }>;
      for (const row of rows) result.add(row.task_id);
    }
    return [...result];
  }
}
