import type { FolioStore } from "../store/index.js";
import { evaluateTaskInbox, evaluateTaskInboxForRow } from "./inbox.js";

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
    store.settings.setSetting(INBOX_LEDGER_SEEDED_SETTING, "1");
    return true;
  });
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
  if (!store.outboundWebhooks) return;
  const initial = [...new Set(taskIds)].filter(Boolean);
  if (initial.length === 0) return;
  const nowIso = options?.now ?? new Date().toISOString();
  const run = () => {
    const scope = new Set(initial);
    if (options?.includeDependents) {
      for (const dependentId of store.outboundWebhooks.collectDownstreamAndWaiterTaskIds(initial)) {
        scope.add(dependentId);
      }
    }
    for (const taskId of scope) {
      const existing = store.outboundWebhooks.getInboxState(taskId);
      const evaluated = evaluateTaskInbox(store, taskId);
      if (!evaluated) {
        if (existing) {
          store.outboundWebhooks.deleteInboxState(taskId);
          store.noteTaskChange?.(taskId);
        }
        continue;
      }
      const nextReason = evaluated.chosen.reason;
      const nextCycleKey = evaluated.cycleKey;
      const nextRunId = evaluated.currentRun?.id ?? null;
      if (existing && existing.reason === nextReason && existing.cycle_key === nextCycleKey && existing.run_id === nextRunId) {
        continue;
      }
      store.outboundWebhooks.upsertInboxState({
        task_id: taskId,
        reason: nextReason,
        run_id: nextRunId,
        cycle_key: nextCycleKey,
        updated_at: nowIso,
      });
      store.noteTaskChange?.(taskId);
      if (existing && existing.reason === nextReason && existing.cycle_key === nextCycleKey) {
        continue;
      }
      // E2 mutual exclusion: `stage_timeout` is recorded in ledger for transition
      // tracking, but notifications are emitted solely by `stage.timeout_escalated`.
      if (nextReason === "stage_timeout") continue;
      store.workflow.appendTaskEvent({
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
    }
  };
  if (store.db?.inTransaction) {
    run();
  } else {
    store.transaction(run);
  }
}

/**
 * Full startup repair reconciliation after silent first-upgrade seeding.
 */
export function reconcileAllInboxNotifications(store: FolioStore, nowIso = new Date().toISOString()): void {
  seedInboxNotificationLedgerIfNeeded(store, nowIso);
  store.transaction(() => {
    const allIds = new Set<string>(store.outboundWebhooks.listInboxStateTaskIds());
    for (const task of store.tasks.listTasks({})) {
      allIds.add(task.id);
    }
    if (allIds.size > 0) {
      reconcileInboxNotificationTasks(store, allIds, { now: nowIso });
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
