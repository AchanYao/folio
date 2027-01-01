// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ReviewBriefAnnotationDto,
  ReviewBriefDecideResponseDto,
  ReviewBriefDetailDto,
  ReviewBriefSummaryDto,
} from "../shared/dto/review-brief.js";
import type { TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { TaskDetail } from "../client/src/views/detail.js";

const now = "2026-12-31T12:00:00.000Z";
let root: Root | undefined;

function makeTask(extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_dual",
    projectId: "prj_1",
    projectName: "Folio",
    title: "Dual-path brief UI task",
    description: "Verify approve with annotations UI.",
    status: "in_progress",
    priority: "high",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "AC-1",
    createdAt: now,
    updatedAt: now,
    templateId: "tpl_1",
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: "stg_1",
    currentRunId: "run_1",
    workflowState: "running",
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
    ...extra,
  };
}

function makeStage(id: string, position: number, name: string, status: TaskStageDto["status"]): TaskStageDto {
  return {
    id,
    taskId: "tsk_dual",
    sourceStageId: null,
    position,
    name,
    kind: "agent",
    promptTemplate: "",
    connectionId: "con_1",
    cwd: "/repo",
    provider: "omp/viate/grok-4.7",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: true,
    autoAdvance: false,
    delaySeconds: null,
    timeoutSeconds: null,
    timeoutEscalation: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentDispatch: false,
    hostWeight: null,
    resourceClaims: [],
    status,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(): StageRunDto {
  return {
    id: "run_1",
    taskId: "tsk_dual",
    taskStageId: "stg_1",
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "ag_1",
    paseoAgentTitle: "Planner",
    provider: "omp/viate/grok-4.7",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/repo",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: now,
    finishedAt: null,
    updatedAt: now,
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
  };
}

function makeAnnotation(overrides: Partial<ReviewBriefAnnotationDto>): ReviewBriefAnnotationDto {
  return {
    id: "bann_1",
    briefId: "rb_dual",
    taskId: "tsk_dual",
    shortId: "a1",
    rev: 1,
    anchorType: "section",
    sectionId: "sec_1",
    sectionHeading: "架构方案",
    quote: "",
    body: "非阻断提示",
    status: "open",
    submittedMode: "approve",
    submittedCommentId: "cmt_1",
    addressedInRev: null,
    addressedAt: null,
    addressedBy: null,
    actorType: "human",
    actorName: "Owner",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeBrief(overrides: Partial<ReviewBriefDetailDto> = {}): ReviewBriefDetailDto {
  const status = overrides.status ?? "pending_review";
  const approvalEffect = overrides.approvalEffect ?? "complete_stage";
  return {
    id: "rb_dual",
    taskId: "tsk_dual",
    taskStageId: "stg_1",
    stageName: "方案定稿",
    stagePosition: 0,
    kind: "decision",
    latestRev: 1,
    rev: 1,
    status,
    activeRunId: "run_1",
    approvalEffect,
    title: "双路径批准附注测试简报",
    bottomLine: "支持在批准的同时携带可定位批注。",
    decisionCount: 1,
    openAnnotationCount: 0,
    totalAnnotationCount: 1,
    createdAt: now,
    updatedAt: now,
    revision: {
      briefId: "rb_dual",
      rev: 1,
      stageRunId: "run_1",
      approvalEffect,
      title: "双路径批准附注测试简报",
      bottomLine: "支持在批准的同时携带可定位批注。",
      attachmentIds: [],
      attachments: [],
      changeSummary: "",
      addressedAnnotationIds: [],
      sections: [
        { id: "sec_1", heading: "架构方案", body: "主干设计说明。", collapsedByDefault: false },
        { id: "sec_2", heading: "文案细节", body: "需要顺手微调的文案。", collapsedByDefault: true },
      ],
      decisions: [
        {
          id: "d1",
          prompt: "是否采纳双路径",
          options: [
            { id: "o1", label: "采纳", recommended: true, pros: ["省一轮"], cons: [] },
            { id: "o2", label: "维持原状", pros: [], cons: ["被迫打回"] },
          ],
        },
      ],
      outcome: status === "approved" ? "approved" : null,
      outcomeBy: status === "approved" ? "Owner" : null,
      outcomeAt: status === "approved" ? now : null,
      outcomeNote: "",
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "Planner",
      choices: [],
      createdAt: now,
    },
    revisions: [
      {
        rev: 1,
        stageRunId: "run_1",
        approvalEffect,
        changeSummary: "",
        outcome: status === "approved" ? "approved" : null,
        outcomeBy: status === "approved" ? "Owner" : null,
        outcomeAt: status === "approved" ? now : null,
        actorType: "agent",
        actorName: "Planner",
        createdAt: now,
      },
    ],
    annotations: [
      makeAnnotation({ id: "bann_app", shortId: "a1", submittedMode: "approve", status: "open", body: "批准附带的后续提醒" }),
    ],
    ...overrides,
  };
}

function toSummary(brief: ReviewBriefDetailDto): ReviewBriefSummaryDto {
  return {
    id: brief.id,
    taskId: brief.taskId,
    taskStageId: brief.taskStageId,
    stageName: brief.stageName,
    stagePosition: brief.stagePosition,
    kind: brief.kind,
    latestRev: brief.latestRev,
    status: brief.status,
    activeRunId: brief.activeRunId,
    approvalEffect: brief.approvalEffect,
    title: brief.title,
    bottomLine: brief.bottomLine,
    decisionCount: brief.decisionCount,
    openAnnotationCount: brief.openAnnotationCount,
    totalAnnotationCount: brief.totalAnnotationCount,
    createdAt: brief.createdAt,
    updatedAt: brief.updatedAt,
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  api.csrf = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("supports dual-path approve with staged + unsaved annotations, draft jump bar, non-blocking open count, and source mode labels (zh-CN)", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");

  const brief = makeBrief({
    annotations: [
      makeAnnotation({ id: "bann_app", shortId: "a1", submittedMode: "approve", status: "open", body: "批准附带的参考提醒" }),
      makeAnnotation({ id: "bann_rej", shortId: "a2", submittedMode: "reject", status: "open", body: "打回必改项" }),
    ],
    openAnnotationCount: 1,
    totalAnnotationCount: 2,
  });
  const payload = {
    task: makeTask(),
    acceptanceAction: { kind: "approve_stage", stageId: "stg_1", expectedRunId: "run_1" },
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [
      makeStage("stg_1", 0, "方案定稿", "active"),
      makeStage("stg_2", 1, "开发实现", "pending"),
    ],
    runs: [makeRun()],
    comments: [],
    commentStageIds: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: null,
    activeBrief: brief,
    briefs: [toSummary(brief)],
  };
  const decideBodies: Array<Record<string, unknown>> = [];

  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const p = url.toString();
    if (p === "/api/tasks/tsk_dual") return Response.json(payload);
    if (p.endsWith("/decide") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      decideBodies.push(body);
      const res: ReviewBriefDecideResponseDto = {
        brief: { ...brief, status: "approved" },
        task: payload.task,
        commentId: "cmt_dec",
        createdAnnotations: [
          makeAnnotation({ id: "bann_new_1", shortId: "a3", body: "阶段 2 注意命名" }),
          makeAnnotation({ id: "bann_new_2", shortId: "a4", sectionId: "sec_2", sectionHeading: "文案细节", body: "顺手调整标点" }),
        ],
      };
      return Response.json(res);
    }
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_dual" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  // 0 drafts: no draft bar, default button labels
  expect(document.querySelector(".rb-draft-bar")).toBeNull();
  expect(document.body.textContent).toContain("按此拍板通过并推进");

  // Open filter counts ONLY blocking open annotations (excludes approve note)
  const filterButtons = [...document.querySelectorAll<HTMLButtonElement>(".rb-filter-btn")];
  expect(filterButtons[0]?.textContent).toBe("未闭环 1");
  expect(filterButtons[1]?.textContent).toBe("全部 2");
  expect(document.body.textContent).toContain("打回必改项");
  expect(document.body.textContent).not.toContain("批准附带的参考提醒");

  // Switch to All filter -> approve note renders with data-mode="approve", 批准附注 & 参考附注
  await act(async () => { filterButtons[1]!.click(); });
  const appAnn = document.querySelector<HTMLElement>('.rb-annotation[data-mode="approve"]');
  expect(appAnn).not.toBeNull();
  expect(appAnn?.textContent).toContain("批准附注");
  expect(appAnn?.textContent).toContain("参考附注");
  expect(appAnn?.textContent).toContain("批准附带的参考提醒");

  // Stage a draft on section 1
  const annotateBtns = [...document.querySelectorAll<HTMLButtonElement>(".rb-section-annotate-btn")];
  await act(async () => { annotateBtns[0]!.click(); });
  await act(async () => { setInputValue(document.querySelector<HTMLTextAreaElement>(".rb-inline-editor textarea")!, "阶段 2 注意命名"); });
  const saveDraftBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-inline-editor button")].find(
    (btn) => btn.textContent?.trim() === "暂存批注草稿",
  )!;
  await act(async () => { saveDraftBtn.click(); });

  // Open unsaved inline composer on section 2 (collapsed initially)
  await act(async () => { annotateBtns[1]!.click(); });
  await act(async () => { setInputValue(document.querySelector<HTMLTextAreaElement>(".rb-inline-editor textarea")!, "顺手调整标点"); });

  // Both buttons reflect folded draft count = 2, and draft bar shows jump buttons
  expect(document.querySelector(".rb-draft-bar")?.textContent).toContain("待提交批注 2 条");
  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("按此拍板通过并推进（附 2 条批注）"),
  )!;
  const rejectBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("带批注打回修订（2）"),
  )!;
  expect(approveBtn).toBeTruthy();
  expect(rejectBtn).toBeTruthy();

  // Clicking jump button expands/scrolls target section
  const sec2Wrap = document.querySelectorAll<HTMLElement>(".rb-section-wrap")[1]!;
  const scrollSpy = vi.fn();
  sec2Wrap.scrollIntoView = scrollSpy;
  const jumpBtn = document.querySelectorAll<HTMLButtonElement>(".rb-draft-jump-btn")[1]!;
  await act(async () => { jumpBtn.click(); });
  expect(scrollSpy).toHaveBeenCalledTimes(1);

  // Select required decision option and click Approve with 2 annotations (1 staged + 1 unsaved composer!)
  await act(async () => { document.querySelector<HTMLButtonElement>(".rb-option-trigger[role='radio']")!.click(); });
  await act(async () => { approveBtn.click(); });
  expect(decideBodies).toHaveLength(1);
  expect(decideBodies[0]).toMatchObject({
    action: "approve",
    choices: [{ decisionId: "d1", optionId: "o1" }],
    annotations: [
      { anchorType: "section", sectionId: "sec_1", body: "阶段 2 注意命名" },
      { anchorType: "section", sectionId: "sec_2", body: "顺手调整标点" },
    ],
  });
});

it("renders English dual-path labels and history approval notes with Approval note / Guidance", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");

  const histBrief = makeBrief({
    status: "approved",
    approvalEffect: "continue_stage",
    annotations: [
      makeAnnotation({ id: "bann_h1", shortId: "a0", submittedMode: "approve", status: "open", body: "Keep logs concise" }),
    ],
    openAnnotationCount: 0,
    totalAnnotationCount: 1,
  });
  const payload = {
    task: makeTask(),
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [makeStage("stg_1", 0, "Plan", "active")],
    runs: [makeRun()],
    comments: [],
    commentStageIds: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: null,
    activeBrief: null,
    briefs: [toSummary(histBrief)],
  };

  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const p = url.toString();
    if (p === "/api/tasks/tsk_dual") return Response.json(payload);
    if (p === "/api/tasks/tsk_dual/briefs/rb_dual") return Response.json({ brief: histBrief });
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_dual" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  // Expand history disclosure in Task Dossier overview -> filter="all" displays approval note with English mode & status labels
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click();
  });
  const historyDetails = document.querySelector<HTMLDetailsElement>(".rb-history details.ui-disclosure")!;
  await act(async () => {
    historyDetails.querySelector<HTMLElement>(".ui-disclosure-summary")!.click();
    if (!historyDetails.open) {
      historyDetails.open = true;
      historyDetails.dispatchEvent(new Event("toggle"));
    }
  });
  const appAnn = document.querySelector<HTMLElement>('.rb-history .rb-annotation[data-mode="approve"]');
  expect(appAnn).not.toBeNull();
  expect(appAnn?.textContent).toContain("Approval note");
  expect(appAnn?.textContent).toContain("Guidance");
  expect(appAnn?.textContent).toContain("Keep logs concise");
});
