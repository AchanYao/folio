import { parseResourceResumeJson, type ResourceResumeRecord } from "@shared/resource-pools.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { parsePendingSwitch, switchResumeOwnedByRun, type PendingSwitch } from "./model-switch-state.js";

export function continueIntentMessageId(pending: Pick<PendingSwitch, "nonce" | "messageId">): string {
  return pending.messageId ?? pending.nonce;
}

/** The owner handles these before ordinary terminal observation can replay a fault. */
export function observePendingContinue(run: StageRunRow, changed = true): boolean {
  const plan = parsePendingSwitch(run.pending_switch_json);
  if (plan?.transport !== "continue") return false;
  const parsed = parseResourceResumeJson(run.resource_resume_json);
  if (!parsed.ok) return changed;
  if (parsed.resume) return parsed.resume.kind === "switch_model"
    && (changed || (parsed.resume.phase === "queued" && run.status === "running"));
  return changed && plan.phase !== "intent";
}

export function alignedContinueIntent(run: StageRunRow, record: ResourceResumeRecord): PendingSwitch | null {
  if (!switchResumeOwnedByRun(run, record)) return null;
  const pending = parsePendingSwitch(run.pending_switch_json);
  if (!pending || pending.transport !== "continue" || pending.phase !== "intent" || pending.oldAgentId !== run.paseo_agent_id) return null;
  if (continueIntentMessageId(pending) === record.messageId) return null;
  return { ...pending, nonce: record.messageId, messageId: record.messageId };
}

export function alignContinueIntentInTx(store: FolioStore, run: StageRunRow, record: ResourceResumeRecord): PendingSwitch | null {
  const current = store.runs.getStageRun(run.id);
  if (!current) return null;
  const task = store.tasks.getTask(current.task_id);
  if (!task || task.current_run_id !== current.id) return null;
  const aligned = alignedContinueIntent(current, record);
  if (!aligned) return null;
  store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(aligned), updated_at: record.updatedAt });
  return aligned;
}

/** Keep the queue position while a different live turn holds the run point. */
export function writeContinueWaitStateInTx(
  store: FolioStore, run: StageRunRow, task: TaskRow,
  input: { status: "running" | "awaiting_delivery"; now: string; humanHeld: boolean; requeue?: ResourceResumeRecord },
): void {
  const { status, now, humanHeld, requeue } = input;
  const keepPermissionBlock = status === "running" && task.workflow_state === "blocked";
  store.runs.updateStageRun(run.id, {
    status,
    ...(status === "running" && run.status !== "running" ? { active_running_since: now, timeout_escalated_at: null, timeout_snoozed_until: null } : {}),
    ...(requeue ? { resource_resume_json: JSON.stringify({ ...requeue, phase: "queued", updatedAt: now }) } : {}),
    updated_at: now,
  });
  store.tasks.updateTask(task.id, {
    ...(keepPermissionBlock ? {} : { workflow_state: status }),
    ...(humanHeld || keepPermissionBlock ? {} : { status: "in_progress" as const }),
    slot_wait_seq: task.slot_wait_seq ?? store.resources.nextSlotWaitSeq(),
    slot_continuation: 0,
    updated_at: now,
  });
  reconcileInboxNotificationTasks(store, [task.id], { now });
}
