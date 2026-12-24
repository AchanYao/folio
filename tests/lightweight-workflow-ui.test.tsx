// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { TaskDetail } from "../client/src/views/detail.js";
import type { ConnectionDto, ModelCatalogSnapshot } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { WorkflowStageDto, WorkflowTemplateDto } from "../shared/dto/workflow.js";
import { TASK_STATUSES } from "../shared/vocab.js";

const date = "2026-01-01T00:00:00.000Z";
const originalRequest = api.request.bind(api);
let root: Root | undefined;

afterEach(async () => {
  api.request = originalRequest;
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
  localStorage.clear();
  api.csrf = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"];

function project(partial: Partial<ProjectDto> & { id: string; name: string }): ProjectDto {
  return {
    summary: "", isDefault: false, defaultTemplateId: null, defaultConnectionId: null, defaultCwd: "",
    defaultModelCandidates: [], defaultPromptTemplate: "", archivedAt: null, maxConcurrency: 0, worktreeBase: null,
    worktreeEnabled: true, version: 0, createdAt: date, updatedAt: date, counts, ...partial,
  };
}

function stage(templateId: string, position: number): WorkflowStageDto {
  return {
    id: `stg_${templateId}_${position}`, templateId, position, name: `Stage ${position + 1}`, kind: "agent",
    promptTemplate: "", connectionId: null, cwd: null, provider: null, modeId: null, thinkingOptionId: null,
    modelCandidates: [], isolateWorkspace: false, autoAdvance: true, delaySeconds: null, timeoutSeconds: null,
    timeoutEscalation: null, waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, maxConcurrency: null,
    concurrencyKey: null, createdAt: date, updatedAt: date,
  };
}

function template(id: string, name: string, stageCount: number): WorkflowTemplateDto {
  return {
    id, name, description: "", catalogConnectionId: null, maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false, version: 0,
    createdAt: date, updatedAt: date,
    stages: Array.from({ length: stageCount }, (_, index) => stage(id, index)),
  };
}

function catalog(): ModelCatalogSnapshot {
  return {
    fetchedAt: date,
    providers: [{
      id: "omp", label: "OMP", enabled: true, status: "ok", modes: [],
      models: [{ id: "main-model", label: "Main" }, { id: "new-model", label: "New" }],
    }],
  };
}

function connection(id: string, name: string, modelCatalog: ModelCatalogSnapshot | null = null): ConnectionDto {
  return {
    id, name, url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "local",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: date,
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
    agents: [], modelCatalog,
  };
}

const templates = [template("tpl_eng", "Engineering flow", 2), template("tpl_alt", "Alt flow", 1)];

function defaultProjects() {
  return [
    project({ id: "prj_default", name: "Inbox", isDefault: true }),
    project({
      id: "prj_direct", name: "Daily", defaultConnectionId: "con_a", defaultCwd: "/work/daily",
      defaultModelCandidates: [{ provider: "omp/main-model", modeId: "m", thinkingOptionId: "high" }],
    }),
    project({
      id: "prj_direct_auto", name: "Quick", defaultConnectionId: "con_a", defaultCwd: "/work/quick",
    }),
    project({
      id: "prj_eng", name: "Engineering", defaultTemplateId: "tpl_eng", defaultConnectionId: "con_a",
      defaultCwd: "/work/eng",
    }),
    project({ id: "prj_empty", name: "Empty" }),
  ];
}

async function mountApp(options: {
  projects?: ProjectDto[];
  connections?: ConnectionDto[];
  templates?: WorkflowTemplateDto[];
  dispatchEnabled?: boolean;
  path?: string;
} = {}) {
  const projects = options.projects ?? defaultProjects();
  const connections = options.connections ?? [connection("con_a", "Laptop", catalog())];
  const templatesList = options.templates ?? templates;
  let taskSeq = 0;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const tasks = new Map<string, TaskDto>();
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  localStorage.setItem("folio.onboarding.v1", "skipped");
  history.replaceState(null, "", options.path ?? "/");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    requests.push({ url, method, body });
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/auth/logout") return Response.json({ ok: true });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, sourceLabelName: "Folio", sourceLabelColor: "indigo", version: 0, updatedAt: null });
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({
      enabled: options.dispatchEnabled ?? true, connectionId: null, cwd: "", modelCandidates: [],
      promptTemplate: "", version: 0, updatedAt: null,
    });
    if (url === "/api/projects") return Response.json({ projects });
    if (url === "/api/templates") return Response.json({ templates: templatesList });
    if (url.split("?")[0] === "/api/connections") return Response.json({ connections });
    if (url.includes("/branches")) return Response.json({ branches: [] });
    if (url.startsWith("/api/connections/") && url.includes("/catalog")) return Response.json({
      providers: [{
        id: "omp", label: "OMP", enabled: true, status: "ok",
        modes: [{ id: "unattended", label: "Unattended", isUnattended: true }],
        models: [
          { id: "main-model", label: "Main", thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
          { id: "second-model", label: "Second", thinkingOptions: [{ id: "high", label: "High" }, { id: "max", label: "Max" }] },
        ],
      }],
      projects: [{ id: "p_live", name: "Daily Live", rootPath: "/work/daily" }],
      workspaces: [],
    });
    if (url === "/api/tasks" && method === "POST") {
      taskSeq += 1;
      const projectId = String(body?.projectId ?? "");
      const created: TaskDto = taskDto({
        id: `tsk_${taskSeq}`, projectId, projectName: projects.find((item) => item.id === projectId)?.name ?? "",
        title: String(body?.title ?? ""), templateId: (body?.templateId as string | null) ?? null,
      });
      tasks.set(created.id, created);
      return Response.json({ task: created }, { status: 201 });
    }
    const startMatch = /^\/api\/tasks\/([^/]+)\/start$/.exec(url);
    if (startMatch && method === "POST") {
      const task = tasks.get(startMatch[1] ?? "");
      if (task) task.workflowState = "waiting_human";
      return Response.json({ task });
    }
    const detailMatch = /^\/api\/tasks\/([^/]+)$/.exec(url);
    if (detailMatch && method === "GET") {
      const task = tasks.get(detailMatch[1] ?? "");
      if (!task) return Response.json({ error: { message: "not found" } }, { status: 404 });
      return Response.json(detailPayload(task));
    }
    if (url === "/api/projects/prj_direct" && method === "PATCH") {
      const current = projects.find((item) => item.id === "prj_direct")!;
      const saved = { ...current, ...body } as ProjectDto;
      Object.assign(current, saved);
      return Response.json({ project: saved });
    }
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    if (url === "/api/tokens") return Response.json({ tokens: [] });
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(App)); });
  return { host, requests };
}

function taskDto(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1", projectId: "prj_default", projectName: "Inbox", title: "Task", description: "",
    status: "backlog", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner", ownerAgentKey: null,
    reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt: date, updatedAt: date,
    templateId: null, archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false, currentStageId: null, currentRunId: null, workflowState: "idle", completedAt: null,
    closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
    externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
    worktreeEnabled: null, worktreeBase: null, ...overrides,
  };
}

function detailPayload(current: TaskDto, stages: unknown[] = []) {
  return {
    task: current, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [],
    stages, archivedStages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null,
    costSummary: null,
  };
}

async function until(assertion: () => void) {
  await vi.waitFor(assertion, { timeout: 2000, interval: 10 });
}

function button(label: string, area: ParentNode | null = document): HTMLButtonElement | undefined {
  return [...area?.querySelectorAll<HTMLButtonElement>("button") ?? []]
    .find((node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
}

async function click(label: string, area: ParentNode | null = document) {
  await until(() => expect(button(label, area), label).toBeTruthy());
  await act(async () => button(label, area)!.click());
}

async function choose(selector: string, value: string) {
  const select = document.querySelector<HTMLSelectElement>(selector);
  expect(select, selector).toBeTruthy();
  await act(async () => {
    select!.value = value;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(select!.value).toBe(value);
}

async function chooseText(select: HTMLSelectElement, text: string) {
  const option = [...select.options].find((item) => item.textContent?.trim() === text);
  expect(option, text).toBeTruthy();
  await act(async () => {
    select.value = option!.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(select.value).toBe(option!.value);
}

async function setValue(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  expect(input, selector).toBeTruthy();
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function dialog(): HTMLElement {
  const node = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!node) throw new Error("missing dialog");
  return node;
}

async function openTaskDialog(host: HTMLElement) {
  await until(() => expect(button("新建任务", host.querySelector(".topbar"))?.disabled).toBe(false));
  await click("新建任务", host.querySelector(".topbar"));
  await until(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
}

it("shows auto-dispatch, direct-run, and template execution modes in the task create dialog", async () => {
  const { host } = await mountApp();
  await openTaskDialog(host);
  const projectSelect = () => dialog().querySelector<HTMLSelectElement>('select[aria-label="项目"]')!;
  const checkbox = () => dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const badge = () => dialog().querySelector(".execution-mode-line .ui-badge");

  expect(projectSelect().value).toBe("prj_default");
  expect(badge()?.getAttribute("data-tone")).toBe("primary");
  expect(badge()?.textContent).toBe("自动分发");
  expect(dialog().querySelector(".execution-mode-hint")?.textContent).toContain("默认分发代理");
  expect(checkbox().checked).toBe(true);
  expect(checkbox().disabled).toBe(false);
  expect(dialog().querySelector('select[aria-label="worktree 基线分支"]')).toBeNull();
  expect(dialog().textContent).not.toContain("项目还没有默认连接或目录");

  await choose('[role="dialog"] select[aria-label="项目"]', "prj_direct");
  expect(badge()?.textContent).toBe("直接执行");
  expect(dialog().querySelector(".execution-mode-hint")?.textContent).toContain("omp/main-model");
  expect(checkbox().checked).toBe(true);
  expect(checkbox().disabled).toBe(false);
  expect(dialog().querySelector('select[aria-label="worktree 基线分支"]')).not.toBeNull();
  const directTemplate = dialog().querySelector<HTMLSelectElement>('select[name="templateId"]')!;
  expect(directTemplate.closest("details")?.open).toBe(false);
  const disclosureSummary = directTemplate.closest("details")?.querySelector("summary");
  expect(disclosureSummary?.textContent?.trim()).toBe("流程模板（可选）");
  await act(async () => { disclosureSummary!.click(); });
  expect(directTemplate.closest("details")?.open).toBe(true);
  await choose('[role="dialog"] select[name="templateId"]', "tpl_alt");
  expect(badge()?.textContent).toBe("Alt flow · 1 个阶段");

  await choose('[role="dialog"] select[aria-label="项目"]', "prj_direct_auto");
  expect(badge()?.textContent).toBe("直接执行");
  expect(dialog().querySelector(".execution-mode-hint")?.textContent).toContain("Paseo Profile");
  expect(checkbox().checked).toBe(true);
  expect(checkbox().disabled).toBe(false);
  const quickTemplate = dialog().querySelector<HTMLSelectElement>('select[name="templateId"]')!;
  expect(quickTemplate.closest("details")?.open).toBe(false);
  expect(dialog().querySelector('select[aria-label="worktree 基线分支"]')).not.toBeNull();

  await choose('[role="dialog"] select[aria-label="项目"]', "prj_eng");
  expect(badge()?.textContent).toBe("Engineering flow · 2 个阶段");
  expect(checkbox().checked).toBe(true);
  const engineeringTemplate = dialog().querySelector<HTMLSelectElement>('select[name="templateId"]')!;
  expect(engineeringTemplate.closest("details")).toBeNull();
  expect(engineeringTemplate.value).toBe("");
  await choose('[role="dialog"] select[name="templateId"]', "tpl_alt");
  expect(badge()?.textContent).toBe("Alt flow · 1 个阶段");
});

it("starts directly without templateId in auto-dispatch and direct-run modes, and sends a chosen template", async () => {
  const first = await mountApp();
  await openTaskDialog(first.host);
  await setValue('[role="dialog"] input[name="title"]', "Dispatch task");
  await click("保存", dialog());
  await until(() => expect(first.requests.some((item) => item.url.endsWith("/start"))).toBe(true));
  expect(first.requests.find((item) => item.url === "/api/tasks" && item.method === "POST")?.body).toMatchObject({
    projectId: "prj_default", templateId: null,
  });
  expect(first.requests.find((item) => item.url.endsWith("/start"))?.body).toEqual({ worktreeEnabled: null, worktreeBase: null });

  await act(async () => root?.unmount());
  root = undefined;
  const direct = await mountApp({ projects: defaultProjects().slice(1) });
  await openTaskDialog(direct.host);
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="项目"]')?.value).toBe("prj_direct");
  await setValue('[role="dialog"] input[name="title"]', "Direct task");
  await click("保存", dialog());
  await until(() => expect(direct.requests.some((item) => item.url.endsWith("/start"))).toBe(true));
  expect(direct.requests.find((item) => item.url.endsWith("/start"))?.body).toEqual({ worktreeEnabled: null, worktreeBase: null });

  await act(async () => root?.unmount());
  root = undefined;
  const engineering = await mountApp({ projects: [project({
    id: "prj_eng", name: "Engineering", defaultTemplateId: "tpl_eng",
  })] });
  await openTaskDialog(engineering.host);
  await choose('[role="dialog"] select[name="templateId"]', "tpl_alt");
  await setValue('[role="dialog"] input[name="title"]', "Template task");
  await click("保存", dialog());
  await until(() => expect(engineering.requests.some((item) => item.url.endsWith("/start"))).toBe(true));
  expect(engineering.requests.find((item) => item.url.endsWith("/start"))?.body).toMatchObject({ templateId: "tpl_alt" });
});

it("starts an out-of-box direct-run project with no configured model candidates", async () => {
  const quick = project({
    id: "prj_direct_auto", name: "Quick", defaultConnectionId: "con_a", defaultCwd: "/work/quick",
  });
  const { host, requests } = await mountApp({ projects: [quick] });
  await openTaskDialog(host);
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="项目"]')?.value).toBe("prj_direct_auto");
  expect(dialog().querySelector(".execution-mode-line .ui-badge")?.textContent).toBe("直接执行");
  expect(dialog().querySelector(".execution-mode-hint")?.textContent).toContain("Paseo Profile");
  expect(dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  await setValue('[role="dialog"] input[name="title"]', "Quick task");
  await click("保存", dialog());
  await until(() => expect(requests.some((item) => item.url.endsWith("/start"))).toBe(true));
  expect(requests.find((item) => item.url === "/api/tasks" && item.method === "POST")?.body).toMatchObject({
    projectId: "prj_direct_auto", templateId: null,
  });
  expect(requests.find((item) => item.url.endsWith("/start"))?.body).toEqual({ worktreeEnabled: null, worktreeBase: null });
});

function mountDetail(options: {
  project: ProjectDto;
  taskOverrides?: Partial<TaskDto>;
  acceptanceAction?: { kind: "accept_task"; stageId: null; expectedRunId: null } | null;
  taskTemplateId?: string | null;
  templates?: WorkflowTemplateDto[];
  dispatchEnabled?: boolean;
}) {
  const currentTask = taskDto({
    projectId: options.project.id, projectName: options.project.name, templateId: options.taskTemplateId ?? null,
    ...options.taskOverrides,
  });
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  api.request = (async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (path === "/api/tasks/tsk_1" && method === "GET") {
      return { ...detailPayload(currentTask, []), acceptanceAction: options.acceptanceAction ?? null } as never;
    }
    if (path.includes("/branches")) return { branches: [] } as never;
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
    return {} as never;
  }) as typeof api.request;
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(host);
  return {
    calls, host,
    render: async () => {
      await act(async () => {
        root!.render(createElement(LanguageProvider, null, createElement(TaskDetail, {
          taskId: "tsk_1",
          projects: [options.project],
          connections: [],
          templates: options.templates ?? templates,
          dispatchEnabled: options.dispatchEnabled ?? true,
          revision: 0,
          onChanged: () => undefined,
          onClose: () => undefined,
          onOpenTask: () => undefined,
        })));
      });
      await until(() => expect(document.querySelector(".detail h2")).not.toBeNull());
    },
  };
}

it("starts an unbound auto-dispatch task without templateId and hides worktree fields", async () => {
  const view = mountDetail({ project: project({ id: "prj_default", name: "Inbox", isDefault: true }) });
  await view.render();
  expect(document.querySelector(".decision-panel .ui-badge")?.textContent).toBe("自动分发");
  const start = button("启动流程")!;
  expect(start.disabled).toBe(false);
  const select = document.querySelector<HTMLSelectElement>('.start-workflow select[name="templateId"]')!;
  expect(select.closest("details")?.open).toBe(false);
  expect(document.querySelector('.start-workflow details summary')?.textContent?.trim()).toBe("工程流程模板（可选）");
  expect(document.querySelector('.start-workflow select[aria-label="worktree"]')).toBeNull();
  expect(document.querySelector('.start-workflow select[aria-label="worktree 基线分支"]')).toBeNull();
  await act(async () => start.click());
  await until(() => expect(view.calls.some((item) => item.path === "/api/tasks/tsk_1/start")).toBe(true));
  expect(view.calls.find((item) => item.path === "/api/tasks/tsk_1/start")?.body).toEqual({ worktreeEnabled: null, worktreeBase: null });
});

it("starts an unbound direct-run task without templateId", async () => {
  const view = mountDetail({
    project: project({
      id: "prj_direct", name: "Daily", defaultConnectionId: "con_a", defaultCwd: "/work/daily",
      defaultModelCandidates: [{ provider: "omp/main-model" }],
    }),
  });
  await view.render();
  expect(document.querySelector(".decision-panel .ui-badge")?.textContent).toBe("直接执行");
  expect(document.querySelector(".execution-mode-hint")?.textContent).toContain("omp/main-model");
  const start = button("启动流程")!;
  expect(start.disabled).toBe(false);
  expect(document.querySelector('.start-workflow select[aria-label="worktree"]')).not.toBeNull();
  await act(async () => start.click());
  await until(() => expect(view.calls.some((item) => item.path === "/api/tasks/tsk_1/start")).toBe(true));
  expect(view.calls.find((item) => item.path === "/api/tasks/tsk_1/start")?.body).toEqual({ worktreeEnabled: null, worktreeBase: null });
});

it("starts an unbound out-of-box direct-run task with empty model candidates", async () => {
  const view = mountDetail({
    project: project({
      id: "prj_direct_auto", name: "Quick", defaultConnectionId: "con_a", defaultCwd: "/work/quick",
    }),
  });
  await view.render();
  expect(document.querySelector(".decision-panel .ui-badge")?.textContent).toBe("直接执行");
  expect(document.querySelector(".execution-mode-hint")?.textContent).toContain("Paseo Profile");
  const start = button("启动流程")!;
  expect(start.disabled).toBe(false);
  await act(async () => start.click());
  await until(() => expect(view.calls.some((item) => item.path === "/api/tasks/tsk_1/start")).toBe(true));
  expect(view.calls.find((item) => item.path === "/api/tasks/tsk_1/start")?.body).toEqual({ worktreeEnabled: null, worktreeBase: null });
});

it("still blocks a deleted template preference until another template is chosen", async () => {
  const view = mountDetail({
    project: project({ id: "prj_default", name: "Inbox", isDefault: true }),
    taskTemplateId: "tpl_gone",
  });
  await view.render();
  expect(document.querySelector(".decision-panel")?.textContent).toContain("原预选模板已删除，请重新选择模板后再启动。");
  const start = button("启动流程")!;
  expect(start.disabled).toBe(true);
  await choose('.start-workflow select[name="templateId"]', "tpl_alt");
  await until(() => expect(button("启动流程")?.disabled).toBe(false));
  await act(async () => button("启动流程")!.click());
  await until(() => expect(view.calls.some((item) => item.path === "/api/tasks/tsk_1/start")).toBe(true));
  expect(view.calls.find((item) => item.path === "/api/tasks/tsk_1/start")?.body).toMatchObject({ templateId: "tpl_alt" });
});

it("lists the default execution mode in the projects table and saves editor model candidates and prompt", async () => {
  const { host, requests } = await mountApp();
  await until(() => expect(host.querySelectorAll("#overview-projects tbody tr")).toHaveLength(5));
  const headers = [...host.querySelectorAll("#overview-projects thead th")].map((node) => node.textContent?.trim());
  expect(headers).toContain("默认执行方式");
  expect(headers).not.toContain("默认模板");
  const row = (name: string) => [...host.querySelectorAll<HTMLTableRowElement>("#overview-projects tbody tr")]
    .find((item) => item.querySelector("td button")?.textContent === name)!;
  expect(row("Inbox").querySelectorAll("td")[1]?.textContent).toContain("自动分发");
  expect(row("Engineering").querySelectorAll("td")[1]?.textContent).toContain("Engineering flow");
  expect(row("Daily").querySelectorAll("td")[1]?.textContent).toContain("直接执行（omp/main-model）");
  expect(row("Quick").querySelectorAll("td")[1]?.textContent).toContain("直接执行");
  expect(row("Quick").querySelectorAll("td")[1]?.textContent).not.toContain("（");
  expect(row("Empty").querySelectorAll("td")[1]?.textContent).toContain("未设置");

  await click("编辑", row("Daily"));
  await until(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  const disclosure = () => [...dialog().querySelectorAll("details")]
    .find((item) => item.querySelector("summary")?.textContent?.includes("流程模板与默认执行提示词（可选）"))!;
  expect(disclosure().open).toBe(false);
  const modelSelect = (index: number) => dialog().querySelector<HTMLSelectElement>(`select[aria-label="模型候选 ${index}"]`)!;
  await until(() => expect([...modelSelect(1).options].map((item) => item.textContent)).toEqual([
    "选择模型", "Laptop: omp/main-model", "Laptop: omp/second-model",
  ]));
  expect(modelSelect(1).selectedOptions[0]?.textContent).toBe("Laptop: omp/main-model");
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="模型候选 1 模式"]')?.value).toBe("m");
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="模型候选 1 思考等级"]')?.value).toBe("high");
  await click("添加模型候选", dialog());
  await chooseText(modelSelect(2), "Laptop: omp/second-model");
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="模型候选 2 模式"]')?.value).toBe("unattended");
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="模型候选 2 思考等级"]')?.value).toBe("max");
  await click("添加模型候选", dialog());
  expect(modelSelect(3)).toBeTruthy();
  await click("移除模型候选 3", dialog());
  expect(dialog().querySelector('select[aria-label="模型候选 3"]')).toBeNull();
  await act(async () => disclosure().querySelector("summary")!.click());
  expect(disclosure().open).toBe(true);
  await setValue('[role="dialog"] textarea[name="defaultPromptTemplate"]', "先看日志再改。");
  await click("保存项目", dialog());
  await until(() => expect(requests.some((item) => item.url === "/api/projects/prj_direct" && item.method === "PATCH")).toBe(true));
  expect(requests.find((item) => item.url === "/api/projects/prj_direct" && item.method === "PATCH")?.body).toMatchObject({
    defaultModelCandidates: [
      { provider: "omp/main-model", modeId: "m", thinkingOptionId: "high" },
      { provider: "omp/second-model", modeId: "unattended", thinkingOptionId: "max" },
    ],
    defaultPromptTemplate: "先看日志再改。",
  });

  await click("编辑", row("Engineering"));
  await until(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  const templateDisclosure = [...dialog().querySelectorAll("details")]
    .find((item) => item.querySelector("summary")?.textContent?.includes("流程模板与默认执行提示词（可选）"))!;
  expect(templateDisclosure.open).toBe(true);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await until(() => expect(document.querySelector('[role="dialog"]')).toBeNull());

  await click("编辑", row("Inbox"));
  await until(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  await click("前往设置页调整任务分发", dialog());
  expect(location.pathname).toBe("/settings");
  expect(location.hash).toBe("#settings-dispatch");
  await until(() => expect(host.querySelector("#settings-dispatch")).not.toBeNull());
});

it.each([
  ["direct-run", project({
    id: "prj_direct_batch", name: "Colab Batch", defaultConnectionId: "con_a", defaultCwd: "/work/colab",
    worktreeEnabled: false,
  })],
  ["auto-dispatch", project({ id: "prj_default", name: "Inbox", isDefault: true })],
] as const)("hides execution mode badge, optional template disclosure, and start button on unbound awaiting_review (%s)", async (_label, proj) => {
  const view = mountDetail({
    project: proj,
    taskOverrides: { status: "awaiting_review", workflowState: "idle" },
    acceptanceAction: { kind: "accept_task", stageId: null, expectedRunId: null },
  });
  await view.render();
  expect(document.querySelector(".start-workflow")).toBeNull();
  expect(document.querySelector(".decision-panel .ui-badge")).toBeNull();
  expect(document.querySelector(".execution-mode-line")).toBeNull();
  expect(document.querySelector('.decision-panel details')).toBeNull();
  expect(document.querySelector('.decision-panel select[name="templateId"]')).toBeNull();
  expect(document.querySelector(".decision-panel")?.textContent).not.toContain("工程流程模板（可选）");
  expect(button("启动流程")).toBeUndefined();
  expect(button("验收通过")).toBeTruthy();
  expect(button("退回")).toBeTruthy();
  expect(button("关闭任务")).toBeTruthy();
  expect(document.querySelector(".decision-status .chip")?.getAttribute("data-kind")).toBe("awaiting_review");
});

