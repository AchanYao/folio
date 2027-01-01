// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { FilesPanel } from "../client/src/views/detail/files.js";
import { api } from "../client/src/lib/api.js";
import { AUTO_NEXT_ACTION_GUARD_MS } from "../client/src/lib/inbox-session.js";
import { INBOX_AFTER_ACTION_KEY } from "../client/src/lib/inbox-preference.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import type { ActivityDto, AttachmentDto, CommentDto } from "../shared/dto/collaboration.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { TaskDto } from "../shared/dto/task.js";
import type { TaskStageDto, StageRunDto } from "../shared/dto/workflow.js";

const createdAt = "2026-12-14T00:00:00.000Z";

function inboxItem(taskId: string, title: string, extra: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    taskId, title, projectName: "Folio", status: "in_progress", priority: "none", reason: "awaiting_review",
    detail: "等你验收", detailByLanguage: { "zh-CN": "等你验收", en: "Waiting for you to accept" },
    updatedAt: createdAt, stageKind: "agent", stageName: "开发", workflowState: "awaiting_delivery",
    waitingSince: createdAt, blockedDependentsCount: 0, blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "stage_agent", label: "实现" },
    ...extra,
  };
}

function taskOf(id: string, title: string, marker = title): TaskDto {
  return {
    id, projectId: "prj_1", projectName: "Folio", title, description: marker,
    status: "in_progress", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner", ownerAgentKey: null,
    reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt, updatedAt: createdAt,
    templateId: null, archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false, currentStageId: `stg_${id}`, currentRunId: `run_${id}`, workflowState: "awaiting_delivery",
    completedAt: null, closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
    externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
    worktreeEnabled: null, worktreeBase: null,
  };
}

function stageOf(taskId: string): TaskStageDto {
  return {
    id: `stg_${taskId}`, taskId, sourceStageId: null, position: 0, name: "开发", kind: "agent", promptTemplate: "",
    connectionId: null, cwd: "", provider: null, modeId: null, thinkingOptionId: null, modelCandidates: [],
    isolateWorkspace: false, autoAdvance: false, delaySeconds: null, waitUntil: null, waitUntilTime: null,
    waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false, timeoutSeconds: null, timeoutEscalation: null, status: "active",
    hostWeight: null, resourceClaims: [],
    createdAt, updatedAt: createdAt,
  };
}

function runOf(taskId: string): StageRunDto {
  return {
    id: `run_${taskId}`, taskId, taskStageId: `stg_${taskId}`, attempt: 1, kind: "agent", status: "awaiting_delivery",
    connectionId: null, paseoAgentId: null, paseoAgentTitle: null, provider: null, candidateIndex: 0, fallbackHistory: [],
    cwd: "", wakeAt: null, deliverySummary: null, deliveredBy: null, lastMessage: null, error: null, startedAt: createdAt,
    finishedAt: null, updatedAt: createdAt, spawnNonce: null, unreconciled: false, autoRejectParked: false,
    paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null,
    timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
  };
}

function detailBody(id: string, title: string, marker = title, extras: { activity?: ActivityDto[]; attachments?: AttachmentDto[]; commentStageIds?: string[] } = {}) {
  const task = taskOf(id, title, marker);
  const next = stageOf(id);
  next.position = 1;
  next.id = `stg_next_${id}`;
  next.status = "pending";
  return {
    task,
    acceptanceAction: null,
    artifacts: [],
    activity: extras.activity ?? [],
    associations: [],
    dispatches: [],
    stages: [stageOf(id), next],
    runs: [runOf(id)],
    comments: [],
    commentStageIds: extras.commentStageIds ?? [],
    attachments: extras.attachments ?? [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: null,
  };
}

let root: Root | undefined;
let items: InboxItemDto[] = [];
const detailHolds = new Map<string, Array<(value: Response) => void>>();
const detailBodies = new Map<string, ReturnType<typeof detailBody>>();
let attachmentFetches = 0;
let actionStatus = 200;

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

async function mount(width = 1280) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  localStorage.setItem("folio.onboarding.v1", "skipped");
  installWidth(width);
  history.replaceState(null, "", "/");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.toString();
    if (path === "/api/meta") return Response.json({ demo: false });
    if (path === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (path === "/api/inbox") return Response.json({ items });
    if (path === "/api/projects") return Response.json({ projects: [] });
    if (path === "/api/connections") return Response.json({ connections: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    if (path.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    if (path.endsWith("/close") && init?.method === "POST") {
      const id = decodeURIComponent(path.split("/")[3] ?? "");
      const existing = detailBodies.get(id) ?? detailBody(id, id);
      return Response.json({
        task: { ...existing.task, status: "closed", closedAt: createdAt, closeReason: "done" },
        canceledRunIds: [],
        remoteNotice: { hadActiveAgent: false, agentId: null, hostName: null, remoteStopped: false, workspaceArchiveOnClose: false },
        blockedDependents: [],
      });
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(path);
    if (taskMatch && (!init?.method || init.method === "GET")) {
      const id = decodeURIComponent(taskMatch[1] ?? "");
      const held = detailHolds.get(id);
      if (held) {
        const { promise, resolve } = Promise.withResolvers<Response>();
        held.push(resolve);
        return promise;
      }
      return Response.json(detailBodies.get(id) ?? detailBody(id, id));
    }
    if (path.includes("/approve") || path.includes("/reject") || path.includes("/accept") || path.endsWith("/close") || path.includes("/cancel") || path.includes("/snooze")) {
      if (actionStatus !== 200) return Response.json({ error: { code: "stale_run", message: "旧了", translations: { "zh-CN": { message: "旧了" }, en: { message: "stale" } } } }, { status: actionStatus });
      return Response.json({ ok: true });
    }
    if (path.includes("/attachments/")) {
      attachmentFetches += 1;
      return new Response(new Blob(["img"]), { status: 200, headers: { "content-type": "image/png" } });
    }
    return Response.json({});
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<App />));
}

function releaseDetail(id: string, body = detailBodies.get(id) ?? detailBody(id, id)) {
  const waiting = detailHolds.get(id) ?? [];
  detailHolds.delete(id);
  for (const resolve of waiting) resolve(Response.json(body));
}

async function clickRow(taskId: string) {
  const row = document.querySelector<HTMLButtonElement>(`#overview-inbox [data-task-id="${taskId}"]`);
  expect(row, taskId).not.toBeNull();
  await act(async () => row?.click());
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  items = [];
  detailHolds.clear();
  detailBodies.clear();
  attachmentFetches = 0;
  actionStatus = 200;
  localStorage.clear();
  history.replaceState(null, "", "/");
  api.csrf = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens the inbox detail beside the list and keeps one panel while switching", async () => {
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙")];
  detailBodies.set("a", detailBody("a", "任务甲", "甲的说明"));
  detailBodies.set("b", detailBody("b", "任务乙", "乙的说明"));
  await mount(1280);
  expect(document.querySelector("[data-inbox-panel]")).toBeNull();
  const before = history.length;
  await clickRow("a");
  expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.some((call) => String(call[0]) === "/api/templates")).toBe(true);
  const panel = document.querySelector("[data-inbox-panel]");
  expect(panel).not.toBeNull();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-active")).toBe("true");
  expect(document.querySelector(".inbox-context")?.textContent).toContain("等你验收");
  expect(document.querySelector(".inbox-context")?.textContent).toContain("为什么在等你");
  expect(document.querySelector(".inbox-context .inbox-next")?.textContent).toContain("下一步");
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("甲的说明");
  expect(history.length).toBe(before + 1);
  expect(window.location.search).toBe("?inbox=a");
  await clickRow("b");
  expect(document.querySelector("[data-inbox-panel]")).toBe(panel);
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("b");
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("乙的说明");
  expect(document.querySelector(".inbox-embed")?.textContent).not.toContain("甲的说明");
  expect(history.length).toBe(before + 1);
  await act(async () => { window.history.back(); });
  expect(window.location.pathname).toBe("/");
  expect(window.location.search).toBe("");
  expect(document.querySelector("[data-inbox-panel]")).toBeNull();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")).not.toBeNull();
});

it("shows cached detail immediately and ignores a slower earlier response", async () => {
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙"), inboxItem("c", "任务丙")];
  detailBodies.set("a", detailBody("a", "任务甲", "缓存甲"));
  detailBodies.set("b", detailBody("b", "任务乙", "内容乙"));
  detailBodies.set("c", detailBody("c", "任务丙", "内容丙"));
  await mount();
  await clickRow("a");
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("缓存甲");
  detailHolds.set("a", []);
  detailBodies.set("a", detailBody("a", "任务甲", "刷新甲"));
  await clickRow("b");
  await clickRow("a");
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("缓存甲");
  detailHolds.set("slow-a", []);
  const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]));
  expect(calls.some((url) => url === "/api/tasks/a")).toBe(true);
  releaseDetail("a", detailBody("a", "任务甲", "刷新甲"));
  await act(async () => { await Promise.resolve(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("刷新甲");

  detailHolds.set("a", []);
  detailHolds.set("b", []);
  detailHolds.set("c", []);
  await clickRow("a");
  await clickRow("b");
  await clickRow("c");
  releaseDetail("a", detailBody("a", "任务甲", "过期甲"));
  await act(async () => { await Promise.resolve(); });
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("c");
  expect(document.querySelector(".inbox-embed")?.textContent).not.toContain("过期甲");
  releaseDetail("c", detailBody("c", "任务丙", "内容丙"));
  await act(async () => { await Promise.resolve(); });
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("内容丙");
});

it("keeps list and detail scroll when the inbox polls", async () => {
  vi.useFakeTimers();
  items = [inboxItem("a", "任务甲")];
  detailBodies.set("a", detailBody("a", "任务甲", "说明"));
  await mount();
  await clickRow("a");
  const list = document.querySelector<HTMLElement>(".inbox-master");
  const detail = document.querySelector<HTMLElement>("[data-inbox-panel]");
  expect(list && detail).toBeTruthy();
  Object.defineProperty(list!, "scrollHeight", { configurable: true, value: 800 });
  Object.defineProperty(detail!, "scrollHeight", { configurable: true, value: 900 });
  list!.scrollTop = 40;
  detail!.scrollTop = 55;
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(list!.scrollTop).toBe(40);
  expect(detail!.scrollTop).toBe(55);
});

it("closes the current inbox task and then opens the next one", async () => {
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙")];
  detailBodies.set("a", detailBody("a", "任务甲"));
  detailBodies.set("b", detailBody("b", "任务乙", "乙的说明"));
  localStorage.setItem(INBOX_AFTER_ACTION_KEY, "stay");
  await mount();
  await clickRow("a");
  items = [inboxItem("b", "任务乙")];
  await closeOpenTask();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.getAttribute("data-handled")).toBe("true");
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.textContent).toContain("已处理");
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("a");

  localStorage.setItem(INBOX_AFTER_ACTION_KEY, "auto_next");
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙")];
  await clickRow("a");
  items = [inboxItem("b", "任务乙")];
  detailHolds.set("b", []);
  await closeOpenTask();
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("b");
  expect(document.querySelector(".feedback")?.textContent).toContain("任务甲");
  expect(document.querySelector(".feedback")?.textContent).toContain("查看该任务");
});

it("keeps the inbox list position when the detail closes and reserves dock height on a narrow screen", async () => {
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙")];
  detailBodies.set("a", detailBody("a", "任务甲", "说明很长"));
  await mount(1280);
  const page = document.querySelector<HTMLElement>(".content");
  page!.scrollTop = 120;
  await clickRow("a");
  const list = document.querySelector<HTMLElement>(".inbox-master");
  expect(list!.scrollTop).toBe(120);
  list!.scrollTop = 80;
  const close = [...document.querySelectorAll<HTMLButtonElement>(".inbox-chrome button")].find((button) => button.textContent?.includes("关闭"));
  await act(async () => close?.click());
  expect(document.querySelector("[data-inbox-panel]")).toBeNull();
  expect(document.querySelector<HTMLElement>(".content")!.scrollTop).toBe(80);

  await act(async () => root?.unmount());
  document.body.replaceChildren();
  root = undefined;
  for (const [width, top] of [[375, 200], [768, 260]] as const) {
    await mount(width);
    const page = document.querySelector<HTMLElement>(".content");
    page!.scrollTop = top;
    await clickRow("a");
    expect(page!.scrollTop).toBe(top);
    const back = [...document.querySelectorAll<HTMLButtonElement>(".inbox-chrome button")].find((button) => button.textContent?.includes("返回收件箱"));
    expect(back).toBeTruthy();
    await act(async () => back?.click());
    expect(document.querySelector("[data-inbox-panel]")).toBeNull();
    expect(page!.scrollTop).toBe(top);
    await act(async () => root?.unmount());
    document.body.replaceChildren();
    root = undefined;
  }

  await act(async () => root?.unmount());
  document.body.replaceChildren();
  root = undefined;
  await mount(375);
  await clickRow("a");
  const embed = document.querySelector<HTMLElement>(".inbox-embed");
  const dock = document.querySelector<HTMLElement>(".inbox-decision-dock");
  expect(dock).not.toBeNull();
  dock!.getBoundingClientRect = () => ({ x: 0, y: 340, width: 375, height: 360, top: 340, right: 375, bottom: 700, left: 0, toJSON() { return {}; } }) as DOMRect;
  await act(async () => window.dispatchEvent(new Event("resize")));
  expect(embed?.style.getPropertyValue("--inbox-dock-height")).toBe("360px");
});

async function closeOpenTask() {
  const intervention = [...document.querySelectorAll("button")].find((button) => button.textContent === "流程干预");
  if (intervention?.getAttribute("aria-expanded") !== "true") await act(async () => intervention?.click());
  const open = [...document.querySelectorAll("button")].find((button) => button.textContent === "关闭任务");
  expect(open).toBeTruthy();
  await act(async () => open?.click());
  const reason = document.querySelector<HTMLTextAreaElement>("[role='dialog'] textarea");
  expect(reason).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(reason, "不再继续");
    reason!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const confirm = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find((button) => button.textContent === "确认关闭");
  await act(async () => confirm?.click());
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
}

it("holds new inbox rows behind a refresh and marks a task another window already finished", async () => {
  vi.useFakeTimers();
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙")];
  detailBodies.set("a", detailBody("a", "任务甲"));
  await mount();
  await clickRow("a");
  items = [inboxItem("b", "任务乙"), inboxItem("a", "任务甲"), inboxItem("d", "新待办")];
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect([...document.querySelectorAll("#overview-inbox .row-title")].map((node) => node.textContent)).toEqual(["任务甲", "任务乙"]);
  expect(document.querySelector(".inbox-pending")?.textContent).toContain("有 1 条新待办");
  const refresh = [...document.querySelectorAll("button")].find((button) => button.textContent === "刷新列表");
  await act(async () => refresh?.click());
  expect([...document.querySelectorAll("#overview-inbox .row-title")].map((node) => node.textContent)).toEqual(["任务乙", "任务甲", "新待办"]);

  actionStatus = 409;
  items = [inboxItem("b", "任务乙")];
  await approveFromIntervention();
  expect(document.querySelector(".inbox-context")?.textContent).toContain("已不在待处理");
});

it("marks a stayed item handled until you leave, and opens the next item only after the server confirms", async () => {
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙"), inboxItem("c", "任务丙")];
  detailBodies.set("a", detailBody("a", "任务甲"));
  detailBodies.set("b", detailBody("b", "任务乙", "乙的说明"));
  detailBodies.set("c", detailBody("c", "任务丙", "丙的说明"));
  await mount();
  await clickRow("a");
  items = [inboxItem("b", "任务乙"), inboxItem("c", "任务丙")];
  await approveFromIntervention();
  expect(document.querySelector("#overview-inbox [data-task-id='a']")?.textContent).toContain("已处理");
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("a");
  await clickRow("b");
  expect(document.querySelector("#overview-inbox [data-task-id='a']")).toBeNull();

  localStorage.setItem(INBOX_AFTER_ACTION_KEY, "auto_next");
  detailHolds.set("c", []);
  vi.useFakeTimers();
  await clickRow("b");
  items = [inboxItem("c", "任务丙")];
  await approveFromIntervention();
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("c");
  expect(document.querySelector(".feedback")?.textContent).toContain("任务乙");
  releaseDetail("c", detailBody("c", "任务丙", "丙的说明"));
  await act(async () => { await Promise.resolve(); });
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".inbox-embed")?.textContent).toContain("丙的说明");
  expect(document.querySelector(".inbox-decision-dock .workflow-controls")?.hasAttribute("disabled")).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_NEXT_ACTION_GUARD_MS); });
  expect(document.querySelector(".inbox-decision-dock .workflow-controls")?.hasAttribute("disabled")).toBe(false);
});

it("asks before leaving a send-back draft and uses a full-screen detail below 1180px", async () => {
  items = [inboxItem("a", "任务甲"), inboxItem("b", "任务乙")];
  detailBodies.set("a", detailBody("a", "任务甲"));
  detailBodies.set("b", detailBody("b", "任务乙"));
  await mount(375);
  await clickRow("a");
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-inbox-narrow")).toBe("true");
  expect(document.querySelector(".inbox-chrome")?.textContent).toContain("返回收件箱");
  expect(document.querySelector(".inbox-chrome")?.textContent).toContain("1 / 2");
  expect(document.querySelector(".inbox-chrome")?.textContent).toContain("下一条");
  const sendBack = [...document.querySelectorAll("button")].find((button) => button.textContent === "打回重做");
  await act(async () => sendBack?.click());
  const reason = document.querySelector<HTMLTextAreaElement>(".reject-form textarea");
  expect(reason).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(reason, "还不行");
    reason!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("还不行");
  await clickRow("b");
  expect(document.querySelector(".inbox-embed")?.getAttribute("data-task-id")).toBe("a");
  expect(document.body.textContent).toContain("有尚未保存的内容");
  const stay = [...document.querySelectorAll("button")].find((button) => button.textContent === "继续编辑");
  await act(async () => stay?.click());
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("还不行");
});

it("loads earlier activity in batches and defers offscreen attachment bytes", async () => {
  const comments: CommentDto[] = Array.from({ length: 24 }, (_, index) => ({
    id: `cmt_${index}`, taskId: "tsk_1", seq: index + 1, ref: `#C${index + 1}`, stageRunId: null, actorType: "human", actorName: "Owner",
    body: `记录 ${index}`, mentions: [], notifications: [], createdAt: new Date(Date.parse(createdAt) + index * 1000).toISOString(),
    kind: "note", status: null, scope: "task", scopeStageId: null, summary: `记录 ${index}`, items: [], parentCommentId: null, targetItemId: null,
    resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
  }));
  const host = document.createElement("div");
  host.className = "content";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(
    <ActivityPanel taskId="tsk_1" comments={comments} onChanged={() => {}} />,
  ));
  expect(document.querySelectorAll(".activity-entry")).toHaveLength(20);
  expect(document.querySelector(".inbox-earlier")?.textContent).toContain("还有 4 条");
  const feed = document.querySelector<HTMLElement>(".activity");
  expect(feed!.getAttribute("tabindex")).toBeNull();
  let heightReads = 0;
  Object.defineProperty(host, "scrollHeight", { configurable: true, get: () => (heightReads++ === 0 ? 900 : 1200) });
  host.scrollTop = 30;
  const extra = [...comments, { ...comments[0]!, id: "cmt_extra", body: "后来的记录", createdAt: "2026-12-14T01:00:00.000Z" }];
  await act(async () => root?.render(<ActivityPanel taskId="tsk_1" comments={extra} onChanged={() => {}} />));
  expect(host.scrollTop).toBe(30);
  heightReads = 0;
  await act(async () => document.querySelector<HTMLButtonElement>(".inbox-earlier")?.click());
  expect(document.querySelectorAll(".activity-entry")).toHaveLength(25);
  expect(host.scrollTop).toBe(330);

  let observed = false;
  class FakeObserver {
    constructor(callback: IntersectionObserverCallback) { void callback; }
    observe() { observed = true; }
    disconnect() {}
    unobserve() {}
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  }
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  const rect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => ({
    x: 0, y: 4000, width: 160, height: 120, top: 4000, right: 160, bottom: 4120, left: 0, toJSON() { return {}; },
  }) as DOMRect;
  const attachment: AttachmentDto = {
    id: "att_1", taskId: "tsk_1", stageRunId: null, filename: "shot.png", mimeType: "image/png", sizeBytes: 12,
    sha256: "abc", storageBackend: "local", uploadedByType: "human", uploadedByName: "Owner", createdAt,
  };
  attachmentFetches = 0;
  await act(async () => root?.render(
    <FilesPanel taskId="tsk_1" attachments={[attachment]} artifacts={[]} onChanged={() => {}} />,
  ));
  expect(observed).toBe(true);
  expect(attachmentFetches).toBe(0);
  HTMLElement.prototype.getBoundingClientRect = rect;
});

it("shows the @ stage menu and submits a mention from the inbox detail overlay", async () => {
  const stage = stageOf("a");
  items = [inboxItem("a", "任务甲")];
  detailBodies.set("a", detailBody("a", "任务甲", "说明", { commentStageIds: [stage.id] }));
  await mount(1280);
  await clickRow("a");
  const embed = document.querySelector<HTMLElement>(".inbox-embed");
  expect(embed?.textContent).toContain("输入 @ 选择要通知的阶段。");
  const textarea = embed?.querySelector<HTMLTextAreaElement>(".comment-composer textarea");
  expect(textarea).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, "@");
    textarea!.setSelectionRange(1, 1);
    textarea!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const options = [...document.querySelectorAll<HTMLButtonElement>('.inbox-embed [role="option"][data-stage-id]')];
  expect(options.map((option) => option.dataset.stageId)).toEqual([stage.id]);
  expect(options[0]?.textContent).toContain("开发");
  await act(async () => options[0]?.click());
  expect(textarea!.value).toBe("@#1 开发");
  const submit = [...document.querySelectorAll<HTMLButtonElement>(".inbox-embed button")]
    .find((button) => button.textContent?.includes("发送备忘"));
  expect(submit).not.toBeUndefined();
  await act(async () => submit?.click());
  const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
  await vi.waitFor(() => expect(fetchMock.mock.calls.some((call) => String(call[0]) === "/api/tasks/a/comments")).toBe(true));
  const posted = fetchMock.mock.calls.find((call) => String(call[0]) === "/api/tasks/a/comments");
  expect(JSON.parse(String(posted?.[1]?.body))).toEqual({
    body: "@#1 开发",
    notifyStageIds: [stage.id],
    mentions: [{ stageId: stage.id, label: "@#1 开发", start: 0, end: 6 }],
    submissionId: expect.any(String),
  });
});
