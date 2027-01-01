// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { TaskStageDto, WorkflowStageDto, WorkflowTemplateDto } from "../shared/dto/workflow.js";

let root: Root | null = null;

afterEach(async () => {
  api.request = request;
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const request = api.request.bind(api);
const createdAt = "2026-11-30T00:00:00.000Z";

function project(id: string, name: string, defaultTemplateId: string | null): ProjectDto {
  return {
    id, name, summary: "", defaultTemplateId, defaultConnectionId: null, defaultCwd: "",
    defaultModelCandidates: [], defaultPromptTemplate: "",
    archivedAt: null,
    worktreeBase: null, version: 0, createdAt, updatedAt: createdAt,
    isDefault: false,
    worktreeEnabled: true,
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
  };
}

function template(id: string, name: string): WorkflowTemplateDto {
  return {
    id, name, description: "", catalogConnectionId: null, maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false, version: 0,
    createdAt, updatedAt: createdAt, stages: [],
  };
}

function workflowStage(templateId: string, isolateWorkspace: boolean): WorkflowStageDto {
  return {
    id: "wst_1", templateId, position: 0, name: "写", kind: "agent", promptTemplate: "",
    connectionId: null, cwd: null, provider: null, modeId: null, thinkingOptionId: null,
    modelCandidates: [], isolateWorkspace, autoAdvance: true, delaySeconds: null,
    timeoutSeconds: null, timeoutEscalation: null, waitUntil: null, waitUntilTime: null,
    waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [],
    createdAt, updatedAt: createdAt,
  };
}

function boundStage(): TaskStageDto {
  return {
    id: "stg_1", taskId: "tsk_1", sourceStageId: null, position: 0, name: "开发",
    kind: "agent", promptTemplate: "", connectionId: null, cwd: null, provider: null,
    modeId: null, thinkingOptionId: null, modelCandidates: [], isolateWorkspace: true,
    autoAdvance: false, delaySeconds: null, timeoutSeconds: null, timeoutEscalation: null,
    waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [], status: "pending", createdAt, updatedAt: createdAt,
  };
}

function task(overrides: Partial<TaskDto>): TaskDto {
  return {
    id: "tsk_1", projectId: "pro_a", projectName: "Project A", title: "待启动任务", description: "",
    status: "backlog", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner", ownerAgentKey: null, reviewerName: "",
    nextAction: "", acceptanceCriteria: "", createdAt, updatedAt: createdAt, templateId: null,
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    currentStageId: null, currentRunId: null, workflowState: "idle", completedAt: null, closedAt: null,
    closedBy: null, closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null,
    maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
    ...overrides,
    priority: overrides.priority ?? "none",
  };
}

function payload(task: TaskDto, stages: TaskStageDto[] = []) {
  return {
    task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [],
    stages, archivedStages: [], runs: [], comments: [], attachments: [], links: [],
    currentWorkspace: null,
  };
}

function mountDetail(current: TaskDto, calls: Array<{ method: string; path: string; body: unknown }> = [], stages: TaskStageDto[] = []) {
  api.request = (async (path: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(init.body as string) : null });
    if (path === "/api/tasks/tsk_1") return payload(current, stages);
    return {};
  }) as typeof api.request;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return { calls, host };
}

async function renderDetail() {
  await act(async () => {
    root!.render(createElement(LanguageProvider, null, createElement(TaskDetail, {
      taskId: "tsk_1",
      projects: [project("pro_a", "Project A", "tpl_b")],
      connections: [],
      revision: 0,
      onChanged: () => undefined,
      onClose: () => undefined,
      onOpenTask: () => undefined,
      templates: [template("tpl_a", "Template A"), template("tpl_b", "Template B")],
    })));
  });
  await until(() => expect(document.querySelector(".detail h2")).not.toBeNull());
}

async function until(assertion: () => void) {
  await vi.waitFor(assertion, { timeout: 2000, interval: 10 });
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
}

function follows(earlier: Element | null | undefined, later: Element | null | undefined) {
  expect(earlier).toBeTruthy();
  expect(later).toBeTruthy();
  expect(earlier!.compareDocumentPosition(later!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

async function click(find: () => HTMLElement | null | undefined) {
  await until(() => expect(find()).toBeTruthy());
  await act(async () => find()!.click());
}

function templateSelect(): HTMLSelectElement | null {
  return document.querySelector<HTMLSelectElement>(".workflow-controls select[name='templateId'], .workflow-controls select[aria-label='流程模板']");
}

describe("binding a workflow on start", () => {
  it("preselects the saved template preference and starts with it", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ templateId: "tpl_a" }), calls);
    await renderDetail();
    expect(templateSelect()?.value).toBe("tpl_a");
    expect(button("迁移模板版本")).toBeUndefined();
    await click(() => button("启动流程"));
    await until(() => expect(calls).toContainEqual(expect.objectContaining({
      method: "POST", path: "/api/tasks/tsk_1/start", body: { templateId: "tpl_a", worktreeEnabled: null, worktreeBase: null },
    })));
  });

  it("blocks a deleted preference until another template is chosen", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ templateId: "tpl_gone" }), calls);
    await renderDetail();
    expect(document.querySelector(".decision-panel")?.textContent).toContain("原预选模板已删除，请重新选择模板后再启动。");
    expect(templateSelect()?.value).toBe("");
    expect(button("启动流程")?.disabled).toBe(true);
    await act(async () => {
      const select = templateSelect()!;
      select.value = "tpl_b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(() => expect(button("启动流程")?.disabled).toBe(false));
    await click(() => button("启动流程"));
    await until(() => expect(calls).toContainEqual(expect.objectContaining({
      method: "POST", path: "/api/tasks/tsk_1/start", body: { templateId: "tpl_b", worktreeEnabled: null, worktreeBase: null },
    })));
  });

  it("preselects the project default when the task has no preference", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ templateId: null }));
    await renderDetail();
    expect(templateSelect()?.value).toBe("tpl_b");
    expect(button("启动流程")?.disabled).toBe(false);
  });

  it("shows the template load error without hiding the task and without a migration action", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ templateId: "tpl_a" }));
    await act(async () => {
      root!.render(createElement(LanguageProvider, null, createElement(TaskDetail, {
        taskId: "tsk_1",
        projects: [project("pro_a", "Project A", "tpl_b")],
        connections: [],
        revision: 0,
        onChanged: () => undefined,
        onClose: () => undefined,
        onOpenTask: () => undefined,
        templates: [],
        templateResource: { loaded: false, error: "模板读取失败", retry: () => undefined },
      })));
    });
    await until(() => expect(document.querySelector(".detail h2")).not.toBeNull());
    expect(document.body.textContent).toContain("模板读取失败");
    expect(button("重试")).toBeTruthy();
    expect(button("迁移模板版本")).toBeUndefined();
  });

  it("edits the template preference from properties while the task is unbound", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ templateId: "tpl_a" }), calls);
    await renderDetail();
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    await click(() => button("属性"));
    await click(() => button("编辑属性"));
    const select = () => document.querySelector<HTMLSelectElement>("form select[name='templateId']");
    expect(select()?.value).toBe("tpl_a");
    await act(async () => {
      select()!.value = "";
      select()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(() => button("保存修改"));
    await until(() => expect(calls).toContainEqual(expect.objectContaining({
      method: "PATCH", path: "/api/tasks/tsk_1", body: expect.objectContaining({ templateId: null }),
    })));
  });

  it("keeps the start button above worktree controls for unbound and bound idle tasks", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ templateId: "tpl_a" }));
    await renderDetail();
    follows(button("启动流程"), document.querySelector('.start-workflow select[aria-label="worktree"]'));

    await act(async () => root?.unmount());
    root = null;
    document.body.replaceChildren();
    mountDetail(task({ workflowState: "idle" }), [], [boundStage()]);
    await renderDetail();
    follows(button("启动流程"), document.querySelector('.start-workflow select[aria-label="worktree"]'));
  });

  it("places the worktree override after the task body when editing properties", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ templateId: "tpl_a" }), calls);
    await renderDetail();
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    await click(() => button("属性"));
    expect(document.querySelector(".read-values")?.textContent).toContain("worktree");
    expect(document.querySelector(".read-values")?.textContent).toContain("worktree 基线分支");
    await click(() => button("编辑属性"));
    const form = document.querySelector<HTMLInputElement>('input[name="title"]')!.form!;
    const mode = form.querySelector<HTMLSelectElement>('select[aria-label="worktree"]');
    follows(form.querySelector('[name="title"]'), form.querySelector('[name="nextAction"]'));
    follows(form.querySelector('[name="nextAction"]'), form.querySelector('[name="priority"]'));
    follows(form.querySelector('[name="priority"]'), form.querySelector('[name="description"]'));
    follows(form.querySelector('[name="description"]'), form.querySelector('[name="acceptanceCriteria"]'));
    follows(form.querySelector('[name="acceptanceCriteria"]'), mode);
    follows(mode, [...form.querySelectorAll("button")].find((item) => item.textContent?.trim() === "保存修改"));
    await act(async () => {
      mode!.value = "on";
      mode!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(() => button("保存修改"));
    await until(() => expect(calls).toContainEqual(expect.objectContaining({
      method: "PATCH", path: "/api/tasks/tsk_1", body: expect.objectContaining({ worktreeEnabled: true }),
    })));
    expect(calls.find((item) => item.method === "PATCH")?.body).not.toHaveProperty("worktreeBase");
  });
});

describe("creating a task with a template preference", () => {
  it.each(["deferred", "retry with override", "retry with project default"] as const)("keeps create and start consistent: %s", async (scenario) => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const projects = [project("pro_a", "Project A", "tpl_b")];
    const templates = [template("tpl_a", "Template A"), template("tpl_b", "Template B")];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      requests.push({ url, method, body });
      if (url === "/api/meta") return Response.json({ demo: false });
      if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
      if (url === "/api/inbox") return Response.json({ items: [] });
      if (url === "/api/connections") return Response.json({ connections: [] });
      if (url === "/api/projects") return Response.json({ projects });
      if (url === "/api/templates") return Response.json({ templates });
      if (url === "/api/tasks" && method === "POST") {
        return Response.json({ task: task({ id: "tsk_new", title: body.title, templateId: body.templateId }) }, { status: 201 });
      }
      if (url === "/api/tasks/tsk_new/start" && method === "POST") {
        const starts = requests.filter((request) => request.url === url).length;
        return starts === 2
          ? Response.json({ task: task({ id: "tsk_new", templateId: body.templateId ?? "tpl_b", workflowState: "waiting_human" }) })
          : Response.json({ error: { code: "no_template", message: "没有可用流程模板" } }, { status: 400 });
      }
      if (url === "/api/tasks/tsk_new") {
        return Response.json(payload(task({ id: "tsk_new", title: "待启动新任务", templateId: null })));
      }
      if (url.startsWith("/api/tasks")) return Response.json({ tasks: [] });
      return Response.json({ [url.split(/[/?]/)[2]]: [] });
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(App)));
    const fullForm = () => [...host.querySelectorAll<HTMLButtonElement>(".entry-dock button")]
      .find((node) => node.textContent?.trim() === "完整表单");
    await until(() => expect(fullForm()?.disabled).toBe(false));
    await click(fullForm);
    const dialog = () => document.querySelector<HTMLElement>("[role='dialog']")!;
    await until(() => expect(dialog()).not.toBeNull());
    const select = [...dialog().querySelectorAll<HTMLSelectElement>("form select")]
      .find((node) => [...node.options].some((option) => option.value === "tpl_a"))!;
    expect(select.value).toBe("");
    expect([...select.options].find((option) => option.value === "")?.textContent).toContain("跟随项目默认（当前：Template B）");
    const start = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(start.disabled).toBe(false);
    expect(start.checked).toBe(true);
    expect(dialog().textContent).not.toContain("不立即启动时，将在真正启动时按最新模板绑定流程。");
    const resetPreference = scenario === "retry with project default";
    if (resetPreference) await act(async () => {
      select.value = "tpl_a";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    if (scenario === "deferred") {
      await click(() => start);
      expect(start.checked).toBe(false);
      expect(dialog().textContent).toContain("不立即启动时，将在真正启动时按最新模板绑定流程。");
    } else {
      expect(start.checked).toBe(true);
    }
    await act(async () => {
      dialog().querySelector<HTMLInputElement>("input[name='title']")!.value = "待启动新任务";
    });
    await click(() => dialog().querySelector<HTMLButtonElement>('button[type="submit"]'));
    await until(() => expect(requests).toContainEqual(expect.objectContaining({ url: "/api/tasks", method: "POST", body: expect.objectContaining({ templateId: resetPreference ? "tpl_a" : null }) })));
    if (scenario === "deferred") {
      expect(requests.filter((item) => item.method === "POST").map((item) => item.url)).toEqual(["/api/tasks"]);
      return;
    }
    await until(() => expect(button("重试启动流程")).toBeTruthy());
    await act(async () => {
      select.value = resetPreference ? "" : "tpl_a";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(() => button("重试启动流程"));
    await until(() => expect(dialog()).toBeNull());
    expect(requests.filter((item) => item.method === "POST" && item.url.endsWith("/start")).map((item) => item.body))
      .toEqual(resetPreference
        ? [{ templateId: "tpl_a", worktreeEnabled: null, worktreeBase: null }, { worktreeEnabled: null, worktreeBase: null }]
        : [{ worktreeEnabled: null, worktreeBase: null }, { templateId: "tpl_a", worktreeEnabled: null, worktreeBase: null }]);
    expect(requests.filter((item) => item.method === "PATCH")).toEqual(resetPreference
      ? [{ method: "PATCH", url: "/api/tasks/tsk_new", body: { templateId: null } }] : []);
    expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1);
  });
});

describe("default immediate start when creating a task", () => {
  const deferredHelp = "不立即启动时，将在真正启动时按最新模板绑定流程。";
  const deferredHelpEn = "If you don't start now, the workflow binds to the latest template when it starts.";

  async function boot(options: {
    projects: ProjectDto[];
    templates: WorkflowTemplateDto[];
    language?: "zh-CN" | "en";
    failFirstStart?: boolean;
    branches?: "fail" | string[];
    holdCreate?: Promise<void>;
  }) {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, options.language ?? "zh-CN");
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    let started = false;
    let startAttempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      requests.push({ url, method, body });
      if (url === "/api/meta") return Response.json({ demo: false });
      if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
      if (url === "/api/inbox") return Response.json({ items: [] });
      if (url === "/api/connections") return Response.json({ connections: [] });
      if (url === "/api/projects") return Response.json({ projects: options.projects });
      if (url === "/api/templates") return Response.json({ templates: options.templates });
      if (url.includes("/branches")) {
        if (options.branches === "fail") return Response.json({ error: { message: "分支读取失败" } }, { status: 500 });
        return Response.json({ branches: options.branches ?? ["origin/release", "origin/dev"] });
      }
      if (url === "/api/tasks" && method === "POST") {
        if (options.holdCreate) await options.holdCreate;
        return Response.json({ task: task({
          id: "tsk_new", title: body.title, projectId: body.projectId, templateId: body.templateId,
          description: body.description ?? "", acceptanceCriteria: body.acceptanceCriteria ?? "", nextAction: body.nextAction ?? "",
        }) }, { status: 201 });
      }
      if (url === "/api/tasks/tsk_new" && method === "PATCH") {
        return Response.json({ task: task({ id: "tsk_new", templateId: body.templateId }) });
      }
      if (url === "/api/tasks/tsk_new/start" && method === "POST") {
        startAttempts += 1;
        if (options.failFirstStart && startAttempts === 1) {
          return Response.json({ error: { code: "no_template", message: "没有可用流程模板" } }, { status: 400 });
        }
        started = true;
        const bound = body?.templateId ?? options.projects.find((item) => item.defaultTemplateId)?.defaultTemplateId ?? null;
        return Response.json({ task: task({ id: "tsk_new", templateId: bound, workflowState: "waiting_human" }) });
      }
      if (url === "/api/tasks/tsk_new") {
        return Response.json(payload(task({
          id: "tsk_new", title: "待启动新任务", workflowState: started ? "waiting_human" : "idle",
          templateId: started ? "tpl_b" : null,
        })));
      }
      if (url.startsWith("/api/tasks")) return Response.json({ tasks: [] });
      return Response.json({ [url.split(/[/?]/)[2]]: [] });
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(App)));
    const posts = () => requests.filter((item) => item.method === "POST").map((item) => item.url);
    return { requests, posts };
  }

  function dialog() {
    return document.querySelector<HTMLElement>("[role='dialog']");
  }

  function checkbox() {
    return dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  }

  function selectWith(value: string) {
    return [...dialog()!.querySelectorAll<HTMLSelectElement>("form select")]
      .find((node) => [...node.options].some((option) => option.value === value))!;
  }

  async function choose(value: string) {
    const select = selectWith(value);
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.value).toBe(value);
  }

  async function openTaskDialog(label: string) {
    void label;
    const fullForm = () => [...document.querySelectorAll<HTMLButtonElement>(".entry-dock button")]
      .find((item) => item.textContent?.trim() === "完整表单" || item.textContent?.trim() === "Full form");
    await until(() => expect(fullForm()?.disabled).toBe(false));
    await click(fullForm);
    await until(() => expect(dialog()).not.toBeNull());
  }

  async function save(label = "待启动新任务") {
    await act(async () => {
      dialog()!.querySelector<HTMLInputElement>("input[name='title']")!.value = label;
    });
    await click(() => dialog()!.querySelector("button[type='submit']"));
  }

  async function expectOpened(started: boolean) {
    await until(() => expect(document.querySelector(".detail h2")?.textContent).toContain("待启动新任务"));
    expect(location.pathname).toBe("/tasks/tsk_new");
    if (started) expect(document.querySelector(".start-workflow")).toBeNull();
    else expect(document.querySelector(".start-workflow")).not.toBeNull();
  }

  const withDefault = [project("pro_def", "With default", "tpl_b")];
  const bare = [project("pro_none", "Bare", null)];
  const both = [project("pro_none", "Bare", null), project("pro_def", "With default", "tpl_b")];
  const templates = [template("tpl_a", "Template A"), template("tpl_b", "Template B")];
  const worktreeProject = {
    ...project("pro_wt", "Worktree", "tpl_b"),
    defaultConnectionId: "con_a", defaultCwd: "/work/a", worktreeBase: "origin/dev", worktreeEnabled: true,
  };
  const worktreeOff = {
    ...project("pro_off", "Off", null),
    defaultConnectionId: "con_b", defaultCwd: "/work/b", worktreeBase: null, worktreeEnabled: false,
  };

  it("starts from 新建任务 when the project default can start, without touching the checkbox", async () => {
    const { requests, posts } = await boot({ projects: withDefault, templates });
    await openTaskDialog("新建任务");
    expect(checkbox().checked).toBe(true);
    expect(checkbox().disabled).toBe(false);
    expect(selectWith("tpl_b").value).toBe("");
    expect(dialog()!.textContent).not.toContain(deferredHelp);
    await save();
    await expectOpened(true);
    expect(posts()).toEqual(["/api/tasks", "/api/tasks/tsk_new/start"]);
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({
      projectId: "pro_def", templateId: null, title: "待启动新任务",
    });
    expect(requests.find((item) => item.url === "/api/tasks/tsk_new/start")?.body).toEqual({ worktreeEnabled: null, worktreeBase: null });
  });

  it("checks the box when a template is chosen on a project with no default, then starts", async () => {
    const { requests, posts } = await boot({ projects: bare, templates });
    await openTaskDialog("新建任务");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await choose("tpl_a");
    expect(checkbox().checked).toBe(true);
    expect(checkbox().disabled).toBe(false);
    expect(dialog()!.textContent).not.toContain(deferredHelp);
    await save();
    await expectOpened(true);
    expect(posts()).toEqual(["/api/tasks", "/api/tasks/tsk_new/start"]);
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({ templateId: "tpl_a" });
    expect(requests.find((item) => item.url === "/api/tasks/tsk_new/start")?.body).toEqual({ templateId: "tpl_a", worktreeEnabled: null, worktreeBase: null });
  });

  it("keeps a cleared checkbox cleared across template and project changes until the dialog opens again", async () => {
    await boot({ projects: [project("pro_def", "With default", "tpl_b"), project("pro_none", "Bare", null)], templates });
    await openTaskDialog("新建任务");
    expect(checkbox().checked).toBe(true);
    await click(() => checkbox());
    expect(checkbox().checked).toBe(false);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await choose("tpl_a");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(false);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await choose("pro_none");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await choose("pro_def");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(false);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await click(() => checkbox());
    expect(checkbox().checked).toBe(true);
    expect(dialog()!.textContent).not.toContain(deferredHelp);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialog()).toBeNull();
    await openTaskDialog("新建任务");
    expect(checkbox().checked).toBe(true);
    expect(checkbox().disabled).toBe(false);
    expect(dialog()!.textContent).not.toContain(deferredHelp);
  });

  it("follows project and template changes while the checkbox is still opted in, and saves a backlog when nothing can start", async () => {
    const { requests, posts } = await boot({ projects: both, templates });
    await openTaskDialog("新建任务");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await choose("pro_def");
    expect(checkbox().checked).toBe(true);
    expect(checkbox().disabled).toBe(false);
    expect(dialog()!.textContent).not.toContain(deferredHelp);
    await choose("pro_none");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await choose("tpl_a");
    expect(checkbox().checked).toBe(true);
    expect(checkbox().disabled).toBe(false);
    expect(dialog()!.textContent).not.toContain(deferredHelp);
    await choose("");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    expect(dialog()!.textContent).toContain(deferredHelp);
    await save();
    await expectOpened(false);
    expect(posts()).toEqual(["/api/tasks"]);
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({
      projectId: "pro_none", templateId: null,
    });
    expect(requests.some((item) => item.url.endsWith("/start"))).toBe(false);
  });

  it.each(["重试启动流程", "打开任务"] as const)("keeps the one created task when start fails, then handles %s", async (recovery) => {
    const { requests, posts } = await boot({ projects: withDefault, templates, failFirstStart: true });
    await openTaskDialog("新建任务");
    expect(checkbox().checked).toBe(true);
    await save();
    await until(() => expect(button("重试启动流程")).toBeTruthy());
    expect(dialog()!.textContent).toContain("任务已建立，但没有启动流程");
    expect(button("打开任务")).toBeTruthy();
    expect(posts()).toEqual(["/api/tasks", "/api/tasks/tsk_new/start"]);
    expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1);
    await click(() => button(recovery));
    await expectOpened(recovery === "重试启动流程");
    expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1);
    expect(requests.filter((item) => item.url === "/api/tasks/tsk_new/start")).toHaveLength(recovery === "重试启动流程" ? 2 : 1);
  });

  it("uses the English checkbox and deferred explanation, checked only when start is possible", async () => {
    await boot({
      projects: [project("pro_def", "With default", "tpl_b"), project("pro_none", "Bare", null)],
      templates,
      language: "en",
    });
    await openTaskDialog("New task");
    expect(checkbox().checked).toBe(true);
    expect(checkbox().disabled).toBe(false);
    expect(checkbox().closest("label")?.textContent).toContain("Start workflow after creating");
    expect(dialog()!.textContent).not.toContain(deferredHelpEn);
    await choose("pro_none");
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(true);
    expect(dialog()!.textContent).toContain(deferredHelpEn);
  });

  it.each([
    ["zh-CN", "新建任务", "项目", "流程模板", "worktree", "worktree 基线分支", "高级设置"],
    ["en", "New task", "Project", "Workflow template", "Worktree", "Worktree base branch", "Advanced settings"],
  ] as const)("places the base under the description and sends the project default from %s %s", async (language, entry, projectLabel, templateLabel, modeLabel, baseLabel, advancedLabel) => {
    const { requests } = await boot({ projects: [worktreeProject], templates, language });
    await openTaskDialog(entry);
    const form = dialog()!.querySelector("form")!;
    expect(form.querySelector(`select[aria-label="${modeLabel}"]`)).toBeNull();
    const base = form.querySelector<HTMLSelectElement>(`select[aria-label="${baseLabel}"]`)!;
    const advanced = [...form.querySelectorAll("summary")].find((item) => item.textContent?.trim() === advancedLabel)!;
    expect(base.closest("details")).toBeNull();
    expect((advanced.parentElement as HTMLDetailsElement).open).toBe(false);
    follows(form.querySelector(`select[aria-label="${projectLabel}"]`), form.querySelector(`select[aria-label="${templateLabel}"]`));
    follows(form.querySelector(`select[aria-label="${templateLabel}"]`), form.querySelector('input[type="checkbox"]'));
    follows(form.querySelector('input[type="checkbox"]'), form.querySelector('input[name="title"]'));
    follows(form.querySelector('input[name="title"]'), form.querySelector('textarea[name="description"]'));
    follows(form.querySelector('textarea[name="description"]'), base);
    follows(base, advanced);
    expect(base.options[0]?.textContent).toContain("origin/dev");
    await until(() => expect([...base.options].some((option) => option.value === "origin/release")).toBe(true));
    await act(async () => {
      base.value = "origin/release";
      base.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await save("待启动新任务");
    await until(() => expect(requests.some((item) => item.url === "/api/tasks/tsk_new/start")).toBe(true));
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({
      worktreeEnabled: null, worktreeBase: "origin/release",
    });
    expect(requests.find((item) => item.url === "/api/tasks/tsk_new/start")?.body).toEqual({
      worktreeEnabled: null, worktreeBase: "origin/release",
    });
  });

  it("hides the base when worktree is off and clears it after switching back", async () => {
    const { requests } = await boot({ projects: [worktreeProject, worktreeOff], templates });
    await openTaskDialog("新建任务");
    const base = () => dialog()!.querySelector<HTMLSelectElement>('select[aria-label="worktree 基线分支"]');
    await until(() => expect([...base()!.options].some((option) => option.value === "origin/release")).toBe(true));
    await act(async () => {
      base()!.value = "origin/release";
      base()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(base()!.value).toBe("origin/release");
    await choose("pro_off");
    expect(dialog()!.querySelector('select[aria-label="worktree"]')).toBeNull();
    expect(base()).toBeNull();
    expect(dialog()!.textContent).not.toContain("worktree 基线分支");
    expect(dialog()!.textContent).not.toContain("项目还没有默认连接或目录");
    expect(dialog()!.textContent).not.toContain("已启用 worktree，但当前流程没有起始阶段");
    expect(dialog()!.textContent).not.toContain("不启用 worktree 时不使用基线");
    expect(requests.filter((item) => item.url.includes("/branches") && item.url.includes("con_b"))).toHaveLength(0);
    await choose("pro_wt");
    await until(() => expect(base()).not.toBeNull());
    expect(base()!.value).toBe("");
  });

  it("saves a worktree-off project without a base or a branch request", async () => {
    const { requests } = await boot({ projects: [worktreeOff], templates });
    await openTaskDialog("新建任务");
    expect(dialog()!.querySelector('select[aria-label="worktree 基线分支"]')).toBeNull();
    await save("待启动新任务");
    await expectOpened(true);
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({
      worktreeEnabled: null, worktreeBase: null,
    });
    expect(requests.find((item) => item.url === "/api/tasks/tsk_new/start")?.body).toEqual({
      worktreeEnabled: null, worktreeBase: null,
    });
    expect(requests.some((item) => item.url.includes("/branches"))).toBe(false);
  });

  it.each(["重试启动流程", "打开任务"] as const)("keeps the created task and applies the latest base on %s", async (recovery) => {
    const { requests } = await boot({ projects: [worktreeProject], templates, failFirstStart: true });
    await openTaskDialog("新建任务");
    await save();
    await until(() => expect(button("重试启动流程")).toBeTruthy());
    const base = dialog()!.querySelector<HTMLSelectElement>('select[aria-label="worktree 基线分支"]')!;
    await until(() => expect([...base.options].some((option) => option.value === "origin/release")).toBe(true));
    await act(async () => {
      base.value = "origin/release";
      base.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(() => button(recovery));
    await expectOpened(recovery === "重试启动流程");
    expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1);
    const starts = requests.filter((item) => item.url === "/api/tasks/tsk_new/start");
    expect(starts.map((item) => item.body)).toEqual(recovery === "重试启动流程"
      ? [{ worktreeEnabled: null, worktreeBase: null }, { worktreeEnabled: null, worktreeBase: "origin/release" }]
      : [{ worktreeEnabled: null, worktreeBase: null }]);
  });

  it("still creates a task when the directory is missing and the template has no starting stage", async () => {
    const quiet = template("tpl_plain", "无隔离");
    quiet.stages = [workflowStage("tpl_plain", false)];
    const bareTree = { ...project("pro_bare", "Bare", "tpl_plain"), worktreeEnabled: true };
    const { requests } = await boot({ projects: [bareTree], templates: [quiet] });
    await openTaskDialog("新建任务");
    expect(dialog()!.textContent).toContain("项目还没有默认连接或目录。可以先保存；分支列表暂时拉不到。");
    expect(dialog()!.textContent).toContain("已启用 worktree，但当前流程没有起始阶段，启动后不会创建 worktree。");
    expect(requests.some((item) => item.url.includes("/branches"))).toBe(false);
    await save();
    await until(() => expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1));
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({
      worktreeEnabled: null, worktreeBase: null,
    });
  });

  it("still creates a task when branch lookup fails", async () => {
    const { requests } = await boot({ projects: [worktreeProject], templates, branches: "fail" });
    await openTaskDialog("新建任务");
    await until(() => expect(dialog()!.textContent).toContain("分支读取失败"));
    await save();
    await until(() => expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1));
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({
      worktreeEnabled: null, worktreeBase: null,
    });
  });

  it("keeps the created project's base when the project is changed during create", async () => {
    const { promise: holdCreate, resolve: releaseCreate } = Promise.withResolvers<void>();
    const { requests } = await boot({ projects: [worktreeProject, worktreeOff], templates, failFirstStart: true, holdCreate });
    await openTaskDialog("新建任务");
    const projectSelect = () => dialog()!.querySelector<HTMLSelectElement>('select[aria-label="项目"]')!;
    const base = () => dialog()!.querySelector<HTMLSelectElement>('select[aria-label="worktree 基线分支"]');
    await until(() => expect([...base()!.options].some((option) => option.value === "origin/release")).toBe(true));
    await act(async () => {
      base()!.value = "origin/release";
      base()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await save();
    await until(() => expect(projectSelect().disabled).toBe(true));
    await act(async () => {
      projectSelect().value = "pro_off";
      projectSelect().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(projectSelect().value).toBe("pro_wt");
    expect(base()?.value).toBe("origin/release");
    releaseCreate();
    await until(() => expect(button("重试启动流程")).toBeTruthy());
    expect(projectSelect().disabled).toBe(true);
    expect(projectSelect().value).toBe("pro_wt");
    expect(base()?.disabled).toBe(false);
    expect(base()?.value).toBe("origin/release");
    await act(async () => {
      base()!.value = "origin/dev";
      base()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(() => button("重试启动流程"));
    await until(() => expect(dialog()).toBeNull());
    const creates = requests.filter((item) => item.method === "POST" && item.url === "/api/tasks");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.body).toMatchObject({ projectId: "pro_wt", worktreeEnabled: null, worktreeBase: "origin/release" });
    expect(requests.filter((item) => item.url === "/api/tasks/tsk_new/start").map((item) => item.body)).toEqual([
      { worktreeEnabled: null, worktreeBase: "origin/release" },
      { worktreeEnabled: null, worktreeBase: "origin/dev" },
    ]);
  });

  it("keeps the draft when Escape, the overlay, or New task is used during create", async () => {
    const { promise: holdCreate, resolve: releaseCreate } = Promise.withResolvers<void>();
    const { requests } = await boot({
      projects: [worktreeOff, worktreeProject], templates, failFirstStart: true, holdCreate,
    });
    await openTaskDialog("新建任务");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await until(() => expect(dialog()).toBeNull());
    await openTaskDialog("新建任务");
    await choose("pro_wt");
    const projectSelect = () => dialog()!.querySelector<HTMLSelectElement>('select[aria-label="项目"]')!;
    const base = () => dialog()!.querySelector<HTMLSelectElement>('select[aria-label="worktree 基线分支"]');
    await until(() => expect([...base()!.options].some((option) => option.value === "origin/release")).toBe(true));
    await act(async () => {
      base()!.value = "origin/release";
      base()!.dispatchEvent(new Event("change", { bubbles: true }));
      dialog()!.querySelector<HTMLInputElement>("input[name='title']")!.value = "旧草稿";
    });
    await click(() => dialog()!.querySelector("button[type='submit']"));
    await until(() => expect(projectSelect().disabled).toBe(true));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialog()).not.toBeNull();
    expect(projectSelect().value).toBe("pro_wt");
    expect(base()?.value).toBe("origin/release");
    await act(async () => document.querySelector(".dialog-overlay")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true })));
    expect(dialog()).not.toBeNull();
    expect(projectSelect().value).toBe("pro_wt");
    await click(() => [...document.querySelectorAll<HTMLButtonElement>(".entry-dock button")].find((item) => item.textContent?.trim() === "完整表单"));
    expect(projectSelect().value).toBe("pro_wt");
    expect(dialog()!.querySelector<HTMLInputElement>("input[name='title']")!.value).toBe("旧草稿");
    releaseCreate();
    await until(() => expect(button("重试启动流程")).toBeTruthy());
    expect(projectSelect().disabled).toBe(true);
    expect(projectSelect().value).toBe("pro_wt");
    expect(base()?.disabled).toBe(false);
    expect(base()?.value).toBe("origin/release");
    await act(async () => {
      base()!.value = "origin/dev";
      base()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(() => button("重试启动流程"));
    await until(() => expect(dialog()).toBeNull());
    expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1);
    expect(requests.find((item) => item.method === "POST" && item.url === "/api/tasks")?.body).toMatchObject({
      projectId: "pro_wt", title: "旧草稿", worktreeEnabled: null, worktreeBase: "origin/release",
    });
    expect(requests.filter((item) => item.url === "/api/tasks/tsk_new/start").map((item) => item.body)).toEqual([
      { worktreeEnabled: null, worktreeBase: "origin/release" },
      { worktreeEnabled: null, worktreeBase: "origin/dev" },
    ]);
  });
});

describe("unbound awaiting_review task detail", () => {
  it("hides workflow start, template picker, deleted-template warning, attach, and worktree controls and uses awaiting_review chip tone", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    let current = task({ status: "awaiting_review", workflowState: "idle", templateId: "tpl_gone" });
    let acceptanceAction: { kind: "accept_task"; stageId: null; expectedRunId: null } | null = {
      kind: "accept_task", stageId: null, expectedRunId: null,
    };
    const agentTemplate = { ...template("tpl_b", "Template B"), stages: [workflowStage("tpl_b", true)] };
    api.request = (async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path, body });
      if (path === "/api/tasks/tsk_1") return { ...payload(current, []), acceptanceAction };
      if (path === "/api/tasks/tsk_1/reject" && method === "POST") {
        current = { ...current, status: "in_progress", workflowState: "idle" };
        acceptanceAction = null;
        return { task: current };
      }
      return {};
    }) as typeof api.request;
    vi.stubGlobal("prompt", vi.fn(() => "还缺验收截图"));
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(LanguageProvider, null, createElement(TaskDetail, {
        taskId: "tsk_1",
        projects: [project("pro_a", "Project A", "tpl_b")],
        connections: [],
        revision: 0,
        onChanged: () => undefined,
        onClose: () => undefined,
        onOpenTask: () => undefined,
        templates: [template("tpl_a", "Template A"), agentTemplate],
      })));
    });
    await until(() => expect(document.querySelector(".detail h2")).not.toBeNull());
    expect(document.querySelector(".start-workflow")).toBeNull();
    expect(templateSelect()).toBeNull();
    expect(document.querySelector(".decision-panel")?.textContent).not.toContain("原预选模板已删除");
    expect(document.querySelector(".decision-panel .ui-badge")).toBeNull();
    expect(document.querySelector('.decision-panel select[aria-label="worktree"]')).toBeNull();
    expect(button("启动流程")).toBeUndefined();
    expect(button("关联游离会话到此阶段")).toBeUndefined();
    expect(button("验收通过")).toBeTruthy();
    expect(button("退回")).toBeTruthy();
    expect(button("关闭任务")).toBeTruthy();
    expect(document.querySelector(".decision-status .chip")?.getAttribute("data-kind")).toBe("awaiting_review");
    expect(document.querySelector(".task-detail-meta .chip")?.getAttribute("data-kind")).toBe("awaiting_review");

    await click(() => button("退回"));
    await until(() => expect(calls).toContainEqual(expect.objectContaining({
      method: "POST", path: "/api/tasks/tsk_1/reject", body: { note: "还缺验收截图" },
    })));
    await until(() => expect(document.querySelector(".start-workflow")).not.toBeNull());
    expect(button("启动流程")).toBeTruthy();
    expect(templateSelect()).not.toBeNull();
  });

  it("keeps workflow start hidden after accepting an unbound awaiting_review task", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    let current = task({ status: "awaiting_review", workflowState: "idle", templateId: "tpl_b" });
    let acceptanceAction: { kind: "accept_task"; stageId: null; expectedRunId: null } | null = {
      kind: "accept_task", stageId: null, expectedRunId: null,
    };
    api.request = (async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path, body });
      if (path === "/api/tasks/tsk_1") return { ...payload(current, []), acceptanceAction };
      if (path === "/api/tasks/tsk_1/accept" && method === "POST") {
        current = { ...current, status: "done", workflowState: "idle" };
        acceptanceAction = null;
        return { task: current };
      }
      return {};
    }) as typeof api.request;
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(LanguageProvider, null, createElement(TaskDetail, {
        taskId: "tsk_1",
        projects: [project("pro_a", "Project A", "tpl_b")],
        connections: [],
        revision: 0,
        onChanged: () => undefined,
        onClose: () => undefined,
        onOpenTask: () => undefined,
        templates: [template("tpl_a", "Template A"), template("tpl_b", "Template B")],
      })));
    });
    await until(() => expect(button("验收通过")).toBeTruthy());
    expect(document.querySelector(".start-workflow")).toBeNull();
    await click(() => button("验收通过"));
    await until(() => expect(calls).toContainEqual(expect.objectContaining({
      method: "POST", path: "/api/tasks/tsk_1/accept", body: { expectedRunId: null },
    })));
    await until(() => expect(document.querySelector(".task-detail-meta .chip")?.getAttribute("data-kind")).toBe("done"));
    expect(document.querySelector(".start-workflow")).toBeNull();
    expect(button("启动流程")).toBeUndefined();
  });

  it("keeps template preference editing in properties for an unbound awaiting_review task", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ status: "awaiting_review", workflowState: "idle", templateId: "tpl_a" }));
    await renderDetail();
    expect(document.querySelector(".start-workflow")).toBeNull();
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
    await click(() => button("属性"));
    await click(() => button("编辑属性"));
    expect(document.querySelector<HTMLSelectElement>("form select[name='templateId']")?.value).toBe("tpl_a");
  });

  it.each(["backlog", "in_progress", "blocked"] as const)("still shows workflow start for unbound %s tasks", async (status) => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mountDetail(task({ status, workflowState: "idle", templateId: null }));
    await renderDetail();
    expect(document.querySelector(".start-workflow")).not.toBeNull();
    expect(templateSelect()?.value).toBe("tpl_b");
    expect(button("启动流程")).toBeTruthy();
  });
});