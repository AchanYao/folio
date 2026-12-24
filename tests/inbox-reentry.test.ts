import { describe, expect, it } from "vitest";
import {
  applyLiveInbox,
  completeInboxItem,
  freezeInbox,
  inboxItemFingerprint,
  mergeInboxPending,
  nextUnhandled,
  reopenInboxTask,
  resortInbox,
  selectInboxTask,
} from "../client/src/lib/inbox-session.js";
import {
  applyFreshBoardReview,
  boardReviewRoundKey,
  completeBoardReviewItem,
  freezeBoardReview,
  markBoardReviewDeparted,
  nextUnhandledReview,
  reopenBoardReviewTask,
  selectBoardReviewTask,
} from "../client/src/features/board/review-queue.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";

const baseTime = "2026-12-24T00:00:00.000Z";
const laterTime = "2026-12-24T01:00:00.000Z";

function item(taskId: string, extra: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    taskId,
    title: `Task ${taskId}`,
    projectName: "Folio",
    status: "in_progress",
    priority: "medium",
    reason: "awaiting_review",
    detail: "waiting",
    detailByLanguage: { "zh-CN": "等待验收", en: "Waiting review" },
    updatedAt: baseTime,
    stageKind: "human_only",
    stageName: "Review",
    currentStageId: `stg_${taskId}_1`,
    currentRunId: `run_${taskId}_1`,
    briefSummary: null,
    workflowState: "waiting_human",
    waitingSince: baseTime,
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "reviewer", label: "Owner" },
    ...extra,
  };
}

describe("inboxItemFingerprint", () => {
  it("ignores volatile metadata edits that do not start a new inbox round", () => {
    const base = item("a");
    const edited = item("a", {
      title: "Renamed title",
      projectName: "Other project",
      priority: "urgent",
      updatedAt: laterTime,
      stageName: "Renamed stage",
      detail: "Updated detail",
      detailByLanguage: { "zh-CN": "新文案", en: "New copy" },
      blockedDependentsCount: 3,
      blockedDependents: [{ taskId: "dep_1", title: "Dep", unlockStageName: null }],
      rejectRisk: { level: "soft_limit", count: 2, softLimit: 3, hardLimit: 6, parked: false },
      waitingActor: { kind: "stage_agent", label: "Other" },
    });
    expect(inboxItemFingerprint(edited)).toBe(inboxItemFingerprint(base));
  });

  it("changes on every authoritative reentry field", () => {
    const base = item("a", {
      briefSummary: {
        id: "brf_1",
        taskId: "a",
        taskStageId: "stg_a_1",
        stageName: "Review",
        stagePosition: 0,
        kind: "decision",
        latestRev: 1,
        status: "pending_review",
        activeRunId: "run_a_1",
        approvalEffect: "complete_stage",
        title: "Brief",
        bottomLine: "v1",
        decisionCount: 0,
        openAnnotationCount: 0,
        totalAnnotationCount: 0,
        createdAt: baseTime,
        updatedAt: baseTime,
      },
      timeout: { runId: "run_a_1", escalatedAt: baseTime, mode: "inbox" },
    });
    const baseKey = inboxItemFingerprint(base);
    expect(inboxItemFingerprint({ ...base, reason: "awaiting_delivery" })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, currentStageId: "stg_a_2" })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, currentRunId: "run_a_2" })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, workflowState: "awaiting_delivery" })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, briefSummary: { ...base.briefSummary!, id: "brf_2" } })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, briefSummary: { ...base.briefSummary!, latestRev: 2 } })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, timeout: { ...base.timeout!, runId: "run_a_2" } })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, timeout: { ...base.timeout!, escalatedAt: laterTime } })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, rejectRisk: { ...base.rejectRisk, parked: true } })).not.toBe(baseKey);
    expect(inboxItemFingerprint({ ...base, waitingSince: laterTime })).not.toBe(baseKey);
  });
});

describe("inbox session reentry reconciliation", () => {
  it("clears handled and departed in applyLiveInbox when a handled task reenters with a new round", () => {
    const initial = [item("a"), item("b")];
    const stayed = completeInboxItem(freezeInbox(initial, initial, "a"), "a", "stay").session;
    expect(stayed.rows[0]).toMatchObject({ handled: true, departed: true });

    const reenteredItem = item("a", { currentRunId: "run_a_2", title: "Task a v2" });
    const result = applyLiveInbox(stayed, [reenteredItem, item("b")]);
    expect(result.selectedReentered).toBe(true);
    expect(result.selectedDeparted).toBe(false);
    expect(result.session.rows[0]).toEqual({ item: reenteredItem, handled: false, departed: false });
    expect(result.session.pending).toEqual([]);
    expect(nextUnhandled(result.session.rows, "b")).toBe("a");

    // Switching away must keep the reentered task visible in the session.
    const switched = selectInboxTask(result.session, "b");
    expect(switched.rows.map((row) => row.item.taskId)).toEqual(["a", "b"]);
  });

  it("keeps handled and departed when a stale snapshot of the same round arrives", () => {
    const initial = [item("a"), item("b")];
    const stayed = completeInboxItem(freezeInbox(initial, initial, "a"), "a", "stay").session;
    const staleSameRound = item("a", {
      title: "Renamed while leaving",
      priority: "urgent",
      updatedAt: laterTime,
      blockedDependentsCount: 5,
    });

    const liveResult = applyLiveInbox(stayed, [staleSameRound, item("b")]);
    expect(liveResult.selectedReentered).toBe(false);
    expect(liveResult.session.rows[0]).toMatchObject({
      item: staleSameRound,
      handled: true,
      departed: true,
    });

    const resorted = resortInbox(liveResult.session, "priority", [staleSameRound, item("b")]);
    expect(resorted.rows[0]).toMatchObject({ handled: true, departed: true });

    const merged = mergeInboxPending(liveResult.session, [staleSameRound, item("b")], "priority");
    expect(merged.rows.find((row) => row.item.taskId === "a")).toMatchObject({ handled: true, departed: true });
  });

  it("clears handled in mergeInboxPending and resortInbox when a task reenters on a new brief/stage/timeout/waitingSince", () => {
    const cases: Array<Partial<InboxItemDto>> = [
      { currentStageId: "stg_a_2" },
      { reason: "stage_timeout", timeout: { runId: "run_a_1", escalatedAt: laterTime, mode: "inbox" } },
      { waitingSince: laterTime },
      {
        briefSummary: {
          id: "brf_1",
          taskId: "a",
          taskStageId: "stg_a_1",
          stageName: "Review",
          stagePosition: 0,
          kind: "decision",
          latestRev: 2,
          status: "pending_review",
          activeRunId: "run_a_1",
          approvalEffect: "complete_stage",
          title: "Brief",
          bottomLine: "v2",
          decisionCount: 0,
          openAnnotationCount: 0,
          totalAnnotationCount: 0,
          createdAt: baseTime,
          updatedAt: laterTime,
        },
      },
    ];
    for (const patch of cases) {
      const initial = [item("a"), item("b")];
      const stayed = completeInboxItem(freezeInbox(initial, initial, "a"), "a", "stay").session;
      const reentered = item("a", patch);

      const merged = mergeInboxPending(stayed, [item("b"), reentered], "priority");
      expect(merged.rows.map((row) => [row.item.taskId, row.handled, row.departed])).toEqual([
        ["b", false, false],
        ["a", false, false],
      ]);

      const resorted = resortInbox(stayed, "priority", [item("b"), reentered]);
      expect(resorted.rows.map((row) => [row.item.taskId, row.handled, row.departed])).toEqual([
        ["b", false, false],
        ["a", false, false],
      ]);
    }
  });

  it("uses actedFingerprint when completing stay mode and clears handled after reopenInboxTask when live has a new round", () => {
    const v1 = item("a");
    const v2 = item("a", { currentRunId: "run_a_2" });
    const session = freezeInbox([v1, item("b")], [v1, item("b")], "a");
    const actedKey = inboxItemFingerprint(v1);

    // Stay mode records actedFingerprint so even if row.item was briefly stale/updated, v2 clears it.
    const stayed = completeInboxItem(session, "a", "stay", actedKey).session;
    const afterV1 = applyLiveInbox(stayed, [v1, item("b")]);
    expect(afterV1.session.rows[0]).toMatchObject({ handled: true, departed: true });
    const afterV2 = applyLiveInbox(afterV1.session, [v2, item("b")]);
    expect(afterV2.session.rows[0]).toEqual({ item: v2, handled: false, departed: false });

    // auto_next -> reopen -> applyLiveInbox with v2 immediately clears handled and removes pending.
    const advanced = completeInboxItem(session, "a", "auto_next", actedKey).session;
    const withPending = applyLiveInbox(advanced, [item("b"), v2]).session;
    expect(withPending.pending.map((row) => row.taskId)).toEqual(["a"]);
    const reopened = reopenInboxTask(withPending, v1, actedKey);
    const reconciled = applyLiveInbox(reopened, [item("b"), v2]);
    expect(reconciled.session.pending).toEqual([]);
    expect(reconciled.session.rows.find((row) => row.item.taskId === "a")).toEqual({
      item: v2,
      handled: false,
      departed: false,
    });
  });
});

describe("board review queue round-key reentry", () => {
  it("ignores updatedAt when a task has stage/run/brief, and falls back to updatedAt for stageless pure tasks", () => {
    const withStage = {
      task: { currentStageId: "stg_1", currentRunId: "run_1", workflowState: "waiting_human" as const, updatedAt: baseTime },
      activeBrief: null,
    };
    expect(boardReviewRoundKey({ ...withStage, task: { ...withStage.task, updatedAt: laterTime } }))
      .toBe(boardReviewRoundKey(withStage));

    // Pending brief revision changes the key; non-pending brief does not.
    const pendingV1 = boardReviewRoundKey({
      ...withStage,
      activeBrief: { id: "brf_1", latestRev: 1, status: "pending_review" },
    });
    const pendingV2 = boardReviewRoundKey({
      ...withStage,
      activeBrief: { id: "brf_1", latestRev: 2, status: "pending_review" },
    });
    const approvedBrief = boardReviewRoundKey({
      ...withStage,
      activeBrief: { id: "brf_1", latestRev: 2, status: "approved" },
    });
    expect(pendingV2).not.toBe(pendingV1);
    expect(approvedBrief).toBe(boardReviewRoundKey(withStage));

    // Pure task without stage/run/brief falls back to updatedAt.
    const pure1 = boardReviewRoundKey({
      task: { currentStageId: null, currentRunId: null, workflowState: "idle", updatedAt: baseTime },
      activeBrief: null,
    });
    const pure2 = boardReviewRoundKey({
      task: { currentStageId: null, currentRunId: null, workflowState: "idle", updatedAt: laterTime },
      activeBrief: null,
    });
    expect(pure2).not.toBe(pure1);
  });

  it("clears handled on reentry while preserving handled on stale snapshot and settled waiting_timer window", () => {
    const round1 = {
      task: { title: "T1", status: "awaiting_review" as const, currentStageId: "stg_1", currentRunId: "run_1", workflowState: "waiting_human" as const, updatedAt: baseTime },
      activeBrief: null,
    };
    const timerSettled = {
      task: { title: "T1", status: "awaiting_review" as const, currentStageId: "stg_2", currentRunId: "run_timer", workflowState: "waiting_timer" as const, updatedAt: laterTime },
      activeBrief: null,
    };
    const round2 = {
      task: { title: "T1 updated", status: "awaiting_review" as const, currentStageId: "stg_3", currentRunId: "run_3", workflowState: "waiting_human" as const, updatedAt: laterTime },
      activeBrief: null,
    };

    const initial = freezeBoardReview([{ id: "t1", title: "T1" }, { id: "t2", title: "T2" }], "t1");
    const stayed = completeBoardReviewItem(initial, "t1", "stay", {
      handledKey: boardReviewRoundKey(round1),
      settledKey: boardReviewRoundKey(timerSettled),
    }).session;

    // Same handled round or settled waiting_timer observation window must stay handled.
    expect(applyFreshBoardReview(stayed, "t1", round1)).toBe(stayed);
    expect(applyFreshBoardReview(stayed, "t1", timerSettled)).toBe(stayed);

    // New awaiting_review round clears handled and departed and refreshes title.
    const reentered = applyFreshBoardReview(stayed, "t1", round2);
    expect(reentered.rows[0]).toEqual({ taskId: "t1", title: "T1 updated", handled: false, departed: false });
    expect(nextUnhandledReview(reentered.rows, "t2")).toBe("t1");
    expect(selectBoardReviewTask(reentered, "t2").rows.map((row) => row.taskId)).toEqual(["t1", "t2"]);

    // Departed unhandled row recovers when status is awaiting_review again.
    const departed = markBoardReviewDeparted(initial, "t1");
    const recovered = applyFreshBoardReview(departed, "t1", round2);
    expect(recovered.rows[0]).toEqual({ taskId: "t1", title: "T1 updated", handled: false, departed: false });

    // Reopen drops stale keys when omitted and keeps explicit keys when provided.
    const reopenedWithKeys = reopenBoardReviewTask(reentered, {
      taskId: "t1",
      title: "T1",
      handledKey: boardReviewRoundKey(round1),
      settledKey: boardReviewRoundKey(timerSettled),
    });
    expect(applyFreshBoardReview(reopenedWithKeys, "t1", timerSettled)).toBe(reopenedWithKeys);
    expect(applyFreshBoardReview(reopenedWithKeys, "t1", round2).rows[0]).toEqual({
      taskId: "t1",
      title: "T1 updated",
      handled: false,
      departed: false,
    });
  });
});
