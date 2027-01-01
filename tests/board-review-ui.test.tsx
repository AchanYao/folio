// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { INBOX_AFTER_ACTION_KEY, writeInboxAfterAction } from "../client/src/lib/inbox-preference.js";
import { AUTO_NEXT_ACTION_GUARD_MS } from "../client/src/lib/inbox-session.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";

const createdAt = "2026-12-18T00:00:00.000Z";
const project: ProjectDto = {
  id: "prj_1", name: "Folio", isDefault: false, summary: "", defaultTemplateId: null, defaultConnectionId: null,
  defaultCwd: "", defaultModelCandidates: [], defaultPromptTemplate: "", archivedAt: null, worktreeBase: null, worktreeEnabled: false, version: 0, createdAt, updatedAt: createdAt,
  counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
};

function makeTask(id: string, title: string, extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id, projectId: "prj_1", projectName: "Folio", title, description: `desc:${id}`,
    status: "awaiting_review", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "User", ownerAgentKey: null,
    reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt, updatedAt: createdAt,
    templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false, currentStageId: `stg_${id}`, currentRunId: `run_${id}`, workflowState: "waiting_timer",
    completedAt: null, closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
    externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
    worktreeEnabled: null, worktreeBase: null,
    ...extra,
  };
}

function makeStage(taskId: string, kind: TaskStageDto["kind"], extra: Partial<TaskStageDto> = {}): TaskStageDto {
  return {
    id: `stg_${taskId}`, taskId, sourceStageId: null, position: 0,
    name: kind === "delay" ? "试用观察窗（24h）" : kind === "human_only" ? "人工验收" : "开发实现",
    kind, promptTemplate: "", connectionId: null, cwd: "", provider: null, modeId: null,
    thinkingOptionId: null, modelCandidates: [], isolateWorkspace: false, autoAdvance: kind !== "agent",
    delaySeconds: kind === "delay" ? 86400 : null, waitUntil: null, waitUntilTime: null, waitTimezone: null,
    defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false, timeoutSeconds: null, timeoutEscalation: null, status: "active",
    hostWeight: null, resourceClaims: [], createdAt, updatedAt: createdAt,
    ...extra,
  };
}

function makeRun(taskId: string, kind: StageRunDto["kind"], status: StageRunDto["status"], extra: Partial<StageRunDto> = {}): StageRunDto {
  return {
    id: `run_${taskId}`, taskId, taskStageId: `stg_${taskId}`, attempt: 1, kind, status,
    connectionId: null, paseoAgentId: null, paseoAgentTitle: null, provider: null, candidateIndex: 0,
    fallbackHistory: [], cwd: "", wakeAt: status === "waiting_timer" ? "2026-12-20T00:00:00.000Z" : null,
    deliverySummary: null, deliveredBy: null, lastMessage: null, error: null, startedAt: createdAt,
    finishedAt: null, updatedAt: createdAt, spawnNonce: null, unreconciled: false, autoRejectParked: false,
    paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null,
    timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
    ...extra,
  };
}

function makeDetail(task: TaskDto, stageKind: TaskStageDto["kind"] = "delay", extra: Partial<DetailPayload> = {}): DetailPayload {
  const stage = makeStage(task.id, stageKind, { id: task.currentStageId ?? `stg_${task.id}` });
  const run = makeRun(task.id, stageKind, stageKind === "delay" ? "waiting_timer" : stageKind === "human_only" ? "waiting_human" : "awaiting_delivery", {
    id: task.currentRunId ?? `run_${task.id}`,
    taskStageId: stage.id,
  });
  const next = makeStage(task.id, "agent", { id: `stg_next_${task.id}`, position: 1, name: "推送远程 main", status: "pending" });
  const stages = stage.id === next.id ? [stage] : [stage, next];
  return {
    task,
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages,
    runs: [run],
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
let tasks: TaskDto[] = [];
let details = new Map<string, DetailPayload>();
let connections: ConnectionDto[] = [];
let actionHandler: ((url: string, init?: RequestInit) => Response | Promise<Response>) | null = null;
let detailHandler: ((id: string) => Response | Promise<Response>) | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  api.csrf = null;
  localStorage.clear();
  tasks = [];
  details = new Map();
  connections = [];
  actionHandler = null;
  detailHandler = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mountAt(pathname: string, language: "zh-CN" | "en" = "zh-CN") {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  window.history.replaceState(null, "", pathname);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: connections.length > 0, version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/projects") return Response.json({ projects: [project] });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections });
    if (url === "/api/templates") return Response.json({ templates: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks });
    if (init?.method === "POST" && actionHandler) return actionHandler(url, init);
    const detailMatch = /^\/api\/tasks\/([^/?]+)$/.exec(url);
    if (detailMatch && (!init?.method || init.method === "GET")) {
      const id = decodeURIComponent(detailMatch[1]!);
      if (detailHandler) return detailHandler(id);
      const found = details.get(id);
      return found ? Response.json(found) : Response.json({ error: "not_found", message: "missing" }, { status: 404 });
    }
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<App />));
  await flush();
  return host;
}

function chromeButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>(".review-page .inbox-chrome button")]
    .find((btn) => btn.textContent?.includes(label));
}

function autoNextCheckbox(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(".review-page .review-auto-next input[type='checkbox']");
}

it("freezes visible awaiting_review tasks following board sort (excluding free sessions and non-awaiting), supports replaceState stepping and back", async () => {
  const tLow = makeTask("t_low", "Low priority", { priority: "low" });
  const tUrgent = makeTask("t_urgent", "Urgent priority", { priority: "urgent" });
  const tRun = makeTask("t_run", "Running task", { status: "in_progress", workflowState: "running" });
  tasks = [tLow, tUrgent, tRun];
  details.set("t_low", makeDetail(tLow));
  details.set("t_urgent", makeDetail(tUrgent));
  details.set("t_run", makeDetail(tRun, "agent"));
  connections = [{
    id: "con_1", name: "Mac", endpoint: "ws://local", status: "online", lastSeenAt: createdAt,
    freeSessions: [{
      id: "free_1", connectionId: "con_1", hostName: "Mac", title: "Free session", cwd: "/tmp",
      provider: "codex", state: "idle", updatedAt: createdAt, url: "http://example/free", archivable: true,
    }],
    createdAt, updatedAt: createdAt,
  } as unknown as ConnectionDto];

  await mountAt("/tasks");

  // Switch sort to priority before opening awaiting review card.
  const sortSelect = document.querySelector<HTMLSelectElement>("select.task-sort");
  expect(sortSelect).not.toBeNull();
  await act(async () => {
    sortSelect!.value = "priority";
    sortSelect!.dispatchEvent(new Event("change", { bubbles: true }));
  });

  const urgentCard = document.querySelector<HTMLButtonElement>("[data-task-id='t_urgent']");
  expect(urgentCard).not.toBeNull();
  const lenBefore = window.history.length;
  await act(async () => urgentCard!.click());
  await flush();

  expect(window.location.pathname).toBe("/tasks/t_urgent");
  expect(window.history.length).toBe(lenBefore + 1);
  // Single back button (inside ReviewChrome only).
  expect(document.querySelectorAll(".review-page .inbox-chrome button").length).toBeGreaterThanOrEqual(3);
  expect([...document.querySelectorAll("button")].filter((b) => b.textContent?.includes("返回任务"))).toHaveLength(1);
  expect(document.querySelector(".review-page .inbox-position")?.textContent).toBe("待验收 1 / 2");
  expect(autoNextCheckbox()?.checked).toBe(false);

  // Next uses replaceState so browser Back goes straight to /tasks.
  await act(async () => chromeButton("下一条")!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t_low");
  expect(window.history.length).toBe(lenBefore + 1);
  expect(document.querySelector(".review-page .inbox-position")?.textContent).toBe("待验收 2 / 2");

  // Clicking back restores /tasks with priority sort preserved.
  await act(async () => chromeButton("返回任务")!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks");
  expect(document.querySelector<HTMLSelectElement>("select.task-sort")?.value).toBe("priority");

  // Clicking a non-awaiting task does NOT show ReviewChrome.
  const runCard = document.querySelector<HTMLButtonElement>("[data-task-id='t_run']");
  await act(async () => runCard!.click());
  await flush();
  expect(document.querySelector(".review-page")).toBeNull();
  expect(document.querySelector(".inbox-chrome")).toBeNull();
});

it("does not show ReviewChrome on direct URL load or linked-task jump, and works from list mode", async () => {
  const t1 = makeTask("t1", "Review 1", { priority: "high" });
  const t2 = makeTask("t2", "Review 2", { priority: "low" });
  tasks = [t1, t2];
  details.set("t1", makeDetail(t1, "delay", {
    links: [{
      id: "lnk_1", sourceTaskId: "t1", targetTaskId: "t2", relation: "relates_to", unlockStageId: null, unlockStageName: null,
      createdBy: "User", createdAt,
      peer: { id: "t2", projectId: "prj_1", title: "Review 2", projectName: "Folio", status: "awaiting_review", workflowState: "waiting_timer", currentStageName: "试用观察窗（24h）", taskTypeId: null, taskType: null },
    }],
  }));
  details.set("t2", makeDetail(t2));

  // Direct URL visit must not show review chrome.
  await mountAt("/tasks/t1");
  expect(document.querySelector(".review-page")).toBeNull();

  // Navigate to Tasks, switch to list mode, click row for t1 -> shows review chrome.
  await act(async () => {
    const back = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("返回任务"));
    back!.click();
  });
  await flush();
  const listBtn = [...document.querySelectorAll<HTMLButtonElement>(".seg button")].find((b) => b.textContent === "列表");
  await act(async () => listBtn!.click());
  const row = document.querySelector<HTMLTableRowElement>("tr[data-task-id='t1']");
  await act(async () => row!.click());
  await flush();
  expect(document.querySelector(".review-page .inbox-position")?.textContent).toBe("待验收 1 / 2");

  // Jump via linked task clears review queue.
  await act(async () => document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click());
  const linksTab = document.querySelector<HTMLButtonElement>('[data-dossier-tab="links"]')!;
  await act(async () => linksTab.click());
  const linkBtn = [...document.querySelectorAll<HTMLButtonElement>(".links button, button.linkish")].find((b) => b.textContent?.includes("Review 2"));
  if (linkBtn) {
    await act(async () => linkBtn.click());
    await flush();
    expect(document.querySelector(".review-page")).toBeNull();
    expect(window.location.pathname).toBe("/tasks/t2");
  }
});

it("handles stay mode, 5xx failure without false handled, and wrapping Next button", async () => {
  const t1 = makeTask("t1", "Timer 1");
  const t2 = makeTask("t2", "Timer 2");
  tasks = [t1, t2];
  details.set("t1", makeDetail(t1, "delay"));
  details.set("t2", makeDetail(t2, "delay"));
  let failNext = true;
  actionHandler = async (url) => {
    if (failNext) return Response.json({ error: "server_error", message: "boom" }, { status: 500 });
    if (url.includes("/t2/")) {
      const moved = { ...t2, status: "in_progress" as const, workflowState: "running" as const, currentStageId: "stg_next_t2" };
      details.set("t2", makeDetail(moved, "agent"));
    }
    return Response.json({ ok: true });
  };

  await mountAt("/tasks");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-task-id='t1']")!.click());
  await flush();
  await act(async () => chromeButton("下一条")!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t2");

  const skipBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((b) => b.textContent?.includes("跳过等待"));
  expect(skipBtn).toBeDefined();

  // 500 error must NOT mark handled.
  await act(async () => skipBtn!.click());
  await flush();
  expect(document.querySelector(".review-page .inbox-context")?.textContent ?? "").not.toContain("已处理");
  expect(document.querySelector(".decision-panel .note.bad")).not.toBeNull();

  // Success in stay mode marks handled, stays on t2, and Next wraps to unhandled t1!
  failNext = false;
  await act(async () => skipBtn!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t2");
  expect(document.querySelector(".review-page .inbox-context")?.textContent).toContain("已处理 · Timer 2");
  expect(chromeButton("下一条")?.disabled).toBe(false);
  await act(async () => chromeButton("下一条")!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t1");
  expect(document.querySelector(".review-page .inbox-position")?.textContent).toBe("待验收 1 / 1");
});

it("auto_next syncs preference, guards decisions for 500ms, advances on timer->timer, stays on human->human, reopens via toast, and finishes cleanly", async () => {
  vi.useFakeTimers();
  const t1 = makeTask("t1", "Human 1", { workflowState: "waiting_human" });
  const t2 = makeTask("t2", "Timer 2", { workflowState: "waiting_timer" });
  tasks = [t1, t2];
  details.set("t1", makeDetail(t1, "human_only"));
  details.set("t2", makeDetail(t2, "delay"));

  let releaseT2!: (res: Response) => void;
  let holdT2 = true;
  detailHandler = async (id) => {
    if (id === "t2" && holdT2) {
      return new Promise<Response>((resolve) => {
        releaseT2 = resolve;
      });
    }
    return Response.json(details.get(id)!);
  };
  actionHandler = async (url) => {
    if (url.includes("/t1/")) {
      // human_only advancing to a NEW waiting_timer stage leaves queue!
      const moved = { ...t1, status: "awaiting_review" as const, workflowState: "waiting_timer" as const, currentStageId: "stg_next_t1" };
      const nextDetail = makeDetail(moved, "delay");
      nextDetail.stages[0] = makeStage("t1", "delay", { id: "stg_next_t1", position: 1 });
      details.set("t1", nextDetail);
    }
    if (url.includes("/t2/")) {
      const moved = { ...t2, status: "done" as const, workflowState: "completed" as const };
      details.set("t2", makeDetail(moved, "delay"));
    }
    return Response.json({ ok: true });
  };

  await mountAt("/tasks");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-task-id='t1']")!.click());
  await flush();

  // Enable auto-next from chrome bar and verify localStorage sync.
  await act(async () => autoNextCheckbox()!.click());
  expect(localStorage.getItem(INBOX_AFTER_ACTION_KEY)).toBe("auto_next");

  // External preference write updates checkbox live.
  await act(async () => writeInboxAfterAction("stay"));
  expect(autoNextCheckbox()?.checked).toBe(false);
  await act(async () => writeInboxAfterAction("auto_next"));
  expect(autoNextCheckbox()?.checked).toBe(true);

  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((b) => b.textContent?.includes("通过"));
  expect(approveBtn).toBeDefined();
  await act(async () => approveBtn!.click());
  await flush();

  // Advanced to t2 and armed decision guard while t2 detail is still loading.
  expect(window.location.pathname).toBe("/tasks/t2");
  expect(document.body.textContent).toContain("已通过「Human 1」");
  expect(document.body.textContent).toContain("查看该任务");

  // Finish loading t2 -> still locked for AUTO_NEXT_ACTION_GUARD_MS (500ms).
  holdT2 = false;
  await act(async () => { releaseT2(Response.json(details.get("t2")!)); });
  await flush();
  const t2Fieldset = document.querySelector<HTMLFieldSetElement>(".decision-panel fieldset.workflow-controls");
  expect(t2Fieldset?.disabled).toBe(true);

  await act(async () => { vi.advanceTimersByTime(AUTO_NEXT_ACTION_GUARD_MS); });
  expect(t2Fieldset?.disabled).toBe(false);

  // Finish t2 -> enters caught-up screen.
  const skipBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((b) => b.textContent?.includes("跳过等待"));
  await act(async () => skipBtn!.click());
  await flush();
  expect(document.querySelector(".inbox-done")?.textContent).toContain("当前待验收已处理完");
  expect(document.querySelector(".inbox-done")?.textContent).toContain("返回任务看板");

  // Return to board button restores board view.
  const returnBtn = document.querySelector<HTMLButtonElement>(".inbox-done button");
  await act(async () => returnBtn!.click());
  await flush();
  expect(document.querySelector(".board")).not.toBeNull();
  expect(window.location.pathname).toBe("/tasks");
});

it("stays on current task when human_only advances to another human_only stage, and shows departed on 409 or already-handled task", async () => {
  const t1 = makeTask("t1", "Human A", { workflowState: "waiting_human" });
  const t2 = makeTask("t2", "Timer B", { workflowState: "waiting_timer" });
  tasks = [t1, t2];
  details.set("t1", makeDetail(t1, "human_only"));
  details.set("t2", makeDetail({ ...t2, status: "done", workflowState: "completed" }, "delay"));
  writeInboxAfterAction("auto_next");

  actionHandler = async () => {
    const moved = { ...t1, status: "awaiting_review" as const, workflowState: "waiting_human" as const, currentStageId: "stg_next_t1" };
    const nextDetail = makeDetail(moved, "human_only");
    nextDetail.stages[0] = makeStage("t1", "human_only", { id: "stg_next_t1", position: 1, name: "二次人工验收" });
    details.set("t1", nextDetail);
    return Response.json({ ok: true });
  };

  await mountAt("/tasks");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-task-id='t1']")!.click());
  await flush();

  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((b) => b.textContent?.includes("通过"));
  await act(async () => approveBtn!.click());
  await flush();
  // Must NOT skip the next human_only stage!
  expect(window.location.pathname).toBe("/tasks/t1");

  // Switching to t2 (already done in another tab) shows departed banner without auto-skip.
  await act(async () => chromeButton("下一条")!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t2");
  expect(document.querySelector(".review-page .inbox-context")?.textContent).toContain("已不在待验收");
});

it("marks departed on 409 conflict without auto-advancing and guards unsaved reject drafts on switch/back", async () => {
  const t1 = makeTask("t1", "Human 1", { workflowState: "waiting_human" });
  const t2 = makeTask("t2", "Timer 2", { workflowState: "waiting_timer" });
  tasks = [t1, t2];
  details.set("t1", makeDetail(t1, "human_only"));
  details.set("t2", makeDetail(t2, "delay"));
  writeInboxAfterAction("auto_next");

  actionHandler = async () => {
    details.set("t1", makeDetail({ ...t1, status: "done", workflowState: "completed" }, "human_only"));
    return Response.json({ error: "stale_run", message: "changed" }, { status: 409 });
  };

  await mountAt("/tasks");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-task-id='t1']")!.click());
  await flush();

  // Open reject draft and type a reason -> switching triggers InboxLeaveDialog.
  const rejectOpen = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((b) => b.textContent === "打回重做");
  expect(rejectOpen).toBeDefined();
  await act(async () => rejectOpen!.click());
  const textarea = document.querySelector<HTMLTextAreaElement>(".reject-form textarea");
  expect(textarea).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(textarea, "需要补充说明");
    textarea!.dispatchEvent(new Event("input", { bubbles: true }));
    textarea!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(textarea!.value).toBe("需要补充说明");

  await act(async () => chromeButton("下一条")!.click());
  expect(document.querySelector("[role='dialog']")?.textContent).toContain("有尚未保存的内容");
  const stayBtn = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")]
    .find((b) => b.textContent?.includes("继续编辑"));
  await act(async () => stayBtn!.click());
  expect(window.location.pathname).toBe("/tasks/t1");

  // Back button also guards unsaved draft.
  await act(async () => chromeButton("返回任务")!.click());
  expect(document.querySelector("[role='dialog']")?.textContent).toContain("有尚未保存的内容");
  const stayBtn2 = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")]
    .find((b) => b.textContent?.includes("继续编辑"));
  await act(async () => stayBtn2!.click());

  // 409 conflict marks departed and does NOT auto-advance.
  const approveBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((b) => b.textContent?.includes("通过"));
  await act(async () => approveBtn!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t1");
  expect(document.querySelector(".review-page .inbox-context")?.textContent).toContain("已不在待验收");
});

it("unlocks decisions if the next task fails to load, reopens via toast action, and renders cleanly in English", async () => {
  vi.useFakeTimers();
  const t1 = makeTask("t1", "Accept 1", { workflowState: "waiting_human", currentStageId: null, currentRunId: null });
  const t2 = makeTask("t2", "Accept 2", { workflowState: "waiting_human", currentStageId: null, currentRunId: null });
  tasks = [t1, t2];
  details.set("t1", {
    ...makeDetail(t1, "human_only"),
    stages: [],
    runs: [],
    acceptanceAction: { kind: "accept_task", stageId: null, expectedRunId: null },
  });
  details.set("t2", {
    ...makeDetail(t2, "human_only"),
    stages: [],
    runs: [],
    acceptanceAction: { kind: "accept_task", stageId: null, expectedRunId: null },
  });
  writeInboxAfterAction("auto_next");

  let failT2Detail = false;
  detailHandler = async (id) => {
    if (id === "t2" && failT2Detail) {
      return Response.json({ error: "server_error", message: "boom" }, { status: 500 });
    }
    return Response.json(details.get(id)!);
  };
  actionHandler = async (url) => {
    if (url.includes("/t1/accept")) {
      details.set("t1", { ...details.get("t1")!, task: { ...t1, status: "done", workflowState: "completed" }, acceptanceAction: null });
    }
    if (url.includes("/t2/accept")) {
      details.set("t2", { ...details.get("t2")!, task: { ...t2, status: "done", workflowState: "completed" }, acceptanceAction: null });
    }
    return Response.json({ ok: true });
  };

  await mountAt("/tasks", "en");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-task-id='t1']")!.click());
  await flush();
  // Warm cache for t2, then return to t1 and make t2's next fresh load fail with 500.
  await act(async () => chromeButton("Next")!.click());
  await flush();
  await act(async () => chromeButton("Previous")!.click());
  await flush();
  failT2Detail = true;

  expect(document.querySelector(".review-page .inbox-position")?.textContent).toBe("Review 1 / 2");
  expect(document.querySelector(".review-page .review-auto-next")?.textContent).toContain("Auto-next after action");

  const acceptBtn = [...document.querySelectorAll<HTMLButtonElement>(".decision-panel button")]
    .find((b) => b.textContent?.includes("Accept"));
  expect(acceptBtn).toBeDefined();
  await act(async () => acceptBtn!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t2");
  // Because t2 fresh detail returned 500, decisionsLocked must clear instead of sticking locked.
  const t2Fieldset = document.querySelector<HTMLFieldSetElement>(".decision-panel fieldset.workflow-controls");
  expect(t2Fieldset).not.toBeNull();
  expect(t2Fieldset?.disabled).toBe(false);
  expect(document.body.textContent).not.toContain("Opening the next item.");

  // Clicking "View this task" in the toast reopens t1 as handled.
  failT2Detail = false;
  const viewBtn = [...document.querySelectorAll<HTMLButtonElement>(".feedback-action")]
    .find((b) => b.textContent?.includes("View this task"));
  expect(viewBtn).toBeDefined();
  await act(async () => viewBtn!.click());
  await flush();
  expect(window.location.pathname).toBe("/tasks/t1");
  expect(document.querySelector(".review-page .inbox-context")?.textContent).toContain("Handled · Accept 1");
});
