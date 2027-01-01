// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { INBOX_AFTER_ACTION_KEY, writeInboxAfterAction } from "../client/src/lib/inbox-preference.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { ReviewBriefDetailDto, ReviewBriefSummaryDto } from "../shared/dto/review-brief.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";

const t0 = "2026-12-24T00:00:00.000Z";
const t1 = "2026-12-24T01:00:00.000Z";

const project: ProjectDto = {
  id: "prj_1", name: "Folio", isDefault: false, summary: "", defaultTemplateId: null, defaultConnectionId: null,
  defaultCwd: "", defaultModelCandidates: [], defaultPromptTemplate: "", archivedAt: null, worktreeBase: null, worktreeEnabled: false, version: 0, createdAt: t0, updatedAt: t0,
  counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
};

function makeBriefSummary(taskId: string, rev: number, stageId: string, runId: string): ReviewBriefSummaryDto {
  return {
    id: `brf_${taskId}`,
    taskId,
    taskStageId: stageId,
    stageName: "开发",
    stagePosition: 0,
    kind: "decision",
    latestRev: rev,
    status: "pending_review",
    activeRunId: runId,
    approvalEffect: "complete_stage",
    title: `审阅简报 v${rev}`,
    bottomLine: `第 ${rev} 版`,
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    createdAt: t0,
    updatedAt: rev > 1 ? t1 : t0,
  };
}

function makeBriefDetail(taskId: string, rev: number, stageId: string, runId: string): ReviewBriefDetailDto {
  const summary = makeBriefSummary(taskId, rev, stageId, runId);
  return {
    ...summary,
    rev,
    revision: {
      briefId: summary.id,
      rev,
      stageRunId: runId,
      approvalEffect: "complete_stage",
      title: `审阅简报 v${rev}`,
      bottomLine: `第 ${rev} 版`,
      sections: [{ id: "sec_1", heading: `简报正文 v${rev}`, body: `内容第 ${rev} 版` }],
      decisions: [],
      attachmentIds: [],
      attachments: [],
      changeSummary: `第 ${rev} 版`,
      addressedAnnotationIds: [],
      outcome: null,
      outcomeBy: null,
      outcomeAt: null,
      outcomeNote: "",
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "Agent",
      createdAt: rev > 1 ? t1 : t0,
      choices: [],
    },
    revisions: [{
      rev,
      stageRunId: runId,
      approvalEffect: "complete_stage",
      changeSummary: `第 ${rev} 版`,
      outcome: null,
      outcomeBy: null,
      outcomeAt: null,
      actorType: "agent",
      actorName: "Agent",
      createdAt: rev > 1 ? t1 : t0,
    }],
    annotations: [],
  };
}

function inboxItem(taskId: string, title: string, extra: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    taskId,
    title,
    projectName: "Folio",
    status: "in_progress",
    priority: "none",
    reason: "awaiting_review",
    detail: "等你验收",
    detailByLanguage: { "zh-CN": "等你验收", en: "Waiting for review" },
    updatedAt: t0,
    stageKind: "agent",
    stageName: "开发",
    currentStageId: `stg_${taskId}_1`,
    currentRunId: `run_${taskId}_1`,
    briefSummary: null,
    workflowState: "awaiting_delivery",
    waitingSince: t0,
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "stage_agent", label: "实现" },
    ...extra,
  };
}

function makeTask(id: string, title: string, extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id, projectId: "prj_1", projectName: "Folio", title, description: `desc:${id}`,
    status: "in_progress", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner", ownerAgentKey: null,
    reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt: t0, updatedAt: t0,
    templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false, currentStageId: `stg_${id}_1`, currentRunId: `run_${id}_1`, workflowState: "awaiting_delivery",
    completedAt: null, closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
    externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
    worktreeEnabled: null, worktreeBase: null,
    ...extra,
  };
}

function makeStage(taskId: string, id: string, kind: TaskStageDto["kind"], position: number, name: string, status: TaskStageDto["status"]): TaskStageDto {
  return {
    id, taskId, sourceStageId: null, position, name, kind, promptTemplate: "",
    connectionId: null, cwd: "", provider: null, modeId: null, thinkingOptionId: null, modelCandidates: [],
    isolateWorkspace: false, autoAdvance: kind !== "agent", delaySeconds: kind === "delay" ? 3600 : null,
    waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false,
    timeoutSeconds: null, timeoutEscalation: null, status, hostWeight: null, resourceClaims: [],
    createdAt: t0, updatedAt: t0,
  };
}

function makeRun(taskId: string, id: string, stageId: string, kind: StageRunDto["kind"], status: StageRunDto["status"]): StageRunDto {
  return {
    id, taskId, taskStageId: stageId, attempt: 1, kind, status,
    connectionId: null, paseoAgentId: null, paseoAgentTitle: null, provider: null, candidateIndex: 0,
    fallbackHistory: [], cwd: "", wakeAt: status === "waiting_timer" ? "2026-12-25T00:00:00.000Z" : null,
    deliverySummary: null, deliveredBy: null, lastMessage: null, error: null, startedAt: t0,
    finishedAt: null, updatedAt: t0, spawnNonce: null, unreconciled: false, autoRejectParked: false,
    paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null,
    timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
  };
}

function makeDetail(task: TaskDto, kind: TaskStageDto["kind"] = "agent", extra: Partial<DetailPayload> = {}): DetailPayload {
  const stageId = task.currentStageId ?? `stg_${task.id}_1`;
  const runId = task.currentRunId ?? `run_${task.id}_1`;
  const runStatus: StageRunDto["status"] = task.workflowState === "waiting_timer"
    ? "waiting_timer"
    : kind === "human_only" ? "waiting_human" : "awaiting_delivery";
  const current = makeStage(task.id, stageId, kind, 0, kind === "delay" ? "观察窗" : "开发", "active");
  const next = makeStage(task.id, `stg_${task.id}_next`, "agent", 1, "后续阶段", "pending");
  return {
    task,
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: stageId === next.id ? [current] : [current, next],
    runs: [makeRun(task.id, runId, stageId, kind, runStatus)],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: null,
    ...extra,
  };
}

let root: Root | undefined;
let items: InboxItemDto[] = [];
let tasks: TaskDto[] = [];
let details = new Map<string, DetailPayload>();
let inboxHandler: (() => Response | Promise<Response>) | null = null;
let actionHandler: ((url: string, init?: RequestInit) => Response | Promise<Response>) | null = null;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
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

async function mountAt(pathname: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  localStorage.setItem("folio.onboarding.v1", "skipped");
  installWidth(1280);
  history.replaceState(null, "", pathname);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (path === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner", authRequired: true });
    if (path === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (path === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (path === "/api/inbox") return inboxHandler ? inboxHandler() : Response.json({ items });
    if (path === "/api/projects") return Response.json({ projects: [project] });
    if (path === "/api/connections") return Response.json({ connections: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    if (path.startsWith("/api/tasks?")) return Response.json({ tasks });
    if (init?.method === "POST" && actionHandler) return actionHandler(path, init);
    const taskMatch = /^\/api\/tasks\/([^/?]+)$/.exec(path);
    if (taskMatch && (!init?.method || init.method === "GET")) {
      const id = decodeURIComponent(taskMatch[1]!);
      return Response.json(details.get(id) ?? makeDetail(makeTask(id, id)));
    }
    if (path.includes("/approve") || path.includes("/reject") || path.includes("/accept") || path.includes("/decide")) {
      return Response.json({ ok: true });
    }
    return Response.json({});
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<App />));
  await flush();
}

async function clickInboxRow(taskId: string) {
  const row = document.querySelector<HTMLButtonElement>(`#overview-inbox [data-task-id="${taskId}"]`);
  expect(row, taskId).not.toBeNull();
  await act(async () => row?.click());
  await flush();
}

async function approveFromIntervention() {
  const intervention = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "流程干预");
  if (intervention?.getAttribute("aria-expanded") !== "true") await act(async () => intervention?.click());
  const approve = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "通过并推进");
  expect(approve).toBeTruthy();
  await act(async () => approve?.click());
  const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "确认通过并推进");
  expect(confirm).toBeTruthy();
  await act(async () => confirm?.click());
  await flush();
}

async function pollOnce() {
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  await flush();
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  items = [];
  tasks = [];
  details = new Map();
  inboxHandler = null;
  actionHandler = null;
  localStorage.clear();
  history.replaceState(null, "", "/");
  api.csrf = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("clears handled in overview stay mode when the same task reenters with a new run, refreshes detail, and survives navigation/refresh", async () => {
  vi.useFakeTimers();
  const a1 = inboxItem("a", "任务甲", { currentRunId: "run_a_1" });
  const b = inboxItem("b", "任务乙");
  items = [a1, b];
  details.set("a", makeDetail(makeTask("a", "任务甲", { description: "第1轮内容" })));
  details.set("b", makeDetail(makeTask("b", "任务乙", { description: "乙内容" })));
  writeInboxAfterAction("stay");

  await mountAt("/");
  await clickInboxRow("a");

  // Approve round 1 -> task leaves inbox temporarily -> handled in stay mode.
  items = [b];
  await approveFromIntervention();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBe("true");
  expect(document.querySelector(".inbox-context")?.textContent).toContain("已处理");

  // Stale snapshot of round 1 must keep handled.
  items = [a1, b];
  await pollOnce();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBe("true");
  expect(document.querySelector(".inbox-context")?.textContent).toContain("已处理");

  // Round 2 arrives (new runId + new detail body; awaiting_delivery is also non-dynamic so selectedReentryTick must reload detail).
  const a2 = inboxItem("a", "任务甲", { currentRunId: "run_a_2", detail: "新一轮待验收", detailByLanguage: { "zh-CN": "新一轮待验收", en: "Round 2 waiting" } });
  items = [a2, b];
  details.set("a", makeDetail(makeTask("a", "任务甲", { currentRunId: "run_a_2", description: "第2轮内容" })));
  await pollOnce();

  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBeNull();
  expect(document.querySelector(".inbox-context")?.textContent).not.toContain("已处理");
  expect(document.querySelector(".inbox-context")?.textContent).toContain("新一轮待验收");
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("第2轮内容");

  // Switching to B and back must NOT drop the reentered A.
  await clickInboxRow("b");
  expect(document.querySelector("#overview-inbox [data-task-id='a']")).not.toBeNull();
  await clickInboxRow("a");
  expect(document.querySelector(".inbox-context")?.textContent).not.toContain("已处理");

  // Clicking Refresh list when pending exists keeps A unhandled.
  items = [a2, b, inboxItem("c", "任务丙")];
  await pollOnce();
  const refresh = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "刷新列表");
  expect(refresh).toBeTruthy();
  await act(async () => refresh?.click());
  await flush();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBeNull();
});

it("clears handled for auto_next toast reopen both when reentered before click and after click", async () => {
  vi.useFakeTimers();
  let capturedReopen: (() => void) | null = null;
  const onFeedback = (event: Event) => {
    const detail = (event as CustomEvent<{ action?: { onClick?: () => void } }>).detail;
    if (detail?.action?.onClick) capturedReopen = detail.action.onClick;
  };
  window.addEventListener("folio:feedback", onFeedback);
  try {
    // Case 1: Task reenters BEFORE user clicks "查看该任务" (already in pending).
    const a1 = inboxItem("a", "任务甲", { currentRunId: "run_a_1" });
    const b = inboxItem("b", "任务乙");
    items = [a1, b];
    details.set("a", makeDetail(makeTask("a", "任务甲")));
    details.set("b", makeDetail(makeTask("b", "任务乙")));
    localStorage.setItem(INBOX_AFTER_ACTION_KEY, "auto_next");

    await mountAt("/");
    await clickInboxRow("a");

    items = [b];
    await approveFromIntervention();
    expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("b");
    expect(capturedReopen).not.toBeNull();

    const a2 = inboxItem("a", "任务甲", { currentRunId: "run_a_2", detail: "重入后的甲", detailByLanguage: { "zh-CN": "重入后的甲", en: "Reentered A" } });
    items = [b, a2];
    details.set("a", makeDetail(makeTask("a", "任务甲", { currentRunId: "run_a_2" })));
    await pollOnce();
    expect(document.querySelector(".inbox-pending")?.textContent).toContain("有 1 条新待办");

    await act(async () => { capturedReopen!(); });
    await flush();

    expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("a");
    expect(document.querySelector(".inbox-context")?.textContent).not.toContain("已处理");
    expect(document.querySelector(".inbox-context")?.textContent).toContain("重入后的甲");
    expect(document.querySelector(".inbox-pending")).toBeNull();

    // Case 2: Task reenters AFTER user clicks "查看该任务" (initially shows handled, then clears).
    items = [b];
    await approveFromIntervention();
    expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("b");

    const viewBtn = [...document.querySelectorAll<HTMLButtonElement>(".feedback-action")]
      .find((btn) => btn.textContent?.includes("查看该任务"));
    expect(viewBtn).toBeTruthy();
    await act(async () => viewBtn?.click());
    await flush();
    expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("a");
    expect(document.querySelector(".inbox-context")?.textContent).toContain("已处理");

    const a3 = inboxItem("a", "任务甲", { currentRunId: "run_a_3", detail: "第三轮甲", detailByLanguage: { "zh-CN": "第三轮甲", en: "Round 3 A" } });
    items = [b, a3];
    details.set("a", makeDetail(makeTask("a", "任务甲", { currentRunId: "run_a_3" })));
    await pollOnce();

    expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBeNull();
    expect(document.querySelector(".inbox-context")?.textContent).not.toContain("已处理");
    expect(document.querySelector(".inbox-context")?.textContent).toContain("第三轮甲");
  } finally {
    window.removeEventListener("folio:feedback", onFeedback);
  }
});

it("clears handled when brief v1 advances to brief v2 in stay mode so the stale handled banner disappears", async () => {
  vi.useFakeTimers();
  const briefV1Summary = makeBriefSummary("a", 1, "stg_a_1", "run_a_1");
  const briefV1Detail = makeBriefDetail("a", 1, "stg_a_1", "run_a_1");
  const briefV2Summary = makeBriefSummary("a", 2, "stg_a_1", "run_a_1");
  const briefV2Detail = makeBriefDetail("a", 2, "stg_a_1", "run_a_1");
  items = [inboxItem("a", "简报任务", { briefSummary: briefV1Summary })];
  details.set("a", makeDetail(makeTask("a", "简报任务"), "agent", { activeBrief: briefV1Detail }));
  writeInboxAfterAction("stay");

  actionHandler = async (url) => {
    if (url.includes("/decide")) {
      const approved = { ...briefV1Detail, status: "approved" as const };
      const task = makeTask("a", "简报任务", { status: "in_progress", workflowState: "running" });
      details.set("a", makeDetail(task, "agent", { activeBrief: approved }));
      items = [];
      return Response.json({ brief: approved, task, commentId: null, createdAnnotations: [] });
    }
    return Response.json({ ok: true });
  };

  await mountAt("/");
  await clickInboxRow("a");
  expect(document.body.textContent).toContain("审阅简报 v1");

  const approveBtn = document.querySelector<HTMLButtonElement>(".rb-action-row button");
  expect(approveBtn).toBeTruthy();
  await act(async () => approveBtn!.click());
  await flush();
  expect(document.querySelector(".inbox-context")?.textContent).toContain("已处理");

  // Brief v2 reenters inbox on the same stage & run.
  items = [inboxItem("a", "简报任务", { briefSummary: briefV2Summary })];
  details.set("a", makeDetail(makeTask("a", "简报任务"), "agent", { activeBrief: briefV2Detail }));
  await pollOnce();

  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBeNull();
  expect(document.querySelector(".inbox-context")).toBeNull();
  expect(document.body.textContent).toContain("审阅简报 v2");
});

it("does not mark a newer round handled if live inbox already moved forward while the approve request was settling", async () => {
  vi.useFakeTimers();
  const a1 = inboxItem("a", "任务甲", { currentRunId: "run_a_1" });
  const a2 = inboxItem("a", "任务甲", { currentRunId: "run_a_2", detail: "并发新轮次", detailByLanguage: { "zh-CN": "并发新轮次", en: "Concurrent round 2" } });
  const b = inboxItem("b", "任务乙");
  items = [a1, b];
  details.set("a", makeDetail(makeTask("a", "任务甲", { currentRunId: "run_a_1" })));
  details.set("b", makeDetail(makeTask("b", "任务乙")));
  writeInboxAfterAction("stay");

  let releaseInboxCheck: ((res: Response) => void) | null = null;
  let holdNextInbox = false;
  actionHandler = async () => {
    holdNextInbox = true;
    return Response.json({ ok: true });
  };
  inboxHandler = async () => {
    if (holdNextInbox) {
      holdNextInbox = false;
      return new Promise<Response>((resolve) => { releaseInboxCheck = resolve; });
    }
    return Response.json({ items });
  };

  await mountAt("/");
  await clickInboxRow("a");
  await approveFromIntervention();
  expect(releaseInboxCheck).not.toBeNull();

  // Before settleQueueAction's /api/inbox returns, a poll pushes round 2 into the session.
  items = [a2, b];
  await pollOnce();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBeNull();

  // Stale settleQueueAction check resolves with empty list (claiming leftInbox=true).
  await act(async () => { releaseInboxCheck!(Response.json({ items: [b] })); });
  await flush();

  // Round 2 must NOT be wrongly marked handled.
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBeNull();
  expect(document.querySelector(".inbox-context")?.textContent).not.toContain("已处理");
  expect(document.querySelector(".inbox-context")?.textContent).toContain("并发新轮次");
});

it("aligns board review queue: preserves handled on waiting_timer observation window and clears on new awaiting_review round", async () => {
  vi.useFakeTimers();
  const h1 = makeTask("h1", "人工验收任务", { status: "awaiting_review", workflowState: "waiting_human", currentStageId: "stg_h1_1", currentRunId: "run_h1_1" });
  const h2 = makeTask("h2", "第二条待审", { status: "awaiting_review", workflowState: "waiting_timer", currentStageId: "stg_h2_1", currentRunId: "run_h2_1" });
  tasks = [h1, h2];
  details.set("h1", makeDetail(h1, "human_only"));
  details.set("h2", makeDetail(h2, "delay"));
  writeInboxAfterAction("stay");

  actionHandler = async (url) => {
    if (url.includes("/h1/")) {
      const timerStage = { ...h1, status: "awaiting_review" as const, workflowState: "waiting_timer" as const, currentStageId: "stg_h1_timer", currentRunId: "run_h1_timer" };
      const timerDetail = makeDetail(timerStage, "delay");
      timerDetail.stages = [makeStage("h1", "stg_h1_timer", "delay", 1, "观察窗", "active")];
      details.set("h1", timerDetail);
    }
    return Response.json({ ok: true });
  };

  await mountAt("/tasks");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-task-id='h1']")!.click());
  await flush();

  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((btn) => btn.textContent?.includes("通过"));
  expect(approveBtn).toBeDefined();
  await act(async () => approveBtn!.click());
  await flush();

  // Moved to waiting_timer observation window -> stays handled.
  expect(document.querySelector(".review-page .inbox-context")?.textContent).toContain("已处理");
  await pollOnce();
  expect(document.querySelector(".review-page .inbox-context")?.textContent).toContain("已处理");

  // Later reenters awaiting_review with a brand new stage/run -> clears handled and stays in queue on switch.
  const nextHuman = { ...h1, title: "人工验收任务二轮", status: "awaiting_review" as const, workflowState: "waiting_human" as const, currentStageId: "stg_h1_3", currentRunId: "run_h1_3" };
  details.set("h1", makeDetail(nextHuman, "human_only"));
  await pollOnce();

  expect(document.querySelector(".review-page .inbox-context")).toBeNull();
  const nextBtn = [...document.querySelectorAll<HTMLButtonElement>(".review-page .inbox-chrome button")]
    .find((btn) => btn.textContent?.includes("下一条"));
  await act(async () => nextBtn!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/h2");
  expect(document.querySelector(".review-page .inbox-position")?.textContent).toBe("待验收 2 / 2");
});

it("clears handled in board review auto_next toast reopen when the task reenters awaiting_review", async () => {
  vi.useFakeTimers();
  const h1 = makeTask("h1", "人工一", { status: "awaiting_review", workflowState: "waiting_human", currentStageId: "stg_h1_1", currentRunId: "run_h1_1" });
  const h2 = makeTask("h2", "观察二", { status: "awaiting_review", workflowState: "waiting_timer", currentStageId: "stg_h2_1", currentRunId: "run_h2_1" });
  tasks = [h1, h2];
  details.set("h1", makeDetail(h1, "human_only"));
  details.set("h2", makeDetail(h2, "delay"));
  writeInboxAfterAction("auto_next");

  actionHandler = async (url) => {
    if (url.includes("/h1/")) {
      const done = { ...h1, status: "in_progress" as const, workflowState: "running" as const, currentStageId: "stg_h1_agent", currentRunId: "run_h1_agent" };
      details.set("h1", makeDetail(done, "agent"));
    }
    return Response.json({ ok: true });
  };

  await mountAt("/tasks");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-task-id='h1']")!.click());
  await flush();

  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((btn) => btn.textContent?.includes("通过"));
  await act(async () => approveBtn!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/h2");

  // h1 reenters awaiting_review before user clicks "查看该任务".
  const reentered = { ...h1, title: "人工一二轮", status: "awaiting_review" as const, workflowState: "waiting_human" as const, currentStageId: "stg_h1_2", currentRunId: "run_h1_2" };
  details.set("h1", makeDetail(reentered, "human_only"));

  const viewBtn = [...document.querySelectorAll<HTMLButtonElement>(".feedback-action")]
    .find((btn) => btn.textContent?.includes("查看该任务"));
  expect(viewBtn).toBeTruthy();
  await act(async () => viewBtn!.click());
  await flush();

  expect(window.location.pathname).toBe("/tasks/h1");
  expect(document.querySelector(".review-page .inbox-context")).toBeNull();

  // Stepping back to h2 keeps the reentered h1 in the queue.
  const prevBtn = [...document.querySelectorAll<HTMLButtonElement>(".review-page .inbox-chrome button")]
    .find((btn) => btn.textContent?.includes("上一条"));
  await act(async () => prevBtn!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/h2");
  expect(document.querySelector(".review-page .inbox-position")?.textContent).toBe("待验收 1 / 2");
});
