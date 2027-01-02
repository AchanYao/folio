import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { types as utilTypes } from "node:util";
import Database from "better-sqlite3";
import { validateExecutionEnvironment } from "@shared/dto/execution-driver.js";
import { createObservability, type Observability } from "../observability/index.js";
import type { SqlMeta } from "../observability/logging.js";
import { AdminAuditStore } from "./audit.js";
import { AuthStore } from "./auth.js";
import { CollaborationStore } from "./collaboration.js";
import { ConnectionsStore } from "./connections.js";
import { EventsStore } from "./events.js";
import { InboxQueriesStore } from "./inbox-queries.js";
import { InsightsStore } from "./insights.js";
import { ModelSwitchStore } from "./model-switch.js";
import { OutboundWebhooksStore } from "./outbound-webhooks.js";
import { ResourceQueriesStore } from "./resource-queries.js";
import { ReviewBriefsStore } from "./review-briefs.js";
import { PromptTemplatesStore } from "./prompt-templates.js";
import { RolesStore } from "./roles.js";
import { ScheduleImportsStore } from "./schedule-imports.js";
import { SessionDispatchOpsStore } from "./session-dispatch-ops.js";
import { SessionWatchesStore } from "./session-watches.js";
import { SCHEDULING_SETTING_KEY, SettingsStore } from "./settings.js";
import { SetupProposalsStore } from "./setup-proposals.js";
import { SharesStore } from "./shares.js";
import { TasksStore } from "./tasks.js";
import { TaskTypesStore } from "./task-types.js";
import { StageRunsStore } from "./stage-runs.js";
import { TemplatesStore } from "./templates.js";
import { WorkspaceLabelStateStore, type DeletedTaskExternalWorkspace, type DeletedTaskMountedLabel } from "./workspace-label-state.js";
import { WorkspaceTitleStateStore } from "./workspace-title-state.js";
import { WorkflowStore } from "./workflow.js";
import { runMigrations } from "./migrations/index.js";
import { presentTaskEvent, type TaskEventDto, type TaskEventRow } from "./task-events.js";

export type FolioStoreWalOptions = {
  journalSizeLimitBytes?: number;
  truncateThresholdBytes?: number;
  idleMs?: number;
};

type WalCheckpointRow = { busy: number; log: number; checkpointed: number };
type SyncResult<T> = T extends PromiseLike<unknown> ? never : T;

export const DEFAULT_BUSY_TIMEOUT_MS = 3_000;
export const DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_WAL_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WAL_IDLE_MS = 10_000;
const SHUTDOWN_CHECKPOINT_BUSY_TIMEOUT_MS = 500;

export class FolioStore {
  readonly db: Database.Database;
  readonly observability: Observability;
  readonly settings: SettingsStore;
  readonly audit: AdminAuditStore;
  readonly auth: AuthStore;
  readonly connections: ConnectionsStore;
  readonly collaboration: CollaborationStore;
  readonly tasks: TasksStore;
  readonly taskTypes: TaskTypesStore;
  readonly roles: RolesStore;
  readonly promptTemplates: PromptTemplatesStore;
  readonly templates: TemplatesStore;
  readonly workflow: WorkflowStore;
  readonly runs: StageRunsStore;
  readonly events: EventsStore;
  readonly inbox: InboxQueriesStore;
  readonly insights: InsightsStore;
  readonly modelSwitch: ModelSwitchStore;
  readonly outboundWebhooks: OutboundWebhooksStore;
  readonly resources: ResourceQueriesStore;
  readonly reviewBriefs: ReviewBriefsStore;
  readonly shares: SharesStore;
  readonly setupProposals: SetupProposalsStore;
  readonly scheduleImports: ScheduleImportsStore;
  readonly sessionDispatchOps: SessionDispatchOpsStore;
  readonly sessionWatches: SessionWatchesStore;
  readonly workspaceLabelState: WorkspaceLabelStateStore;
  readonly workspaceTitleState: WorkspaceTitleStateStore;
  private knownSecretSource: () => readonly string[] = () => [];
  validateExecutionEnvironment = validateExecutionEnvironment;
  private webhookRunSecretSource: (dispatchJson: string | null | undefined) => readonly string[] | null = () => null;
  private inboxReconciler: ((taskIds: readonly string[], options?: { includeDependents?: boolean; now?: string }) => void) | null = null;
  private commitLayers: Array<{
    events: TaskEventRow[];
    readyTaskIds: string[];
    changedTaskIds: string[];
    deletedLabels: DeletedTaskMountedLabel[];
    deletedExternalWorkspaces: DeletedTaskExternalWorkspace[];
  }> = [];
  private commitListeners = new Set<(batch: { events: TaskEventDto[]; readyTaskIds: string[] }) => void>();
  private taskChangeListeners = new Set<(taskIds: string[]) => void>();
  private deletedTaskLabelListeners = new Set<(labels: DeletedTaskMountedLabel[]) => void>();
  private deletedExternalWorkspaceListeners = new Set<(workspaces: DeletedTaskExternalWorkspace[]) => void>();
  private readonly ownsObservability: boolean;
  private readonly file: string;
  private readonly walJournalSizeLimitBytes: number;
  private readonly walTruncateThresholdBytes: number;
  private readonly walIdleMs: number;
  private lastWriteAt = -Infinity;

  constructor(file: string, observability?: Observability, walOptions?: FolioStoreWalOptions) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    this.walJournalSizeLimitBytes = Math.max(0, Math.floor(walOptions?.journalSizeLimitBytes ?? DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES));
    this.walTruncateThresholdBytes = Math.max(0, Math.floor(walOptions?.truncateThresholdBytes ?? DEFAULT_WAL_TRUNCATE_THRESHOLD_BYTES));
    this.walIdleMs = Math.max(0, Math.floor(walOptions?.idleMs ?? DEFAULT_WAL_IDLE_MS));
    this.db = new Database(file);
    const journalMode = this.db.pragma("journal_mode = WAL", { simple: true });
    if (file !== ":memory:" && typeof journalMode === "string" && journalMode.toLowerCase() === "wal") {
      this.db.pragma("synchronous = NORMAL");
    }
    this.db.pragma("foreign_keys = ON");
    this.db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    if (file !== ":memory:") {
      this.db.pragma(`journal_size_limit = ${this.walJournalSizeLimitBytes}`);
    }
    runMigrations(this.db, { schedulingSettingKey: SCHEDULING_SETTING_KEY });
    if (file !== ":memory:") {
      this.reclaimWalIfOversized({ force: true, ignoreThreshold: true });
    }
    this.observability = observability ?? createObservability({ dbFile: file });
    this.ownsObservability = observability === undefined;
    instrumentDatabase(this.db, this.observability, () => {
      this.lastWriteAt = performance.now();
    });
    this.settings = new SettingsStore(this.db);
    this.audit = new AdminAuditStore(this.db);
    this.auth = new AuthStore(this.db);
    this.outboundWebhooks = new OutboundWebhooksStore(this.db);
    this.resources = new ResourceQueriesStore(this.db);
    this.reviewBriefs = new ReviewBriefsStore(this.db);
    this.connections = new ConnectionsStore(this.db, {
      transaction: (fn) => this.transaction(fn),
      reconcileConnectionObservations: (connectionId, agentIds) => {
        const taskIds = this.outboundWebhooks.listOpenRunTaskIdsForConnection(connectionId, agentIds);
        if (taskIds.length > 0) this.reconcileInbox(taskIds);
      },
      listOpenRunTaskIds: (connectionId) => this.outboundWebhooks.listOpenRunTaskIdsForConnection(connectionId),
      reconcileTasks: (taskIds) => {
        this.reconcileInbox(taskIds);
      },
    });
    this.collaboration = new CollaborationStore(this.db);
    this.events = new EventsStore(this.db);
    this.inbox = new InboxQueriesStore(this.db);
    this.insights = new InsightsStore(this.db);
    this.modelSwitch = new ModelSwitchStore(this.db);
    this.shares = new SharesStore(this.db);
    this.setupProposals = new SetupProposalsStore(this.db);
    this.scheduleImports = new ScheduleImportsStore(this.db);
    this.sessionDispatchOps = new SessionDispatchOpsStore(this.db);
    this.sessionWatches = new SessionWatchesStore(this.db);
    this.workspaceLabelState = new WorkspaceLabelStateStore(this.db);
    this.workspaceTitleState = new WorkspaceTitleStateStore(this.db);
    this.taskTypes = new TaskTypesStore(this.db);
    this.roles = new RolesStore(this.db);
    this.promptTemplates = new PromptTemplatesStore(this.db);
    this.tasks = new TasksStore(this.db, this.collaboration, {
      transaction: (fn) => this.transaction(fn),
      appendTaskEvent: (event) => {
        this.workflow.appendTaskEvent(event);
      },
      noteTaskChange: (taskId) => {
        this.noteTaskChange(taskId);
      },
      onBeforeTaskDelete: (taskId) => {
        this.noteDeletedExternalWorkspaces(this.workspaceLabelState.listExternalWorkspacesForTask(taskId));
        this.noteDeletedTaskLabels(this.workspaceLabelState.takeMountedForDeletedTask(taskId));
        this.workspaceTitleState.deleteByTask(taskId);
      },
      onProjectDeleted: (projectId) => {
        this.outboundWebhooks.handleProjectDeleted(projectId, new Date().toISOString());
      },
      collectAffectedOnDelete: (taskIds) => this.outboundWebhooks.collectDownstreamAndWaiterTaskIds(taskIds),
      reconcileInbox: (taskIds) => {
        this.reconcileInbox(taskIds);
      },
    });
    this.templates = new TemplatesStore(this.db, this.audit, this.promptTemplates);
    this.workflow = new WorkflowStore(this.db, this.templates, this.tasks, this.promptTemplates, {
      transaction: (fn) => this.transaction(fn),
      knownSecrets: () => this.knownSecretSource(),
      noteCommit: (event, readyTaskIds) => {
        this.noteCommit(event, readyTaskIds);
      },
    });
    this.runs = new StageRunsStore(this.db, this.workflow, (taskId) => {
      this.noteTaskChange(taskId);
    });
  }

  optimizeStatistics(phase: "startup" | "shutdown"): void {
    if (this.file === ":memory:" || !this.db.open || this.db.inTransaction) return;
    try {
      const busyTimeout = this.db.pragma("busy_timeout", { simple: true }) as number;
      try {
        this.db.pragma("busy_timeout = 0");
        // At startup, include tables not yet queried (0x10000) and keep SQLite's analysis limit (0x10).
        this.db.pragma(phase === "startup" ? "optimize=0x10012" : "optimize");
      } finally {
        this.db.pragma(`busy_timeout = ${busyTimeout}`);
      }
    } catch (error) {
      console.warn("[folio] SQLite 统计维护跳过", phase, error instanceof Error ? error.name : "error");
    }
  }

  reclaimWalIfOversized(options?: { force?: boolean; ignoreThreshold?: boolean }): boolean {
    if (this.file === ":memory:" || !this.db.open || this.db.inTransaction) return false;
    try {
      const walBytes = readWalSizeBytes(`${this.file}-wal`);
      if (walBytes === 0) return false;
      if (!options?.ignoreThreshold && walBytes <= this.walTruncateThresholdBytes) return false;
      if (
        !options?.force
        && walBytes < this.walJournalSizeLimitBytes
        && performance.now() - this.lastWriteAt < this.walIdleMs
      ) {
        return false;
      }
      // Check with zero-wait PASSIVE first, then run TRUNCATE with busy_timeout=0 so external readers never stall the event loop.
      const passive = this.checkpointWal("PASSIVE");
      if (!isFullyCheckpointed(passive)) return false;
      let truncated: WalCheckpointRow | undefined;
      this.db.pragma("busy_timeout = 0");
      try {
        truncated = this.checkpointWal("TRUNCATE");
      } finally {
        if (this.db.open) this.db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
      }
      return isFullyCheckpointed(truncated);
    } catch (error) {
      console.warn("[folio] SQLite WAL 回收跳过", error instanceof Error ? error.name : "error");
      return false;
    }
  }

  close(): void {
    if (!this.db.open) {
      if (this.ownsObservability) this.observability.close();
      return;
    }
    try {
      if (this.file !== ":memory:" && !this.db.inTransaction) {
        try {
          this.db.pragma(`busy_timeout = ${SHUTDOWN_CHECKPOINT_BUSY_TIMEOUT_MS}`);
          this.checkpointWal("TRUNCATE");
        } catch (error) {
          console.warn("[folio] 停机 SQLite WAL 截断跳过", error instanceof Error ? error.name : "error");
        }
      }
    } finally {
      if (this.db.open) this.db.close();
      if (this.ownsObservability) this.observability.close();
    }
  }

  private checkpointWal(mode: "PASSIVE" | "TRUNCATE"): WalCheckpointRow | undefined {
    const rows = this.db.pragma(`wal_checkpoint(${mode})`) as WalCheckpointRow[];
    return rows[0];
  }

  isOpen(): boolean {
    return this.db.open;
  }

  inTransaction(): boolean {
    return this.db.inTransaction;
  }

  /**
   * Same-connection snapshot for trusted synchronous queries, not an SQL or JS sandbox.
   * Callbacks must not schedule work, change PRAGMAs, or publish task changes.
   */
  readTransaction<T>(fn: () => SyncResult<T>): T {
    if (typeof fn !== "function") throw new TypeError("readTransaction callback must be a function");
    if (utilTypes.isAsyncFunction(fn)) {
      throw new Error("readTransaction callback must be synchronous (async functions are not allowed)");
    }

    const prevQueryOnly = Number(this.db.pragma("query_only", { simple: true })) ? 1 : 0;
    try {
      if (prevQueryOnly === 0) this.db.pragma("query_only = 1");
      return this.db.transaction(() => {
        const result = fn();
        if ((typeof result === "object" || typeof result === "function") && result !== null
          && "then" in result && typeof result.then === "function") {
          if (result instanceof Promise) void result.catch(() => {});
          throw new Error("readTransaction callback must be synchronous");
        }
        return result;
      }).deferred();
    } finally {
      if (this.db.open) this.db.pragma(`query_only = ${prevQueryOnly}`);
    }
  }

  transaction<T>(fn: () => T): T {
    this.commitLayers.push({ events: [], readyTaskIds: [], changedTaskIds: [], deletedLabels: [], deletedExternalWorkspaces: [] });
    try {
      const result = this.db.transaction(fn).immediate();
      const layer = this.commitLayers.pop()!;
      const parent = this.commitLayers.at(-1);
      if (parent) {
        parent.events.push(...layer.events);
        for (const taskId of layer.readyTaskIds) {
          if (!parent.readyTaskIds.includes(taskId)) parent.readyTaskIds.push(taskId);
        }
        for (const taskId of layer.changedTaskIds) {
          if (!parent.changedTaskIds.includes(taskId)) parent.changedTaskIds.push(taskId);
        }
        parent.deletedLabels.push(...layer.deletedLabels);
        parent.deletedExternalWorkspaces.push(...layer.deletedExternalWorkspaces);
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

  knownSecrets(): readonly string[] {
    return this.knownSecretSource();
  }

  setWebhookRunSecrets(source: (dispatchJson: string | null | undefined) => readonly string[] | null): void {
    this.webhookRunSecretSource = source;
  }

  webhookRunSecrets(run: { driver_dispatch_json?: string | null }): readonly string[] | null {
    return this.webhookRunSecretSource(run.driver_dispatch_json);
  }

  setInboxReconciler(
    reconciler: ((taskIds: readonly string[], options?: { includeDependents?: boolean; now?: string }) => void) | null,
  ): void {
    this.inboxReconciler = reconciler;
  }

  reconcileInbox(taskIds: readonly string[], options?: { includeDependents?: boolean; now?: string }): void {
    if (!this.inboxReconciler || taskIds.length === 0) return;
    this.inboxReconciler(taskIds, options);
  }

  onCommit(listener: (batch: { events: TaskEventDto[]; readyTaskIds: string[] }) => void): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  onTaskChange(listener: (taskIds: string[]) => void): () => void {
    this.taskChangeListeners.add(listener);
    return () => {
      this.taskChangeListeners.delete(listener);
    };
  }

  onDeletedTaskLabels(listener: (labels: DeletedTaskMountedLabel[]) => void): () => void {
    this.deletedTaskLabelListeners.add(listener);
    return () => {
      this.deletedTaskLabelListeners.delete(listener);
    };
  }

  onDeletedExternalWorkspaces(listener: (workspaces: DeletedTaskExternalWorkspace[]) => void): () => void {
    this.deletedExternalWorkspaceListeners.add(listener);
    return () => {
      this.deletedExternalWorkspaceListeners.delete(listener);
    };
  }

  noteTaskChange(taskId: string): void {
    if (!taskId) return;
    const layer = this.commitLayers.at(-1);
    if (layer) {
      if (!layer.changedTaskIds.includes(taskId)) layer.changedTaskIds.push(taskId);
      return;
    }
    if (this.db.inTransaction) return;
    this.flushTaskChanges([taskId]);
  }

  private noteDeletedTaskLabels(labels: DeletedTaskMountedLabel[]): void {
    if (labels.length === 0) return;
    const layer = this.commitLayers.at(-1);
    if (layer) {
      layer.deletedLabels.push(...labels);
      return;
    }
    if (this.db.inTransaction) return;
    this.flushDeletedTaskLabels(labels);
  }

  private noteDeletedExternalWorkspaces(workspaces: DeletedTaskExternalWorkspace[]): void {
    if (workspaces.length === 0) return;
    const layer = this.commitLayers.at(-1);
    if (layer) {
      layer.deletedExternalWorkspaces.push(...workspaces);
      return;
    }
    if (this.db.inTransaction) return;
    this.flushDeletedExternalWorkspaces(workspaces);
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
    this.flushCommit({ events: event ? [event] : [], readyTaskIds, changedTaskIds: [], deletedLabels: [], deletedExternalWorkspaces: [] });
  }

  private flushCommit(layer: {
    events: TaskEventRow[];
    readyTaskIds: string[];
    changedTaskIds: string[];
    deletedLabels: DeletedTaskMountedLabel[];
    deletedExternalWorkspaces: DeletedTaskExternalWorkspace[];
  }): void {
    if (layer.deletedExternalWorkspaces.length > 0) this.flushDeletedExternalWorkspaces(layer.deletedExternalWorkspaces);
    if (layer.events.length > 0 || layer.readyTaskIds.length > 0) {
      const batch = { events: layer.events.map(presentTaskEvent), readyTaskIds: layer.readyTaskIds };
      for (const listener of this.commitListeners) {
        try {
          listener(batch);
        } catch (error) {
          console.error("[folio] commit listener", error instanceof Error ? error.name : "error");
        }
      }
    }
    if (layer.deletedLabels.length > 0) this.flushDeletedTaskLabels(layer.deletedLabels);
    if (layer.changedTaskIds.length > 0) this.flushTaskChanges(layer.changedTaskIds);
  }

  private flushTaskChanges(taskIds: string[]): void {
    if (taskIds.length === 0 || this.taskChangeListeners.size === 0) return;
    for (const listener of this.taskChangeListeners) {
      try {
        listener(taskIds);
      } catch (error) {
        console.error("[folio] task change listener", error instanceof Error ? error.name : "error");
      }
    }
  }

  private flushDeletedExternalWorkspaces(workspaces: DeletedTaskExternalWorkspace[]): void {
    if (workspaces.length === 0 || this.deletedExternalWorkspaceListeners.size === 0) return;
    for (const listener of this.deletedExternalWorkspaceListeners) {
      try {
        listener(workspaces);
      } catch (error) {
        console.error("[folio] deleted external workspace listener", error instanceof Error ? error.name : "error");
      }
    }
  }

  private flushDeletedTaskLabels(labels: DeletedTaskMountedLabel[]): void {
    if (labels.length === 0 || this.deletedTaskLabelListeners.size === 0) return;
    for (const listener of this.deletedTaskLabelListeners) {
      try {
        listener(labels);
      } catch (error) {
        console.error("[folio] deleted task label listener", error instanceof Error ? error.name : "error");
      }
    }
  }
}

function readWalSizeBytes(walFile: string): number {
  try {
    return statSync(walFile).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

function isFullyCheckpointed(row: WalCheckpointRow | undefined): boolean {
  if (!row) return false;
  return row.busy === 0 && (row.log < 0 || row.checkpointed >= row.log);
}

function isWriteOp(op: SqlMeta["op"]): boolean {
  return op === "insert" || op === "update" || op === "delete";
}

function instrumentDatabase(db: Database.Database, observability: Observability, onWrite: () => void): void {
  const rawPrepare = db.prepare.bind(db);
  const rawExec = db.exec.bind(db);
  const rawTransaction = db.transaction.bind(db);
  db.prepare = ((sql: string) => wrapStatement(rawPrepare(sql), sql, observability, onWrite)) as typeof db.prepare;
  db.exec = ((sql: string) => {
    const meta = observability.sqlMeta(sql);
    const start = performance.now();
    try {
      return rawExec(sql);
    } finally {
      observability.observeDbQuery(meta, performance.now() - start);
      if (isWriteOp(meta.op)) onWrite();
    }
  }) as typeof db.exec;
  db.transaction = ((fn: (...args: never[]) => unknown) => {
    const transaction = rawTransaction(fn) as unknown as ((...args: unknown[]) => unknown) & {
      deferred: (...args: unknown[]) => unknown;
      immediate: (...args: unknown[]) => unknown;
      exclusive: (...args: unknown[]) => unknown;
    };
    return wrapTransaction(transaction, observability);
  }) as typeof db.transaction;
}

function wrapStatement(statement: Database.Statement, sql: string, observability: Observability, onWrite: () => void): Database.Statement {
  const meta = observability.sqlMeta(sql);
  const time = <T>(call: () => T): T => {
    const start = performance.now();
    try {
      return call();
    } finally {
      observability.observeDbQuery(meta, performance.now() - start);
      if (isWriteOp(meta.op)) onWrite();
    }
  };
  const wrapResult = (result: unknown) => (result === statement ? proxy : result);
  const proxy: Database.Statement = new Proxy(statement, {
    get(target, prop) {
      if (prop === "get") return (...args: unknown[]) => time(() => Reflect.apply(target.get, target, args));
      if (prop === "all") return (...args: unknown[]) => time(() => Reflect.apply(target.all, target, args));
      if (prop === "run") return (...args: unknown[]) => time(() => Reflect.apply(target.run, target, args));
      if (prop === "iterate") {
        return (...args: unknown[]) => wrapIterator(Reflect.apply(target.iterate, target, args) as IterableIterator<unknown>, meta, observability, onWrite);
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "pluck" || prop === "raw" || prop === "bind" || prop === "safeIntegers" || prop === "expand") {
        return (...args: unknown[]) => wrapResult(Reflect.apply(value, target, args));
      }
      return value.bind(target);
    },
  });
  return proxy;
}

function wrapIterator(iterator: IterableIterator<unknown>, meta: SqlMeta, observability: Observability, onWrite: () => void): IterableIterator<unknown> {
  let total = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    observability.observeDbQuery(meta, total);
    if (isWriteOp(meta.op)) onWrite();
  };
  const wrapped: IterableIterator<unknown> = {
    next(...args: [] | [undefined]): IteratorResult<unknown> {
      const start = performance.now();
      try {
        const result = iterator.next(...args);
        total += performance.now() - start;
        if (result.done) finish();
        return result;
      } catch (error) {
        total += performance.now() - start;
        finish();
        throw error;
      }
    },
    return(value?: unknown): IteratorResult<unknown> {
      finish();
      return iterator.return ? iterator.return(value as never) : { done: true, value };
    },
    throw(error?: unknown): IteratorResult<unknown> {
      finish();
      if (iterator.throw) return iterator.throw(error);
      throw error;
    },
    [Symbol.iterator]() {
      return wrapped;
    },
  };
  return wrapped;
}

function wrapTransaction<F extends (...args: unknown[]) => unknown>(transaction: F, observability: Observability): F {
  const run = <T>(call: () => T): T => {
    const observation = observability.beginTransaction();
    let outcome: "commit" | "rollback" = "rollback";
    try {
      const result = call();
      outcome = "commit";
      return result;
    } finally {
      observation.end(outcome);
    }
  };
  const native = transaction as F & {
    deferred: (...args: unknown[]) => unknown;
    immediate: (...args: unknown[]) => unknown;
    exclusive: (...args: unknown[]) => unknown;
    database?: unknown;
  };
  const wrapped = ((...args: unknown[]) => run(() => Reflect.apply(transaction, undefined, args))) as unknown as F;
  const variant = (call: (...args: unknown[]) => unknown) => (...args: unknown[]) => run(() => Reflect.apply(call, native, args));
  Object.defineProperties(wrapped, {
    default: { value: wrapped },
    deferred: { value: variant(native.deferred) },
    immediate: { value: variant(native.immediate) },
    exclusive: { value: variant(native.exclusive) },
    database: { value: native.database },
  });
  return wrapped;
}