import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { AdminAuditStore } from "./store/audit.js";
import { AuthStore } from "./store/auth.js";
import { CollaborationStore } from "./store/collaboration.js";
import { ConnectionsStore } from "./store/connections.js";
import { EventsStore } from "./store/events.js";
import { ModelSwitchStore } from "./store/model-switch.js";
import { ScheduleImportsStore } from "./store/schedule-imports.js";
import { SCHEDULING_SETTING_KEY, SettingsStore } from "./store/settings.js";
import { SetupProposalsStore } from "./store/setup-proposals.js";
import { SharesStore } from "./store/shares.js";
import { TasksStore } from "./store/tasks.js";
import { StageRunsStore } from "./store/stage-runs.js";
import { TemplatesStore } from "./store/templates.js";
import { WorkflowStore } from "./store/workflow.js";
import { runMigrations } from "./store/migrations/index.js";
import { presentTaskEvent, type TaskEventDto, type TaskEventRow } from "./domain/task-events.js";

export class DeskStore {
  readonly db: Database.Database;
  readonly settings: SettingsStore;
  readonly audit: AdminAuditStore;
  readonly auth: AuthStore;
  readonly connections: ConnectionsStore;
  readonly collaboration: CollaborationStore;
  readonly tasks: TasksStore;
  readonly templates: TemplatesStore;
  readonly workflow: WorkflowStore;
  readonly runs: StageRunsStore;
  readonly events: EventsStore;
  readonly modelSwitch: ModelSwitchStore;
  readonly shares: SharesStore;
  readonly setupProposals: SetupProposalsStore;
  readonly scheduleImports: ScheduleImportsStore;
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
    this.settings = new SettingsStore(this.db);
    this.audit = new AdminAuditStore(this.db);
    this.auth = new AuthStore(this.db);
    this.connections = new ConnectionsStore(this.db);
    this.collaboration = new CollaborationStore(this.db);
    this.events = new EventsStore(this.db);
    this.modelSwitch = new ModelSwitchStore(this.db);
    this.shares = new SharesStore(this.db);
    this.setupProposals = new SetupProposalsStore(this.db);
    this.scheduleImports = new ScheduleImportsStore(this.db);
    this.tasks = new TasksStore(this.db, this.collaboration, {
      transaction: (fn) => this.transaction(fn),
      appendTaskEvent: (event) => {
        this.workflow.appendTaskEvent(event);
      },
    });
    this.templates = new TemplatesStore(this.db, this.audit);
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