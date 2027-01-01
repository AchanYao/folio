// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { AcceptanceAction, TaskDto } from "@shared/dto/task.js";
import type { CurrentWorkspaceDto } from "@shared/dto/connection.js";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow.js";
import { ApiError, api } from "../client/src/lib/api.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { loadClientStylesCss } from "./css-helpers.js";

let view: Root | null = null;
const request = api.request.bind(api);

async function submitReject() {
  const intervention = [...document.querySelectorAll("button")].find((button) => button.textContent === "流程干预");
  expect(intervention).toBeDefined();
  await act(async () => { intervention!.click(); });
  const open = [...document.querySelectorAll("button")].find((button) => button.textContent === "打回重做");
  expect(open).toBeDefined();
  await act(async () => { open!.click(); });
  const form = document.querySelector("form.reject-form");
  expect(form).toBeInstanceOf(HTMLFormElement);
  // These tests exercise the workspace refresh after form submission, not native validation.
  await act(async () => { form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

afterEach(() => {
  api.request = request;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

describe("task detail acceptance controls", () => {
  it("posts the displayed acceptance run once, refreshes after a 409, and preserves the feedback", async () => {
    let loads = 0;
    const writes: Array<{ path: string; body: unknown }> = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        writes.push({ path, body: JSON.parse(String(init.body)) });
        throw new ApiError(409, "stale_run", "运行已更换");
      }
      loads += 1;
      return payload(null, loads === 1 ? { kind: "approve_final_stage", stageId: "stg_1", expectedRunId: "displayed_run" } : null);
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props("tsk_1", 0))); });
    expect(document.body.textContent).not.toContain("验收完成");
    await act(async () => { [...document.querySelectorAll("button")].find((item) => item.textContent === "流程干预")!.click(); });
    await act(async () => { [...document.querySelectorAll("button")].find((item) => item.textContent === "人工完成当前阶段")!.click(); });
    expect(writes).toEqual([]);
    const approve = [...document.querySelectorAll("button")].find((item) => item.textContent === "确认人工完成");
    expect(approve).toBeTruthy();
    await act(async () => { approve?.click(); });
    expect(writes).toEqual([{ path: "/api/tasks/tsk_1/stages/stg_1/approve", body: { expectedRunId: "displayed_run", summary: "" } }]);
    expect(loads).toBe(2);
    expect(document.querySelector("[role=alert]")?.textContent).toContain("已重新读取当前状态");
    expect(document.body.textContent).not.toContain("验收完成");
    expect(document.body.textContent).not.toContain("人工完成当前阶段");
    expect(document.body.textContent).not.toContain("确认人工完成");
    expect(document.body.textContent).toContain("打回重做");
  });

  it("still offers non-final timer advancement with no acceptance action", async () => {
    const body = payload(null);
    body.task.workflowState = "waiting_timer";
    body.stages[0]!.kind = "delay";
    body.runs[0]!.status = "waiting_timer";
    body.stages.push({ ...body.stages[0]!, id: "stg_next", position: 1, status: "pending" });
    const writes: Array<{ path: string; body: unknown }> = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props("tsk_1", 0))); });
    const advance = [...document.querySelectorAll("button")].find((item) => item.textContent === "跳过等待并推进");
    expect(advance).toBeTruthy();
    expect(document.body.textContent).not.toContain("验收完成");
    await act(async () => { advance?.click(); });
    expect(writes).toEqual([{ path: "/api/tasks/tsk_1/stages/stg_1/approve", body: { expectedRunId: "run_1", summary: "" } }]);
  });
});

describe("task detail paseo workspace link", () => {
  it("renders an external link only while the current workspace exists", async () => {
    const workspace: { current: CurrentWorkspaceDto | null } = {
      current: {
        url: "https://app.paseo.sh/h/srv_test/workspace/ws_1",
        workspaceId: "ws_1",
        connectionId: "con_1",
        connectionName: "书桌",
        stageRunId: "run_1",
      },
    };
    api.request = (async () => payload(workspace.current)) as typeof api.request;
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 0)));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    const link = document.querySelector("a");
    expect(link?.tagName).toBe("A");
    expect(link?.getAttribute("href")).toBe("https://app.paseo.sh/h/srv_test/workspace/ws_1");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(link?.getAttribute("rel")).toContain("noreferrer");
    expect(link?.textContent).toContain("打开 Paseo Workspace");
    expect(link?.getAttribute("title")).toBe("在 Paseo Web 打开 书桌 的当前 workspace");
    expect(document.body.textContent).toContain("书桌");

    workspace.current = {
      url: "https://paseo.example.com/app/h/srv_b/workspace/ws_2",
      workspaceId: "ws_2",
      connectionId: "con_1",
      connectionName: "书桌",
      stageRunId: "run_2",
    };
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 1)));
    });
    expect(document.querySelector("a")?.getAttribute("href")).toBe("https://paseo.example.com/app/h/srv_b/workspace/ws_2");

    workspace.current = null;
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 2)));
    });
    expect(document.body.textContent).not.toContain("打开 Paseo Workspace");
    expect(document.querySelector("a")).toBeNull();
  });

  it("switches the link when the open task changes", async () => {
    api.request = (async (path: string) => {
      const id = path.split("/").at(-1);
      return payload(id === "tsk_b"
        ? {
          url: "https://app.paseo.sh/h/srv_b/workspace/ws_b",
          workspaceId: "ws_b",
          connectionId: "con_b",
          connectionName: "另一台",
          stageRunId: "run_b",
        }
        : null, null, id ?? "tsk_1");
    }) as typeof api.request;
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_a", 0)));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    expect(document.querySelector("a")).toBeNull();
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_b", 0)));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    expect(document.querySelector("a")?.getAttribute("href")).toBe("https://app.paseo.sh/h/srv_b/workspace/ws_b");
    expect(document.body.textContent).toContain("另一台");
  });

  it("hides the old workspace while reject is pending and ignores a stale detail", async () => {
    const failed = workspace("ws_failed", "https://app.paseo.sh/h/srv_test/workspace/ws_failed");
    const replacement = workspace("ws_new", "https://app.paseo.sh/h/srv_test/workspace/ws_new");
    let mode: "failed" | "stale" | "next" = "failed";
    let releasePost: () => void = () => {};
    let postStarted = false;
    api.request = (async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        postStarted = true;
        await new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        mode = "next";
        return {};
      }
      if (mode === "next") return failedPayload(replacement);
      return failedPayload(failed);
    }) as typeof api.request;
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 0)));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    expect(document.querySelector("a")?.getAttribute("href")).toBe(failed.url);
    await submitReject();
    expect(postStarted).toBe(true);
    expect(document.body.textContent).not.toContain("打开 Paseo Workspace");
    expect(document.querySelector("a")).toBeNull();

    mode = "stale";
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 1)));
    });
    expect(document.querySelector("a")).toBeNull();

    await act(async () => {
      releasePost();
    });
    expect(document.querySelector("a")?.getAttribute("href")).toBe(replacement.url);
  });

  it("does not revive the old workspace when reject took effect but the response was lost", async () => {
    const failed = workspace("ws_failed", "https://app.paseo.sh/h/srv_test/workspace/ws_failed");
    let posted = false;
    let detailAfterPost = false;
    let releaseDetail: () => void = () => {};
    api.request = (async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posted = true;
        throw new Error("response lost");
      }
      if (!posted) return failedPayload(failed);
      detailAfterPost = true;
      await new Promise<void>((resolve) => {
        releaseDetail = resolve;
      });
      const body = failedPayload(failed);
      body.task.currentRunId = "run_2";
      body.task.workflowState = "running";
      body.task.status = "in_progress";
      const run = body.runs[0];
      if (!run) throw new Error("missing run");
      run.id = "run_2";
      run.status = "starting";
      run.paseoAgentId = null;
      body.currentWorkspace = null;
      return body;
    }) as typeof api.request;
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 0)));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    expect(document.querySelector("a")?.getAttribute("href")).toBe(failed.url);
    await submitReject();
    expect(detailAfterPost).toBe(true);
    expect(document.querySelector("a")).toBeNull();
    await act(async () => {
      releaseDetail();
    });
    expect(document.querySelector("a")).toBeNull();
    expect(document.body.textContent).toContain("操作失败");
  });

  it("opens the workspace from the detail that follows a lost reject response", async () => {
    const failed = workspace("ws_failed", "https://app.paseo.sh/h/srv_test/workspace/ws_failed");
    const next = workspace("ws_nuevo", "https://app.paseo.sh/h/srv_test/workspace/ws_nuevo");
    next.stageRunId = "run_2";
    let posted = false;
    api.request = (async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posted = true;
        throw new Error("response lost");
      }
      if (!posted) return failedPayload(failed);
      const body = failedPayload(next);
      body.task.currentRunId = "run_2";
      body.task.workflowState = "running";
      body.task.status = "in_progress";
      const run = body.runs[0];
      if (!run) throw new Error("missing run");
      run.id = "run_2";
      run.status = "running";
      run.paseoAgentId = "agt_2";
      return body;
    }) as typeof api.request;
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 0)));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    await submitReject();
    expect(document.querySelector("a")?.getAttribute("href")).toBe(next.url);
    expect(document.querySelector("a")?.getAttribute("href")).not.toBe(failed.url);
  });

  it("restores the old workspace only when the detail after a failed reject is still that run", async () => {
    const failed = workspace("ws_failed", "https://app.paseo.sh/h/srv_test/workspace/ws_failed");
    let posted = false;
    api.request = (async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posted = true;
        throw new Error("reject not applied");
      }
      return failedPayload(failed);
    }) as typeof api.request;
    const host = document.createElement("div");
    document.body.append(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 0)));
    });
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    await submitReject();
    expect(posted).toBe(true);
    expect(document.querySelector("a")?.getAttribute("href")).toBe(failed.url);
  });

  it("keeps a 40-character host name inside a 390px pane", async () => {
    const name = "W".repeat(40);
    const current = workspace("ws_1", "https://app.paseo.sh/h/srv_test/workspace/ws_1", name);
    api.request = (async () => payload(current)) as typeof api.request;
    const style = document.createElement("style");
    style.textContent = loadClientStylesCss();
    document.head.append(style);
    const frame = document.createElement("div");
    frame.className = "content";
    frame.style.width = "390px";
    frame.style.maxWidth = "390px";
    frame.style.overflow = "auto";
    document.body.append(frame);
    view = createRoot(frame);
    await act(async () => {
      view?.render(createElement(TaskDetail, props("tsk_1", 0)));
    });
    await act(async () => { frame.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    const hostName = [...frame.querySelectorAll(".tiny")].find((node) => node.textContent === name);
    expect(hostName).toBeTruthy();
    const computed = getComputedStyle(hostName as Element);
    expect(computed.overflowWrap).toBe("anywhere");
    expect(computed.minWidth === "0" || computed.minWidth === "0px").toBe(true);
    expect(computed.maxWidth).toBe("100%");
  });
});

function props(taskId: string, revision: number) {
  return {
    taskId,
    projects: [],
    connections: [],
    humanName: "负责人",
    revision,
    onChanged: () => undefined,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

function payload(currentWorkspace: CurrentWorkspaceDto | null, acceptanceAction: AcceptanceAction | null = null, taskId = "tsk_1") {
  const task: TaskDto = {
    id: taskId,
    projectId: "prj_1",
    projectName: "Folio",
    title: "打开当前 workspace",
    description: "",
    status: "in_progress",
    ownerType: "human",
    ownerName: "负责人",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    completedAt: null,
    templateId: "tpl_1",
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: "stg_1",
    currentRunId: "run_1",
    workflowState: "running",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1",
    taskId: task.id,
    sourceStageId: null,
    position: 0,
    name: "开发",
    kind: "agent",
    promptTemplate: "",
    connectionId: "con_1",
    cwd: "/work/app",
    provider: "omp/viate/grok-4.7",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
    autoAdvance: true,
    delaySeconds: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    timeoutSeconds: null,
    timeoutEscalation: null,
    status: "active",
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
  const run: StageRunDto = {
    id: "run_1",
    taskId: task.id,
    taskStageId: stage.id,
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoAgentTitle: "开发",
    paseoWorkspaceId: currentWorkspace?.workspaceId ?? null,
    provider: "omp/viate/grok-4.7",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/app",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: task.createdAt,
    finishedAt: null,
    updatedAt: task.updatedAt,
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
  };
  return {
    task,
    acceptanceAction,
    blockers: [],
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [stage],
    runs: [run],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace,
  };
}

function workspace(id: string, url: string, connectionName = "书桌"): CurrentWorkspaceDto {
  return {
    url,
    workspaceId: id,
    connectionId: "con_1",
    connectionName,
    stageRunId: "run_1",
  };
}

function failedPayload(currentWorkspace: CurrentWorkspaceDto) {
  const body = payload(currentWorkspace);
  body.task.workflowState = "failed";
  body.task.status = "blocked";
  const run = body.runs[0];
  if (!run) throw new Error("missing run");
  run.status = "error";
  return body;
}
