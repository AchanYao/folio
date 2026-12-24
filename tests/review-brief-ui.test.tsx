// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type {
  ReviewBriefAnnotationDto,
  ReviewBriefDecideResponseDto,
  ReviewBriefDetailDto,
  ReviewBriefSummaryDto,
} from "../shared/dto/review-brief.js";
import type { TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { INBOX_AFTER_ACTION_KEY } from "../client/src/lib/inbox-preference.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import type { BoardReviewActionEvent, BoardReviewBridge } from "../client/src/features/board/use-board-review.js";
import { TaskDetail } from "../client/src/views/detail.js";

const now = "2026-12-23T08:00:00.000Z";
let root: Root | undefined;

function makeTask(id: string, title: string, extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id,
    projectId: "prj_1",
    projectName: "Folio",
    title,
    description: "Task description markdown.",
    status: "in_progress",
    priority: "high",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "AC-1\nAC-2",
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
    taskId: "tsk_brief",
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
    maxConcurrency: null,
    concurrencyKey: null,
    status,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(id = "run_1", taskStageId = "stg_1", status: StageRunDto["status"] = "running"): StageRunDto {
  return {
    id,
    taskId: "tsk_brief",
    taskStageId,
    attempt: 1,
    kind: "agent",
    status,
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

function makeAnnotation(overrides: Partial<ReviewBriefAnnotationDto> = {}): ReviewBriefAnnotationDto {
  return {
    id: "rba_open",
    briefId: "rb_1",
    taskId: "tsk_brief",
    shortId: "B1",
    rev: 2,
    anchorType: "section",
    sectionId: "sec_arch",
    sectionHeading: "核心架构与事务边界",
    quote: "",
    body: "确认重试键冲突时返回 409。",
    status: "open",
    submittedMode: "reject",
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

function makeBriefDetail(overrides: Partial<ReviewBriefDetailDto> = {}): ReviewBriefDetailDto {
  const rev = overrides.rev ?? 2;
  const latestRev = overrides.latestRev ?? 2;
  const status = overrides.status ?? "pending_review";
  const approvalEffect = overrides.approvalEffect ?? "complete_stage";
  return {
    id: "rb_1",
    taskId: "tsk_brief",
    taskStageId: "stg_1",
    stageName: "方案定稿",
    stagePosition: 1,
    kind: "decision",
    approvalEffect,
    status,
    activeRunId: "run_1",
    latestRev,
    rev,
    title: "奏折式结构化审阅方案",
    bottomLine: "采用双模式拍板与单一事务提交，保证插件与 Web 端状态一致。",
    decisionCount: 1,
    openAnnotationCount: 1,
    totalAnnotationCount: 2,
    createdAt: now,
    updatedAt: now,
    revision: {
      briefId: "rb_1",
      rev,
      stageRunId: "run_1",
      approvalEffect,
      title: "奏折式结构化审阅方案",
      bottomLine: "采用双模式拍板与单一事务提交，保证插件与 Web 端状态一致。",
      attachmentIds: [],
      attachments: [],
      changeSummary: rev > 1 ? "收紧插件端权限边界并补充离线回执" : "",
      addressedAnnotationIds: rev > 1 ? ["rba_done"] : [],
      sections: [
        {
          id: "sec_arch",
          heading: "核心架构与事务边界",
          summary: "单一事务写入并执行状态流转",
          body: "通过 `BEGIN IMMEDIATE` 原子写入批注、拍板记录与阶段状态。",
          collapsedByDefault: false,
        },
        {
          id: "sec_sec",
          heading: "安全隔离与零外泄",
          summary: "分享页与 webhook 隔离",
          body: "对外分享视图自动过滤内部奏折评论。",
          collapsedByDefault: true,
        },
      ],
      decisions: [
        {
          id: "dec_auth",
          prompt: "插件端审批权限口径",
          context: "需要在安全边界与插件体验之间平衡。",
          options: [
            {
              id: "opt_b2",
              label: "方案 B2（推荐）",
              description: "允许 admin REST 拍板，禁止 MCP 越权与 run token 越权",
              recommended: true,
              pros: ["与插件体验闭环一致", "审计归因清晰"],
              cons: ["需单独守住 /done 403"],
            },
            {
              id: "opt_strict",
              label: "纯浏览器拍板",
              description: "所有拍板仅限浏览器完成",
              recommended: false,
              pros: ["改动最小"],
              cons: ["插件端无法直接拍板"],
            },
          ],
        },
      ],
      outcome: rev < latestRev ? "revision_requested" : null,
      outcomeNote: "",
      outcomeBy: rev < latestRev ? "Owner" : null,
      outcomeAt: rev < latestRev ? now : null,
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "Planner",
      choices: [],
      createdAt: now,
    },
    revisions: [
      {
        rev: 1,
        stageRunId: "run_0",
        approvalEffect,
        changeSummary: "",
        outcome: "revision_requested",
        outcomeBy: "Owner",
        outcomeAt: now,
        actorType: "agent",
        actorName: "Planner",
        createdAt: now,
      },
      {
        rev: 2,
        stageRunId: "run_1",
        approvalEffect,
        changeSummary: "收紧插件端权限边界并补充离线回执",
        outcome: null,
        outcomeBy: null,
        outcomeAt: null,
        actorType: "agent",
        actorName: "Planner",
        createdAt: now,
      },
    ],
    annotations: [
      makeAnnotation(),
      makeAnnotation({
        id: "rba_done",
        shortId: "B2",
        rev: 1,
        anchorType: "excerpt",
        quote: "BEGIN IMMEDIATE",
        body: "已补充并发冲突说明。",
        status: "addressed",
        addressedInRev: 2,
        addressedAt: now,
        addressedBy: "Planner",
      }),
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

function makeDetailPayload(options: {
  task?: TaskDto;
  activeBrief?: ReviewBriefDetailDto | null;
  briefs?: ReviewBriefSummaryDto[];
  stages?: TaskStageDto[];
  runs?: StageRunDto[];
  acceptanceAction?: unknown;
  stageStopReason?: unknown;
} = {}) {
  const activeBrief = options.activeBrief === undefined ? makeBriefDetail() : options.activeBrief;
  const stages = options.stages ?? [
    makeStage("stg_0", 0, "需求调研", "delivered"),
    makeStage("stg_1", 1, "方案定稿", "active"),
    makeStage("stg_2", 2, "开发实现", "pending"),
  ];
  const runs = options.runs ?? [makeRun("run_1", "stg_1", "running")];
  const task = options.task ?? makeTask("tsk_brief", "支持奏折式结构化审阅");
  return {
    task,
    acceptanceAction: options.acceptanceAction ?? { kind: "approve_stage", stageId: "stg_1", expectedRunId: "run_1" },
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages,
    runs,
    comments: [],
    commentStageIds: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: options.stageStopReason ?? null,
    activeBrief,
    briefs: options.briefs ?? (activeBrief ? [toSummary(activeBrief)] : []),
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function installWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 1180px") ? width >= 1180 : query.includes("hover: hover"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false; },
  })) as typeof window.matchMedia;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  history.replaceState(null, "", "/");
  api.csrf = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("renders active review brief in wide layout, validates missing decisions, submits staged annotations/choices, and supports version switching without jumping back on annotation reopen", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");

  const activeBrief = makeBriefDetail();
  const rev1Brief = makeBriefDetail({
    rev: 1,
    latestRev: 2,
    revision: {
      ...activeBrief.revision,
      rev: 1,
      title: "初稿：结构化审阅方案",
      changeSummary: "",
      addressedAnnotationIds: [],
      outcome: "revision_requested",
      outcomeBy: "Owner",
      outcomeAt: now,
    },
    annotations: [
      {
        ...activeBrief.annotations[1]!,
        status: "addressed",
      },
    ],
  });
  const historicalSummary: ReviewBriefSummaryDto = {
    id: "rb_hist",
    taskId: "tsk_brief",
    taskStageId: "stg_0",
    stageName: "需求调研",
    stagePosition: 0,
    kind: "handoff",
    approvalEffect: null,
    status: "informational",
    activeRunId: null,
    latestRev: 1,
    title: "阶段 0 调研交接简报",
    bottomLine: "已确认现有工作流状态机无需新增字段。",
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  const historicalDetail = makeBriefDetail({
    id: "rb_hist",
    taskStageId: "stg_0",
    stageName: "需求调研",
    stagePosition: 0,
    kind: "handoff",
    status: "informational",
    activeRunId: null,
    approvalEffect: null,
    latestRev: 1,
    rev: 1,
    title: historicalSummary.title,
    bottomLine: historicalSummary.bottomLine,
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    revision: {
      ...activeBrief.revision,
      briefId: "rb_hist",
      rev: 1,
      approvalEffect: null,
      title: historicalSummary.title,
      bottomLine: historicalSummary.bottomLine,
      changeSummary: "",
      addressedAnnotationIds: [],
      decisions: [],
      choices: [],
      outcome: null,
    },
    revisions: [
      {
        rev: 1,
        stageRunId: "run_0",
        approvalEffect: null,
        changeSummary: "",
        outcome: null,
        outcomeBy: null,
        outcomeAt: null,
        actorType: "agent",
        actorName: "Planner",
        createdAt: now,
      },
    ],
    annotations: [],
  });

  const payload = makeDetailPayload({
    activeBrief,
    briefs: [toSummary(activeBrief), historicalSummary],
  });
  const requests: Array<{ path: string; method: string; body: Record<string, unknown> | null }> = [];

  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    requests.push({ path, method, body });

    if (path === "/api/tasks/tsk_brief") return Response.json(payload);
    if (path === "/api/tasks/tsk_brief/briefs/rb_1?rev=1") return Response.json({ brief: rev1Brief });
    if (path === "/api/tasks/tsk_brief/briefs/rb_hist") return Response.json({ brief: historicalDetail });
    if (path === "/api/tasks/tsk_brief/briefs/rb_1/annotations/rba_done" && method === "PATCH") {
      const updated = { ...rev1Brief.annotations[0]!, status: body?.status as "open" };
      return Response.json({
        annotation: updated,
        brief: { ...activeBrief, openAnnotationCount: 2, annotations: activeBrief.annotations.map((a) => (a.id === updated.id ? updated : a)) },
      });
    }
    if (path === "/api/tasks/tsk_brief/briefs/rb_1/decide" && method === "POST") {
      const res: ReviewBriefDecideResponseDto = {
        brief: { ...activeBrief, status: body?.action === "reject" ? "revision_requested" : "approved" },
        task: payload.task,
        commentId: "cmt_dec",
        createdAnnotations: [],
      };
      return Response.json(res);
    }
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  // Wide standalone layout flip + generic DecisionPanel replaced in place
  const overview = document.querySelector<HTMLElement>(".task-detail-overview");
  expect(overview?.getAttribute("data-review-brief")).toBe("active");
  expect(document.querySelector(".rb-panel")).not.toBeNull();
  expect(document.body.textContent).not.toContain("通过并进入下一阶段");
  expect(document.body.textContent).toContain("采用双模式拍板与单一事务提交");

  // Pros/cons use valid list semantics inside role=radio button (M3 fix)
  const radioBtn = document.querySelector<HTMLButtonElement>(".rb-option-trigger[role='radio']");
  expect(radioBtn).not.toBeNull();
  expect(radioBtn?.querySelector("ul")).toBeNull();
  expect(radioBtn?.querySelector("[role='list'] [role='listitem']")).not.toBeNull();

  // Clicking approve without selecting required decision shows inline alert linked by aria-describedby
  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("按此拍板通过并推进"),
  )!;
  await act(async () => { approveBtn.click(); });
  const missingAlertId = approveBtn.getAttribute("aria-describedby");
  expect(missingAlertId).toBeTruthy();
  const alertEl = document.getElementById(missingAlertId!);
  expect(alertEl?.getAttribute("role")).toBe("alert");
  expect(requests.some((r) => r.path.endsWith("/decide"))).toBe(false);

  // Add an inline section annotation draft
  const annotateBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === "批注",
  )!;
  await act(async () => { annotateBtn.click(); });
  const draftTextarea = document.querySelector<HTMLTextAreaElement>(".rb-inline-editor textarea")!;
  await act(async () => { setInputValue(draftTextarea, "请补充并发幂等单测"); });
  const saveDraftBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-inline-editor button")].find(
    (btn) => btn.textContent?.trim() === "暂存批注草稿",
  )!;
  await act(async () => { saveDraftBtn.click(); });
  expect(document.body.textContent).toContain("请补充并发幂等单测");
  expect(document.body.textContent).toContain("带批注打回修订（1）");

  // Select earlier reject target and verify warning + reject submission payload
  const changeTargetBtn = document.querySelector<HTMLButtonElement>(".rb-target-change-btn")!;
  await act(async () => { changeTargetBtn.click(); });
  const targetSelect = document.querySelector<HTMLSelectElement>(".rb-target-picker select")!;
  await act(async () => {
    targetSelect.value = "stg_0";
    targetSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("打回更早阶段将作废");

  // Select option + overall note + submit reject
  await act(async () => { radioBtn?.click(); });
  const overallNote = document.querySelector<HTMLInputElement>(".rb-overall-note")!;
  await act(async () => { setInputValue(overallNote, "先回到调研补齐字段"); });
  const rejectBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("带批注打回修订"),
  )!;
  await act(async () => { rejectBtn.click(); });

  const decideReq = requests.find((r) => r.path === "/api/tasks/tsk_brief/briefs/rb_1/decide");
  expect(decideReq?.body).toMatchObject({
    action: "reject",
    expectedStageId: "stg_1",
    expectedRunId: "run_1",
    expectedRev: 2,
    expectedStatus: "pending_review",
    targetStageId: "stg_0",
    note: "先回到调研补齐字段",
    choices: [{ decisionId: "dec_auth", optionId: "opt_b2" }],
    annotations: [{ anchorType: "section", sectionId: "sec_arch", body: "请补充并发幂等单测" }],
  });
  expect(typeof decideReq?.body?.idempotencyKey).toBe("string");

  // Version switch to v1: shows read-only historical banner, hides footer, and reopening annotation stays on v1
  const revSelect = document.querySelector<HTMLSelectElement>(".rb-rev-select")!;
  await act(async () => {
    revSelect.value = "1";
    revSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("正在查看历史修订 v1");
  expect(document.querySelector(".rb-footer")).toBeNull();
  const filterAllBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-filter-btn")].find(
    (btn) => btn.textContent?.includes("全部"),
  )!;
  await act(async () => { filterAllBtn.click(); });
  const reopenBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-annotation button")].find(
    (btn) => btn.textContent?.trim() === "重开",
  )!;
  await act(async () => { reopenBtn.click(); });
  expect(requests.some((r) => r.path === "/api/tasks/tsk_brief/briefs/rb_1/annotations/rba_done" && r.method === "PATCH")).toBe(true);
  // Still viewing v1 (did not jump back to v2!)
  expect(document.querySelector<HTMLSelectElement>(".rb-rev-select")?.value).toBe("1");
  expect(document.body.textContent).toContain("正在查看历史修订 v1");

  // Historical / informational brief collapsed by default, lazy-loads detail when expanded
  const historyDetails = document.querySelector<HTMLDetailsElement>(".rb-history details.ui-disclosure")!;
  const historySummary = historyDetails.querySelector<HTMLElement>(".ui-disclosure-summary")!;
  expect(historyDetails.open).toBe(false);
  expect(requests.some((r) => r.path === "/api/tasks/tsk_brief/briefs/rb_hist")).toBe(false);
  await act(async () => {
    historySummary.click();
    if (!historyDetails.open) {
      historyDetails.open = true;
      historyDetails.dispatchEvent(new Event("toggle"));
    }
  });
  expect(requests.some((r) => r.path === "/api/tasks/tsk_brief/briefs/rb_hist")).toBe(true);
  expect(document.querySelector(".rb-history")?.textContent).toContain("已确认现有工作流状态机无需新增字段。");
});

it("shows honest continue_stage and ask receipts, revision_requested locked state, and English UI copy", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");

  const continueBrief = makeBriefDetail({
    approvalEffect: "continue_stage",
    revision: {
      ...makeBriefDetail({ approvalEffect: "continue_stage" }).revision,
      decisions: [],
    },
    decisionCount: 0,
  });
  let detailData = makeDetailPayload({ activeBrief: continueBrief });
  let mode: "ask_silent" | "ask_failed" | "continue_skipped" = "ask_silent";

  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    if (path === "/api/tasks/tsk_brief") return Response.json(detailData);
    if (path.endsWith("/decide") && init?.method === "POST") {
      if (mode === "ask_silent") {
        const res: ReviewBriefDecideResponseDto = {
          brief: continueBrief,
          task: detailData.task,
          commentId: "cmt_ask1",
          createdAnnotations: [],
        };
        return Response.json(res);
      }
      if (mode === "ask_failed") {
        const res: ReviewBriefDecideResponseDto = {
          brief: continueBrief,
          task: detailData.task,
          commentId: "cmt_ask2",
          createdAnnotations: [],
          notification: { status: "failed", reason: "host_offline" },
        };
        return Response.json(res);
      }
      const res: ReviewBriefDecideResponseDto = {
        brief: { ...continueBrief, status: "approved" },
        task: detailData.task,
        commentId: "cmt_app",
        createdAnnotations: [],
        continuation: { status: "skipped", reason: "no_live_session" },
      };
      return Response.json(res);
    }
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  expect(document.body.textContent).toContain("Approve & continue stage");

  // Silent ask (notifyCurrentRun unchecked)
  const notifyCheck = document.querySelector<HTMLInputElement>(".rb-notify-check input")!;
  await act(async () => { notifyCheck.click(); });
  const overallNote = document.querySelector<HTMLInputElement>(".rb-overall-note")!;
  await act(async () => { setInputValue(overallNote, "Quick follow-up question"); });
  const askBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("Ask only"),
  )!;
  await act(async () => { askBtn.click(); });
  expect(document.querySelector(".rb-receipt")?.textContent).toContain("workflow unchanged");

  // Failed ask notification receipt
  mode = "ask_failed";
  await act(async () => { notifyCheck.click(); });
  await act(async () => { setInputValue(overallNote, "Nudge now"); });
  await act(async () => { askBtn.click(); });
  expect(document.querySelector(".rb-receipt")?.textContent).toContain("host_offline");

  // Continue-stage skipped receipt MUST survive after refresh returns activeBrief: null (B5)
  mode = "continue_skipped";
  detailData = makeDetailPayload({ activeBrief: null, briefs: [toSummary({ ...continueBrief, status: "approved" })] });
  const approveContinueBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("Approve & continue stage"),
  )!;
  await act(async () => { approveContinueBtn.click(); });
  expect(document.querySelector(".rb-panel")).toBeNull();
  expect(document.querySelector(".rb-receipt")?.textContent).toContain("no_live_session");

  // Revision requested locked state: ONLY shows Agent rerunning when run is actively running (B6)
  detailData = makeDetailPayload({
    activeBrief: makeBriefDetail({ status: "revision_requested" }),
    task: makeTask("tsk_brief", "支持奏折式结构化审阅", { workflowState: "running" }),
    runs: [makeRun("run_1", "stg_1", "running")],
  });
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={2} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });
  expect(document.body.textContent).toContain("Agent rerunning");
  expect(document.body.textContent).toContain("Sent back with 1 annotation");
  expect(document.querySelector(".rb-footer")).toBeNull();

  // Revision requested while parked awaiting_delivery / stopped MUST NOT fabricate Agent rerunning AND MUST render DecisionPanel (B6)
  detailData = makeDetailPayload({
    activeBrief: makeBriefDetail({ status: "revision_requested" }),
    task: makeTask("tsk_brief", "支持奏折式结构化审阅", { workflowState: "awaiting_delivery" }),
    runs: [makeRun("run_1", "stg_1", "awaiting_delivery")],
    stageStopReason: { kind: "turn_finished", text: "Stopped without submitting v2", message: null, collected: false },
  });
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={3} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });
  expect(document.body.textContent).not.toContain("Agent rerunning");
  expect(document.querySelector(".rb-panel")).not.toBeNull();
  expect(document.querySelector(".decision-panel")).not.toBeNull();
});

it("B7 & I4: preserves unsaved inline annotation on reject, blocks approve with unsaved composer, and keeps 409 conflict visible when brief disappears", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");

  let currentPayload = makeDetailPayload({ activeBrief: makeBriefDetail() });
  let conflictNext = false;
  const decideBodies: Array<Record<string, unknown>> = [];

  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    if (path === "/api/tasks/tsk_brief") return Response.json(currentPayload);
    if (path.endsWith("/decide") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      decideBodies.push(body);
      if (conflictNext) {
        currentPayload = makeDetailPayload({ activeBrief: null, briefs: [toSummary(makeBriefDetail({ status: "approved" }))] });
        return Response.json(
          { error: { code: "stale_brief", message: "简报已被他人处理", translations: { "zh-CN": { message: "简报已被他人处理" }, en: { message: "Brief already handled" } } } },
          { status: 409 },
        );
      }
      return Response.json({
        brief: makeBriefDetail({ status: "revision_requested" }),
        task: currentPayload.task,
        commentId: "cmt_1",
        createdAnnotations: [],
      } satisfies ReviewBriefDecideResponseDto);
    }
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  // Select decision option, open inline composer, type text WITHOUT clicking "暂存批注草稿"
  const radioBtn = document.querySelector<HTMLButtonElement>(".rb-option-trigger[role='radio']")!;
  await act(async () => { radioBtn.click(); });
  const annotateBtn = document.querySelector<HTMLButtonElement>(".rb-section-annotate-btn")!;
  await act(async () => { annotateBtn.click(); });
  const textarea = document.querySelector<HTMLTextAreaElement>(".rb-inline-editor textarea")!;
  expect(textarea.maxLength).toBe(4000);
  await act(async () => { setInputValue(textarea, "未点击暂存按钮的行内批注"); });

  // Clicking approve with unsaved inline composer must warn and preserve composer text (no silent discard)
  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("按此拍板通过并推进"),
  )!;
  await act(async () => { approveBtn.click(); });
  expect(decideBodies).toHaveLength(0);
  expect(document.querySelector(".rb-error")?.textContent).toContain("未暂存的行内批注");
  expect(document.querySelector<HTMLTextAreaElement>(".rb-inline-editor textarea")?.value).toBe("未点击暂存按钮的行内批注");

  // Clicking reject with unsaved inline composer folds it automatically into annotations!
  const rejectBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("带批注打回修订"),
  )!;
  await act(async () => { rejectBtn.click(); });
  expect(decideBodies).toHaveLength(1);
  expect(decideBodies[0]?.annotations).toEqual([
    { anchorType: "section", sectionId: "sec_arch", body: "未点击暂存按钮的行内批注" },
  ]);

  // 409 conflict when another user already approved (activeBrief becomes null) keeps error visible in TaskDetail
  conflictNext = true;
  const noteInput = document.querySelector<HTMLInputElement>(".rb-overall-note")!;
  await act(async () => { setInputValue(noteInput, "并发追问"); });
  const askBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("仅追问"),
  )!;
  await act(async () => { askBtn.click(); });
  expect(document.querySelector(".rb-panel")).toBeNull();
  expect(document.querySelector(".rb-error")?.textContent).toContain("简报已被他人处理");
});

it("integrates into Overview Inbox (bottomLine reuse, suppresses duplicate InboxContext, guards unsaved brief drafts, zero regression on plain tasks)", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  localStorage.setItem("folio.onboarding.v1", "skipped");
  installWidth(1280);
  history.replaceState(null, "", "/");

  const brief = makeBriefDetail();
  const briefSummary = toSummary(brief);
  const inboxItems: InboxItemDto[] = [
    {
      taskId: "tsk_brief",
      title: "支持奏折式结构化审阅",
      projectName: "Folio",
      status: "in_progress",
      priority: "high",
      reason: "awaiting_review",
      detail: "结构化审阅等待处理",
      detailByLanguage: { "zh-CN": "结构化审阅等待处理", en: "Structured review brief waiting" },
      updatedAt: now,
      stageKind: "agent",
      stageName: "方案定稿",
      workflowState: "running",
      waitingSince: now,
      blockedDependentsCount: 0,
      blockedDependents: [],
      rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
      waitingActor: { kind: "reviewer", label: "等你拍板" },
      currentStageId: "stg_1",
      currentRunId: "run_1",
      briefSummary,
    },
    {
      taskId: "tsk_plain",
      title: "普通无简报任务",
      projectName: "Folio",
      status: "in_progress",
      priority: "none",
      reason: "awaiting_review",
      detail: "等你验收",
      detailByLanguage: { "zh-CN": "等你验收", en: "Waiting for acceptance" },
      updatedAt: now,
      stageKind: "agent",
      stageName: "开发",
      workflowState: "awaiting_delivery",
      waitingSince: now,
      blockedDependentsCount: 0,
      blockedDependents: [],
      rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
      waitingActor: { kind: "stage_agent", label: "实现" },
    },
  ];

  const briefPayload = makeDetailPayload({ activeBrief: brief });
  const plainTask = makeTask("tsk_plain", "普通无简报任务", { workflowState: "awaiting_delivery" });
  const plainPayload = makeDetailPayload({
    task: plainTask,
    activeBrief: null,
    briefs: [],
    runs: [makeRun("run_plain", "stg_1", "awaiting_delivery")],
    acceptanceAction: { kind: "approve_stage", stageId: "stg_1", expectedRunId: "run_plain" },
  });

  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = url.toString();
    if (path === "/api/meta") return Response.json({ demo: false });
    if (path === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (path === "/api/inbox") return Response.json({ items: inboxItems });
    if (path === "/api/projects") return Response.json({ projects: [] });
    if (path === "/api/connections") return Response.json({ connections: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    if (path.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    if (path === "/api/tasks/tsk_brief") return Response.json(briefPayload);
    if (path === "/api/tasks/tsk_plain") return Response.json(plainPayload);
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<App />));

  // Overview Inbox row reuses existing row subtitle for bottomLine (no extra action buttons inside row)
  const briefRow = document.querySelector<HTMLButtonElement>("#overview-inbox [data-task-id='tsk_brief']")!;
  expect(briefRow.textContent).toContain("采用双模式拍板与单一事务提交");
  expect(briefRow.querySelectorAll("button")).toHaveLength(0);

  // Open brief task in Overview split panel: suppresses redundant InboxContext, renders ReviewBriefPanel
  await act(async () => { briefRow.click(); });
  expect(document.querySelector(".inbox-context")).toBeNull();
  expect(document.querySelector(".rb-panel")).not.toBeNull();

  // Dirty draft triggers InboxLeaveDialog when attempting to switch to another inbox row
  const overallNote = document.querySelector<HTMLInputElement>(".rb-overall-note")!;
  await act(async () => { setInputValue(overallNote, "未提交的审阅意见"); });
  const plainRow = document.querySelector<HTMLButtonElement>("#overview-inbox [data-task-id='tsk_plain']")!;
  await act(async () => { plainRow.click(); });
  expect(document.querySelector("[role='dialog']")).not.toBeNull();

  // Confirm discard to switch to plain task -> zero regression: InboxContext shown, DecisionPanel shown, no rb-panel
  const leaveConfirmBtn = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find(
    (btn) => btn.textContent?.includes("放弃") || btn.textContent?.includes("离开"),
  )!;
  await act(async () => { leaveConfirmBtn.click(); });
  expect(document.querySelector(".rb-panel")).toBeNull();
  expect(document.querySelector(".inbox-context")).not.toBeNull();
  expect(document.querySelector(".task-detail-overview")?.getAttribute("data-review-brief")).toBeNull();
});

it("B1-r2: 409 conflict under Inbox auto_next and Board review queue marks departed without fake success toast or auto-advancing away from briefConflict", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  localStorage.setItem("folio.onboarding.v1", "skipped");
  localStorage.setItem(INBOX_AFTER_ACTION_KEY, "auto_next");
  installWidth(1280);
  history.replaceState(null, "", "/");

  const brief = makeBriefDetail();
  const plainItem: InboxItemDto = {
    taskId: "tsk_plain",
    title: "普通无简报任务",
    projectName: "Folio",
    status: "in_progress",
    priority: "none",
    reason: "awaiting_review",
    detail: "等你验收",
    detailByLanguage: { "zh-CN": "等你验收", en: "Waiting for acceptance" },
    updatedAt: now,
    stageKind: "agent",
    stageName: "开发",
    workflowState: "awaiting_delivery",
    waitingSince: now,
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "stage_agent", label: "实现" },
  };
  let liveInbox: InboxItemDto[] = [
    {
      taskId: "tsk_brief",
      title: "支持奏折式结构化审阅",
      projectName: "Folio",
      status: "in_progress",
      priority: "high",
      reason: "awaiting_review",
      detail: "结构化审阅等待处理",
      detailByLanguage: { "zh-CN": "结构化审阅等待处理", en: "Structured review brief waiting" },
      updatedAt: now,
      stageKind: "agent",
      stageName: "方案定稿",
      workflowState: "running",
      waitingSince: now,
      blockedDependentsCount: 0,
      blockedDependents: [],
      rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
      waitingActor: { kind: "reviewer", label: "等你拍板" },
      currentStageId: "stg_1",
      currentRunId: "run_1",
      briefSummary: toSummary(brief),
    },
    plainItem,
  ];
  let briefPayload = makeDetailPayload({ activeBrief: brief });
  const plainPayload = makeDetailPayload({
    task: makeTask("tsk_plain", "普通无简报任务", { workflowState: "awaiting_delivery" }),
    activeBrief: null,
    briefs: [],
  });

  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    if (path === "/api/meta") return Response.json({ demo: false });
    if (path === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (path === "/api/inbox") return Response.json({ items: liveInbox });
    if (path === "/api/projects") return Response.json({ projects: [] });
    if (path === "/api/connections") return Response.json({ connections: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    if (path.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    if (path === "/api/tasks/tsk_brief") return Response.json(briefPayload);
    if (path === "/api/tasks/tsk_plain") return Response.json(plainPayload);
    if (path === "/api/tasks/tsk_brief/briefs/rb_1/decide" && init?.method === "POST") {
      // Simulate concurrent rejection by another reviewer: brief becomes revision_requested and task leaves inbox.
      const rejectedBrief = makeBriefDetail({ status: "revision_requested" });
      briefPayload = makeDetailPayload({
        task: makeTask("tsk_brief", "支持奏折式结构化审阅", { status: "in_progress", workflowState: "running" }),
        activeBrief: rejectedBrief,
        briefs: [toSummary(rejectedBrief)],
      });
      liveInbox = [plainItem];
      return Response.json(
        { error: { code: "stale_brief", message: "简报已被他人打回", translations: { "zh-CN": { message: "简报已被他人打回" }, en: { message: "Brief already rejected" } } } },
        { status: 409 },
      );
    }
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<App />));

  const briefRow = document.querySelector<HTMLButtonElement>("#overview-inbox [data-task-id='tsk_brief']")!;
  await act(async () => { briefRow.click(); });
  expect(document.querySelector(".detail[data-task-id='tsk_brief']")).not.toBeNull();

  // Trigger an ask that collides with 409 stale_brief under auto_next
  const noteInput = document.querySelector<HTMLInputElement>(".rb-overall-note")!;
  await act(async () => { setInputValue(noteInput, "并发追问"); });
  const askBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("仅追问"),
  )!;
  await act(async () => { askBtn.click(); });

  // Must remain on tsk_brief (no auto-next jump), show departed notice (NOT handled/fake approved toast), and keep .rb-error visible!
  expect(document.querySelector(".detail[data-task-id='tsk_brief']")).not.toBeNull();
  expect(document.querySelector(".rb-error")?.textContent).toContain("简报已被他人打回");
  expect(document.querySelector(".inbox-context")?.textContent).toContain("已不在待处理");
  expect(document.body.textContent).not.toContain("已通过「支持奏折式结构化审阅」");
  expect(document.querySelector(".inbox-context")?.textContent).not.toContain("已处理");

  // Also verify Board review queue bridge receives (ok=false, conflict=true, leftQueue=false, departed=true) and onFresh({ fromAction: true })
  await act(async () => root?.unmount());
  document.body.replaceChildren();

  const reviewEvents: BoardReviewActionEvent[] = [];
  const freshCalls: Array<{ taskId: string; fromAction?: boolean }> = [];
  let boardPayload = makeDetailPayload({
    task: makeTask("tsk_brief", "支持奏折式结构化审阅", { status: "awaiting_review" }),
    activeBrief: brief,
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    if (path === "/api/tasks/tsk_brief") return Response.json(boardPayload);
    if (path === "/api/tasks/tsk_brief/briefs/rb_1/decide" && init?.method === "POST") {
      boardPayload = makeDetailPayload({
        task: makeTask("tsk_brief", "支持奏折式结构化审阅", { status: "in_progress" }),
        activeBrief: null,
        briefs: [toSummary(makeBriefDetail({ status: "approved" }))],
      });
      return Response.json(
        { error: { code: "stale_brief", message: "简报已被他人处理", translations: { "zh-CN": { message: "简报已被他人处理" }, en: { message: "Brief already handled" } } } },
        { status: 409 },
      );
    }
    return Response.json({});
  }));

  const reviewQueue: BoardReviewBridge = {
    title: "支持奏折式结构化审阅",
    handled: false,
    departed: false,
    index: 1,
    total: 2,
    canPrevious: false,
    canNext: true,
    autoNext: true,
    decisionsLocked: false,
    onPrevious: () => {},
    onNext: () => {},
    onAutoNextChange: () => {},
    onReviewAction: (event) => { reviewEvents.push(event); },
    readCache: () => null,
    writeCache: () => {},
    onFresh: (id, _payload, options) => { freshCalls.push({ taskId: id, fromAction: options?.fromAction }); },
    onBindLeaveGuard: () => {},
    resetScroll: () => {},
  };

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={1} reviewQueue={reviewQueue} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  const boardNote = document.querySelector<HTMLInputElement>(".rb-overall-note")!;
  await act(async () => { setInputValue(boardNote, "冲突测试"); });
  const boardAskBtn = [...document.querySelectorAll<HTMLButtonElement>(".rb-action-row button")].find(
    (btn) => btn.textContent?.includes("仅追问"),
  )!;
  await act(async () => { boardAskBtn.click(); });

  expect(freshCalls.at(-1)).toEqual({ taskId: "tsk_brief", fromAction: true });
  expect(reviewEvents).toEqual([
    expect.objectContaining({
      taskId: "tsk_brief",
      ok: false,
      conflict: true,
      leftQueue: false,
      departed: true,
    }),
  ]);
  expect(document.querySelector(".rb-error")?.textContent).toContain("简报已被他人处理");
});

it("B2-r2: ReviewBriefHistory avoids in-flight/error GET storms, disables revision Select while loading, guards revision race, and resets idempotencyKey on 409 ask", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");

  const t0 = "2026-12-23T08:00:00.000Z";
  const t1 = "2026-12-23T08:05:00.000Z";
  const t2 = "2026-12-23T08:10:00.000Z";
  const makeHistDetail = (rev: number, updatedAt: string, bottomLine: string): ReviewBriefDetailDto => makeBriefDetail({
    id: "rb_hist",
    taskStageId: "stg_0",
    stageName: "需求调研",
    stagePosition: 0,
    kind: "handoff",
    approvalEffect: null,
    status: "approved",
    activeRunId: null,
    latestRev: 2,
    rev,
    title: "历史定稿简报",
    bottomLine,
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    updatedAt,
    revision: {
      ...makeBriefDetail().revision,
      briefId: "rb_hist",
      rev,
      approvalEffect: null,
      title: "历史定稿简报",
      bottomLine,
      decisions: [],
      choices: [],
    },
    annotations: [],
  });

  let detailPayload = makeDetailPayload({
    activeBrief: null,
    briefs: [toSummary(makeHistDetail(2, t0, "v2-t0 结论"))],
  });
  let histGetCount = 0;
  let pendingSyncResolve: ((resp: Response) => void) | null = null;
  let pendingRev1Resolve: ((resp: Response) => void) | null = null;
  let failNextHistGet = false;
  let askAttempt = 0;
  const askKeys: string[] = [];

  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    if (path === "/api/tasks/tsk_brief") return Response.json(detailPayload);
    if (path === "/api/tasks/tsk_brief/briefs/rb_hist" && (init?.method ?? "GET") === "GET") {
      histGetCount += 1;
      if (histGetCount === 1) return Response.json({ brief: makeHistDetail(2, t0, "v2-t0 结论") });
      if (histGetCount === 2) {
        return await new Promise<Response>((resolve) => {
          pendingSyncResolve = resolve;
        });
      }
      if (failNextHistGet) {
        failNextHistGet = false;
        return Response.json({ error: { code: "internal_error", message: "后端暂时不可用" } }, { status: 500 });
      }
      return Response.json({ brief: makeHistDetail(2, t2, "v2-t2 结论") });
    }
    if (path === "/api/tasks/tsk_brief/briefs/rb_hist?rev=1") {
      return await new Promise<Response>((resolve) => {
        pendingRev1Resolve = resolve;
      });
    }
    if (path === "/api/tasks/tsk_brief/briefs/rb_hist/decide" && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      askKeys.push(String(body.idempotencyKey ?? ""));
      askAttempt += 1;
      if (askAttempt === 1) {
        return Response.json(
          { error: { code: "stale_run", message: "运行态已变更", translations: { "zh-CN": { message: "运行态已变更" }, en: { message: "Run changed" } } } },
          { status: 409 },
        );
      }
      return Response.json({
        brief: makeHistDetail(2, t2, "v2-t2 结论"),
        task: detailPayload.task,
        commentId: "cmt_hist_ask",
        createdAnnotations: [],
      } satisfies ReviewBriefDecideResponseDto);
    }
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  // 1. Expand history item -> exactly 1 GET
  const historyDetails = document.querySelector<HTMLDetailsElement>(".rb-history details.ui-disclosure")!;
  const historySummary = historyDetails.querySelector<HTMLElement>(".ui-disclosure-summary")!;
  await act(async () => {
    historySummary.click();
    if (!historyDetails.open) {
      historyDetails.open = true;
      historyDetails.dispatchEvent(new Event("toggle"));
    }
  });
  expect(histGetCount).toBe(1);
  expect(document.querySelector(".rb-history")?.textContent).toContain("v2-t0 结论");

  // 2. Advance updatedAt to t1 while GET stays in-flight -> MUST issue ONLY 1 GET (no tight loop!) and disable revision Select
  detailPayload = makeDetailPayload({
    activeBrief: null,
    briefs: [toSummary(makeHistDetail(2, t1, "v2-t1 结论"))],
  });
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={2} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });
  expect(histGetCount).toBe(2);
  expect(document.querySelector<HTMLSelectElement>(".rb-history-rev-bar select")?.disabled).toBe(true);

  // Resolve in-flight GET -> re-enables Select and issues no extra GET
  await act(async () => {
    pendingSyncResolve?.(Response.json({ brief: makeHistDetail(2, t1, "v2-t1 结论") }));
    await Promise.resolve();
  });
  expect(histGetCount).toBe(2);
  expect(document.querySelector<HTMLSelectElement>(".rb-history-rev-bar select")?.disabled).toBe(false);
  expect(document.querySelector(".rb-history")?.textContent).toContain("v2-t1 结论");

  // 3. Advance updatedAt to t2 and fail GET with 500 -> MUST issue ONLY 1 GET (no infinite retry loop!)
  failNextHistGet = true;
  detailPayload = makeDetailPayload({
    activeBrief: null,
    briefs: [toSummary(makeHistDetail(2, t2, "v2-t2 结论"))],
  });
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={3} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });
  expect(histGetCount).toBe(3);
  expect(document.querySelector(".rb-history .rb-error")).not.toBeNull();

  // 4. Follow-up ask returning 409 resets idempotencyKey, refreshes detail, keeps 409 alert visible, and second submit uses a fresh key
  const askTrigger = [...document.querySelectorAll<HTMLButtonElement>(".rb-history-ask button")].find(
    (btn) => btn.textContent?.includes("追问"),
  )!;
  await act(async () => { askTrigger.click(); });
  const askTextarea = document.querySelector<HTMLTextAreaElement>(".rb-history-ask textarea")!;
  await act(async () => { setInputValue(askTextarea, "历史简报追问"); });
  const askSubmit = [...document.querySelectorAll<HTMLButtonElement>(".rb-history-ask button")].find(
    (btn) => btn.textContent?.includes("发送"),
  )!;
  await act(async () => { askSubmit.click(); });

  expect(askKeys).toHaveLength(1);
  expect(document.querySelector(".rb-history .rb-error")?.textContent).toContain("运行态已变更");

  // Retry same ask text after 409 -> MUST generate a new idempotencyKey (not stuck reusing rejected key)
  await act(async () => { askSubmit.click(); });
  expect(askKeys).toHaveLength(2);
  expect(askKeys[1]).not.toBe(askKeys[0]);

  // 5. Revision race guard: start slow GET ?rev=1, then advance updatedAt to t3 triggering newer seq; stale rev=1 resolving last MUST NOT overwrite t3!
  const t3 = "2026-12-23T08:15:00.000Z";
  const revSelect = document.querySelector<HTMLSelectElement>(".rb-history-rev-bar select")!;
  await act(async () => {
    revSelect.value = "1";
    revSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(revSelect.disabled).toBe(true);
  detailPayload = makeDetailPayload({
    activeBrief: null,
    briefs: [toSummary(makeHistDetail(2, t3, "v2-t2 结论"))],
  });
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={4} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });
  expect(document.querySelector(".rb-history")?.textContent).toContain("v2-t2 结论");
  // Now stale rev=1 resolves late -> MUST be discarded by seqByIdRef!
  await act(async () => {
    pendingRev1Resolve?.(Response.json({ brief: makeHistDetail(1, t2, "STALE_REV_1_SHOULD_NOT_WIN") }));
    await Promise.resolve();
  });
  expect(document.querySelector(".rb-history")?.textContent).not.toContain("STALE_REV_1_SHOULD_NOT_WIN");
  expect(document.querySelector(".rb-history")?.textContent).toContain("v2-t2 结论");
});

it("ReviewBriefSelectionBar ignores Escape while a modal dialog is open and clears on focusin into modal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");

  const payload = makeDetailPayload({ activeBrief: makeBriefDetail() });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.toString() === "/api/tasks/tsk_brief") return Response.json(payload);
    return Response.json({});
  }));

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <TaskDetail taskId="tsk_brief" projects={[]} connections={[]} revision={1} onChanged={() => {}} onClose={() => {}} onOpenTask={() => {}} />
      </LanguageProvider>,
    );
  });

  // Simulate text selection inside section markdown so selection bar mounts
  const mdEl = document.querySelector<HTMLElement>("[data-brief-section-id='sec_arch'] .activity-markdown")!;
  const textNode = mdEl.firstChild ?? mdEl;
  const fakeRange = {
    startContainer: textNode,
    endContainer: textNode,
    getBoundingClientRect: () => ({ top: 120, bottom: 140, left: 100, right: 240, width: 140, height: 20 } as DOMRect),
  };
  vi.spyOn(window, "getSelection").mockReturnValue({
    rangeCount: 1,
    isCollapsed: false,
    getRangeAt: () => fakeRange as unknown as Range,
    toString: () => "BEGIN IMMEDIATE",
    removeAllRanges: () => {},
  } as unknown as Selection);

  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
  expect(document.querySelector(".rb-selection-bar")).not.toBeNull();

  // When a modal dialog is present, Escape MUST NOT be swallowed by ReviewBriefSelectionBar
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  const dialogBtn = document.createElement("button");
  dialog.appendChild(dialogBtn);
  document.body.appendChild(dialog);

  let dialogHeardEscape = false;
  const onEscapeBubble = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) dialogHeardEscape = true;
  };
  document.addEventListener("keydown", onEscapeBubble);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  document.removeEventListener("keydown", onEscapeBubble);
  expect(dialogHeardEscape).toBe(true);

  // Moving focus into the modal dialog clears the selection bar
  await act(async () => {
    dialogBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
  expect(document.querySelector(".rb-selection-bar")).toBeNull();
  dialog.remove();
});
