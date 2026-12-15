import { describe, expect, it } from "vitest";
import {
  ACTOR_TYPES,
  ADMIN_AUDIT_ENTRIES,
  ATTACHMENT_STORAGE_BACKENDS,
  COVERAGE_STATUSES,
  EVIDENCE_KINDS,
  EVIDENCE_STATUSES,
  EXTERNAL_EVENT_STATUSES,
  HUMAN_AGENT_ACTOR_TYPES,
  LINK_RELATIONS,
  MODEL_SWITCH_OUTCOMES,
  OPEN_STAGE_RUN_STATUSES,
  SCHEDULING_POLICIES,
  SETUP_PROPOSAL_STATUSES,
  STAGE_KINDS,
  STAGE_RUN_STATUSES,
  STAGE_WAIT_STATUSES,
  TASK_PRIORITIES,
  TASK_STAGE_STATUSES,
  TASK_STATUSES,
  TIMEOUT_ESCALATION_MODES,
  WORKFLOW_STATES,
  isExternalEventStatus,
  isLinkRelation,
  isModelSwitchOutcome,
  isOpenStageRunStatus,
  isSchedulingPolicy,
  isStageKind,
  isTaskPriority,
  isTaskStatus,
  isTimeoutEscalationMode,
  isWorkflowState,
} from "@shared/vocab.js";

/** Quote form copied into CHECK(... IN (...)) by server/store/migrations/001-base-schema.ts. */
function checkInList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(", ");
}

const LISTS = [
  TASK_STATUSES,
  TASK_PRIORITIES,
  WORKFLOW_STATES,
  SCHEDULING_POLICIES,
  TIMEOUT_ESCALATION_MODES,
  STAGE_KINDS,
  TASK_STAGE_STATUSES,
  STAGE_RUN_STATUSES,
  OPEN_STAGE_RUN_STATUSES,
  LINK_RELATIONS,
  ACTOR_TYPES,
  HUMAN_AGENT_ACTOR_TYPES,
  EVIDENCE_KINDS,
  EVIDENCE_STATUSES,
  COVERAGE_STATUSES,
  ATTACHMENT_STORAGE_BACKENDS,
  ADMIN_AUDIT_ENTRIES,
  EXTERNAL_EVENT_STATUSES,
  MODEL_SWITCH_OUTCOMES,
  STAGE_WAIT_STATUSES,
  SETUP_PROPOSAL_STATUSES,
] as const;

describe("status vocabulary", () => {
  it("keeps every list non-empty, trimmed, and duplicate-free", () => {
    for (const values of LISTS) {
      expect(values.length).toBeGreaterThan(0);
      expect(new Set(values).size).toBe(values.length);
      for (const value of values) {
        expect(value.length).toBeGreaterThan(0);
        expect(value).toBe(value.trim());
      }
    }
  });

  it("quotes CHECK lists in the historical order", () => {
    expect(checkInList(STAGE_KINDS)).toBe("'agent', 'human_only', 'delay'");
    expect(checkInList(TASK_STAGE_STATUSES)).toBe("'pending', 'active', 'delivered', 'rejected', 'skipped'");
    expect(checkInList(STAGE_RUN_STATUSES)).toBe("'starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery', 'delivered', 'rejected', 'error', 'canceled'");
    expect(checkInList(EVIDENCE_KINDS)).toBe("'diff', 'check', 'review', 'note'");
    expect(checkInList(EVIDENCE_STATUSES)).toBe("'pass', 'fail', 'warn', 'skipped', 'info'");
    expect(checkInList(ACTOR_TYPES)).toBe("'human', 'agent', 'system'");
    expect(checkInList(HUMAN_AGENT_ACTOR_TYPES)).toBe("'human', 'agent'");
    expect(checkInList(ATTACHMENT_STORAGE_BACKENDS)).toBe("'local', 's3'");
    expect(checkInList(LINK_RELATIONS)).toBe("'relates_to', 'blocks', 'parent_of'");
    expect(checkInList(ADMIN_AUDIT_ENTRIES)).toBe("'human_rest', 'admin_rest', 'mcp'");
    expect(checkInList(EXTERNAL_EVENT_STATUSES)).toBe("'processed', 'deduplicated', 'ignored', 'error'");
    expect(checkInList(MODEL_SWITCH_OUTCOMES)).toBe("'switched', 'skipped', 'failed'");
    expect(checkInList(STAGE_WAIT_STATUSES)).toBe("'active', 'satisfied', 'canceled'");
    expect(checkInList(SETUP_PROPOSAL_STATUSES)).toBe("'pending_confirmation', 'applying', 'partial_failed', 'applied', 'superseded'");
    expect(checkInList(TASK_STATUSES)).toBe("'backlog', 'in_progress', 'blocked', 'awaiting_review', 'done', 'closed'");
    expect(checkInList(TASK_PRIORITIES)).toBe("'urgent', 'high', 'medium', 'low', 'none'");
    expect(checkInList(WORKFLOW_STATES)).toBe("'idle', 'waiting_dependencies', 'waiting_slot', 'waiting_timer', 'running', 'waiting_human', 'awaiting_delivery', 'blocked', 'completed', 'closed', 'failed'");
    expect(checkInList(SCHEDULING_POLICIES)).toBe("'continue_current', 'earlier_first'");
    expect(checkInList(TIMEOUT_ESCALATION_MODES)).toBe("'inbox', 'inbox_and_notify'");
    expect(checkInList(OPEN_STAGE_RUN_STATUSES)).toBe("'starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery'");
  });

  it("keeps open runs and human/agent actors inside the wider lists", () => {
    for (const status of OPEN_STAGE_RUN_STATUSES) expect(STAGE_RUN_STATUSES).toContain(status);
    for (const actor of HUMAN_AGENT_ACTOR_TYPES) expect(ACTOR_TYPES).toContain(actor);
    expect(isOpenStageRunStatus("delivered")).toBe(false);
    expect(isOpenStageRunStatus("canceled")).toBe(false);
  });

  it("accepts listed values and rejects lookalikes", () => {
    expect(STAGE_KINDS.every(isStageKind)).toBe(true);
    expect(isStageKind("agent_auto")).toBe(false);
    expect(isStageKind("Agent")).toBe(false);
    expect(isStageKind("")).toBe(false);
    expect(isStageKind(" agent")).toBe(false);
    expect(isStageKind("delay ")).toBe(false);

    expect(LINK_RELATIONS.every(isLinkRelation)).toBe(true);
    expect(isLinkRelation("parent")).toBe(false);
    expect(isLinkRelation("blocks ")).toBe(false);

    expect(TASK_STATUSES.every(isTaskStatus)).toBe(true);
    expect(isTaskStatus("ready")).toBe(false);
    expect(isTaskStatus("done ")).toBe(false);

    expect(TASK_PRIORITIES.every(isTaskPriority)).toBe(true);
    expect(isTaskPriority("normal")).toBe(false);
    expect(isTaskPriority("NONE")).toBe(false);

    expect(WORKFLOW_STATES.every(isWorkflowState)).toBe(true);
    expect(isWorkflowState("waiting")).toBe(false);
    expect(isWorkflowState("idle ")).toBe(false);

    expect(TIMEOUT_ESCALATION_MODES.every(isTimeoutEscalationMode)).toBe(true);
    expect(isTimeoutEscalationMode("notify")).toBe(false);
    expect(isTimeoutEscalationMode("inbox ")).toBe(false);

    expect(EXTERNAL_EVENT_STATUSES.every(isExternalEventStatus)).toBe(true);
    expect(isExternalEventStatus("pending")).toBe(false);
    expect(isExternalEventStatus("error ")).toBe(false);

    expect(MODEL_SWITCH_OUTCOMES.every(isModelSwitchOutcome)).toBe(true);
    expect(isModelSwitchOutcome("success")).toBe(false);
    expect(isModelSwitchOutcome("failed ")).toBe(false);

    expect(OPEN_STAGE_RUN_STATUSES.every(isOpenStageRunStatus)).toBe(true);
    expect(isOpenStageRunStatus("error")).toBe(false);
    expect(isOpenStageRunStatus("starting ")).toBe(false);
  });

  it("rejects non-strings for scheduling policy", () => {
    expect(SCHEDULING_POLICIES.every((value) => isSchedulingPolicy(value))).toBe(true);
    expect(isSchedulingPolicy("later_first")).toBe(false);
    expect(isSchedulingPolicy("continue_current ")).toBe(false);
    expect(isSchedulingPolicy("")).toBe(false);
    expect(isSchedulingPolicy(null)).toBe(false);
    expect(isSchedulingPolicy(undefined)).toBe(false);
    expect(isSchedulingPolicy(1)).toBe(false);
    expect(isSchedulingPolicy({ value: "continue_current" })).toBe(false);
  });
});
