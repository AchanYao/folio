// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { TASK_STATUSES, type ProjectDto, type TaskDto, type WorkflowTemplateDto } from "../shared/types.js";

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
    maxConcurrency: 0, worktreeBase: null, createdAt, updatedAt: createdAt,
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
  };
}

function template(id: string, name: string): WorkflowTemplateDto {
  return {
    id, name, description: "", catalogConnectionId: null, maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    createdAt, updatedAt: createdAt, stages: [],
  };
}

function task(overrides: Partial<TaskDto>): TaskDto {
  return {
    id: "tsk_1", projectId: "pro_a", projectName: "Project A", title: "待启动任务", description: "",
    status: "backlog", ownerType: "human", ownerName: "Owner", ownerAgentKey: null, reviewerName: "",
    nextAction: "", acceptanceCriteria: "", createdAt, updatedAt: createdAt, templateId: null,
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    currentStageId: null, currentRunId: null, workflowState: "idle", completedAt: null, closedAt: null,
    closedBy: null, closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null,
    maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
    ...overrides,
  };
}

function payload(task: TaskDto) {
  return {
    task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [],
    stages: [], archivedStages: [], runs: [], comments: [], attachments: [], links: [],
    currentWorkspace: null,
  };
}

function mountDetail(current: TaskDto, calls: Array<{ method: string; path: string; body: unknown }> = []) {
  api.request = (async (path: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(init.body as string) : null });
    if (path === "/api/tasks/tsk_1") return payload(current);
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
      method: "POST", path: "/api/tasks/tsk_1/start", body: { templateId: "tpl_a" },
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
      method: "POST", path: "/api/tasks/tsk_1/start", body: { templateId: "tpl_b" },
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
    await until(() => expect([...host.querySelectorAll<HTMLButtonElement>(".topbar button")]
      .find((node) => node.textContent?.trim() === "新建任务")?.disabled).toBe(false));
    await click(() => [...host.querySelectorAll<HTMLButtonElement>(".topbar button")].find((node) => node.textContent?.trim() === "新建任务"));
    const dialog = () => document.querySelector<HTMLElement>("[role='dialog']")!;
    await until(() => expect(dialog()).not.toBeNull());
    const select = [...dialog().querySelectorAll<HTMLSelectElement>("form select")]
      .find((node) => [...node.options].some((option) => option.value === "tpl_a"))!;
    expect(select.value).toBe("");
    expect([...select.options].find((option) => option.value === "")?.textContent).toContain("跟随项目默认（当前：Template B）");
    const start = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(start.disabled).toBe(false);
    const resetPreference = scenario === "retry with project default";
    if (resetPreference) await act(async () => {
      select.value = "tpl_a";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    if (scenario !== "deferred") await click(() => start);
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
      .toEqual(resetPreference ? [{ templateId: "tpl_a" }, {}] : [{}, { templateId: "tpl_a" }]);
    expect(requests.filter((item) => item.method === "PATCH")).toEqual(resetPreference
      ? [{ method: "PATCH", url: "/api/tasks/tsk_new", body: { templateId: null } }] : []);
    expect(requests.filter((item) => item.method === "POST" && item.url === "/api/tasks")).toHaveLength(1);
  });
});