// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskDto } from "@shared/dto/task.js";
import type { CurrentWorkspaceDto, HistoricalAgentDto } from "@shared/dto/connection.js";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail } from "../client/src/views/detail.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";
import { loadClientStylesCss } from "./css-helpers.js";

let view: Root | null = null;
const request = api.request.bind(api);
const DEV_URL = "https://app.paseo.sh/h/srv_test/agent/agt_dev_2";
const OLD_DEV_URL = "https://app.paseo.sh/h/srv_test/agent/agt_dev_1";
const ARCHIVED_URL = "https://app.paseo.sh/h/srv_test/agent/agt_old";
const WORKSPACE_URL = "https://app.paseo.sh/h/srv_test/workspace/ws_1";

afterEach(() => {
  api.request = request;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  document.head.replaceChildren();
  localStorage.clear();
});

describe("historical paseo agent links in task detail", () => {
  it.each([
    ["human_only", "人工验收", "waiting_human", "awaiting_review"],
    ["delay", "试用观察窗（24h）", "waiting_timer", "awaiting_review"],
  ] as const)("shows the latest historical session shortcut on a %s stage", async (kind, stageName, workflowState, status) => {
    const dev = makeStage("stg_dev", "开发", "agent", 0, "delivered");
    const current = makeStage("stg_current", stageName, kind, 1, "active");
    const runs = [
      makeRun("run_dev", dev.id, 1, "agent", "delivered", {
        paseoAgentId: "agt_dev", paseoAgentTitle: "开发", paseoAgentUrl: DEV_URL,
      }),
      makeRun("run_current", current.id, 1, kind, workflowState === "waiting_timer" ? "waiting_timer" : "waiting_human"),
    ];
    const payload = makePayload({
      task: makeTask({ status, workflowState, currentStageId: current.id, currentRunId: "run_current" }),
      stages: [dev, current],
      runs,
      latestHistoricalAgent: makeHistoricalAgent({ stageName: "开发", connectionName: "书桌", url: DEV_URL }),
    });
    await render(payload, "zh-CN");
    const link = document.querySelector<HTMLAnchorElement>(".workspace-link a");
    expect(link?.getAttribute("href")).toBe(DEV_URL);
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(link?.getAttribute("rel")).toContain("noreferrer");
    expect(link?.textContent).toContain("在 Paseo 中打开会话");
    expect(link?.getAttribute("title")).toBe("开发 · 书桌 · 在 Paseo 中打开会话");
    expect(document.querySelector(".workspace-link .workspace-host")?.textContent).toBe("开发 · 书桌");
    expect(document.body.textContent).not.toContain("打开 Paseo Workspace");
  });

  it("renders English copy and wraps a long stage and host name in a narrow pane", async () => {
    const longStage = "阶段".repeat(18);
    const longHost = "W".repeat(40);
    const current = makeStage("stg_current", "试用观察窗（24h）", "delay", 1, "active");
    const payload = makePayload({
      task: makeTask({ currentStageId: current.id, currentRunId: "run_current", workflowState: "waiting_timer", status: "awaiting_review" }),
      stages: [current],
      runs: [makeRun("run_current", current.id, 1, "delay", "waiting_timer")],
      latestHistoricalAgent: makeHistoricalAgent({ stageName: longStage, connectionName: longHost, url: DEV_URL }),
    });
    const style = document.createElement("style");
    style.textContent = loadClientStylesCss();
    document.head.append(style);
    const frame = document.createElement("div");
    frame.className = "content";
    frame.style.width = "390px";
    frame.style.maxWidth = "390px";
    frame.style.overflow = "auto";
    document.body.append(frame);
    await render(payload, "en", frame);
    const link = frame.querySelector<HTMLAnchorElement>(".workspace-link a");
    expect(link?.textContent).toContain("Open session in Paseo");
    expect(link?.getAttribute("title")).toBe(`${longStage} · ${longHost} · Open session in Paseo`);
    const host = frame.querySelector<HTMLElement>(".workspace-link .workspace-host");
    expect(host?.textContent).toBe(`${longStage} · ${longHost}`);
    const computed = getComputedStyle(host as Element);
    expect(computed.overflowWrap).toBe("anywhere");
    expect(computed.minWidth === "0" || computed.minWidth === "0px").toBe(true);
    expect(computed.maxWidth).toBe("100%");
  });

  it("links the featured run, history attempts, and archived stages without nesting links in summaries", async () => {
    const dev = makeStage("stg_dev", "开发", "agent", 0, "delivered");
    const human = makeStage("stg_human", "人工验收", "human_only", 1, "active");
    const archived = makeStage("stg_old", "旧开发", "agent", 0, "delivered");
    const runs = [
      makeRun("run_dev_1", dev.id, 1, "agent", "delivered", {
        paseoAgentId: "agt_dev_1", paseoAgentTitle: "开发", paseoAgentUrl: OLD_DEV_URL, finishedAt: "2026-11-28T01:00:00.000Z",
      }),
      makeRun("run_dev_2", dev.id, 2, "agent", "delivered", {
        paseoAgentId: "agt_dev_2", paseoAgentTitle: "开发", paseoAgentUrl: DEV_URL, finishedAt: "2026-11-28T02:00:00.000Z",
      }),
      makeRun("run_human", human.id, 1, "human_only", "waiting_human"),
      makeRun("run_old", archived.id, 1, "agent", "delivered", {
        paseoAgentId: "agt_old", paseoAgentTitle: "旧开发", paseoAgentUrl: ARCHIVED_URL,
      }),
    ];
    const payload = makePayload({
      task: makeTask({ currentStageId: human.id, currentRunId: "run_human" }),
      stages: [dev, human],
      archivedStages: [archived],
      runs,
      latestHistoricalAgent: makeHistoricalAgent({ stageName: "开发", url: DEV_URL }),
    });
    await render(payload, "zh-CN");
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')?.click(); });
    expect(document.querySelector(".run-result .run-agent-link")).toBeNull();
    const devButton = [...document.querySelectorAll<HTMLButtonElement>(".console-index button")]
      .find((button) => button.querySelector("strong")?.textContent === "开发");
    expect(devButton).toBeTruthy();
    await act(async () => { devButton!.click(); });
    const featured = document.querySelector<HTMLAnchorElement>(".run-result > .chips a.run-agent-link");
    expect(featured?.getAttribute("href")).toBe(DEV_URL);
    expect(featured?.getAttribute("target")).toBe("_blank");
    expect(featured?.getAttribute("rel")).toContain("noopener");
    expect(featured?.getAttribute("rel")).toContain("noreferrer");
    expect(document.querySelector(".run-result .run-info .run-agent-link")).toBeNull();
    const historyLinks = [...document.querySelectorAll<HTMLAnchorElement>(".console-body .console-block .history-run .run-info a.run-agent-link")];
    expect(historyLinks.map((link) => link.getAttribute("href"))).toEqual([OLD_DEV_URL]);
    const archivedLinks = [...document.querySelectorAll<HTMLAnchorElement>(".archived-stage-history .run-info a.run-agent-link")];
    expect(archivedLinks.map((link) => link.getAttribute("href"))).toEqual([ARCHIVED_URL]);
    expect(document.querySelector(".console-body summary a, .archived-stage-history summary a")).toBeNull();
  });

  it("keeps the current workspace link and does not stack the historical shortcut", async () => {
    const dev = makeStage("stg_dev", "开发", "agent", 0, "active");
    const workspace: CurrentWorkspaceDto = {
      url: WORKSPACE_URL, workspaceId: "ws_1", connectionId: "con_1", connectionName: "书桌", stageRunId: "run_dev",
    };
    const payload = makePayload({
      task: makeTask({ status: "in_progress", workflowState: "running", currentStageId: dev.id, currentRunId: "run_dev" }),
      stages: [dev],
      runs: [makeRun("run_dev", dev.id, 1, "agent", "running", {
        paseoAgentId: "agt_dev_2", paseoAgentTitle: "开发", paseoAgentUrl: DEV_URL,
      })],
      currentWorkspace: workspace,
      latestHistoricalAgent: makeHistoricalAgent({ stageName: "开发", url: DEV_URL }),
    });
    await render(payload, "zh-CN");
    const links = [...document.querySelectorAll<HTMLAnchorElement>(".workspace-link a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(WORKSPACE_URL);
    expect(links[0]?.textContent).toContain("打开 Paseo Workspace");
    expect(document.querySelector(".workspace-link")?.textContent).not.toContain("在 Paseo 中打开会话");
  });

  it("hides the shortcut while an advance action is pending and after close", async () => {
    const dev = makeStage("stg_dev", "开发", "agent", 0, "delivered");
    const delay = makeStage("stg_delay", "试用观察窗（24h）", "delay", 1, "active");
    const next = makeStage("stg_next", "推送远程", "agent", 2, "pending");
    const payload = makePayload({
      task: makeTask({ currentStageId: delay.id, currentRunId: "run_delay", workflowState: "waiting_timer", status: "awaiting_review" }),
      stages: [dev, delay, next],
      runs: [
        makeRun("run_dev", dev.id, 1, "agent", "delivered", { paseoAgentId: "agt_dev_2", paseoAgentTitle: "开发", paseoAgentUrl: DEV_URL }),
        makeRun("run_delay", delay.id, 1, "delay", "waiting_timer"),
      ],
      latestHistoricalAgent: makeHistoricalAgent({ stageName: "开发", url: DEV_URL }),
    });
    let postStarted = false;
    let releasePost: () => void = () => {};
    api.request = (async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        postStarted = true;
        await new Promise<void>((resolve) => { releasePost = resolve; });
        return {};
      }
      return payload;
    }) as typeof api.request;
    await mountView(payload, "zh-CN");
    const advance = [...document.querySelectorAll("button")].find((button) => button.textContent === "跳过等待并推进");
    expect(advance).toBeTruthy();
    await act(async () => { advance!.click(); });
    expect(postStarted).toBe(true);
    expect(document.querySelector(".workspace-link")).toBeNull();
    expect(document.body.textContent).not.toContain("在 Paseo 中打开会话");
    await act(async () => { releasePost(); });

    view?.unmount();
    view = null;
    document.body.replaceChildren();
    const closed = makePayload({
      task: makeTask({ status: "closed", workflowState: "closed", currentStageId: delay.id, currentRunId: "run_delay" }),
      stages: [dev, delay],
      runs: payload.runs,
      latestHistoricalAgent: payload.latestHistoricalAgent,
    });
    await render(closed, "zh-CN");
    expect(document.querySelector(".workspace-link")).toBeNull();
    expect(document.body.textContent).not.toContain("在 Paseo 中打开会话");
  });

  it("renders no link when the server omits the URL", async () => {
    const dev = makeStage("stg_dev", "开发", "agent", 0, "delivered");
    const human = makeStage("stg_human", "人工验收", "human_only", 1, "active");
    const payload = makePayload({
      task: makeTask({ currentStageId: human.id, currentRunId: "run_human" }),
      stages: [dev, human],
      runs: [
        makeRun("run_dev", dev.id, 1, "agent", "delivered", { paseoAgentId: "agt_dev", paseoAgentTitle: "开发", paseoAgentUrl: null }),
        makeRun("run_human", human.id, 1, "human_only", "waiting_human"),
      ],
      latestHistoricalAgent: null,
    });
    await render(payload, "zh-CN");
    expect(document.querySelector(".workspace-link")).toBeNull();
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')?.click(); });
    const devButton = [...document.querySelectorAll<HTMLButtonElement>(".console-index button")]
      .find((button) => button.querySelector("strong")?.textContent === "开发");
    await act(async () => { devButton!.click(); });
    expect(document.querySelector(".run-agent-link")).toBeNull();
    expect(document.body.textContent).not.toContain("在 Paseo 中打开会话");
  });
});

async function render(payload: DetailPayload, language: "zh-CN" | "en", host?: HTMLElement) {
  api.request = (async () => payload) as typeof api.request;
  await mountView(payload, language, host);
}

async function mountView(payload: DetailPayload, language: "zh-CN" | "en", host?: HTMLElement) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
  const target = host ?? document.body.appendChild(document.createElement("div"));
  view = createRoot(target);
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(TaskDetail, props(payload.task.id))));
  });
  await act(async () => {
    target.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click();
  });
}

function props(taskId: string) {
  return {
    taskId,
    projects: [],
    connections: [],
    revision: 0,
    onChanged: () => undefined,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

function makePayload(partial: Partial<DetailPayload>): DetailPayload {
  return {
    task: makeTask(),
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [],
    runs: [],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    latestHistoricalAgent: null,
    costSummary: null,
    stageStopReason: null,
    ...partial,
  };
}

function makeTask(partial: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "历史 Agent 跳转",
    description: "",
    status: "awaiting_review",
    priority: "none",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "负责人",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    templateId: "tpl_1",
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: "stg_current",
    currentRunId: "run_current",
    workflowState: "waiting_human",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    ...partial,
  };
}

function makeStage(
  id: string,
  name: string,
  kind: TaskStageDto["kind"],
  position: number,
  status: TaskStageDto["status"],
): TaskStageDto {
  return {
    id,
    taskId: "tsk_1",
    sourceStageId: null,
    position,
    name,
    kind,
    promptTemplate: "",
    connectionId: kind === "agent" ? "con_1" : null,
    cwd: "/work/app",
    provider: kind === "agent" ? "omp/viate/grok-4.7" : null,
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
    autoAdvance: true,
    delaySeconds: kind === "delay" ? 86400 : null,
    timeoutSeconds: null,
    timeoutEscalation: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    hostWeight: null,
    resourceClaims: [],
    status,
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
  };
}

function makeRun(
  id: string,
  stageId: string,
  attempt: number,
  kind: StageRunDto["kind"],
  status: StageRunDto["status"],
  overrides: Partial<StageRunDto> = {},
): StageRunDto {
  return {
    id,
    taskId: "tsk_1",
    taskStageId: stageId,
    attempt,
    kind,
    status,
    connectionId: kind === "agent" ? "con_1" : null,
    paseoAgentId: null,
    paseoAgentTitle: null,
    paseoWorkspaceId: null,
    paseoAgentUrl: null,
    provider: kind === "agent" ? "omp/viate/grok-4.7" : null,
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/app",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: "2026-11-28T00:00:00.000Z",
    finishedAt: null,
    updatedAt: "2026-11-28T00:00:00.000Z",
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
    ...overrides,
  };
}

function makeHistoricalAgent(partial: Partial<HistoricalAgentDto> = {}): HistoricalAgentDto {
  return {
    url: DEV_URL,
    agentId: "agt_dev",
    stageId: "stg_dev",
    stageName: "开发",
    stageRunId: "run_dev",
    connectionId: "con_1",
    connectionName: "书桌",
    ...partial,
  };
}

