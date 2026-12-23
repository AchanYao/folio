// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcceptanceChecklistItemDto, EvidencePackDto, TaskEvidenceDto } from "@shared/dto/collaboration";
import type { TaskDto } from "@shared/dto/task";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { message, type Language } from "../client/src/lib/messages.js";
import { AcceptanceChecklist, EvidencePack, EvidenceWarning } from "../client/src/views/detail/acceptance.js";
import { buildDetailView } from "../client/src/views/detail/detail-view.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function renderNode(node: React.ReactNode, language: Language = "en") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<LanguageProvider>{node}</LanguageProvider>);
  });
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "Test task",
    description: "Description",
    acceptanceCriteria: "1. First\n2. Second",
    priority: "none",
    status: "in_progress",
    workflowState: "idle",
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    worktreeEnabled: null,
    worktreeBase: null,
    currentStageId: null,
    currentRunId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    taskTypeId: null,
    taskType: null,
    autoRejectSourceStageId: null,
    nextAction: "",
    ownerType: "human",
    ownerName: "",
    ownerAgentKey: null,
    reviewerName: "",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function makeStage(overrides: Partial<TaskStageDto> = {}): TaskStageDto {
  return {
    id: "tstg_1",
    taskId: "tsk_1",
    sourceStageId: null,
    position: 0,
    name: "Stage 1",
    kind: "agent",
    status: "active",
    promptTemplate: "",
    connectionId: null,
    cwd: null,
    provider: null,
    modeId: null,
    thinkingOptionId: null,
    isolateWorkspace: false,
    autoAdvance: true,
    timeoutSeconds: null,
    timeoutEscalation: null,
    delaySeconds: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentSubmitSetupProposal: false,
    allowAgentDispatch: false,
    maxConcurrency: null,
    concurrencyKey: null,
    modelCandidates: [],
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function makeRun(overrides: Partial<StageRunDto> = {}): StageRunDto {
  return {
    id: "run_1",
    taskId: "tsk_1",
    taskStageId: "tstg_1",
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: null,
    paseoAgentId: "agt_1",
    paseoAgentTitle: null,
    provider: "antigravity/gemini-helium",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/repo",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: "2026-12-20T00:00:00.000Z",
    finishedAt: null,
    updatedAt: "2026-12-20T00:00:00.000Z",
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    paseoWorkspaceId: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
    ...overrides,
  };
}

function makePayload(overrides: Partial<DetailPayload> = {}): DetailPayload {
  return {
    task: makeTask(),
    stages: [],
    runs: [],
    comments: [],
    attachments: [],
    artifacts: [],
    links: [],
    associations: [],
    dispatches: [],
    activity: [],
    currentWorkspace: null,
    costSummary: null,
    acceptanceAction: null,
    setupProposal: null,
    slotWait: null,
    stageStopReason: null,
    evidencePack: {
      currentCycleSince: null,
      evidences: [],
      missingCategories: [],
      hasFailedCheck: false,
      counts: { currentEvidences: 0, historicalEvidences: 0, deliveries: 0, artifacts: 0, attachments: 0 },
    },
    acceptanceChecklist: [],
    acceptanceChecklistRevision: 0,
    ...overrides,
  };
}

function computeDetailView(payload: DetailPayload) {
  const t = ((key: Parameters<typeof message>[0], ...args: (string | number)[]) => {
    const pair = message(key, ...args);
    return pair.en;
  }) as unknown as Parameters<typeof buildDetailView>[0]["t"];
  return buildDetailView({
    data: payload,
    projects: [],
    connections: [],
    workspaceHold: false,
    language: "en",
    t,
  });
}

function computeWarning(payload: DetailPayload): boolean {
  return computeDetailView(payload).evidenceWarningVisible;
}

describe("opt-in EvidencePack and independent AcceptanceChecklist", () => {
  it("hides EvidencePack completely when evidences is empty, even with deliveries/artifacts/attachments", async () => {
    const emptyPack: EvidencePackDto = {
      currentCycleSince: "2026-12-20T00:00:00.000Z",
      evidences: [],
      missingCategories: [],
      hasFailedCheck: false,
      counts: { currentEvidences: 0, historicalEvidences: 0, deliveries: 2, artifacts: 1, attachments: 1 },
    };
    const items: AcceptanceChecklistItemDto[] = [
      { itemKey: "k1", index: 1, text: "Check UI", checked: true, checkedBy: "Owner", checkedAt: "2026-12-20T01:00:00.000Z", latestEvidenceStatus: null },
      { itemKey: "k2", index: 2, text: "Check API", checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null },
    ];
    await renderNode(
      <>
        <AcceptanceChecklist items={items} readOnly={false} showRecheck currentCycleSince={emptyPack.currentCycleSince} onCheck={() => {}} />
        <EvidencePack pack={emptyPack} taskId="tsk_1" items={items} runs={[]} stages={[]} artifacts={[]} attachments={[]} />
      </>,
      "zh-CN",
    );
    expect(host!.querySelector(".evidence-pack")).toBeNull();
    expect(host!.textContent).not.toContain("暂未收到结构化验收证据");
    expect(host!.textContent).not.toContain("未提供：");
    const checklist = host!.querySelector(".acceptance-checklist")!;
    expect(checklist.querySelector(".acceptance-progress")?.textContent).toBe("1 / 2 已核对");
    expect(checklist.querySelector(".acceptance-recheck")?.textContent).toBe("已开启新一轮，请重新核对验收项。");
    expect(host!.textContent?.match(/1 \/ 2 已核对/g)?.length).toBe(1);
    expect(host!.textContent?.match(/已开启新一轮，请重新核对验收项。/g)?.length).toBe(1);
  });

  it("renders checklist progress and recheck only inside AcceptanceChecklist when EvidencePack is present", async () => {
    const ev: TaskEvidenceDto = {
      id: "evd_1", taskId: "tsk_1", taskStageId: "tstg_1", stageName: "Build", stageRunId: "run_1", runAttempt: 1,
      kind: "check", title: "Checks", status: "pass", summary: "ok", command: null, commitSha: null,
      filesChanged: [], criteriaRefs: [], artifactIds: [], attachmentIds: [],
      actorType: "agent", actorName: "Builder", createdAt: "2026-12-20T02:00:00.000Z", currentCycle: true,
    };
    const pack: EvidencePackDto = {
      currentCycleSince: "2026-12-20T01:00:00.000Z",
      evidences: [ev],
      missingCategories: ["diff", "review"],
      hasFailedCheck: false,
      counts: { currentEvidences: 1, historicalEvidences: 0, deliveries: 0, artifacts: 0, attachments: 0 },
    };
    const items: AcceptanceChecklistItemDto[] = [
      { itemKey: "k1", index: 1, text: "Verify", checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null },
    ];
    await renderNode(
      <>
        <AcceptanceChecklist items={items} readOnly={false} showRecheck currentCycleSince={pack.currentCycleSince} onCheck={() => {}} />
        <EvidencePack pack={pack} taskId="tsk_1" items={items} runs={[]} stages={[]} artifacts={[]} attachments={[]} />
      </>,
      "en",
    );
    const checklist = host!.querySelector(".acceptance-checklist")!;
    const evidencePack = host!.querySelector(".evidence-pack")!;
    expect(checklist.textContent).toContain("0 / 1 checked");
    expect(checklist.textContent).toContain("A new round has started. Check the acceptance items again.");
    expect(evidencePack.textContent).not.toContain("0 / 1 checked");
    expect(evidencePack.textContent).not.toContain("A new round has started.");
  });

  it("keeps unchecked reminder on zero-evidence human decision and returns null once all items are checked", async () => {
    const emptyPack: EvidencePackDto = {
      currentCycleSince: null,
      evidences: [],
      missingCategories: [],
      hasFailedCheck: false,
      counts: { currentEvidences: 0, historicalEvidences: 0, deliveries: 0, artifacts: 0, attachments: 0 },
    };
    await renderNode(
      <EvidenceWarning
        pack={emptyPack}
        items={[{ itemKey: "k1", index: 1, text: "Verify", checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null }]}
      />,
      "zh-CN",
    );
    expect(host!.querySelector(".evidence-warning")?.textContent).toBe("还有 1 条验收标准未核对。");

    await act(async () => {
      root!.render(
        <LanguageProvider>
          <EvidenceWarning
            pack={emptyPack}
            items={[{ itemKey: "k1", index: 1, text: "Verify", checked: true, checkedBy: "Owner", checkedAt: "2026-12-20T01:00:00.000Z", latestEvidenceStatus: null }]}
          />
        </LanguageProvider>,
      );
    });
    expect(host!.querySelector(".evidence-warning")).toBeNull();
  });

  it("enforces the 15-state evidenceWarningVisible matrix", () => {
    const finalAutoAgent = makeStage({ id: "s_end", position: 1, kind: "agent", autoAdvance: true });
    const finalManualAgent = makeStage({ id: "s_end", position: 1, kind: "agent", autoAdvance: false });
    const midAgent = makeStage({ id: "s_mid", position: 0, kind: "agent", autoAdvance: true });
    const humanMid = makeStage({ id: "s_mid", position: 0, kind: "human_only", autoAdvance: false });
    const humanEnd = makeStage({ id: "s_end", position: 1, kind: "human_only", autoAdvance: false });
    const delayMid = makeStage({ id: "s_delay", position: 0, kind: "delay", autoAdvance: true, delaySeconds: 86400 });

    const cases: Array<[string, DetailPayload, boolean]> = [
      ["unstaged awaiting_review (accept_task)", makePayload({
        task: makeTask({ status: "awaiting_review", workflowState: "idle" }),
        acceptanceAction: { kind: "accept_task", stageId: null, expectedRunId: null },
      }), true],
      ["final manual agent awaiting_delivery (approve_final_stage)", makePayload({
        task: makeTask({ workflowState: "awaiting_delivery", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, finalManualAgent],
        runs: [makeRun({ taskStageId: "s_end", status: "awaiting_delivery" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), true],
      ["human_only intermediate awaiting approval", makePayload({
        task: makeTask({ workflowState: "waiting_human", currentStageId: "s_mid", currentRunId: "run_1" }),
        stages: [humanMid, finalManualAgent],
        runs: [makeRun({ taskStageId: "s_mid", kind: "human_only", status: "waiting_human" })],
      }), true],
      ["human_only final awaiting acceptance", makePayload({
        task: makeTask({ workflowState: "waiting_human", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, humanEnd],
        runs: [makeRun({ taskStageId: "s_end", kind: "human_only", status: "waiting_human" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), true],
      ["intermediate agent delivered waiting advanceToNextStage", makePayload({
        task: makeTask({ workflowState: "waiting_human", currentStageId: "s_mid", currentRunId: "run_1" }),
        stages: [{ ...midAgent, status: "delivered" }, { ...humanEnd, status: "pending" }],
        runs: [makeRun({ taskStageId: "s_mid", status: "delivered" })],
      }), true],
      ["delay timer waiting skipWaitAdvance", makePayload({
        task: makeTask({ workflowState: "waiting_timer", currentStageId: "s_delay", currentRunId: "run_1" }),
        stages: [delayMid, { ...humanEnd, status: "pending" }],
        runs: [makeRun({ taskStageId: "s_delay", kind: "delay", status: "waiting_timer" })],
      }), true],
      ["backlog / idle", makePayload({
        task: makeTask({ status: "backlog", workflowState: "idle" }),
      }), false],
      ["waiting_dependencies", makePayload({
        task: makeTask({ workflowState: "waiting_dependencies" }),
      }), false],
      ["waiting_slot", makePayload({
        task: makeTask({ workflowState: "waiting_slot" }),
      }), false],
      ["running intermediate agent", makePayload({
        task: makeTask({ workflowState: "running", currentStageId: "s_mid", currentRunId: "run_1" }),
        stages: [midAgent, { ...humanEnd, status: "pending" }],
        runs: [makeRun({ taskStageId: "s_mid", status: "running" })],
      }), false],
      ["running final autoAdvance=true agent", makePayload({
        task: makeTask({ workflowState: "running", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, finalAutoAgent],
        runs: [makeRun({ taskStageId: "s_end", status: "running" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), false],
      ["running final autoAdvance=false agent", makePayload({
        task: makeTask({ workflowState: "running", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, finalManualAgent],
        runs: [makeRun({ taskStageId: "s_end", status: "running" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), false],
      ["autoClosing final agent awaiting_delivery", makePayload({
        task: makeTask({ workflowState: "awaiting_delivery", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, finalAutoAgent],
        runs: [makeRun({ taskStageId: "s_end", status: "awaiting_delivery" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), false],
      ["interventionAdvance intermediate agent awaiting_delivery", makePayload({
        task: makeTask({ workflowState: "awaiting_delivery", currentStageId: "s_mid", currentRunId: "run_1" }),
        stages: [midAgent, { ...humanEnd, status: "pending" }],
        runs: [makeRun({ taskStageId: "s_mid", status: "awaiting_delivery" })],
      }), false],
      ["proposalBlocks hides acceptance warning", makePayload({
        task: makeTask({ workflowState: "waiting_human", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, humanEnd],
        runs: [makeRun({ taskStageId: "s_end", kind: "human_only", status: "waiting_human" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
        setupProposal: {
          id: "prp_1", taskId: "tsk_1", revision: 1, status: "pending_confirmation",
          summary: "Setup", payload: { projects: [], templates: [], rules: [] },
          createdBy: "Agent", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z",
          confirmedAt: null, confirmedBy: null, error: null, appliedSummary: null,
        } as unknown as DetailPayload["setupProposal"],
      }), false],
      ["paseoUnreachable", makePayload({
        task: makeTask({ workflowState: "running", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, finalManualAgent],
        runs: [makeRun({ taskStageId: "s_end", status: "running", paseoUnreachableAt: "2026-12-20T01:00:00.000Z" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), false],
      ["done / completed", makePayload({
        task: makeTask({ status: "done", workflowState: "completed", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, { ...humanEnd, status: "delivered" }],
        runs: [makeRun({ taskStageId: "s_end", kind: "human_only", status: "delivered" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), false],
      ["closed", makePayload({
        task: makeTask({ status: "closed", workflowState: "closed", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, humanEnd],
        runs: [makeRun({ taskStageId: "s_end", kind: "human_only", status: "waiting_human" })],
        acceptanceAction: { kind: "approve_final_stage", stageId: "s_end", expectedRunId: "run_1" },
      }), false],
      ["failed reject-only", makePayload({
        task: makeTask({ status: "blocked", workflowState: "failed", currentStageId: "s_end", currentRunId: "run_1" }),
        stages: [midAgent, finalManualAgent],
        runs: [makeRun({ taskStageId: "s_end", status: "error", error: "boom" })],
      }), false],
    ];

    for (const [label, payload, expected] of cases) {
      expect(computeWarning(payload), label).toBe(expected);
    }

    const unstagedReview = cases.find(([label]) => label === "unstaged awaiting_review (accept_task)")![1];
    const backlogIdle = cases.find(([label]) => label === "backlog / idle")![1];
    expect(computeDetailView(unstagedReview).unbound).toBe(false);
    expect(computeDetailView(backlogIdle).unbound).toBe(true);
  });
});
