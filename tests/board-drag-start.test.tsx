// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Board, type BoardStartResult } from "../client/src/views/board.js";
import type { MetaDto } from "../shared/dto/common.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { WorkflowState } from "../shared/vocab.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
});

function mount(node: ReactElement) {
  view?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => {
    view?.render(node);
  });
}

function task(partial: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "北窗",
    title: "修栏杆",
    description: "",
    status: "backlog",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "阿婵",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "先量尺寸",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "idle",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    currentStageName: null,
    currentStagePosition: null,
    stageCount: 0,
    linkCount: 0,
    ...partial,
    priority: partial.priority ?? "none",
  };
}

function board(extra: {
  tasks?: TaskDto[];
  mode?: "board" | "list";
  onOpen?: (id: string) => void;
  onStartTask?: (taskId: string) => Promise<BoardStartResult>;
  onRetry?: () => void;
} = {}) {
  return createElement(LanguageProvider, null, createElement(Board, {
    tasks: extra.tasks ?? [task()],
    projects: [],
    projectId: "",
    status: "",
    onlyWaiting: false,
    inboxCount: 0,
    query: "",
    mode: extra.mode ?? "board",
    activeId: null,
    phase: "ready",
    error: null,
    onProject: () => {},
    onStatus: () => {},
    onOnlyWaiting: () => {},
    onOpenInbox: () => {},
    onMode: () => {},
    onlyFinished: false,
    onOnlyFinished: () => {},
    onFinishedHistory: () => {},
    onOpen: extra.onOpen ?? (() => {}),
    onClearQuery: () => {},
    onClearFilters: () => {},
    onRetry: extra.onRetry ?? (() => {}),
    onStartTask: extra.onStartTask,
  }));
}

function card(id = "tsk_1") {
  const node = document.querySelector<HTMLButtonElement>(`.task-card[data-task-id="${id}"]`);
  if (!node) throw new Error(`missing card ${id}`);
  return node;
}

function column(status: string) {
  const node = document.querySelector<HTMLElement>(`.column[data-status="${status}"]`);
  if (!node) throw new Error(`missing column ${status}`);
  return node;
}

function pointer(type: string, target: EventTarget, init: PointerEventInit = {}) {
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 10,
    clientY: 10,
    ...init,
  }));
}

async function drag(target: HTMLElement, over: Element | null, options: { pointerType?: string; release?: boolean; escape?: boolean } = {}) {
  const pointerType = options.pointerType ?? "mouse";
  vi.spyOn(document, "elementFromPoint").mockImplementation(() => over);
  await act(async () => {
    pointer("pointerdown", target, { pointerType, clientX: 10, clientY: 10 });
  });
  await act(async () => {
    pointer("pointermove", window, { pointerType, clientX: 48, clientY: 12 });
  });
  if (options.escape) {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
  }
  if (options.release !== false) {
    await act(async () => {
      pointer("pointerup", window, { pointerType, clientX: 48, clientY: 12 });
    });
  }
}

function started(state: WorkflowState, status: TaskDto["status"] = "in_progress"): BoardStartResult {
  return { ok: true, task: task({ workflowState: state, status, updatedAt: "2026-02-01T00:00:00.000Z" }) };
}

describe("desktop backlog drag start", () => {
  it("highlights only the in-progress column and starts once", async () => {
    const calls: string[] = [];
    const pending = Promise.withResolvers<BoardStartResult>();
    mount(board({ onStartTask: (id) => {
      calls.push(id);
      return pending.promise;
    } }));
    expect(card().tagName).toBe("BUTTON");
    await drag(card(), column("in_progress"), { release: false });
    expect(card().getAttribute("data-dragging")).toBe("true");
    expect(column("in_progress").getAttribute("data-drop-target")).toBe("true");
    expect(column("in_progress").getAttribute("data-drop-active")).toBe("true");
    expect(column("in_progress").querySelector(".drop-hint")?.textContent).toBe("松开以启动流程");
    for (const status of ["backlog", "blocked", "awaiting_review", "finished"]) {
      expect(column(status).getAttribute("data-drop-target")).toBeNull();
      expect(column(status).getAttribute("data-drop-active")).toBeNull();
      expect(column(status).querySelector(".drop-hint")).toBeNull();
    }
    await act(async () => {
      pointer("pointerup", window, { clientX: 48, clientY: 12 });
    });
    expect(calls).toEqual(["tsk_1"]);
    expect(card().getAttribute("data-starting")).toBe("true");
    expect(card().textContent).toContain("启动中…");
    await drag(card(), column("in_progress"));
    expect(calls).toEqual(["tsk_1"]);
    pending.resolve(started("running"));
    await act(async () => {
      await pending.promise;
    });
    expect(document.querySelector(".board-start-note")?.textContent).toContain("已启动流程。");
    expect(card().getAttribute("data-starting")).toBeNull();
    expect(document.querySelector("[data-drop-target]")).toBeNull();
  });

  it.each([
    ["waiting_dependencies", "backlog", "有未满足的前置依赖，已进入等前置。"],
    ["waiting_slot", "backlog", "项目并发已满，已进入等槽位。"],
    ["waiting_human", "awaiting_review", "已启动，首阶段需人工处理（已移至待验收）。"],
    ["waiting_timer", "awaiting_review", "已启动，进入定时等待（已移至待验收）。"],
    ["blocked", "blocked", "已进入受阻状态。打开详情查看。"],
    ["failed", "blocked", "已进入失败状态。打开详情查看。"],
    ["completed", "done", "已启动并直接完成。"],
  ] as const)("reports %s from the server task", async (state, status, text) => {
    mount(board({ onStartTask: async () => started(state, status) }));
    await drag(card(), column("in_progress"));
    expect(document.querySelector(".board-start-note")?.textContent).toContain(text);
    expect(document.body.textContent).not.toContain("已启动流程。");
  });

  it("says an English timed-wait start moved to awaiting acceptance", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    mount(board({ onStartTask: async () => started("waiting_timer", "awaiting_review") }));
    await drag(card(), column("in_progress"));
    expect(document.querySelector(".board-start-note")?.textContent).toContain("Started. Waiting for the timer (moved to awaiting acceptance).");
  });

  it("offers details for a blocked start and a template chooser for template errors", async () => {
    const opened: string[] = [];
    const cases: BoardStartResult[] = [
      started("blocked", "blocked"),
      { ok: false, status: 400, code: "no_template", message: { "zh-CN": "没有可用流程模板，请先选择模板。", en: "No workflow template is configured. Choose a template first." } },
      { ok: false, status: 400, code: "bad_template", message: { "zh-CN": "流程模板不存在或已删除，请重新选择。", en: "That workflow template was deleted. Choose another." } },
      { ok: false, status: 400, code: "empty_template", message: { "zh-CN": "流程模板没有可用阶段。", en: "The workflow template has no available stages." } },
    ];
    let index = 0;
    mount(board({
      onOpen: (id) => opened.push(id),
      onStartTask: async () => cases[index++] ?? cases[0]!,
    }));
    await drag(card(), column("in_progress"));
    expect(document.querySelector(".board-start-note")?.getAttribute("role")).toBe("alert");
    await act(async () => {
      [...document.querySelectorAll("button")].find((button) => button.textContent === "打开详情")?.click();
    });
    expect(opened).toEqual(["tsk_1"]);
    for (const label of ["打开详情选择模板", "打开详情选择模板", "打开详情选择模板"]) {
      await drag(card(), column("in_progress"));
      const note = document.querySelector(".board-start-note");
      expect(note?.getAttribute("role")).toBe("alert");
      expect(note?.textContent).toContain(label);
      await act(async () => {
        [...note!.querySelectorAll("button")].find((button) => button.textContent === label)?.click();
      });
    }
    expect(opened).toEqual(["tsk_1", "tsk_1", "tsk_1", "tsk_1"]);
  });

  it("does not repeat a failed start and can retry a missed refresh", async () => {
    const calls: string[] = [];
    const retries: number[] = [];
    mount(board({
      onRetry: () => retries.push(1),
      onStartTask: async () => {
        calls.push("start");
        return {
          ok: false,
          status: 409,
          code: "workflow_busy",
          message: { "zh-CN": "流程已经启动。", en: "The workflow has already started." },
          refreshFailed: true,
        };
      },
    }));
    await drag(card(), column("in_progress"));
    await drag(card(), column("in_progress"));
    expect(calls).toEqual(["start", "start"]);
    const note = document.querySelector(".board-start-note");
    expect(note?.textContent).toContain("流程已经启动。");
    expect(note?.textContent).toContain("看板刷新失败。");
    await act(async () => {
      [...note!.querySelectorAll("button")].find((button) => button.textContent === "重试")?.click();
    });
    expect(retries).toEqual([1]);
    expect(calls).toEqual(["start", "start"]);
  });

  it("cancels without a request or opening the card", async () => {
    const calls: string[] = [];
    const opened: string[] = [];
    mount(board({
      onOpen: (id) => opened.push(id),
      onStartTask: async (id) => {
        calls.push(id);
        return started("running");
      },
    }));
    await drag(card(), column("blocked"));
    await drag(card(), document.body);
    await drag(card(), column("backlog"));
    await drag(card(), column("finished"));
    vi.spyOn(document, "elementFromPoint").mockImplementation(() => column("in_progress"));
    await act(async () => {
      pointer("pointerdown", card(), { clientX: 10, clientY: 10 });
      pointer("pointermove", window, { clientX: 48, clientY: 12 });
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(calls).toEqual([]);
    expect(document.querySelector("[data-dragging], [data-drop-target], [data-drop-active], .drop-hint")).toBeNull();
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 0);
      await promise;
    });
    await act(async () => {
      pointer("pointerup", window, { clientX: 48, clientY: 12 });
      card().click();
    });
    expect(opened).toEqual([]);
    expect(calls).toEqual([]);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 0);
      await promise;
    });
    await act(async () => {
      card().click();
    });
    expect(opened).toEqual(["tsk_1"]);
  });

  it("ignores waits, other columns, list rows, touch, and narrow viewports", async () => {
    const calls: string[] = [];
    const onStartTask = async (id: string) => {
      calls.push(id);
      return started("running");
    };
    const samples = [
      task({ id: "idle", title: "可拖" }),
      task({ id: "deps", workflowState: "waiting_dependencies", title: "等前置" }),
      task({ id: "slot", workflowState: "waiting_slot", title: "等槽位" }),
      task({ id: "run", status: "in_progress", workflowState: "running", title: "进行中" }),
    ];
    mount(board({ tasks: samples, onStartTask }));
    await drag(card("deps"), column("in_progress"));
    await drag(card("slot"), column("in_progress"));
    await drag(card("run"), column("in_progress"));
    expect(calls).toEqual([]);
    expect(card("deps").getAttribute("data-dragging")).toBeNull();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
    await drag(card("idle"), column("in_progress"));
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    await drag(card("idle"), column("in_progress"), { pointerType: "touch" });
    expect(calls).toEqual([]);
    mount(board({ mode: "list", tasks: samples, onStartTask }));
    const row = document.querySelector<HTMLElement>('tr[data-task-id="idle"]');
    expect(row).not.toBeNull();
    await act(async () => {
      pointer("pointerdown", row!, { clientX: 10, clientY: 10 });
      pointer("pointermove", window, { clientX: 40, clientY: 10 });
      pointer("pointerup", window, { clientX: 40, clientY: 10 });
    });
    expect(calls).toEqual([]);
    expect(document.querySelector(".drop-hint")).toBeNull();
  });

  it("uses the English drop hint and result copy", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    mount(board({ onStartTask: async () => started("waiting_slot", "backlog") }));
    await drag(card(), column("in_progress"), { release: false });
    expect(column("in_progress").querySelector(".drop-hint")?.textContent).toBe("Drop to start workflow");
    await act(async () => {
      pointer("pointerup", window, { clientX: 48, clientY: 12 });
    });
    expect(document.querySelector(".board-start-note")?.textContent).toContain("This project is at its concurrency limit. The task is waiting for a slot.");
    expect(document.body.textContent).not.toContain("Workflow started.");
  });
});

describe("board start request", () => {
  function meta(): MetaDto {
    return { name: "Folio", demo: true, authRequired: true, dataDirName: "demo", sdkVersion: "0", sdkPin: "0", sdkOk: true, suggestedUrl: "ws://127.0.0.1" };
  }

  function project(): ProjectDto {
    return {
      id: "prj_1", name: "北窗", summary: "", defaultTemplateId: null, defaultConnectionId: null, defaultCwd: "",
      defaultModelCandidates: [], defaultPromptTemplate: "",
      archivedAt: null,
      maxConcurrency: 1, worktreeBase: null, version: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      isDefault: false,
      worktreeEnabled: true,
      counts: { backlog: 1, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
    };
  }

  async function tick() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("posts one empty start and keeps the server result ahead of a stale list", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    localStorage.setItem("folio.onboarding.v1", "skipped");
    window.history.replaceState(null, "", "/tasks");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const idle = task();
    const running = task({
      status: "in_progress",
      workflowState: "running",
      updatedAt: "2026-02-01T00:00:00.000Z",
      currentStageName: "实现",
      currentStagePosition: 1,
      stageCount: 2,
    });
    let listed = idle;
    let releaseStart: (value: Response) => void = () => {};
    const starts: Array<{ body: string; method: string }> = [];
    vi.stubGlobal("fetch", async (raw: string, init?: RequestInit) => {
      const { pathname } = new URL(raw, window.location.origin);
      if (pathname === "/api/meta") return Response.json(meta());
      if (pathname === "/api/auth/me") return Response.json({ humanName: "阿婵", csrf: "csrf" });
      if (pathname === "/api/inbox") return Response.json({ items: [] });
      if (pathname === "/api/projects") return Response.json({ projects: [project()] });
      if (pathname === "/api/tasks" && (init?.method ?? "GET") === "GET") return Response.json({ tasks: [listed] });
      if (pathname === "/api/tasks/tsk_1/start" && init?.method === "POST") {
        starts.push({ body: String(init.body), method: init.method });
        return new Promise<Response>((resolve) => {
          releaseStart = resolve;
        });
      }
      return Response.json({ [pathname.split("/").at(-1) ?? ""]: [] });
    });
    mount(createElement(App));
    await tick();
    expect(column("backlog").querySelectorAll(".task-card")).toHaveLength(1);
    await drag(card(), column("in_progress"));
    expect(starts).toEqual([{ body: "{}", method: "POST" }]);
    expect(card().textContent).toContain("启动中…");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(card().textContent).toContain("启动中…");
    expect(column("backlog").querySelector(".task-card")).not.toBeNull();
    listed = idle;
    releaseStart(Response.json({ task: running }));
    await tick();
    expect(starts).toHaveLength(1);
    expect(column("in_progress").querySelector(".task-card[data-task-id='tsk_1']")).not.toBeNull();
    expect(document.body.textContent).toContain("已启动流程。");
    expect(column("backlog").querySelector(".task-card")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(column("in_progress").querySelector(".task-card[data-task-id='tsk_1']")).not.toBeNull();
    expect(starts).toHaveLength(1);
  });

  it("leaves a template failure on the backlog and does not post again by itself", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    localStorage.setItem("folio.onboarding.v1", "skipped");
    window.history.replaceState(null, "", "/tasks");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (raw: string, init?: RequestInit) => {
      const { pathname } = new URL(raw, window.location.origin);
      if (pathname === "/api/meta") return Response.json(meta());
      if (pathname === "/api/auth/me") return Response.json({ humanName: "阿婵", csrf: "csrf" });
      if (pathname === "/api/inbox") return Response.json({ items: [] });
      if (pathname === "/api/projects") return Response.json({ projects: [project()] });
      if (pathname === "/api/tasks" && (init?.method ?? "GET") === "GET") return Response.json({ tasks: [task()] });
      if (pathname === "/api/tasks/tsk_1/start") {
        posts.push(String(init?.body));
        return Response.json({
          error: {
            code: "no_template",
            translations: {
              "zh-CN": { message: "没有可用流程模板，请先选择模板。" },
              en: { message: "No workflow template is configured. Choose a template first." },
            },
          },
        }, { status: 400 });
      }
      return Response.json({});
    });
    mount(createElement(App));
    await tick();
    await drag(card(), column("in_progress"));
    expect(posts).toEqual(["{}"]);
    expect(column("backlog").querySelector(".task-card[data-task-id='tsk_1']")).not.toBeNull();
    const note = document.querySelector(".board-start-note");
    expect(note?.textContent).toContain("没有可用流程模板，请先选择模板。");
    expect(note?.textContent).toContain("打开详情选择模板");
    expect(posts).toEqual(["{}"]);
  });

  it("refreshes a 409 back to the server card and does not repeat a 500", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    localStorage.setItem("folio.onboarding.v1", "skipped");
    window.history.replaceState(null, "", "/tasks");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    let listed = task();
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (raw: string, init?: RequestInit) => {
      const { pathname } = new URL(raw, window.location.origin);
      if (pathname === "/api/meta") return Response.json(meta());
      if (pathname === "/api/auth/me") return Response.json({ humanName: "阿婵", csrf: "csrf" });
      if (pathname === "/api/inbox") return Response.json({ items: [] });
      if (pathname === "/api/projects") return Response.json({ projects: [project()] });
      if (pathname === "/api/tasks" && (init?.method ?? "GET") === "GET") return Response.json({ tasks: [listed] });
      if (pathname === "/api/tasks/tsk_1/start") {
        posts.push(String(init?.body));
        listed = task({ status: "in_progress", workflowState: "running", updatedAt: "2026-03-01T00:00:00.000Z" });
        return Response.json({
          error: {
            code: "workflow_busy",
            translations: {
              "zh-CN": { message: "流程已经启动。" },
              en: { message: "The workflow has already started." },
            },
          },
        }, { status: 409 });
      }
      return Response.json({});
    });
    mount(createElement(App));
    await tick();
    await drag(card(), column("in_progress"));
    expect(posts).toEqual(["{}"]);
    expect(column("in_progress").querySelector(".task-card[data-task-id='tsk_1']")).not.toBeNull();
    expect(document.querySelector(".board-start-note")?.textContent).toContain("流程已经启动。");

    listed = task({ id: "tsk_2", title: "另一张" });
    const failed = task({ id: "tsk_2", title: "另一张" });
    vi.stubGlobal("fetch", async (raw: string, init?: RequestInit) => {
      const { pathname } = new URL(raw, window.location.origin);
      if (pathname === "/api/tasks" && (init?.method ?? "GET") === "GET") return Response.json({ tasks: [listed, failed] });
      if (pathname === "/api/tasks/tsk_2/start") {
        posts.push("second");
        return Response.json({ error: { code: "error", message: "暂时不能启动" } }, { status: 500 });
      }
      if (pathname === "/api/meta") return Response.json(meta());
      if (pathname === "/api/auth/me") return Response.json({ humanName: "阿婵", csrf: "csrf" });
      if (pathname === "/api/inbox") return Response.json({ items: [] });
      if (pathname === "/api/projects") return Response.json({ projects: [project()] });
      return Response.json({});
    });
    mount(createElement(App));
    await tick();
    await drag(card("tsk_2"), column("in_progress"));
    expect(posts).toEqual(["{}", "second"]);
    expect(column("backlog").querySelector(".task-card[data-task-id='tsk_2']")).not.toBeNull();
    expect(document.querySelector(".board-start-note")?.textContent).toContain("暂时不能启动");
  });
});
