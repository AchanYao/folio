import { refreshEventRunSummary } from "@shared/event-run-summary.js";
import type Database from "better-sqlite3";
import type * as vocab from "@shared/vocab.js";

export type EventSourceRow = {
  id: string;
  name: string;
  source_type: string;
  enabled: number;
  default_project_id: string | null;
  default_template_id: string | null;
  auto_start: number;
  routing_rules_json: string;
  created_at: string;
  updated_at: string;
};

export type ExternalEventRow = {
  id: string;
  source_id: string | null;
  source_namespace: string;
  source_type: string;
  external_key: string;
  delivery_id: string | null;
  event_type: string;
  title: string;
  body: string;
  external_url: string;
  author: string;
  labels_json: string;
  payload_json: string;
  task_id: string | null;
  status: vocab.ExternalEventStatus;
  start_status: "not_requested" | "pending" | "skipped_no_template" | "launching" | "started" | "queued" | "failed" | null;
  error: string | null;
  run_summary_json: string | null;
  created_at: string;
};

export class EventsStore {
  constructor(private readonly db: Database.Database) {}

  listEventSources(): EventSourceRow[] {
    return this.db.prepare("SELECT * FROM event_sources ORDER BY created_at DESC").all() as EventSourceRow[];
  }

  getEventSource(id: string): EventSourceRow | null {
    return (this.db.prepare("SELECT * FROM event_sources WHERE id = ?").get(id) as EventSourceRow | undefined) ?? null;
  }

  insertEventSource(row: EventSourceRow): void {
    this.db
      .prepare(
        `INSERT INTO event_sources(
          id, name, source_type, enabled, default_project_id, default_template_id, auto_start, routing_rules_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.source_type,
        row.enabled,
        row.default_project_id,
        row.default_template_id,
        row.auto_start,
        row.routing_rules_json,
        row.created_at,
        row.updated_at,
      );
  }

  updateEventSource(row: EventSourceRow): void {
    this.db
      .prepare(
        `UPDATE event_sources SET name = ?, source_type = ?, enabled = ?, default_project_id = ?, default_template_id = ?,
         auto_start = ?, routing_rules_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        row.name,
        row.source_type,
        row.enabled,
        row.default_project_id,
        row.default_template_id,
        row.auto_start,
        row.routing_rules_json,
        row.updated_at,
        row.id,
      );
  }

  deleteEventSource(id: string): void {
    this.db.prepare("DELETE FROM event_sources WHERE id = ?").run(id);
  }

  findExternalEventByNamespace(namespace: string, deliveryId: string): ExternalEventRow | null {
    return (
      (this.db
        .prepare(
          "SELECT * FROM external_events WHERE source_namespace = ? AND delivery_id = ? LIMIT 1",
        )
        .get(namespace, deliveryId) as ExternalEventRow | undefined) ?? null
    );
  }

  insertExternalEvent(row: ExternalEventRow): void {
    this.db
      .prepare(
        `INSERT INTO external_events(
          id, source_id, source_namespace, source_type, external_key, delivery_id, event_type, title, body, external_url, author,
          labels_json, payload_json, task_id, status, start_status, error, created_at, run_summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.source_id,
        row.source_namespace,
        row.source_type,
        row.external_key,
        row.delivery_id,
        row.event_type,
        row.title,
        row.body,
        row.external_url,
        row.author,
        row.labels_json,
        row.payload_json,
        row.task_id,
        row.status,
        row.start_status,
        row.error,
        row.created_at, row.run_summary_json,
      );
  }

  setExternalEventStart(id: string, startStatus: ExternalEventRow["start_status"], error: string | null, runSummaryJson?: string): void {
    const summaryJson = runSummaryJson ?? this.refreshedSummary(id, startStatus, error);
    const summary = summaryJson === undefined ? "" : ", run_summary_json = ?";
    if (error === null) {
      this.db.prepare(`UPDATE external_events SET start_status = ?${summary} WHERE id = ?`).run(
        ...(summaryJson === undefined ? [startStatus, id] : [startStatus, summaryJson, id]),
      );
      return;
    }
    this.db.prepare(`UPDATE external_events SET start_status = ?, error = ?${summary} WHERE id = ?`).run(
      ...(summaryJson === undefined ? [startStatus, error, id] : [startStatus, error, summaryJson, id]),
    );
  }

  markLaunchingEventsStarted(taskId: string, startStatus: "started"): void {
    if (startStatus !== "started") return;
    const rows = this.db.prepare("SELECT id FROM external_events WHERE task_id = ? AND start_status = 'launching'").all(taskId) as Array<{ id: string }>;
    for (const row of rows) this.setExternalEventStart(row.id, "started", null);
  }

  closePendingExternalStarts(taskId: string): void {
    const rows = this.db.prepare("SELECT id FROM external_events WHERE task_id = ? AND start_status IN ('pending', 'launching')").all(taskId) as Array<{ id: string }>;
    for (const row of rows) this.setExternalEventStart(row.id, "failed", "任务已关闭。");
  }

  listPendingExternalStarts(): ExternalEventRow[] {
    return this.db
      .prepare("SELECT * FROM external_events WHERE start_status = 'pending' AND task_id IS NOT NULL ORDER BY created_at ASC, id ASC")
      .all() as ExternalEventRow[];
  }

  listExternalEventsByStart(startStatus: NonNullable<ExternalEventRow["start_status"]>): ExternalEventRow[] {
    return this.db.prepare("SELECT * FROM external_events WHERE start_status = ? ORDER BY created_at ASC, id ASC").all(startStatus) as ExternalEventRow[];
  }

  getExternalEvent(id: string): ExternalEventRow | null {
    return (this.db.prepare("SELECT * FROM external_events WHERE id = ?").get(id) as ExternalEventRow | undefined) ?? null;
  }

  listExternalEvents(filter: { sourceId?: string; status?: string; limit: number }): ExternalEventRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.sourceId) {
      where.push("source_id = ?");
      args.push(filter.sourceId);
    }
    if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    args.push(filter.limit);
    const sql = `SELECT * FROM external_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args) as ExternalEventRow[];
  }

  // The event row and the activity text derived from it must move together.
  private refreshedSummary(id: string, startStatus: string | null, error: string | null): string | undefined {
    const row = this.db.prepare("SELECT task_id, run_summary_json FROM external_events WHERE id = ?").get(id) as { task_id: string | null; run_summary_json: string | null } | undefined;
    if (!row?.run_summary_json) return undefined;
    const next = refreshEventRunSummary(row.run_summary_json, startStatus, error);
    if (!next) return undefined;
    let previousText = "";
    try {
      const parsed: unknown = JSON.parse(row.run_summary_json);
      if (parsed && typeof parsed === "object" && "summaryText" in parsed && typeof parsed.summaryText === "string") {
        previousText = parsed.summaryText;
      }
    } catch {
      previousText = "";
    }
    if (row.task_id && previousText && previousText !== next.summaryText) {
      this.db.prepare("UPDATE activity SET body = ? WHERE task_id = ? AND kind = 'event_ingested' AND body = ?").run(next.summaryText, row.task_id, previousText);
    }
    return JSON.stringify(next);
  }
}