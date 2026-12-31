import { describe, expect, it, vi } from "vitest";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { ReviewBriefDetailDto } from "../shared/dto/review-brief.js";
import type { TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { ApiError } from "../client/src/lib/api.js";
import { inboxItemFingerprint } from "../client/src/lib/inbox-session.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";
import type { FactoryFreeAgentCard, FactoryTaskCard } from "../client/src/features/factory-canvas/swimlanes.js";
import {
  classifyBatchCandidate,
  evaluateBatchDetail,
  executeBatchPlans,
  hydrateBatchPreview,
  type BatchExecutionPlan,
} from "../client/src/features/factory-canvas/safe-batch.js";

function makeInboxItem(overrides: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    taskId: "tsk_1",
    title: "Confirm release notes",
    projectName: "Folio",
    status: "awaiting_review",
    priority: "medium",
    reason: "awaiting_review",
    detail: "Waiting for human approval",
    updatedAt: "2026-12-31T10:00:00.000Z",
    stageKind: "human_only",
    stageName: "Human sign-off",
    currentStageId: "stg_human",
    currentRunId: "run_human",
    briefSummary: null,
    workflowState: "waiting_human",
    waitingSince: "2026-12-31T09:50:00.000Z",
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { count: 0, softLimit: 2, hardLimit: 3, parked: false, level: "none" },
    waitingActor: { kind: "human_stage", label: "Human sign-off" },
    permissionContext: null,
    ...overrides,
  };
}

function makeTaskCard(inboxItem: InboxItemDto | null, overrides: Partial<FactoryTaskCard> = {}): FactoryTaskCard {
  return {
    kind: "task",
    id: `task:${inboxItem?.taskId ?? "tsk_1"}`,
    taskId: inboxItem?.taskId ?? "tsk_1",
    title: inboxItem?.title ?? "Task",
    projectId: "prj_1",
    projectName: inboxItem?.projectName ?? "Folio",
    status: inboxItem?.status ?? "in_progress",
    workflowState: inboxItem?.workflowState ?? "running",
    stageName: inboxItem?.stageName ?? "Build",
    stageKind: inboxItem?.stageKind ?? "agent",
    stagePosition: 1,
    stageCount: 2,
    driverType: "paseo",
    connectionId: "conn_1",
    hostName: "Mac Studio",
    updatedAt: "2026-12-31T10:00:00.000Z",
    inboxItem,
    task: null,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<DetailPayload> = {}): DetailPayload {
  const stage = {
    id: "stg_human",
    taskId: "tsk_1",
    position: 0,
    name: "Human sign-off",
    kind: "human_only",
    status: "active",
    connectionId: null,
    cwd: "",
    provider: null,
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    promptTemplate: "",
    delaySeconds: 0,
    autoAdvance: false,
    isolateWorkspace: false,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    defaultRejectPosition: null,
    roleId: null,
    roleVersion: null,
    createdAt: "2026-12-31T09:00:00.000Z",
    updatedAt: "2026-12-31T09:00:00.000Z",
  } as unknown as TaskStageDto;
  const run = {
    id: "run_human",
    taskId: "tsk_1",
    taskStageId: "stg_human",
    attempt: 1,
    kind: "human_only",
    driverType: "paseo",
    status: "waiting_human",
    connectionId: null,
    paseoWorkspaceId: null,
    paseoAgentId: null,
    paseoAgentTitle: null,
    paseoEndpointGeneration: null,
    provider: null,
    error: null,
    startedAt: "2026-12-31T09:50:00.000Z",
    finishedAt: null,
    updatedAt: "2026-12-31T09:50:00.000Z",
  } as unknown as StageRunDto;
  const task: TaskDto = {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "Confirm release notes",
    description: "",
    status: "awaiting_review",
    priority: "medium",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "User",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-12-31T09:00:00.000Z",
    updatedAt: "2026-12-31T10:00:00.000Z",
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: "stg_human",
    currentRunId: "run_human",
    workflowState: "waiting_human",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
  };
  return {
    task,
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [stage],
    runs: [run],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    permissionContext: null,
    stageStopReason: null,
    setupProposal: null,
    activeBrief: null,
    closedUpstreams: [],
    stageWait: null,
    resourceResume: null,
    ...overrides,
  };
}

function makePureBrief(approvalEffect: "complete_stage" | "continue_stage" = "complete_stage"): ReviewBriefDetailDto {
  return {
    id: "brf_1",
    taskId: "tsk_1",
    taskStageId: "stg_agent",
    stageName: "Agent review",
    stagePosition: 0,
    kind: "review",
    latestRev: 2,
    rev: 2,
    status: "pending_review",
    activeRunId: "run_agent",
    approvalEffect,
    title: "Nightly audit summary",
    bottomLine: "All checks green, zero breaking changes.",
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    attachmentCount: 1,
    createdAt: "2026-12-31T09:50:00.000Z",
    updatedAt: "2026-12-31T09:55:00.000Z",
    revision: {
      briefId: "brf_1",
      rev: 2,
      stageRunId: "run_agent",
      approvalEffect,
      title: "Nightly audit summary",
      bottomLine: "All checks green, zero breaking changes.",
      sections: [],
      decisions: [],
      attachmentIds: ["att_1"],
      attachments: [{ id: "att_1", filename: "shot.png", mimeType: "image/png", sizeBytes: 123, createdAt: "2026-12-31T09:50:00.000Z" }],
      changeSummary: "",
      addressedAnnotationIds: [],
      outcome: null,
      outcomeBy: null,
      outcomeAt: null,
      outcomeNote: "",
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "Agent",
      createdAt: "2026-12-31T09:55:00.000Z",
      choices: [],
    },
    revisions: [],
    annotations: [],
  };
}

describe("safe-batch INV-2 & A1–A5 contract", () => {
  it("hard-blocks all 11 non-awaiting_review inbox reasons, free agents, and non-inbox tasks", () => {
    const blockedReasons: InboxItemDto["reason"][] = [
      "permission",
      "paseo_unreachable",
      "upstream_closed",
      "stage_wait_blocked",
      "blocked",
      "workflow_failed",
      "execution_error",
      "runtime_interrupted",
      "needs_check",
      "awaiting_delivery",
      "stage_timeout",
    ];
    for (const reason of blockedReasons) {
      const result = classifyBatchCandidate(makeTaskCard(makeInboxItem({ reason })));
      expect(result.eligible, reason).toBe(false);
      if (!result.eligible) expect(result.reason).toBe(reason);
    }

    const freeCard: FactoryFreeAgentCard = {
      kind: "free_agent",
      id: "free:conn_1:ag_1",
      connectionId: "conn_1",
      hostName: "Mac Studio",
      workspaceId: "ws_1",
      agentId: "ag_1",
      title: "Free chat",
      cwd: "/repo",
      branch: "main",
      isWorktree: false,
      provider: "claude",
      model: null,
      status: "idle",
      execution: "idle",
      updatedAt: "2026-12-31T10:00:00.000Z",
      projectId: "prj_1",
      projectName: "Folio",
      pendingPermissionsCount: 0,
      freshness: "live",
    };
    const freeVerdict = classifyBatchCandidate(freeCard);
    expect(freeVerdict.eligible).toBe(false);
    if (!freeVerdict.eligible) expect(freeVerdict.reason).toBe("free_agent");

    const nonInboxVerdict = classifyBatchCandidate(makeTaskCard(null));
    expect(nonInboxVerdict.eligible).toBe(false);
    if (!nonInboxVerdict.eligible) expect(nonInboxVerdict.reason).toBe("not_awaiting_review");
  });

  it("blocks parked, decisions>0, openAnnotationCount>0, unstaged acceptance, non-human stage, and setupProposal", () => {
    const parked = classifyBatchCandidate(makeTaskCard(makeInboxItem({
      rejectRisk: { count: 3, softLimit: 2, hardLimit: 3, parked: true, level: "hard_limit" },
    })));
    expect(parked).toMatchObject({ eligible: false, reason: "auto_reject_parked" });

    const withDecisions = classifyBatchCandidate(makeTaskCard(makeInboxItem({
      stageKind: "agent",
      briefSummary: { ...makePureBrief(), decisionCount: 2 },
    })));
    expect(withDecisions).toMatchObject({ eligible: false, reason: "brief_has_decisions" });

    const withAnnotations = classifyBatchCandidate(makeTaskCard(makeInboxItem({
      stageKind: "agent",
      briefSummary: { ...makePureBrief(), openAnnotationCount: 1 },
    })));
    expect(withAnnotations).toMatchObject({ eligible: false, reason: "brief_has_open_annotations" });

    const unstaged = classifyBatchCandidate(makeTaskCard(makeInboxItem({ stageKind: null, briefSummary: null })));
    expect(unstaged).toMatchObject({ eligible: false, reason: "unstaged_acceptance" });

    const nonHuman = classifyBatchCandidate(makeTaskCard(makeInboxItem({ stageKind: "agent", briefSummary: null })));
    expect(nonHuman).toMatchObject({ eligible: false, reason: "non_human_stage" });

    // A4: Setup proposal blocking statuses
    for (const status of ["pending_confirmation", "partial_failed", "applying"] as const) {
      const evalRes = evaluateBatchDetail(
        makeDetail({
          setupProposal: {
            id: "sp_1",
            taskId: "tsk_1",
            revision: 1,
            status,
            summary: "setup",
            operations: [],
            results: [],
            createdAt: "2026-12-31T09:00:00.000Z",
            updatedAt: "2026-12-31T09:00:00.000Z",
          } as unknown as DetailPayload["setupProposal"],
        }),
        { cardId: "task:tsk_1", previewFingerprint: "fp" },
      );
      expect(evalRes, status).toEqual({ eligible: false, reason: "setup_proposal_open" });
    }
  });

  it("A1: blocks POST when permissionContext appears between preview and execute for complete_stage, continue_stage, and human_stage_approve", async () => {
    const fakePermCtx = {
      connectionId: "conn_1",
      hostName: "Mac Studio",
      agentId: "ag_1",
      requestId: "req_1",
      toolName: "Bash",
      summary: "git push",
      risk: "high",
    } as unknown as DetailPayload["permissionContext"];

    const cases: Array<{ label: string; detail: DetailPayload; item: InboxItemDto }> = [
      {
        label: "human_stage_approve",
        item: makeInboxItem(),
        detail: makeDetail(),
      },
      {
        label: "brief complete_stage",
        item: makeInboxItem({ stageKind: "agent", currentStageId: "stg_agent", currentRunId: "run_agent", briefSummary: makePureBrief("complete_stage") }),
        detail: makeDetail({
          task: { ...makeDetail().task, currentStageId: "stg_agent", currentRunId: "run_agent" },
          stages: [{ ...makeDetail().stages[0]!, id: "stg_agent", kind: "agent" }],
          runs: [{ ...makeDetail().runs[0]!, id: "run_agent", taskStageId: "stg_agent", kind: "agent", status: "running" }],
          activeBrief: makePureBrief("complete_stage"),
        }),
      },
      {
        label: "brief continue_stage",
        item: makeInboxItem({ stageKind: "agent", currentStageId: "stg_agent", currentRunId: "run_agent", briefSummary: makePureBrief("continue_stage") }),
        detail: makeDetail({
          task: { ...makeDetail().task, currentStageId: "stg_agent", currentRunId: "run_agent" },
          stages: [{ ...makeDetail().stages[0]!, id: "stg_agent", kind: "agent" }],
          runs: [{ ...makeDetail().runs[0]!, id: "run_agent", taskStageId: "stg_agent", kind: "agent", status: "running" }],
          activeBrief: makePureBrief("continue_stage"),
        }),
      },
    ];

    for (const tc of cases) {
      const card = makeTaskCard(tc.item);
      const preview = await hydrateBatchPreview([card], {
        fetchDetail: async () => tc.detail,
      });
      expect(preview.plans, tc.label).toHaveLength(1);
      const approveSpy = vi.fn();
      const decideSpy = vi.fn();
      // Right before POST, fresh GET reveals non-null permissionContext (even while paseoPermissionPending is false!)
      const receipts = await executeBatchPlans(preview.plans, {
        getLiveInboxItem: () => tc.item,
        fetchDetail: async () => ({ ...tc.detail, paseoPermissionPending: false, permissionContext: fakePermCtx }),
        approveStage: approveSpy,
        decideBrief: decideSpy,
      });
      expect(receipts[0]?.status, tc.label).toBe("skipped_stale");
      expect(receipts[0]?.blockReason, tc.label).toBe("permission");
      expect(approveSpy, tc.label).not.toHaveBeenCalled();
      expect(decideSpy, tc.label).not.toHaveBeenCalled();
    }
  });

  it("classifies all 409 conflict codes cleanly and continues remaining independent items", async () => {
    const conflictCodes = [
      "stale_run",
      "not_current",
      "not_active",
      "stale_brief",
      "invalid_brief_state",
      "setup_proposal_open",
      "review_brief_pending",
      "review_brief_revision_required",
      "paseo_unreachable",
      "idempotency_conflict",
    ];
    for (const code of conflictCodes) {
      const item = makeInboxItem();
      const detail = makeDetail();
      const plan: BatchExecutionPlan = {
        kind: "human_stage_approve",
        cardId: "task:tsk_1",
        taskId: "tsk_1",
        title: item.title,
        projectName: "Folio",
        stageId: "stg_human",
        stageName: "Human sign-off",
        expectedRunId: "run_human",
        isFinalStage: true,
        previewFingerprint: inboxItemFingerprint(item),
      };
      const receipts = await executeBatchPlans([plan], {
        getLiveInboxItem: () => item,
        fetchDetail: async () => detail,
        approveStage: async () => {
          throw new ApiError(409, code, `conflict: ${code}`);
        },
      });
      expect(receipts[0]).toMatchObject({ status: "conflict_409", errorCode: code });
    }
  });

  it("A3: classifies network errors, 5xx responses, and unparseable 2xx bodies as unknown without auto-retrying", async () => {
    const item = makeInboxItem({
      stageKind: "agent",
      currentStageId: "stg_agent",
      currentRunId: "run_agent",
      briefSummary: makePureBrief("complete_stage"),
    });
    const detail = makeDetail({
      task: { ...makeDetail().task, currentStageId: "stg_agent", currentRunId: "run_agent" },
      stages: [{ ...makeDetail().stages[0]!, id: "stg_agent", kind: "agent" }],
      runs: [{ ...makeDetail().runs[0]!, id: "run_agent", taskStageId: "stg_agent", kind: "agent", status: "running" }],
      activeBrief: makePureBrief("complete_stage"),
    });
    const preview = await hydrateBatchPreview([makeTaskCard(item)], { fetchDetail: async () => detail });
    const plan = preview.plans[0]!;
    expect(plan.kind).toBe("brief_approve");
    const originalKey = plan.kind === "brief_approve" ? plan.idempotencyKey : "";

    // Network TypeError -> unknown
    const decideNetwork = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const rNet = await executeBatchPlans([plan], {
      getLiveInboxItem: () => item,
      fetchDetail: async () => detail,
      decideBrief: decideNetwork,
    });
    expect(rNet[0]?.status).toBe("unknown");
    expect(decideNetwork).toHaveBeenCalledTimes(1);
    if (rNet[0]?.plan.kind === "brief_approve") expect(rNet[0].plan.idempotencyKey).toBe(originalKey);

    // 503 ApiError -> unknown
    const r503 = await executeBatchPlans([plan], {
      getLiveInboxItem: () => item,
      fetchDetail: async () => detail,
      decideBrief: async () => { throw new ApiError(503, "unavailable", "Service unavailable"); },
    });
    expect(r503[0]?.status).toBe("unknown");

    // 2xx with empty/unparseable JSON body -> unknown
    const rEmpty = await executeBatchPlans([plan], {
      getLiveInboxItem: () => item,
      fetchDetail: async () => detail,
      decideBrief: async () => ({}),
    });
    expect(rEmpty[0]?.status).toBe("unknown");
  });

  it("A2: flags continuation skipped/failed receipts as succeeded_delivery_warn instead of pure success", async () => {
    const item = makeInboxItem({
      stageKind: "agent",
      currentStageId: "stg_agent",
      currentRunId: "run_agent",
      briefSummary: makePureBrief("continue_stage"),
    });
    const detail = makeDetail({
      task: { ...makeDetail().task, currentStageId: "stg_agent", currentRunId: "run_agent" },
      stages: [{ ...makeDetail().stages[0]!, id: "stg_agent", kind: "agent" }],
      runs: [{ ...makeDetail().runs[0]!, id: "run_agent", taskStageId: "stg_agent", kind: "agent", status: "running" }],
      activeBrief: makePureBrief("continue_stage"),
    });
    const preview = await hydrateBatchPreview([makeTaskCard(item)], { fetchDetail: async () => detail });
    const plan = preview.plans[0]!;

    for (const status of ["skipped", "failed"] as const) {
      const receipts = await executeBatchPlans([plan], {
        getLiveInboxItem: () => item,
        fetchDetail: async () => detail,
        decideBrief: async () => ({
          brief: makePureBrief("continue_stage"),
          task: detail.task,
          commentId: null,
          createdAnnotations: [],
          continuation: { status, reason: "pending_permissions", hostName: "Mac Studio" },
        }),
      });
      expect(receipts[0]?.status, status).toBe("succeeded_delivery_warn");
      expect(receipts[0]?.deliveryWarning).toMatchObject({ source: "continuation", status, reason: "pending_permissions" });
    }
  });
});
