import type { FolioStore } from "../store/index.js";
import type { SessionWatchHeadRow } from "../store/session-watches.js";
import { buildTaskProgressSnapshot } from "./session-watch-messages.js";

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
  const terminalType = outcome === "closed" ? "task.closed" : "workflow.completed";
  const types = ["stage.entered", "stage.rejected", "workflow.started", terminalType];
  if (!store.workflow.taskHasStages(taskId)) types.push("task.status_changed");
  let candidate: number | null = null;
  let cursor = 0;
  for (;;) {
    const events = store.workflow.listTaskEventRoundCandidates(taskId, types, cursor, EVENT_PAGE_LIMIT);
    for (const evt of events) {
      if (evt.type === terminalType) {
        candidate ??= evt.seq;
      } else if (evt.type === "task.status_changed") {
        const payload = parsePayload(evt.payload_json);
        if (payload?.from === "done" && payload?.to !== "done") candidate = null;
        else if (outcome === "completed" && payload?.to === "done") candidate ??= evt.seq;
      } else {
        candidate = null; // The next terminal edge belongs to a new round.
      }
    }
    if (events.length < EVENT_PAGE_LIMIT) return candidate;
    cursor = events.at(-1)!.seq;
  }
}

/** Finds the real `stage.timeout_escalated` event seq matching the current run and escalationCount (E2). */
function findMatchingTimeoutEscalationSeq(
  store: FolioStore,
  taskId: string,
  runId: string | null,
  escalationCount: number | null | undefined,
): number | null {
  if (!runId) return null;
  const rows = store.workflow.listRecentTimeoutEscalations(taskId, runId);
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

function parsePayload(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
