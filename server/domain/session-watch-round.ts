import type { FolioStore } from "../store/index.js";
import type { SessionWatchHeadRow } from "../store/session-watches.js";
import { buildTaskProgressSnapshot } from "./session-watch-messages.js";
import type { TaskEventRow } from "./task-events.js";

const EVENT_PAGE_LIMIT = 200;

export type CurrentTaskRound =
  | {
    kind: "completed" | "closed";
    cycleKey: string;
    eventSeq: number;
    reason: "completed" | "closed";
  }
  | {
    kind: "attention";
    cycleKey: string;
    eventSeq: number;
    reason: string;
  };

/** Finds the canonical terminal event seq for the latest terminal transition (never stage.delivered). */
export function findCanonicalTerminalSeq(store: FolioStore, taskId: string, outcome: "completed" | "closed"): number | null {
  const hasStages = store.workflow.taskHasStages(taskId);
  const events = readTaskEventsForTask(store, taskId);
  let latestReopenSeq = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]!;
    if (evt.type === "stage.entered" || evt.type === "stage.rejected" || evt.type === "workflow.started") {
      latestReopenSeq = evt.seq;
      break;
    }
    if (!hasStages && evt.type === "task.status_changed") {
      const payload = parsePayload(evt.payload_json);
      if (payload?.from === "done" && payload?.to !== "done") {
        latestReopenSeq = evt.seq;
        break;
      }
    }
  }
  for (const evt of events) {
    if (evt.seq <= latestReopenSeq) continue;
    if (outcome === "closed" && evt.type === "task.closed") return evt.seq;
    if (outcome === "completed") {
      if (evt.type === "workflow.completed") return evt.seq;
      if (!hasStages && evt.type === "task.status_changed") {
        const payload = parsePayload(evt.payload_json);
        if (payload?.to === "done") return evt.seq;
      }
    }
  }
  return null;
}

/** Finds the real `stage.timeout_escalated` event seq matching the current run and escalationCount (E2). */
function findMatchingTimeoutEscalationSeq(
  store: FolioStore,
  taskId: string,
  runId: string | null,
  escalationCount: number | null | undefined,
): number | null {
  if (!runId) return null;
  const rows = store.db.prepare(
    `SELECT seq, payload_json FROM task_events
     WHERE task_id = ? AND type = 'stage.timeout_escalated' AND stage_run_id = ?
     ORDER BY seq DESC LIMIT 20`,
  ).all(taskId, runId) as Array<{ seq: number; payload_json: string }>;
  for (const row of rows) {
    if (escalationCount === null || escalationCount === undefined) return row.seq;
    const payload = parsePayload(row.payload_json);
    const count = typeof payload?.escalationCount === "number" ? payload.escalationCount : null;
    if (count === escalationCount) return row.seq;
  }
  return null;
}

/**
 * Resolves the task's current real notification round `(kind, cycleKey, eventSeq)`
 * strictly from canonical persisted edges (`inbox_notification_state.entered_seq`,
 * `stage.timeout_escalated`, or canonical terminal event seq). Returns null if the
 * task has no real notify-worthy edge (e.g. startup repair NULL round, waiting_slot,
 * waiting_timer, normal progress).
 */
export function resolveCurrentTaskRound(
  store: FolioStore,
  taskId: string,
  snap: ReturnType<typeof buildTaskProgressSnapshot>,
): CurrentTaskRound | null {
  if (snap.outcome !== null) {
    const seq = findCanonicalTerminalSeq(store, taskId, snap.outcome);
    if (seq === null || seq <= 0) return null;
    return { kind: snap.outcome, cycleKey: `terminal|${snap.outcome}`, eventSeq: seq, reason: snap.outcome };
  }
  if (!snap.evaluated) return null;
  const reason = snap.evaluated.chosen.reason;
  const cycleKey = snap.evaluated.cycleKey;
  if (reason === "stage_timeout") {
    const runId = snap.evaluated.currentRun?.id ?? null;
    const esc = (snap.evaluated.currentRun as unknown as { timeout_escalation_count?: number } | null)?.timeout_escalation_count ?? null;
    const seq = findMatchingTimeoutEscalationSeq(store, taskId, runId, esc);
    if (seq === null || seq <= 0) return null;
    return { kind: "attention", cycleKey, eventSeq: seq, reason };
  }
  const inboxState = store.outboundWebhooks.getInboxState(taskId);
  if (!inboxState || inboxState.cycle_key !== cycleKey) return null;
  const enteredSeq = inboxState.entered_seq ?? null;
  if (enteredSeq === null || enteredSeq <= 0) return null;
  return { kind: "attention", cycleKey, eventSeq: enteredSeq, reason };
}

export function isHeadRoundCovered(head: SessionWatchHeadRow, round: CurrentTaskRound): boolean {
  if (round.kind === "attention") {
    return head.last_covered_attention_key === round.cycleKey
      && head.last_covered_attention_seq !== null
      && head.last_covered_attention_seq >= round.eventSeq;
  }
  return head.last_covered_terminal_kind === round.kind
    && head.last_covered_terminal_seq !== null
    && head.last_covered_terminal_seq >= round.eventSeq;
}

export function matchesBlockedRound(head: SessionWatchHeadRow, round: CurrentTaskRound): boolean {
  if (!head.blocked_round_kind || !head.blocked_round_key) return false;
  if (head.blocked_round_kind !== round.kind) return false;
  if (head.blocked_round_key !== round.cycleKey) return false;
  if (head.blocked_round_event_seq === null || head.blocked_round_event_seq === 0) return true;
  return head.blocked_round_event_seq === round.eventSeq;
}

function readTaskEventsForTask(store: FolioStore, taskId: string): TaskEventRow[] {
  const collected: TaskEventRow[] = [];
  let cursor = 0;
  for (;;) {
    const page = store.db.prepare(
      `SELECT seq, id, type, task_id, project_id, stage_id, stage_run_id, at, payload_json
       FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    ).all(taskId, cursor, EVENT_PAGE_LIMIT) as TaskEventRow[];
    if (page.length === 0) break;
    collected.push(...page);
    cursor = page[page.length - 1]!.seq;
    if (page.length < EVENT_PAGE_LIMIT) break;
  }
  return collected;
}

function parsePayload(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
