import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { TaskStatus, WorkflowState } from "@shared/types.js";
import type * as vocab from "@shared/vocab.js";
import { SCHEDULING_SETTING_KEY } from "./scheduling-settings.js";
import { AuthStore } from "./store/auth.js";
import { CollaborationStore } from "./store/collaboration.js";
import { ConnectionsStore } from "./store/connections.js";
import { TasksStore } from "./store/tasks.js";
import { StageRunsStore, type StageRunRow } from "./store/stage-runs.js";
import { TemplatesStore } from "./store/templates.js";
import { WorkflowStore } from "./store/workflow.js";
import { runMigrations } from "./store/migrations/index.js";
import { presentTaskEvent, type TaskEventDto, type TaskEventRow } from "./domain/task-events.js";
import { closePendingExternalStarts as closePendingExternalStartRows, markLaunchingEventsStarted as markLaunchingEventRows, updateExternalEventStart } from "./external-event-row.js";

export type SetupProposalRow = {
  id: string;
  task_id: string;
  revision: number;
  stage_run_id: string | null;
  status: vocab.SetupProposalStatus;
  summary: string;
  payload_json: string;
  selection_json: string | null;
  results_json: string | null;
  submitted_by_type: string;
  submitted_by_name: string;
  applied_by_name: string | null;
  applied_at: string | null;
  created_at: string;
  updated_at: string;
};

export type ScheduleRunImportTask = {
  connection_id: string;
  schedule_id: string;
  run_id: string;
  task_id: string;
  created_at: string;
  title: string;
  project_id: string;
  project_name: string;
  status: TaskStatus;
  workflow_state: WorkflowState;
};

export type TaskShareLinkRow = {
  id: string;
  task_id: string;
  token_hash: string;
  include_comments: number;
  include_workflow: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
};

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


export function isUnreconciledRun(run: StageRunRow | null): boolean {
  return run?.status === "starting" && run.unreconciled_nonce != null && run.unreconciled_nonce === run.spawn_nonce;
}

export class DeskStore {
  readonly db: Database.Database;
  readonly auth: AuthStore;
  readonly connections: ConnectionsStore;
  readonly collaboration: CollaborationStore;
  readonly tasks: TasksStore;
  readonly templates: TemplatesStore;
  readonly workflow: WorkflowStore;
  readonly runs: StageRunsStore;
  private knownSecretSource: () => readonly string[] = () => [];
  private commitLayers: Array<{ events: TaskEventRow[]; readyTaskIds: string[] }> = [];
  private commitListeners = new Set<(batch: { events: TaskEventDto[]; readyTaskIds: string[] }) => void>();

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 3000");
    runMigrations(this.db, { schedulingSettingKey: SCHEDULING_SETTING_KEY });
    this.auth = new AuthStore(this.db);
    this.connections = new ConnectionsStore(this.db);
    this.collaboration = new CollaborationStore(this.db);
    this.tasks = new TasksStore(this.db, this.collaboration, {
      transaction: (fn) => this.transaction(fn),
      appendTaskEvent: (event) => {
        this.workflow.appendTaskEvent(event);
      },
    });
    this.templates = new TemplatesStore(this.db);
    this.workflow = new WorkflowStore(this.db, this.templates, this.tasks, {
      transaction: (fn) => this.transaction(fn),
      knownSecrets: () => this.knownSecretSource(),
      noteCommit: (event, readyTaskIds) => {
        this.noteCommit(event, readyTaskIds);
      },
    });
    this.runs = new StageRunsStore(this.db, this.workflow);
  }

  close(): void {
    this.db.close();
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  getScheduleRunImport(connectionId: string, scheduleId: string, runId: string): ScheduleRunImportTask | null {
    const row = this.scheduleRunImportQuery("AND i.run_id = ?").get(connectionId, scheduleId, runId) as ScheduleRunImportTask | undefined;
    return row ?? null;
  }

  listScheduleRunImports(connectionId: string, scheduleId: string): ScheduleRunImportTask[] {
    return this.scheduleRunImportQuery("").all(connectionId, scheduleId) as ScheduleRunImportTask[];
  }

  insertScheduleRunImport(row: { connection_id: string; schedule_id: string; run_id: string; task_id: string; created_at: string }): void {
    this.db.prepare(
      "INSERT INTO schedule_run_imports(connection_id, schedule_id, run_id, task_id, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(row.connection_id, row.schedule_id, row.run_id, row.task_id, row.created_at);
  }

  private scheduleRunImportQuery(extra: string) {
    return this.db.prepare(
      `SELECT i.connection_id, i.schedule_id, i.run_id, i.task_id, i.created_at,
              t.title, t.project_id, t.status, t.workflow_state, p.name AS project_name
       FROM schedule_run_imports i
       JOIN tasks t ON t.id = i.task_id
       JOIN projects p ON p.id = t.project_id
       WHERE i.connection_id = ? AND i.schedule_id = ? ${extra}`,
    );
  }

  latestSetupProposal(taskId: string): SetupProposalRow | null {
    return (this.db.prepare("SELECT * FROM task_setup_proposals WHERE task_id = ? ORDER BY revision DESC LIMIT 1").get(taskId) as SetupProposalRow | undefined) ?? null;
  }

  getSetupProposal(id: string): SetupProposalRow | null {
    return (this.db.prepare("SELECT * FROM task_setup_proposals WHERE id = ?").get(id) as SetupProposalRow | undefined) ?? null;
  }

  insertSetupProposal(row: SetupProposalRow): void {
    this.db.prepare(`INSERT INTO task_setup_proposals(
      id, task_id, revision, stage_run_id, status, summary, payload_json, selection_json, results_json,
      submitted_by_type, submitted_by_name, applied_by_name, applied_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.task_id, row.revision, row.stage_run_id, row.status, row.summary, row.payload_json, row.selection_json, row.results_json,
      row.submitted_by_type, row.submitted_by_name, row.applied_by_name, row.applied_at, row.created_at, row.updated_at,
    );
  }

  supersedeOpenSetupProposals(taskId: string, updatedAt: string): void {
    this.db.prepare(`UPDATE task_setup_proposals SET status = 'superseded', updated_at = ?
      WHERE task_id = ? AND status IN ('pending_confirmation', 'partial_failed')`).run(updatedAt, taskId);
  }

  claimSetupProposal(input: {
    id: string;
    taskId: string;
    revision: number;
    fromStatus: vocab.SetupProposalStatus;
    status: vocab.SetupProposalStatus;
    selectionJson?: string;
    resultsJson: string;
    updatedAt: string;
  }): boolean {
    if (input.selectionJson === undefined) {
      return this.db.prepare(`UPDATE task_setup_proposals SET status = ?, results_json = ?, updated_at = ?
        WHERE id = ? AND task_id = ? AND revision = ? AND status = ?`).run(
        input.status, input.resultsJson, input.updatedAt, input.id, input.taskId, input.revision, input.fromStatus,
      ).changes === 1;
    }
    return this.db.prepare(`UPDATE task_setup_proposals SET status = ?, selection_json = ?, results_json = ?, updated_at = ?
      WHERE id = ? AND task_id = ? AND revision = ? AND status = ?`).run(
      input.status, input.selectionJson, input.resultsJson, input.updatedAt, input.id, input.taskId, input.revision, input.fromStatus,
    ).changes === 1;
  }

  updateSetupProposal(
    id: string,
    patch: Partial<Pick<SetupProposalRow, "status" | "results_json" | "applied_by_name" | "applied_at" | "updated_at">>,
  ): void {
    const current = this.getSetupProposal(id);
    if (!current) return;
    this.db.prepare(`UPDATE task_setup_proposals
      SET status = ?, results_json = ?, applied_by_name = ?, applied_at = ?, updated_at = ? WHERE id = ?`).run(
      patch.status ?? current.status,
      patch.results_json === undefined ? current.results_json : patch.results_json,
      patch.applied_by_name === undefined ? current.applied_by_name : patch.applied_by_name,
      patch.applied_at === undefined ? current.applied_at : patch.applied_at,
      patch.updated_at ?? current.updated_at,
      id,
    );
  }


  insertTaskShareLink(row: TaskShareLinkRow): void {
    this.db.prepare(`INSERT INTO task_share_links(
      id, task_id, token_hash, include_comments, include_workflow, expires_at, revoked_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.task_id, row.token_hash, row.include_comments, row.include_workflow, row.expires_at, row.revoked_at, row.created_at,
    );
  }

  listTaskShareLinks(taskId: string): TaskShareLinkRow[] {
    return this.db.prepare("SELECT * FROM task_share_links WHERE task_id = ? ORDER BY created_at DESC, id DESC").all(taskId) as TaskShareLinkRow[];
  }

  getTaskShareLink(id: string): TaskShareLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_share_links WHERE id = ?").get(id) as TaskShareLinkRow | undefined) ?? null;
  }

  findTaskShareLinkByHash(hash: string): TaskShareLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_share_links WHERE token_hash = ?").get(hash) as TaskShareLinkRow | undefined) ?? null;
  }

  revokeTaskShareLink(id: string, taskId: string, revokedAt: string): boolean {
    return this.db.prepare("UPDATE task_share_links SET revoked_at = ? WHERE id = ? AND task_id = ? AND revoked_at IS NULL")
      .run(revokedAt, id, taskId).changes === 1;
  }

  deleteAllTaskShareLinks(): void {
    this.db.prepare("DELETE FROM task_share_links").run();
  }

  transaction<T>(fn: () => T): T {
    this.commitLayers.push({ events: [], readyTaskIds: [] });
    try {
      const result = this.db.transaction(fn).immediate();
      const layer = this.commitLayers.pop()!;
      const parent = this.commitLayers.at(-1);
      if (parent) {
        parent.events.push(...layer.events);
        for (const taskId of layer.readyTaskIds) {
          if (!parent.readyTaskIds.includes(taskId)) parent.readyTaskIds.push(taskId);
        }
      } else {
        this.flushCommit(layer);
      }
      return result;
    } catch (error) {
      this.commitLayers.pop();
      throw error;
    }
  }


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
    updateExternalEventStart(this.db, id, startStatus, error, runSummaryJson);
  }

  markLaunchingEventsStarted(taskId: string, startStatus: "started"): void {
    if (startStatus !== "started") return;
    markLaunchingEventRows(this.db, taskId);
  }

  closePendingExternalStarts(taskId: string): void {
    closePendingExternalStartRows(this.db, taskId);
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

  setKnownSecrets(source: () => readonly string[]): void {
    this.knownSecretSource = source;
  }

  onCommit(listener: (batch: { events: TaskEventDto[]; readyTaskIds: string[] }) => void): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  private noteCommit(event: TaskEventRow | null, readyTaskIds: string[]): void {
    const layer = this.commitLayers.at(-1);
    if (layer) {
      if (event) layer.events.push(event);
      for (const taskId of readyTaskIds) {
        if (!layer.readyTaskIds.includes(taskId)) layer.readyTaskIds.push(taskId);
      }
      return;
    }
    if (this.db.inTransaction) return;
    this.flushCommit({ events: event ? [event] : [], readyTaskIds });
  }

  private flushCommit(layer: { events: TaskEventRow[]; readyTaskIds: string[] }): void {
    if (layer.events.length === 0 && layer.readyTaskIds.length === 0) return;
    const batch = { events: layer.events.map(presentTaskEvent), readyTaskIds: layer.readyTaskIds };
    for (const listener of this.commitListeners) {
      try {
        listener(batch);
      } catch (error) {
        console.error("[folio] commit listener", error instanceof Error ? error.name : "error");
      }
    }
  }
}

