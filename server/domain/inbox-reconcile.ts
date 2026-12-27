import type { FolioStore } from "../store/index.js";
import type { InboxTaskRow } from "../store/inbox-queries.js";
import type { InboxNotificationStateRow } from "../store/outbound-webhooks.js";
import {
  evaluateTaskInbox,
  evaluateTaskInboxForRow,
  evaluateTasksInboxBatch,
  type EvaluatedTaskInbox,
} from "./inbox.js";

export const INBOX_LEDGER_SEEDED_SETTING = "inbox_event_ledger_seeded";

/**
 * First-upgrade silent seeding: records all currently-in-inbox tasks into
 * `inbox_notification_state` without emitting historical `inbox.entered` events.
 */
export function seedInboxNotificationLedgerIfNeeded(store: FolioStore, nowIso = new Date().toISOString()): boolean {
  if (!store.outboundWebhooks || !store.settings) return false;
  if (store.settings.getSetting(INBOX_LEDGER_SEEDED_SETTING) === "1") return false;
  return store.transaction(() => {
    if (store.settings.getSetting(INBOX_LEDGER_SEEDED_SETTING) === "1") return false;
    if (store.inbox) {
      const activeTasks = store.inbox.listActiveTasksForInbox();
      const evaluatedById = evaluateTasksInboxBatch(store, activeTasks);
      for (const taskId of store.outboundWebhooks.listInboxStateTaskIds()) {
        if (!evaluatedById.has(taskId)) {
          store.outboundWebhooks.deleteInboxState(taskId);
        }
      }
      for (const [taskId, evaluated] of evaluatedById) {
        store.outboundWebhooks.upsertInboxState({
          task_id: taskId,
          reason: evaluated.chosen.reason,
          run_id: evaluated.currentRun?.id ?? null,
          cycle_key: evaluated.cycleKey,
          updated_at: nowIso,
        });
      }
    } else {
      for (const task of store.tasks.listTasks({})) {
        const evaluated = evaluateTaskInboxForRow(store, task);
        if (!evaluated) {
          store.outboundWebhooks.deleteInboxState(task.id);
          continue;
        }
        store.outboundWebhooks.upsertInboxState({
          task_id: task.id,
          reason: evaluated.chosen.reason,
          run_id: evaluated.currentRun?.id ?? null,
          cycle_key: evaluated.cycleKey,
          updated_at: nowIso,
        });
      }
    }
    store.settings.setSetting(INBOX_LEDGER_SEEDED_SETTING, "1");
    return true;
  });
}

function applyReconciliationOutcome(
  store: FolioStore,
  taskId: string,
  existing: InboxNotificationStateRow | null,
  evaluated: EvaluatedTaskInbox | null,
  nowIso: string,
  isRepair = false,
): void {
  if (!evaluated) {
    if (existing) {
      store.outboundWebhooks.deleteInboxState(taskId);
      store.noteTaskChange?.(taskId);
    }
    return;
  }
  const nextReason = evaluated.chosen.reason;
  const nextCycleKey = evaluated.cycleKey;
  const nextRunId = evaluated.currentRun?.id ?? null;
  if (existing && existing.reason === nextReason && existing.cycle_key === nextCycleKey && existing.run_id === nextRunId) {
    return;
  }
  const sameCycle = Boolean(existing && existing.reason === nextReason && existing.cycle_key === nextCycleKey);
  if (sameCycle) {
    store.outboundWebhooks.upsertInboxState({
      task_id: taskId,
      reason: nextReason,
      run_id: nextRunId,
      cycle_key: nextCycleKey,
      entered_seq: existing?.entered_seq ?? null,
      updated_at: nowIso,
    });
    store.noteTaskChange?.(taskId);
    return;
  }
  // E2 mutual exclusion: `stage_timeout` is recorded in ledger for transition
  // tracking, but notifications are emitted solely by `stage.timeout_escalated`.
  // Startup repair (`reconcileAllInboxNotifications`) writes entered_seq = NULL
  // so it is never treated as a real business transition edge.
  let enteredSeq: number | null = null;
  if (nextReason !== "stage_timeout") {
    const emitted = store.workflow.appendTaskEvent({
      type: "inbox.entered",
      taskId,
      projectId: evaluated.task.project_id,
      stageId: evaluated.stage?.id ?? evaluated.task.current_stage_id ?? null,
      stageRunId: evaluated.currentRun?.id ?? null,
      at: nowIso,
      payload: {
        reason: nextReason,
        previousReason: existing?.reason ?? null,
        stageName: evaluated.stage?.name ?? null,
        stageKind: evaluated.stage?.kind ?? null,
        waitingActor: evaluated.waitingActor,
        detail: evaluated.chosen.detail.en.slice(0, 300),
      },
    });
    if (!isRepair && emitted && typeof emitted.seq === "number") {
      enteredSeq = emitted.seq;
    }
  }
  store.outboundWebhooks.upsertInboxState({
    task_id: taskId,
    reason: nextReason,
    run_id: nextRunId,
    cycle_key: nextCycleKey,
    entered_seq: enteredSeq,
    updated_at: nowIso,
  });
  store.noteTaskChange?.(taskId);
}

function reconcileScopedInboxTasks(
  store: FolioStore,
  taskIds: Iterable<string>,
  options: { includeDependents?: boolean; now?: string; seededTasksById?: ReadonlyMap<string, InboxTaskRow>; isRepair?: boolean },
): void {
  if (!store.outboundWebhooks) return;
  const initial = [...new Set(taskIds)].filter(Boolean);
  if (initial.length === 0) return;
  const nowIso = options.now ?? new Date().toISOString();
  const isRepair = options.isRepair === true;
  const run = () => {
    const scope = new Set(initial);
    if (options.includeDependents) {
      for (const dependentId of store.outboundWebhooks.collectDownstreamAndWaiterTaskIds(initial)) {
        scope.add(dependentId);
      }
    }
    if (scope.size > 1 && store.inbox) {
      const scopeIds = [...scope];
      const existingById = store.inbox.listInboxStatesByTaskIds(scopeIds);
      const tasksById = new Map<string, InboxTaskRow>(options.seededTasksById);
      const missingTaskIds = scopeIds.filter((id) => !tasksById.has(id));
      if (missingTaskIds.length > 0) {
        for (const [id, row] of store.inbox.listTasksByIds(missingTaskIds)) {
          tasksById.set(id, row);
        }
      }
      const presentTasks = scopeIds
        .map((id) => tasksById.get(id))
        .filter((row): row is InboxTaskRow => row !== undefined);
      const evaluatedById = evaluateTasksInboxBatch(store, presentTasks, {
        knownTasksById: tasksById,
        includeStage: true,
      });
      for (const taskId of scopeIds) {
        applyReconciliationOutcome(
          store,
          taskId,
          existingById.get(taskId) ?? null,
          evaluatedById.get(taskId) ?? null,
          nowIso,
          isRepair,
        );
      }
      return;
    }
    for (const taskId of scope) {
      applyReconciliationOutcome(
        store,
        taskId,
        store.outboundWebhooks.getInboxState(taskId),
        evaluateTaskInbox(store, taskId),
        nowIso,
        isRepair,
      );
    }
  };
  if (store.db?.inTransaction) {
    run();
  } else {
    store.transaction(run);
  }
}

/**
 * Reconciles `inbox_notification_state` for a bounded set of tasks inside a
 * transaction and appends `inbox.entered` task events when a task enters the
 * inbox or transitions to a new `(reason, cycle_key)` (excluding `stage_timeout`,
 * which is tracked in state for E2 mutual exclusion and covered exclusively by
 * `stage.timeout_escalated`).
 */
export function reconcileInboxNotificationTasks(
  store: FolioStore,
  taskIds: Iterable<string>,
  options?: { includeDependents?: boolean; now?: string },
): void {
  reconcileScopedInboxTasks(store, taskIds, options ?? {});
}

/**
 * Full startup repair reconciliation after silent first-upgrade seeding.
 */
export function reconcileAllInboxNotifications(store: FolioStore, nowIso = new Date().toISOString()): void {
  seedInboxNotificationLedgerIfNeeded(store, nowIso);
  store.transaction(() => {
    const allIds = new Set<string>(store.outboundWebhooks.listInboxStateTaskIds());
    if (store.inbox) {
      const activeTasks = store.inbox.listActiveTasksForInbox();
      const activeById = new Map<string, InboxTaskRow>();
      for (const task of activeTasks) {
        activeById.set(task.id, task);
        allIds.add(task.id);
      }
      if (allIds.size > 0) {
        reconcileScopedInboxTasks(store, allIds, { now: nowIso, seededTasksById: activeById, isRepair: true });
      }
      return;
    }
    for (const task of store.tasks.listTasks({})) {
      allIds.add(task.id);
    }
    if (allIds.size > 0) {
      reconcileScopedInboxTasks(store, allIds, { now: nowIso, isRepair: true });
    }
  });
}

/**
 * Registers the inbox reconciler hook on `FolioStore` so store-level writes
 * (e.g. Paseo observation syncs, task/project deletions, dispatch updates)
 * reconcile inside their own transactions without creating store→domain cycles.
 */
export function attachInboxReconciler(store: FolioStore): void {
  if (typeof store.setInboxReconciler !== "function") return;
  store.setInboxReconciler((taskIds, options) => {
    reconcileInboxNotificationTasks(store, taskIds, options);
  });
}
